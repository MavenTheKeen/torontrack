"""Public read-only API and page. Run: uvicorn transit.web.app:app

Responses are cached in memory for 15 s, so load on PostgreSQL does not grow with
visitors. A small per-IP limit protects the process. Browsers only talk to this
service; it never calls the TTC.
"""

import gzip
import hashlib
import ipaddress
import json
import logging
import mimetypes
import re
import threading
import time
from collections import OrderedDict, deque
from datetime import UTC, date, datetime, timedelta
from importlib.resources import files
from pathlib import Path

import httpx
import psycopg
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.datastructures import Headers

from transit import (
    air_quality,
    beaches,
    bike_forecast,
    cameras,
    collisions,
    events,
    findings,
    fire,
    food_inspections,
    food_licences,
    food_notable,
    forecast,
    forecast_motion,
    forecast_surface,
    neighbourhood,
    normal_service,
    ontario511,
    patios,
    places,
    push,
    recreation,
    roads,
    safety,
    traffic,
    uptime,
    waste,
    weather_brief,
    weather_now,
)
from transit.agencies import AGENCIES
from transit.config import Settings
from transit.db import connect
from transit.http import FeedClient, FetchError
from transit.web import (
    access,
    agencies,
    agenda,
    api_catalog,
    badges,
    bikes,
    closures,
    ontime,
    pipeline,
    planner,
    queries,
    regional,
    replay,
    report,
    report_card,
    surface,
    wrapped,
)

logger = logging.getLogger(__name__)
CACHE_SECONDS = 15
# Train and vehicle positions are refreshed this often, matching the 10 s collector.
LIVE_SECONDS = 5
STATIC = files("transit.web").joinpath("static")
# The site's font; slim Python images have no system type table that lists it.
mimetypes.add_type("font/woff2", ".woff2")
ATTRIBUTION = "Data: Toronto Transit Commission. Predictions may be inaccurate."
BIKES_ATTRIBUTION = (
    "Bike Share Toronto ridership: Toronto Parking Authority. Contains information licensed "
    "under the Open Government Licence – Toronto."
)
EVENTS_ATTRIBUTION = (
    "Events: City of Toronto festivals and events calendar. Contains information licensed "
    "under the Open Government Licence – Toronto."
)
FOOD_ATTRIBUTION = (
    "Food inspections: Toronto Public Health DineSafe, City of Toronto. Contains information "
    "licensed under the Open Government Licence – Toronto."
)
AGENDA_ATTRIBUTION = EVENTS_ATTRIBUTION + " Concerts, games and shows: Ticketmaster."
SURFACE_ATTRIBUTION = " ".join([ATTRIBUTION, *(a.credit for a in AGENCIES.values())])
# A neighbouring agency's stop or route: its key, a colon and its own ID (transit.agencies).
AGENCY_ID = re.compile(r"[a-z]{2}:[A-Za-z0-9_-]{1,24}")
ROADS_ATTRIBUTION = (
    "Road restrictions: City of Toronto. Contains information licensed under the "
    "Open Government Licence – Toronto."
)
PLANNER_ATTRIBUTION = (
    "Trip plans: OpenTripPlanner with TTC schedules (Open Government Licence – Toronto), "
    "regional schedules (Data used in this product or service is provided with the "
    "permission of Metrolinx.) and streets © OpenStreetMap contributors. Planned from "
    "published timetables, with live times where a live feed covers the ride."
)
REGIONAL_ATTRIBUTION = (
    "Data used in this product or service is provided with the permission of Metrolinx. "
    "Times are from the published timetable, not live train positions."
)


ROBOTS = "User-agent: *\nDisallow: /api/\nDisallow: /map-data/\n"
# Where to report a security problem (RFC 9116); the same address as SECURITY.md.
SECURITY_CONTACT = "https://github.com/MavenTheKeen/torontrack/security/advisories/new"
SECURITY_POLICY = "https://github.com/MavenTheKeen/torontrack/blob/main/SECURITY.md"
PERMISSIONS_POLICY = ", ".join(
    [
        "geolocation=(self)",
        *(
            f"{feature}=()"
            for feature in (
                "camera",
                "microphone",
                "payment",
                "usb",
                "serial",
                "bluetooth",
                "hid",
                "midi",
                "display-capture",
                "browsing-topics",
            )
        ),
    ]
)


class TaggedResponse(Response):
    """A response with an ETag, answered with an empty 304 when the browser already has this
    body: a page's refresh then costs nothing to send while its data has not changed."""

    async def __call__(self, scope, receive, send):
        sent = Headers(scope=scope).get("if-none-match", "")
        tag = self.headers["etag"].removeprefix("W/")
        if tag in (t.strip().removeprefix("W/") for t in sent.split(",")):
            await Response(status_code=304, headers={"ETag": self.headers["etag"]})(
                scope, receive, send
            )
            return
        await super().__call__(scope, receive, send)


class Encoded:
    """A cached response body, encoded to JSON the first time it is served and kept that
    way, rather than on every request: encoding the 1.7 MB stop list took 0.2 s."""

    def __init__(self, data):
        self.data, self.body, self.tag = data, None, None

    def response(self) -> Response:
        if self.body is None:
            body = json.dumps(
                jsonable_encoder(self.data),
                ensure_ascii=False,
                allow_nan=False,
                separators=(",", ":"),
            ).encode()
            # Weak, as the same tag stands for the compressed and the plain body.
            self.tag = f'W/"{hashlib.sha256(body).hexdigest()[:20]}"'
            # Last: another request thread that sees a body also needs its tag.
            self.body = body
        return TaggedResponse(self.body, media_type="application/json", headers={"ETag": self.tag})


class BoundedTTLCache:
    """A TTLCache that keeps at most `size` keys, dropping the oldest first: for responses
    keyed by visitor input (a line, day and hour), which an unbounded cache would let grow
    without limit."""

    def __init__(self, seconds: float, size: int):
        self.cache, self.size = TTLCache(seconds), size

    def get(self, key, compute, background=False):
        value = self.cache.get(key, compute, background)
        with self.cache.lock:
            while len(self.cache.items) > self.size:
                self.cache.items.pop(next(iter(self.cache.items)))
        return value


class TTLCache:
    """Values kept for `seconds`. Requests that miss the same key at the same time wait for
    one computation rather than each running it: when the live vehicles expire, every
    open map asks for them within the same few seconds.

    With `background`, an expired value is still returned while one thread rebuilds it, so
    no visitor waits for an hourly rebuild; the compute must then not depend on the
    caller's connection. A failed rebuild keeps the old value and is tried again later."""

    def __init__(self, seconds: float, clock=time.monotonic):
        self.seconds, self.clock = seconds, clock
        self.items: dict = {}
        self.building: dict = {}
        self.lock = threading.Lock()
        self.refreshing: dict = {}

    def _fresh(self, key):
        hit = self.items.get(key)
        return hit if hit and hit[0] > self.clock() else None

    def get(self, key, compute, background=False):
        with self.lock:
            if hit := self._fresh(key):
                return hit[1]
            if background and (old := self.items.get(key)):
                if key not in self.refreshing:
                    thread = threading.Thread(target=self._refresh, args=(key, compute))
                    self.refreshing[key] = thread
                    thread.start()
                return old[1]
            building = self.building.setdefault(key, threading.Lock())
        with building:
            with self.lock:
                if hit := self._fresh(key):
                    return hit[1]
            now = self.clock()
            try:
                value = compute()
            except BaseException:
                with self.lock:
                    self.building.pop(key, None)
                raise
            with self.lock:
                self.items[key] = (now + self.seconds, value)
                self.building.pop(key, None)
                if len(self.items) > 500:  # Unknown station keys cannot grow memory unbounded.
                    self.items = {k: v for k, v in self.items.items() if v[0] > now}
        return value

    def _refresh(self, key, compute):
        now = self.clock()
        try:
            value = compute()
        except Exception:
            logger.warning("background refresh of %s failed", key, exc_info=True)
            value = None
        with self.lock:
            if value is not None:
                self.items[key] = (now + self.seconds, value)
            self.refreshing.pop(key, None)


class PushKeys(BaseModel):
    p256dh: str = Field(max_length=200)
    auth: str = Field(max_length=60)


class PageView(BaseModel):
    page: str = Field(pattern=r"^[a-z]{1,20}$")


class PushSubscription(BaseModel):
    """A browser's push subscription and the lines it wants to hear about. `commute` is a
    weekday time ("07:45") for the commute check, or "" to turn it off."""

    endpoint: str = Field(max_length=1000)
    keys: PushKeys | None = None
    lines: list[str] | None = Field(default=None, max_length=push.MAX_LINES)
    commute: str | None = Field(default=None, pattern=r"^$|^([01]\d|2[0-3]):[0-5]\d$")


def client_key(host: str) -> str:
    """The rate limit's key for a client address. An IPv6 home or phone connection is
    given a whole /64, so one client could otherwise pick a fresh address per request."""
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return host
    if address.version == 4:
        return str(address)
    if address.ipv4_mapped:
        return str(address.ipv4_mapped)
    return str(ipaddress.ip_network(f"{address}/64", strict=False))


class RateLimiter:
    """Sliding one-minute window per client (client_key)."""

    # Clients tracked at once; past this, the least recently seen are forgotten, so a
    # flood of distinct addresses cannot grow memory without bound.
    MAX_CLIENTS = 20_000

    def __init__(self, limit: int, clock=time.monotonic):
        self.limit, self.clock = limit, clock
        self.hits: OrderedDict[str, deque] = OrderedDict()
        self.lock = threading.Lock()

    def allow(self, client: str) -> bool:
        key = client_key(client)
        now = self.clock()
        with self.lock:
            window = self.hits.setdefault(key, deque())
            self.hits.move_to_end(key)
            while window and window[0] <= now - 60:
                window.popleft()
            if len(window) >= self.limit:
                return False
            window.append(now)
            while len(self.hits) > self.MAX_CLIENTS:
                self.hits.popitem(last=False)
            return True


def create_app(
    settings: Settings,
    clock=lambda: datetime.now(UTC),
    planner_client: httpx.Client | None = None,
) -> FastAPI:
    app = FastAPI(title="Torontrack", docs_url=None, redoc_url=None, openapi_url=None)
    # Open-data files written by `transit export`; optional, served at /data/.
    export_dir = settings.export_dir
    # The street map built by `transit map-tiles`; optional, served at /map-data/.
    map_dir = settings.map_dir
    # Station entrances and bike parking from `transit osm-layers`, in the same folder.
    osm = access.Layers(map_dir)
    cache = TTLCache(CACHE_SECONDS)
    live = TTLCache(LIVE_SECONDS)
    # The routes' usual pace by hour changes slowly; read from its dbt table hourly.
    slow = TTLCache(3600)
    steady = TTLCache(600)  # What changes once a night: at most ten minutes behind.
    limiter = RateLimiter(settings.web_rate_limit_per_minute)
    # Each trip plan is a routing search, far costlier than a cached read.
    plan_limiter = RateLimiter(settings.web_plan_rate_limit_per_minute)
    # The trip planner (docs/planner.md) is optional; without it /api/plan answers 503.
    planner_url = settings.planner_url
    if planner_url and planner_client is None:
        planner_client = httpx.Client(timeout=12)
    planner_state = TTLCache(60)
    static_cache = {}
    static_lock = threading.Lock()
    # The surface network is loaded after the subway schedule, so it is cached separately
    # and only once it exists for the current version.
    surface_cache = {}

    def db_url():
        if not settings.database_url:
            raise RuntimeError("Set DATABASE_URL")
        return settings.database_url

    def schedule(conn):
        """Per-feed-version data that only changes when a new schedule is loaded."""
        version = queries.feed_version(conn)
        with static_lock:
            if static_cache.get("version") != version:
                static_cache.clear()
                static_cache.update(
                    version=version,
                    lines=queries.lines(conn, version),
                    stations=queries.all_stations(conn, version),
                    segments=queries.segment_seconds(conn, version),
                    network=queries.map_network(conn, version),
                )
            return dict(static_cache)

    def overview(conn, now):
        static = schedule(conn)
        state = queries.feed_state(conn)
        alerts = queries.current_alerts(conn, now)
        alerts_fresh = queries.freshness(state, "alerts_subway", now, queries.ALERTS_STALE)
        # Light rail alerts come from their own feed (alerts_light_rail).
        alerts_fresh["light_rail_stale"] = queries.freshness(
            state, "alerts_light_rail", now, queries.ALERTS_STALE
        )["stale"]
        detected = {}
        if not queries.freshness(state, "trips_subway", now, queries.PREDICTIONS_STALE)["stale"]:
            headways = {
                line["id"]: queries.scheduled_headways(conn, static["version"], line["id"], now)
                for line in static["lines"]
            }
            detected = queries.detected_delays(
                queries.platform_waits(conn, static["version"], now),
                headways,
                queries.collection_gaps(conn, now),
                now,
            )
        statuses = queries.line_statuses(static["lines"], alerts, alerts_fresh, detected)
        return static, state, alerts, statuses

    def cached(key, build, attribution=ATTRIBUTION, store=None, data=False):
        """The endpoint's response, built at most once per cache period; with `data`, the
        body itself, for use inside another endpoint."""

        def compute():
            now = clock()
            with connect(db_url()) as conn:
                body = build(conn, now)
            return Encoded({"generated_at": now, "attribution": attribution, **body})

        try:
            entry = (store or cache).get(key, compute, background=store is slow)
        except queries.NotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return entry.data if data else entry.response()

    # Responses that change only with a schedule: (key) -> (tag, body, gzipped body).
    by_schedule_store: dict[str, tuple] = {}

    def schedule_tag(conn) -> str:
        """Identifies the TTC's and the neighbouring agencies' loaded schedule versions."""
        try:
            ttc = queries.feed_version(conn)
        except queries.NotFound:
            ttc = None
        # Street paths load after the schedule; their arrival changes /api/patterns.
        streets = (
            ttc
            and conn.execute(
                "SELECT count(*) AS n FROM normalized.ttc_surface_pattern_shapes"
                " WHERE feed_version = %s",
                (ttc,),
            ).fetchone()["n"]
        )
        versions = json.dumps([ttc, streets, agencies.versions(conn)], sort_keys=True)
        return hashlib.sha256(versions.encode()).hexdigest()[:16]

    def by_schedule(request: Request, key, build, attribution=ATTRIBUTION):
        """A response that changes only with a new schedule: built, encoded and compressed
        once per schedule version, and sent with an ETag so a browser that has it already
        gets a 304 instead of the whole body again (together about 800 KB compressed)."""
        tag = cache.get("schedule-tag", lambda: with_conn(schedule_tag))
        etag = f'"{key}-{tag}"'
        headers = {"ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
        sent = request.headers.get("if-none-match", "")
        if etag in (t.strip().removeprefix("W/") for t in sent.split(",")):
            return Response(status_code=304, headers=headers)
        stored = by_schedule_store.get(key)
        if stored is None or stored[0] != tag:
            body = cached(f"{key}:{tag}", build, attribution).body
            stored = (tag, body, gzip.compress(body, 9))
            by_schedule_store[key] = stored
        if "gzip" in request.headers.get("accept-encoding", ""):
            return Response(
                stored[2],
                media_type="application/json",
                headers={**headers, "Content-Encoding": "gzip"},
            )
        return Response(stored[1], media_type="application/json", headers=headers)

    def with_conn(read):
        with connect(db_url()) as conn:
            return read(conn)

    # The map response lists every Bike Share dock (~200 KB); compressed it is a fraction.
    # Level 6 rather than 9: half the CPU on the live vehicles (7 ms instead of 15 ms per
    # response) for a body 2% larger.
    app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)

    @app.middleware("http")
    async def protect(request: Request, call_next):
        client = request.client.host if request.client else "unknown"
        if request.url.path.startswith("/api/") and not limiter.allow(client):
            return JSONResponse(
                {"detail": "Too many requests"}, status_code=429, headers={"Retry-After": "60"}
            )
        response = await call_next(request)
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
            "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        # Location is the only device feature the site uses ("near me" and trip guidance).
        response.headers["Permissions-Policy"] = PERMISSIONS_POLICY
        # No other site may open this one in a window it can script, or embed its files.
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        # Sent only over HTTPS, as the standard requires; behind a proxy the scheme comes
        # from its X-Forwarded-Proto. The site's own Caddy sends the same header.
        if request.url.scheme == "https":
            response.headers["Strict-Transport-Security"] = "max-age=31536000"
        # The public API, open data, calendar and badges may be read from other sites
        # (api_catalog); nothing here uses cookies or logins.
        if request.method in ("GET", "HEAD") and api_catalog.open_path(request.url.path):
            response.headers["Access-Control-Allow-Origin"] = "*"
            response.headers["Cross-Origin-Resource-Policy"] = "cross-origin"
        if "cache-control" in response.headers:
            pass  # The endpoint chose its own.
        elif request.url.path.startswith("/api/") and response.status_code in (200, 304):
            response.headers["Cache-Control"] = f"public, max-age={CACHE_SECONDS}"
        elif request.url.path.startswith("/data/") and response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=3600"
        elif request.url.path.startswith("/map-data/") and response.status_code in (200, 206):
            # Rebuilt rarely; the map reads it in ranges, which browsers cache too.
            response.headers["Cache-Control"] = "public, max-age=86400"
        elif request.url.path.startswith(("/static/vendor/", "/static/fonts/")):
            # The map library (1.1 MB) and the font change only with an upgrade.
            response.headers["Cache-Control"] = "public, max-age=86400"
        elif request.url.path.startswith("/static/"):
            # The site's own files are checked on every load (a 304 while unchanged), so a
            # deploy reaches visitors at once rather than after a browser's guessed
            # freshness, which could pair old page scripts with a new API.
            response.headers["Cache-Control"] = "no-cache"
        return response

    # HEAD too, as uptime monitors and link previews use it.
    @app.api_route("/health", methods=["GET", "HEAD"])
    def health():
        try:
            with connect(db_url()) as conn:
                state = queries.feed_state(conn)
                version = queries.feed_version(conn)
        except queries.NotFound:
            return {"status": "no_data", "schedule_version": None, "predictions_as_of": None}
        except Exception:
            return JSONResponse({"status": "unavailable"}, status_code=503)
        now = clock()
        trips = queries.freshness(state, "trips_subway", now, queries.PREDICTIONS_STALE)
        return {
            "status": "degraded" if trips["stale"] else "ok",
            "schedule_version": version[:12],
            "predictions_as_of": trips["as_of"],
        }

    def status_body(conn, now):
        static, state, alerts, statuses = overview(conn, now)
        return {
            "alerts_as_of": queries.freshness(state, "alerts_subway", now, queries.ALERTS_STALE),
            "lines": statuses,
        }

    @app.get("/api/status")
    def status():
        return cached("status", status_body)

    @app.api_route("/badge/line/{line}.svg", methods=["GET", "HEAD"])
    def line_status_badge(line: str):
        """A line's status as a small image for other sites (transit.web.badges)."""
        if len(line) > 4 or not line.isalnum():
            raise HTTPException(status_code=404, detail="Unknown line")
        image = badges.line_badge(cached("status", status_body, data=True)["lines"], line)
        if image is None:
            raise HTTPException(status_code=404, detail="Unknown line")
        return Response(
            image,
            media_type="image/svg+xml",
            headers={"Cache-Control": f"public, max-age={CACHE_SECONDS}"},
        )

    @app.get("/api/alerts")
    def alerts():
        def build(conn, now):
            _, state, current, _ = overview(conn, now)
            return {
                "alerts_as_of": queries.freshness(
                    state, "alerts_subway", now, queries.ALERTS_STALE
                ),
                "active": [
                    a for a in current if a["kind"] == "service" and a["timing"] == "active"
                ],
                "upcoming": [a for a in current if a["timing"] == "upcoming"],
                "accessibility": [
                    a for a in current if a["kind"] == "accessibility" and a["timing"] == "active"
                ],
            }

        return cached("alerts", build)

    @app.get("/api/lines")
    def lines():
        def build(conn, now):
            static, _, alerts, statuses = overview(conn, now)
            by_line = {s["line"]: s for s in statuses}
            disruptions = queries.line_disruptions(static["network"], alerts)
            return {
                "lines": [
                    {
                        **line,
                        "status": by_line[line["id"]],
                        # Station keys in order, and the stretches alerts cover, as indexes
                        # into them: the Status page's line diagram.
                        "stations": static["network"]["keys"].get(line["id"], []),
                        "disruptions": disruptions.get(line["id"], []),
                    }
                    for line in static["lines"]
                ],
                "stations": static["stations"],
            }

        return cached("lines", build)

    @app.get("/api/lines/{route_id}")
    def line(route_id: str):
        if not route_id.isdigit() or len(route_id) > 3:
            raise HTTPException(status_code=404, detail="Unknown line")

        def build(conn, now):
            static, state, alerts, statuses = overview(conn, now)
            meta = next((x for x in static["lines"] if x["id"] == route_id), None)
            if meta is None:
                raise queries.NotFound(f"Unknown line {route_id}")
            stations = queries.line_stations(conn, static["version"], route_id)
            predictions = forecast.adjust(
                arrival_model(conn),
                queries.line_predictions(conn, static["version"], route_id, now),
                now,
                queries.service_date(now),
            )
            trains = queries.train_positions(
                predictions, route_id, stations, static["segments"], now
            )
            headways = queries.scheduled_headways(conn, static["version"], route_id, now)
            gaps = queries.gaps(trains, headways)
            return {
                "line": meta,
                "status": next(s for s in statuses if s["line"] == route_id),
                "predictions_as_of": queries.freshness(
                    state, "trips_subway", now, queries.PREDICTIONS_STALE
                ),
                "stations": [{"key": s["key"], "name": s["name"]} for s in stations],
                "trains": [{k: v for k, v in t.items() if not k.startswith("_")} for t in trains],
                "gaps": gaps,
                "scheduled_headway_seconds": {d: round(h) for d, h in headways.items()},
            }

        return cached(f"line:{route_id}", build)

    @app.get("/api/stations/{key}")
    def station(key: str):
        if len(key) > 60 or not key.replace("-", "").isalnum():
            raise HTTPException(status_code=404, detail="Unknown station")

        def build(conn, now):
            static, state, alerts, statuses = overview(conn, now)
            data = queries.station(conn, static["version"], key, now, arrival_model(conn))
            stops = set(data.pop("stop_ids"))
            day = queries.service_date(now)
            span = slow.get(
                f"span:{static['version']}:{day}",
                lambda: queries.last_trains(conn, static["version"], day),
            )
            try:
                history = slow.get("elevators", lambda: queries.elevator_history(conn, now))
            except psycopg.errors.UndefinedTable:  # Before the first dbt build.
                conn.rollback()
                history = {"days": 30, "stations": []}
            return {
                "elevator_history": next(
                    (
                        {"days": history["days"], **s}
                        for s in history["stations"]
                        if s["station_key"] == key
                    ),
                    None,
                ),
                "station": data,
                # First and last train each way today, by the timetable.
                "service_span": span.get(key, []),
                "predictions_as_of": queries.freshness(
                    state, "trips_subway", now, queries.PREDICTIONS_STALE
                ),
                "line_status": [s for s in statuses if s["line"] in data["lines"]],
                "alerts": [a for a in alerts if stops & set(a["stop_ids"])],
                "bike_share": queries.nearest_bikes(conn, data["lat"], data["lon"], now),
            }

        return cached(f"station:{key}", build)

    @app.get("/api/map")
    def network_map():
        def build(conn, now):
            static, _, alerts, statuses = overview(conn, now)
            by_line = {s["line"]: s for s in statuses}
            network = static["network"]
            outages = access.station_outages(
                network["stations"], [a for a in alerts if a["kind"] == "accessibility"]
            )
            entrances, bike_parking = osm.by_station(network["stations"], static["version"])
            stations = []
            for s in network["stations"]:
                station = {k: v for k, v in s.items() if k != "stop_ids"}
                station["outages"] = outages.get(s["key"], [])
                station["disrupted"] = queries.station_disrupted_lines(
                    s["lines"], s.get("stop_ids", []), alerts
                )
                station["entrances"] = entrances.get(s["key"], [])
                station["bike_parking"] = bike_parking.get(s["key"])
                stations.append(station)
            disruptions = queries.line_disruptions(network, alerts)
            return {
                "lines": [
                    {
                        **line,
                        "status": by_line[line["id"]],
                        "path": network["paths"][line["id"]],
                        # Metres along `path` of each station, in the line's order.
                        "station_measures": network["measures"][line["id"]],
                        "stations": network["keys"][line["id"]],
                        "disruptions": (
                            []
                            if by_line[line["id"]]["status"] == "unknown"
                            else disruptions.get(line["id"], [])
                        ),
                    }
                    for line in static["lines"]
                ],
                "stations": stations,
                "bike_share": queries.bike_docks(conn, now),
            }

        return cached("map", build)

    def arrival_model(conn):
        """The live subway arrival correction (transit.forecast), read once an hour."""
        try:
            return slow.get("forecast", lambda: forecast.load_live(conn))
        except psycopg.errors.UndefinedTable:  # Before migration 0042.
            conn.rollback()
            return None

    def surface_model(conn):
        """The live bus and streetcar arrival correction, read once an hour."""
        try:
            return slow.get("forecast-surface", lambda: forecast_surface.load_live(conn))
        except psycopg.errors.UndefinedTable:  # Before migration 0043.
            conn.rollback()
            return None

    traffic_ratios = TTLCache(60)

    def motion_tuning(conn, now):
        """The live motion tuning's weights and each segment's live speed against its
        usual speed, for blending into the pace vehicles move at (transit.forecast_motion).
        Nothing before a tuning is live."""
        try:
            weights = slow.get("forecast-motion", lambda: forecast_motion.load_live(conn))
            if not weights or not any(weights.values()):
                return None, None
            segments = traffic_ratios.get(
                "ratios", lambda: traffic.live(conn, queries.feed_version(conn), now)
            )
        except (psycopg.Error, queries.NotFound):
            conn.rollback()
            return None, None
        ratios = {
            tuple(s["id"].split("-", 1)): s["ratio"] for s in segments if s["ratio"] is not None
        }
        return ratios, weights

    @app.get("/api/forecast")
    def forecast_record():
        """Torontrack's arrival corrections, subway and surface: the live model, the models
        tried, and each day's accuracy against TTC's countdown."""
        return cached(
            "forecast",
            lambda conn, now: {
                "subway": forecast.summary(conn),
                "surface": forecast.summary(conn, forecast_surface.KIND, forecast_surface.METHOD),
                "motion": forecast.summary(conn, forecast_motion.KIND, forecast_motion.METHOD),
            },
            store=steady,
        )

    @app.get("/api/trains")
    def trains():
        """Estimated positions of every train, for the map: a position is a fractional
        index into the line's station list, as on the line diagrams."""

        def build(conn, now):
            static, state = schedule(conn), queries.feed_state(conn)
            model, day = arrival_model(conn), queries.service_date(now)
            lines = []
            for meta in static["lines"]:
                stations = queries.line_stations(conn, static["version"], meta["id"])
                predictions = forecast.adjust(
                    model,
                    queries.line_predictions(conn, static["version"], meta["id"], now),
                    now,
                    day,
                )
                positions = queries.train_positions(
                    predictions, meta["id"], stations, static["segments"], now
                )
                lines.append(
                    {
                        "id": meta["id"],
                        "stations": [s["key"] for s in stations],
                        "directions": meta["directions"],
                        "trains": [
                            {k: v for k, v in t.items() if not k.startswith("_")} for t in positions
                        ],
                    }
                )
            return {
                "predictions_as_of": queries.freshness(
                    state, "trips_subway", now, queries.PREDICTIONS_STALE
                ),
                "lines": lines,
            }

        return cached("trains", build, store=live)

    @app.get("/api/unusual")
    def unusual():
        """Service running outside its learned normal right now (transit.normal_service):
        subway gaps longer than nearly all measured at this hour, and bus and streetcar
        routes whose streets run well under their usual speed."""

        def build(conn, now):
            static, state = schedule(conn), queries.feed_state(conn)
            try:
                normal = slow.get("normal-headways", lambda: normal_service.load(conn))
            except psycopg.errors.UndefinedTable:  # Before migration 0045.
                conn.rollback()
                normal = {}
            fresh = queries.freshness(state, "trips_subway", now, queries.PREDICTIONS_STALE)
            gaps = []
            if normal and not fresh["stale"]:
                model, day = arrival_model(conn), queries.service_date(now)
                for meta in static["lines"]:
                    if meta["timetable"]:
                        continue
                    stations = queries.line_stations(conn, static["version"], meta["id"])
                    predictions = forecast.adjust(
                        model,
                        queries.line_predictions(conn, static["version"], meta["id"], now),
                        now,
                        day,
                    )
                    trains = queries.train_positions(
                        predictions, meta["id"], stations, static["segments"], now
                    )
                    headways = queries.scheduled_headways(conn, static["version"], meta["id"], now)
                    for u in normal_service.unusual_gaps(
                        meta["id"],
                        meta["directions"],
                        queries.gaps(trains, headways),
                        normal,
                        day,
                        now,
                    ):
                        behind = stations[round(u.pop("from_position"))]
                        ahead = stations[round(u.pop("to_position"))]
                        u["behind"], u["ahead"] = behind["name"], ahead["name"]
                        u["station_keys"] = [behind["key"], ahead["key"]]
                        gaps.append(u)
            try:
                segments = traffic_ratios.get(
                    "ratios", lambda: traffic.live(conn, queries.feed_version(conn), now)
                )
                routes = normal_service.slow_routes(segments)
            except (psycopg.Error, queries.NotFound):
                conn.rollback()
                routes = []
            return {"subway": gaps, "routes": routes[: normal_service.ROUTES_SHOWN]}

        return cached("unusual", build)

    def surface_network(conn):
        version = queries.feed_version(conn)
        with static_lock:
            if surface_cache.get("version") != version:
                network = surface.network(conn, version)
                if not network["stops"]:
                    return network
                surface_cache.clear()
                surface_cache.update(version=version, network=network)
            return surface_cache["network"]

    def ttc_part(read, empty):
        """The TTC's share of a combined bus endpoint, or `empty` before its schedule is
        loaded, so neighbouring agencies still show."""
        try:
            return read()
        except queries.NotFound:
            return empty

    @app.get("/api/surface")
    def surface_stops(request: Request):
        """Every bus and streetcar route and stop, the TTC's and neighbouring agencies';
        changes only with a new schedule."""

        def build(conn, now):
            ttc = ttc_part(lambda: surface_network(conn), {"routes": [], "stops": []})
            others = agencies.network(conn)
            return {
                **ttc,
                "routes": ttc["routes"] + others["routes"],
                "stops": ttc["stops"] + others["stops"],
            }

        return by_schedule(request, "surface", build, SURFACE_ATTRIBUTION)

    def matched(conn, now):
        """Vehicles matched to their route patterns, the TTC's then other agencies',
        shared by the vehicle and stop endpoints for one cache period."""

        def build():
            ttc = ttc_part(
                lambda: surface.matched_vehicles(conn, queries.feed_version(conn), now), []
            )
            return ttc + agencies.matched_vehicles(conn, now)

        return live.get("matched", build)

    @app.get("/api/vehicles")
    def vehicles():
        def build(conn, now):
            try:
                version = queries.feed_version(conn)
                pace = slow.get(f"pace:{version}", lambda: surface.typical_pace(conn, version))
            except (psycopg.Error, queries.NotFound):
                conn.rollback()
                pace = {}  # Without a usual pace, vehicles move at the timetable's.
            try:
                day, hour = surface.service_hour(now)
                headways = slow.get(
                    f"headways:{day.isoweekday()}:{hour}",
                    lambda: surface.scheduled_headways(conn, now),
                )
            except psycopg.Error:  # Before the first dbt build.
                conn.rollback()
                headways = {}
            found = matched(conn, now)
            ratios, weights = motion_tuning(conn, now)
            return {
                **surface.vehicles(found, now, pace, ratios, weights),
                "bunched": surface.bunched(found, now, headways),
            }

        return cached("vehicles", build, attribution=SURFACE_ATTRIBUTION, store=live)

    @app.get("/api/patterns")
    def surface_patterns(request: Request):
        """Every bus and streetcar pattern's stops with timetable times, for moving vehicles
        between reports; changes only with a new schedule."""

        def build(conn, now):
            ttc = ttc_part(lambda: surface.patterns(conn, queries.feed_version(conn)), {})
            return {
                "patterns": {**ttc.get("patterns", {}), **agencies.patterns(conn)},
                "streets": ttc.get("streets", {}),
            }

        return by_schedule(request, "patterns", build)

    @app.get("/api/stops/{stop_id}")
    def bus_stop(stop_id: str):
        other = AGENCY_ID.fullmatch(stop_id) is not None
        if not other and (not stop_id.isalnum() or len(stop_id) > 12):
            raise HTTPException(status_code=404, detail="Unknown stop")

        def build(conn, now):
            if other:
                data = agencies.stop(conn, stop_id, matched(conn, now), now)
            else:
                version = queries.feed_version(conn)
                data = surface.stop(
                    conn, version, stop_id, matched(conn, now), now, surface_model(conn)
                )
            if data is None:
                raise queries.NotFound(f"Unknown stop {stop_id}")
            return data

        return cached(f"stop:{stop_id}", build, attribution=SURFACE_ATTRIBUTION)

    @app.get("/api/routes/{route_id}")
    def surface_route(route_id: str):
        other = AGENCY_ID.fullmatch(route_id) is not None
        if not other and (not route_id.isalnum() or len(route_id) > 6):
            raise HTTPException(status_code=404, detail="Unknown route")

        def build(conn, now):
            if other:
                data = agencies.route(conn, route_id)
            else:
                data = surface.route(conn, queries.feed_version(conn), route_id)
            if data is None:
                raise queries.NotFound(f"Unknown route {route_id}")
            return data

        return cached(f"route:{route_id}", build, attribution=SURFACE_ATTRIBUTION)

    @app.get("/api/docks/{station_id}/trips")
    def dock_trips(station_id: str):
        """A dock's trips over the last 12 months of published ridership."""
        if not station_id.isalnum() or len(station_id) > 12:
            raise HTTPException(status_code=404, detail="Unknown dock")

        def build(conn, now):
            data = bikes.dock(conn, station_id)
            if data is None:
                raise queries.NotFound(f"No trips for dock {station_id}")
            return data

        return cached(f"dock-trips:{station_id}", build, BIKES_ATTRIBUTION)

    @app.get("/api/docks/{station_id}/typical")
    def dock_typical(station_id: str):
        """The dock's usual bikes this hour and the next few (transit.bike_forecast)."""
        if not station_id.isalnum() or len(station_id) > 12:
            raise HTTPException(status_code=404, detail="Unknown dock")

        def build(conn, now):
            data = bike_forecast.typical(conn, station_id, now)
            if data is None:
                raise queries.NotFound(f"No typical availability for dock {station_id}")
            return data

        return cached(f"dock-typical:{station_id}", build, BIKES_ATTRIBUTION)

    @app.get("/api/events")
    def city_events():
        """City of Toronto festivals and events from today through the next 7 days."""
        return cached(
            "events",
            lambda conn, now: {"events": events.upcoming(conn, now)},
            EVENTS_ATTRIBUTION,
        )

    @app.get("/api/food/places")
    def food_places():
        """The food map: places to eat from OpenStreetMap, each with its matched inspection
        result and the year it was first licensed there (transit.food_licences), and the
        inspected premises matched to none (transit.food_inspections)."""

        def build(conn, now):
            osm = places.eating_places(Path(map_dir) / places.FILE_NAME) if map_dir else []
            today = now.astimezone(regional.TORONTO).date()
            found = food_inspections.eating_places(conn, osm, today)
            since = food_licences.since_listed(conn)
            for place in found["places"]:
                place.append(since[place[4]].year if place[4] in since else None)
            notable = food_notable.match(found["places"], food_notable.listed(conn))
            shown = []
            for index, place in enumerate(found["places"]):
                n = notable.get(index)
                place.append(len(shown) if n else None)
                if n:
                    shown.append({key: n[key] for key in ("name", "opened", "wikipedia", "awards")})
            found["notable"] = shown
            return {
                "kinds": ["restaurant", "cafe", "fast food", "bar", "bakery"],
                "statuses": list(food_inspections.STATUS_CODES),
                **found,
            }

        return cached(
            "food-places",
            build,
            FOOD_ATTRIBUTION + " Places: © OpenStreetMap contributors. Notable places: Wikidata.",
            store=slow,
        )

    @app.get("/api/food/search")
    def food_search(
        q: str = Query(min_length=2, max_length=60),
        near: str | None = Query(None, max_length=40),
    ):
        """Food premises whose name matches `q`, nearest to `near` (lat,lon) first."""
        point = None
        if near:
            try:
                lat, lon = (float(part) for part in near.split(","))
                point = (lat, lon)
            except ValueError:
                raise HTTPException(status_code=422, detail="near must be lat,lon") from None
        found = with_conn(lambda conn: food_inspections.search(conn, q, point))
        return JSONResponse(jsonable_encoder({"premises": found, "attribution": FOOD_ATTRIBUTION}))

    @app.get("/api/waste")
    def waste_collection(at: str = Query(max_length=40)):
        """The curbside collection calendar at `at` (lat,lon) and its next collections."""
        try:
            lat, lon = (float(part) for part in at.split(","))
        except ValueError:
            raise HTTPException(status_code=422, detail="at must be lat,lon") from None
        today = clock().astimezone(regional.TORONTO).date()
        found = with_conn(lambda conn: waste.collection(conn, lat, lon, today))
        return JSONResponse(
            jsonable_encoder(
                {
                    "collection": found,
                    "attribution": "Curbside collection areas and pickup schedule: City of "
                    "Toronto Open Data, Open Government Licence – Toronto.",
                }
            )
        )

    @app.get("/api/traffic")
    def street_traffic():
        """Bus and streetcar speeds on each stop-to-stop segment in the last half hour,
        against the usual for the day type and hour (transit.traffic)."""

        return cached("traffic", traffic_build, attribution=SURFACE_ATTRIBUTION)

    def traffic_build(conn, now):
        segments = traffic.live(conn, queries.feed_version(conn), now)
        return {"summary": traffic.summary(segments), "segments": segments}

    @app.get("/api/stops/{stop_id}/traffic")
    def stop_traffic(stop_id: str):
        if not stop_id.isalnum() or len(stop_id) > 12:
            raise HTTPException(status_code=404, detail="Unknown stop")
        segments = street_traffic_data()

        def build(conn, now):
            version = queries.feed_version(conn)
            return {"routes": traffic.upstream(conn, version, stop_id, segments)}

        return cached(f"stop-traffic:{stop_id}", build, attribution=SURFACE_ATTRIBUTION)

    def street_traffic_data() -> list[dict]:
        return cached("traffic", traffic_build, SURFACE_ATTRIBUTION, data=True)["segments"]

    @app.get("/api/cameras")
    def traffic_cameras():
        """City traffic cameras (transit.cameras): [lon, lat, id, main road, cross road]."""
        return cached(
            "cameras",
            lambda conn, now: {"cameras": cameras.listed(conn)},
            "Traffic cameras: City of Toronto Open Data, Open Government Licence – Toronto.",
            store=slow,
        )

    camera_images = cameras.ImageCache(FeedClient(attempts=1))

    @app.get("/api/cameras/{camera_id}.jpg")
    def camera_image(camera_id: int):
        """A camera's latest image, fetched from the City at most once a minute."""
        row = with_conn(
            lambda conn: conn.execute(
                "SELECT image_url FROM normalized.traffic_cameras WHERE camera_id = %s",
                (camera_id,),
            ).fetchone()
        )
        if row is None:
            raise HTTPException(status_code=404, detail="No such camera")
        try:
            body = camera_images.get(camera_id, row["image_url"])
        except FetchError as exc:
            raise HTTPException(status_code=502, detail="Camera image unavailable") from exc
        return Response(
            body,
            media_type=cameras.image_type(body),
            headers={"Cache-Control": "public, max-age=60"},
        )

    @app.get("/api/collisions")
    def ksi_collisions():
        """Intersections with repeated collisions where someone was killed or seriously
        injured, over ten years (transit.collisions)."""

        def build(conn, now):
            return {"hotspots": collisions.hotspots(conn, now)}

        return cached(
            "collisions",
            build,
            "Collisions: Toronto Police Service, City of Toronto Open Data, Open Government "
            "Licence – Toronto.",
            store=slow,
        )

    @app.get("/api/neighbourhoods/safety")
    def neighbourhood_safety():
        """Reported crime per 100,000 residents by neighbourhood against the city, for the
        latest year (transit.safety)."""

        def build(conn, now):
            data = safety.compared(conn)
            if data is None:
                raise queries.NotFound("No neighbourhood data loaded")
            return data

        return cached(
            "neighbourhood-safety",
            build,
            "Neighbourhood crime rates: Toronto Police Service, City of Toronto Open Data, Open "
            "Government Licence – Toronto.",
            store=slow,
        )

    @app.get("/api/incidents")
    def road_incidents():
        """Active Toronto Fire Services incidents (not medical calls) and Ontario 511 road
        events. Fire incidents are shown on the site only."""

        def build(conn, now):
            return {"fire": fire.listed(conn), "road": ontario511.listed(conn)}

        return cached(
            "incidents",
            build,
            "Active incidents: Toronto Fire Services. Road events: Ontario 511, Ministry of "
            "Transportation of Ontario. Intersections: City of Toronto, Open Government "
            "Licence – Toronto.",
        )

    @app.get("/api/weather/today")
    def weather_today():
        """A short brief for the Status page: how to dress, rain or snow, wind, warnings."""

        def build(conn, now):
            row = conn.execute(
                "SELECT summary FROM normalized.weather_citypage WHERE city = %s",
                (weather_now.CITY,),
            ).fetchone()
            try:
                found = findings.weather_traffic(conn)
            except Exception:  # The brief must not fail with the finding.
                conn.rollback()
                found = None
            numbers = (found or {}).get("numbers", {})
            slower = {k.removesuffix("_longer_pct"): v for k, v in numbers.items()}
            return {"today": weather_brief.brief(row["summary"] if row else None, now, slower)}

        return cached(
            "weather-today",
            build,
            "Weather: Environment and Climate Change Canada, Open Government Licence – Canada.",
        )

    @app.get("/api/weather")
    def weather_map():
        """The weather map: ECCC's city page for Toronto and the radar frames available."""

        def build(conn, now):
            return {"weather": weather_now.current(conn)}

        return cached(
            "weather-now",
            build,
            "Weather and radar: Environment and Climate Change Canada, Open Government "
            "Licence – Canada.",
        )

    @app.get("/api/radar/{kind}/{epoch}.png")
    def radar_frame(kind: str, epoch: int):
        """One stored radar image; a frame never changes, so it may be cached for good."""
        if kind not in weather_now.LAYERS or not 1_500_000_000 < epoch < 4_000_000_000:
            raise HTTPException(status_code=404, detail="No such radar frame")
        at = datetime.fromtimestamp(epoch, UTC)
        png = with_conn(lambda conn: weather_now.frame(conn, kind, at))
        if png is None:
            raise HTTPException(status_code=404, detail="No such radar frame")
        return Response(png, media_type="image/png",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})  # fmt: skip

    @app.get("/api/air")
    def air():
        """The Air Quality Health Index at Toronto stations and Downtown's forecast."""

        def build(conn, now):
            return {"air": air_quality.current(conn, now)}

        return cached(
            "air",
            build,
            "Air Quality Health Index: Environment and Climate Change Canada, Open Government "
            "Licence – Canada.",
        )

    @app.get("/api/beaches")
    def beach_status():
        """Each beach's latest water quality results (transit.beaches)."""

        def build(conn, now):
            return beaches.status(conn, now.astimezone(regional.TORONTO).date())

        return cached(
            "beaches",
            build,
            "Beach water quality: Toronto Public Health, City of Toronto Open Data, Open "
            "Government Licence – Toronto.",
            store=slow,
        )

    @app.get("/api/patios")
    def patio_list():
        """CaféTO patios (transit.patios): [lon, lat, operator, address, kind]."""

        def build(conn, now):
            return {"patios": patios.listed(conn)}

        return cached(
            "patios",
            build,
            "CaféTO: City of Toronto Open Data, Open Government Licence – Toronto.",
            store=slow,
        )

    @app.get("/api/recreation")
    def recreation_today():
        """Drop-in skating and swimming today, by location (transit.recreation)."""

        def build(conn, now):
            today = now.astimezone(regional.TORONTO).date()
            return {"day": today, "places": recreation.day_sessions(conn, today)}

        return cached(
            "recreation",
            build,
            "City of Toronto Open Data (drop-in programs, parks and recreation facilities), "
            "Open Government Licence – Toronto.",
        )

    @app.get("/api/street")
    def street(at: str = Query(max_length=40)):
        """My street: at `at` (lat,lon), the next curbside collections, road work within
        500 m, and the ward's most common 311 requests in the last 30 days."""
        try:
            lat, lon = (float(part) for part in at.split(","))
        except ValueError:
            raise HTTPException(status_code=422, detail="at must be lat,lon") from None
        now = clock()
        today = now.astimezone(regional.TORONTO).date()

        def build(conn):
            ward = neighbourhood.ward_at(conn, lat, lon)
            return {
                "ward": ward,
                "requests": neighbourhood.ward_requests(conn, ward["number"]) if ward else None,
                "snow": slow.get(
                    f"snow:{ward['number']}", lambda: neighbourhood.ward_snow(conn, ward["number"])
                )
                if ward
                else None,
                "collection": waste.collection(conn, lat, lon, today),
                "road_work": neighbourhood.nearby_restrictions(roads.active(conn, now), lat, lon),
            }

        found = with_conn(build)
        found["attribution"] = (
            "City of Toronto Open Data (wards, 311 service requests, curbside collection, "
            "road restrictions), Open Government Licence – Toronto."
        )
        return JSONResponse(jsonable_encoder(found))

    @app.get("/api/food/{premises_id}")
    def food_premises(premises_id: str):
        """One food premises with its recent inspections, newest first, and the date it
        was first licensed at its address (transit.food_licences)."""

        def build(conn):
            found = food_inspections.premises(conn, premises_id)
            if found is not None:
                found["licensed_since"] = food_licences.since(conn, [found]).get(premises_id)
            return found

        found = None
        if len(premises_id) <= 20:
            found = with_conn(build)
        if found is None:
            raise HTTPException(status_code=404, detail="No such food premises")
        return JSONResponse(jsonable_encoder({**found, "attribution": FOOD_ATTRIBUTION}))

    @app.get("/api/agenda")
    def event_agenda():
        """The Events page: city events and Ticketmaster events for the next 14 days."""

        def build(conn, now):
            days = agenda.window(now)
            stations = [{**s, "kind": "subway"} for s in schedule(conn)["network"]["stations"]]
            idx = regional_index(conn, now)
            if idx:
                stations += [
                    {**s, "kind": "regional", "key": None}
                    for s in regional.network(idx)["stations"]
                ]
            return agenda.build(
                agenda.city_rows(conn, days[0], days[-1]),
                agenda.ticketed_rows(conn, days[0], days[-1]),
                stations,
                days,
                # Ward outlines change only when the City redraws its wards.
                slow.get("ward-index", lambda: agenda.ward_index(conn)),
            )

        return cached("agenda", build, AGENDA_ATTRIBUTION)

    def last_trains_for(day: date, data: bool = False):
        """queries.last_trains for a service day, cached with the slow responses."""
        return cached(
            f"last-trains:{day}",
            lambda conn, now: {
                "day": str(day),
                "stations": queries.last_trains(conn, queries.feed_version(conn), day),
            },
            store=slow,
            data=data,
        )

    replays = BoundedTTLCache(600, 64)

    @app.get("/api/replay")
    def day_replay(
        line: str = Query(pattern=r"^\d{1,2}$"),
        day: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
        direction: int = Query(0, ge=0, le=1),
        start: int = Query(16, ge=replay.FIRST_HOUR, le=replay.LAST_HOUR),
    ):
        """Every train's measured arrivals on a line, direction and three hours of a day
        (transit.web.replay), for the Day replay page. Without a day, yesterday's."""
        today = queries.service_date(clock())
        first = today - timedelta(days=replay.KEEP_DAYS - 1)
        try:
            wanted = date.fromisoformat(day) if day else today - timedelta(days=1)
        except ValueError:
            raise HTTPException(status_code=422, detail="day must be a date") from None
        if not first <= wanted <= today:
            raise HTTPException(status_code=422, detail="day must be in the last 90 days")
        return cached(
            f"replay:{line}:{wanted}:{direction}:{start}",
            lambda conn, now: {
                "first_day": first.isoformat(),
                "last_day": today.isoformat(),
                **replay.replay(conn, queries.feed_version(conn), line, wanted, direction, start),
            },
            store=replays,
        )

    @app.get("/api/subway/recent")
    def subway_recent():
        """The past hour's measured arrivals on Lines 1 and 2 (transit.web.replay.recent). The
        browser works the simulator's forecast out from them."""
        return cached(
            "subway:recent",
            lambda conn, now: replay.recent(
                conn, queries.feed_version(conn), queries.service_date(now), now
            ),
        )

    @app.get("/api/catalog")
    def endpoint_catalog():
        """The public API, as on the Developers page (api_catalog)."""
        now = clock()
        return {
            "generated_at": now,
            "rate_limit_per_minute": settings.web_rate_limit_per_minute,
            "cache_seconds": CACHE_SECONDS,
            **api_catalog.catalog(now.astimezone(regional.TORONTO).date()),
        }

    @app.get("/api/last-trains")
    def last_trains(day: str = Query(pattern=r"^\d{4}-\d{2}-\d{2}$")):
        """The last train each way from each station on a day of the Events page, by the
        timetable (queries.last_trains); it changes only with the schedule."""
        try:
            wanted = date.fromisoformat(day)
        except ValueError:
            raise HTTPException(status_code=422, detail="day must be a date") from None
        # Until 4 a.m. the service day under way is still yesterday's date.
        now = clock()
        if wanted not in agenda.window(now) and wanted != queries.service_date(now):
            raise HTTPException(status_code=422, detail="day must be in the next 14 days")
        return last_trains_for(wanted)

    @app.get("/api/roads")
    def road_restrictions():
        """Construction zones and road closures whose dates cover now."""

        def build(conn, now):
            return {"restrictions": roads.active(conn, now)}

        return cached("roads", build, ROADS_ATTRIBUTION)

    def regional_index(conn, now):
        version = regional.current_version(conn, now.astimezone(regional.TORONTO).date())
        return regional.index(conn, version) if version else None

    @app.get("/api/regional")
    def regional_network():
        """Regional train lines and stations; changes only with a new schedule."""

        def build(conn, now):
            idx = regional_index(conn, now)
            return regional.network(idx) if idx else {"lines": [], "stations": []}

        return cached("regional", build, REGIONAL_ATTRIBUTION)

    @app.get("/api/regional/trains")
    def regional_trains():
        def build(conn, now):
            idx = regional_index(conn, now)
            if not idx:
                return {"source": "timetable", "trains": [], "alerts": []}
            return regional.trains(idx, now, regional.live(conn, now))

        return cached("regional-trains", build, REGIONAL_ATTRIBUTION, store=live)

    @app.get("/api/regional/stations/{station_id}")
    def regional_station(station_id: str):
        if not station_id.isalnum() or len(station_id) > 6:
            raise HTTPException(status_code=404, detail="Unknown station")

        def build(conn, now):
            idx = regional_index(conn, now)
            data = regional.station(idx, station_id, now, regional.live(conn, now)) if idx else None
            if data is None:
                raise queries.NotFound(f"Unknown station {station_id}")
            return data

        return cached(f"regional-station:{station_id}", build, REGIONAL_ATTRIBUTION)

    def planner_up() -> bool:
        def probe():
            try:
                return planner_client.get(f"{planner_url.rstrip('/')}/otp/", timeout=2).is_success
            except httpx.HTTPError:
                return False

        return bool(planner_url) and planner_state.get("up", probe)

    def lat_lon(text: str, name: str) -> tuple[float, float]:
        try:
            lat, lon = (float(part) for part in text.split(","))
        except ValueError:
            raise HTTPException(status_code=422, detail=f"{name} must be lat,lon") from None
        if not planner.inside(lat, lon):
            raise HTTPException(status_code=422, detail=f"{name} is outside the planner's area")
        return lat, lon

    @app.get("/api/plan/status")
    def plan_status():
        west, south, east, north = planner.EXTENT
        return {"available": planner_up(), "extent": [west, south, east, north]}

    def plan_context(conn, now):
        """What trip plans are annotated with: each subway platform's station, the stations'
        entrances, and the elevator and escalator alerts at each station."""
        static = schedule(conn)
        stations = static["network"]["stations"]
        alerts = [a for a in queries.current_alerts(conn, now) if a["kind"] == "accessibility"]
        entrances, _ = osm.by_station(stations, static["version"])
        return {
            "station_of_stop": {
                stop: {"key": s["key"], "name": s["name"]}
                for s in stations
                for stop in s.get("stop_ids", [])
            },
            "entrances": entrances,
            "outages": access.station_outages(stations, alerts),
        }

    @app.get("/api/plan")
    def trip_plan(
        request: Request,
        origin: str = Query(alias="from", max_length=40),
        to: str = Query(max_length=40),
        at: datetime | None = None,
        arrive: bool = False,
        step_free: bool = False,
        modes: str | None = Query(None, max_length=80),
    ):
        """Transit and walking itineraries between two points, from published timetables,
        with station entrances, exits and elevator outages for each subway ride."""
        client = request.client.host if request.client else "unknown"
        if not plan_limiter.allow(client):
            return JSONResponse(
                {"detail": "Too many trip plans"}, status_code=429, headers={"Retry-After": "60"}
            )
        start, end = lat_lon(origin, "from"), lat_lon(to, "to")
        chosen = planner.DEFAULT_MODES
        if modes is not None:
            chosen = frozenset(m for m in modes.split(",") if m)
            if not chosen <= set(planner.MODES):
                raise HTTPException(
                    status_code=422, detail=f"modes must be from {', '.join(planner.MODES)}"
                )
        now = clock()
        when = at or now
        if when.tzinfo is None:
            when = when.replace(tzinfo=regional.TORONTO)
        if not now - timedelta(days=1) <= when <= now + timedelta(days=60):
            raise HTTPException(status_code=422, detail="at must be within the next 60 days")
        if not planner_url:
            raise HTTPException(status_code=503, detail="Trip planner is not running")
        try:
            body = planner.plan(
                planner_client, planner_url, start, end, when, arrive, step_free, chosen
            )
        except planner.PlannerError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        try:
            context = cached("plan-context", plan_context, data=True)
        except (psycopg.Error, RuntimeError, HTTPException):
            # Without the database, plans still work; they just lack entrances and outages.
            logger.warning("Trip plan annotations unavailable", exc_info=True)
        else:
            access.annotate(
                body["itineraries"],
                context["station_of_stop"],
                context["entrances"],
                context["outages"],
                step_free,
            )
            try:
                planner.mark_last_trains(
                    body["itineraries"],
                    context["station_of_stop"],
                    lambda day: last_trains_for(day, data=True)["stations"],
                )
            except (psycopg.Error, RuntimeError, HTTPException):
                logger.warning("Last train marks unavailable", exc_info=True)
        try:
            buffers = cached(
                "on-time",
                lambda conn, _now: {"buffers": ontime.load(conn)},
                store=slow,
                data=True,
            )
        except (psycopg.Error, RuntimeError, HTTPException):
            # Without measurements, plans simply carry no on-time estimate.
            logger.warning("On-time estimates unavailable", exc_info=True)
        else:
            ontime.annotate(body["itineraries"], buffers["buffers"])
        return {"generated_at": now, "attribution": PLANNER_ATTRIBUTION, **body}

    @app.get("/api/places")
    def place_search(
        q: str = Query(min_length=2, max_length=80),
        near: str | None = Query(None, max_length=40),
    ):
        """Addresses, named places and intersections matching `q`, nearest to `near`
        (lat,lon) first among equals; from `transit osm-layers` (docs/planner.md)."""
        path = Path(map_dir) / places.FILE_NAME if map_dir else None
        if path is None or not path.is_file():
            return {"available": False, "places": []}
        point = None
        if near:
            try:
                lat, lon = (float(part) for part in near.split(","))
                point = (lon, lat)
            except ValueError:
                raise HTTPException(status_code=422, detail="near must be lat,lon") from None
        return {
            "available": True,
            "places": places.search(path, q, near=point),
            "attribution": "© OpenStreetMap contributors",
        }

    @app.get("/api/pipeline")
    def pipeline_health():
        return cached("pipeline", lambda conn, now: pipeline.pipeline_status(conn, now))

    @app.get("/api/uptime")
    def site_uptime():
        """The site's own availability by day (transit.uptime)."""
        return cached("uptime", lambda conn, now: {"uptime": uptime.daily(conn, now)})

    def push_call(statement: str, values: tuple):
        # The site's login is read-only by default and may write only through the
        # functions of the push schema.
        with connect(db_url()) as conn, conn.transaction():
            conn.execute("SET TRANSACTION READ WRITE")
            return conn.execute(statement, values).fetchone()["result"]

    def commute_text(endpoint: str) -> str | None:
        minute = push_call("SELECT push.commute(%s) AS result", (endpoint,))
        return None if minute is None else f"{minute // 60:02d}:{minute % 60:02d}"

    # Pages the site has; anything else is not counted.
    counted_pages = {
        "status", "map", "line", "station", "stop", "reliability", "findings", "events",
        "pipeline", "data", "wrapped", "explore", "developers", "replay", "forecast",
        "simulator",
    }  # fmt: skip

    @app.post("/api/view", status_code=204)
    def page_view(body: PageView):
        """One view of a page, added to that page's count for the day (ops.page_views).
        Nothing about the visitor is kept."""
        if body.page in counted_pages:
            try:
                push_call("SELECT ops.count_page_view(%s) AS result", (body.page,))
            except psycopg.Error:
                pass  # Counting must never break a page.
        return Response(status_code=204)

    @app.post("/api/push")
    def push_subscription(request: Request, body: PushSubscription):
        """Browser notifications (transit.push). With `lines`, set the lines this
        subscription hears about (none ends it); without, report the ones it has. POST
        throughout, so that a subscription's address never appears in a URL."""
        client = request.client.host if request.client else "unknown"
        if not plan_limiter.allow(client):
            return JSONResponse(
                {"detail": "Too many requests"}, status_code=429, headers={"Retry-After": "60"}
            )
        if not push.allowed_endpoint(body.endpoint):
            raise HTTPException(status_code=422, detail="Not a push service address")
        try:
            key = push_call("SELECT push.public_key() AS result", ())
            if key is None:
                return {"available": False, "key": None, "lines": []}
            if body.commute is not None:
                minute = None
                if body.commute:
                    hours, minutes = body.commute.split(":")
                    minute = int(hours) * 60 + int(minutes)
                push_call(
                    "SELECT push.set_commute(%s, %s::smallint) AS result", (body.endpoint, minute)
                )
            if body.lines is None:
                kept = push_call("SELECT push.lines(%s) AS result", (body.endpoint,))
                return {
                    "available": True,
                    "key": key,
                    "lines": kept,
                    "commute": commute_text(body.endpoint),
                }
            # Line numbers by form; one that does not exist simply never has news.
            lines = sorted({line for line in body.lines if line.isdigit() and len(line) <= 3})
            if lines and (
                body.keys is None or not push.valid_keys(body.keys.p256dh, body.keys.auth)
            ):
                raise HTTPException(status_code=422, detail="Invalid subscription keys")
            keys = body.keys or PushKeys(p256dh="", auth="")
            kept = push_call(
                "SELECT push.subscribe(%s, %s, %s, %s) AS result",
                (body.endpoint, keys.p256dh, keys.auth, lines),
            )
            return {"available": True, "key": key, "lines": kept}
        except psycopg.errors.ConfigurationLimitExceeded:
            raise HTTPException(status_code=503, detail="Notifications are full") from None
        except (psycopg.errors.UndefinedFunction, psycopg.errors.InvalidSchemaName):
            return {"available": False, "key": None, "lines": []}

    @app.get("/api/push")
    def push_key():
        """Whether notifications are offered, and the key to subscribe with."""
        try:
            key = with_conn(
                lambda conn: conn.execute("SELECT push.public_key() AS result").fetchone()["result"]
            )
        except psycopg.Error:
            key = None
        return {"available": key is not None, "key": key}

    @app.get("/api/findings")
    def findings_page():
        """Findings: sources compared side by side (transit.findings)."""

        def build(conn, now):
            return {
                "findings": findings.all_findings(conn, now.astimezone(regional.TORONTO).date())
            }

        return cached(
            "findings",
            build,
            "TTC, Bike Share Toronto, City of Toronto Open Data (Open Government Licence – "
            "Toronto) and Environment and Climate Change Canada.",
            store=slow,
        )

    @app.get("/api/wrapped")
    def year_wrapped(year: int | None = None):
        """The year's highlights (transit.web.wrapped), rebuilt hourly in the background.
        Until mid-January, the year just ended."""
        local = clock().astimezone(regional.TORONTO)
        latest = local.year - 1 if (local.month, local.day) < (1, 15) else local.year
        chosen = year or latest
        if not 2025 <= chosen <= local.year:
            raise HTTPException(status_code=404, detail="No year in data")
        return cached(
            f"wrapped:{chosen}",
            lambda conn, now: wrapped.year_wrapped(conn, chosen, now),
            "TTC, Bike Share Toronto, City of Toronto Open Data (Open Government Licence – "
            "Toronto) and Environment and Climate Change Canada.",
            store=slow,
        )

    @app.get("/api/data")
    def data_tracker():
        """How much the site holds, by source, and how fast it grows (#/data). Totals are
        live; the daily growth is rebuilt hourly in the background."""

        def build(conn, now):
            growth = slow.get(
                "data-growth",
                lambda: with_conn(lambda c: pipeline.data_growth(c, clock())),
                background=True,
            )
            tracker = pipeline.data_tracker(pipeline.data_totals(conn), growth, now)
            try:
                with conn.transaction():
                    tracker["page_views"] = pipeline.page_views(conn, now)
            except psycopg.Error:  # Before the migration that adds the counts.
                tracker["page_views"] = None
            return tracker

        return cached("data", build)

    @app.get("/api/highlights")
    def highlights():
        """A few measured figures for the Status page: gaps between trains measured, the
        live arrival model against TTC's countdown, and the site's availability."""

        def build(conn, now):
            def part(read):
                try:
                    with conn.transaction():
                        return read()
                except psycopg.errors.UndefinedTable:  # Before that part's first build.
                    return None

            return {
                "headways": part(lambda: queries.headway_coverage(conn)),
                "forecast": part(lambda: forecast.live_accuracy(conn)),
                "uptime": part(lambda: uptime.daily(conn, now)),
            }

        return cached("highlights", build, store=slow)

    @app.get("/api/stats")
    def project_stats():
        return cached("stats", pipeline.project_stats, store=slow)

    @app.get("/api/reliability")
    def reliability():
        def build(conn, now):
            try:
                history = slow.get("elevators", lambda: queries.elevator_history(conn, now))
                return {
                    "available": True,
                    **queries.reliability(conn, now),
                    "elevator_history": {**history, "stations": history["stations"][:10]},
                }
            except psycopg.errors.UndefinedTable:
                # Reliability tables appear after the first dbt build.
                return {"available": False}

        return cached("reliability", build)

    @app.get("/api/report")
    def reliability_report():
        def build(conn, now):
            try:
                return {"available": True, **report.report(conn)}
            except psycopg.errors.UndefinedTable:
                return {"available": False}

        return cached("report", build)

    @app.get("/api/report-card")
    def report_card_months():
        def build(conn, now):
            try:
                return {"months": report_card.months(conn, now)}
            except psycopg.errors.UndefinedTable:
                return {"months": []}

        return cached("report-card", build)

    @app.get("/api/report-card/{month}")
    def report_card_month(month: str):
        def build(conn, now):
            if month not in report_card.months(conn, now):
                raise queries.NotFound(f"No report card for {month}")
            return report_card.card(conn, month)

        if not report_card.MONTH.fullmatch(month):
            raise HTTPException(status_code=404, detail="Unknown month")
        return cached(f"report-card:{month}", build, store=slow)

    @app.get("/api/datasets")
    def datasets():
        def load():
            index = Path(export_dir) / "index.json" if export_dir else None
            if index is None or not index.is_file():
                return {"available": False}
            return {"available": True, **json.loads(index.read_text(encoding="utf-8"))}

        return cache.get("datasets", load)

    @app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
    def index():
        return FileResponse(STATIC.joinpath("index.html"), headers={"Cache-Control": "no-cache"})

    # Crawlers may index the page but not call the API or fetch the street map's tiles,
    # which would only spend the rate limit.
    @app.api_route("/calendar/closures.ics", methods=["GET", "HEAD"])
    def closures_calendar(request: Request):
        """Planned subway and light rail closures, for subscribing in a calendar app
        (transit.web.closures). Calendar apps poll it every few hours."""
        site = str(request.base_url).rstrip("/")
        text = slow.get(
            "closures-ics",
            lambda: with_conn(
                lambda conn: closures.ics(closures.planned(conn, clock()), clock(), site)
            ),
            background=True,
        )
        return Response(
            text,
            media_type="text/calendar; charset=utf-8",
            headers={"Cache-Control": "public, max-age=900"},
        )

    @app.api_route("/robots.txt", methods=["GET", "HEAD"], include_in_schema=False)
    def robots():
        return PlainTextResponse(ROBOTS, headers={"Cache-Control": "public, max-age=86400"})

    # The expiry is always half a year ahead, so the file cannot go stale between deploys.
    @app.api_route("/.well-known/security.txt", methods=["GET", "HEAD"], include_in_schema=False)
    def security_txt():
        expires = (datetime.now(UTC) + timedelta(days=180)).strftime("%Y-%m-%dT00:00:00Z")
        body = (
            f"Contact: {SECURITY_CONTACT}\nExpires: {expires}\n"
            f"Preferred-Languages: en\nPolicy: {SECURITY_POLICY}\n"
        )
        return PlainTextResponse(body, headers={"Cache-Control": "public, max-age=86400"})

    # Browsers and feed readers ask for /favicon.ico whatever the page says; PNG is fine.
    @app.api_route("/favicon.ico", methods=["GET", "HEAD"], include_in_schema=False)
    def favicon():
        return FileResponse(
            STATIC.joinpath("icon-192.png"),
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=86400"},
        )

    # The service worker must be served from the root to control the whole site, and
    # always revalidated so a new version is picked up on the next visit.
    @app.get("/sw.js", include_in_schema=False)
    def service_worker():
        return FileResponse(
            STATIC.joinpath("sw.js"),
            media_type="text/javascript",
            headers={"Cache-Control": "no-cache"},
        )

    @app.get("/static/manifest.webmanifest", include_in_schema=False)
    def manifest():
        return FileResponse(
            STATIC.joinpath("manifest.webmanifest"), media_type="application/manifest+json"
        )

    app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")
    if export_dir:
        # check_dir=False: the folder may not exist until the first export runs.
        app.mount("/data", StaticFiles(directory=export_dir, check_dir=False), name="data")
    if map_dir:
        app.mount("/map-data", StaticFiles(directory=map_dir, check_dir=False), name="map-data")
    return app


app = create_app(Settings.from_env(require_database=False))
