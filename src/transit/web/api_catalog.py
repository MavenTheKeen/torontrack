# ruff: noqa: E501  (the endpoint table reads best one endpoint a line)
"""The public API, as listed on the Developers page (#/developers) and at /api/catalog.

Every GET endpoint is either listed here or named in SITE_ONLY with the reason, and a test
keeps the two in step with the app's routes. Listed endpoints, the open-data files, the
closures calendar and the status badges may be read from other sites (CORS); site-only
ones may not, because their sources' terms do not allow passing the data on, or because
they are costly or internal.
"""

from datetime import date, timedelta

# (group, path, example, summary)
ENDPOINTS: list[tuple[str, str, str, str]] = [
    ("Subway", "/api/status", "/api/status", "Every line's status now, from TTC's alerts and measured gaps."),
    ("Subway", "/api/alerts", "/api/alerts", "Current and upcoming service alerts, and elevator and escalator alerts."),
    ("Subway", "/api/lines", "/api/lines", "The lines, their directions, stations and current status."),
    ("Subway", "/api/lines/{route_id}", "/api/lines/1", "One line: its stations in order, trains between them, and next arrivals."),
    ("Subway", "/api/stations/{key}", "/api/stations/union", "One station: next trains per platform, alerts, first and last trains, nearest Bike Share."),
    ("Subway", "/api/trains", "/api/trains", "Every subway train's estimated position now."),
    ("Subway", "/api/last-trains?day=", "/api/last-trains?day={today}", "First and last train each way from every station on a day of the next two weeks."),
    ("Buses and streetcars", "/api/surface", "/api/surface", "Every TTC bus and streetcar route and stop (stops as arrays; see stop_fields)."),
    ("Buses and streetcars", "/api/vehicles", "/api/vehicles", "Live bus and streetcar positions, with bunched pairs."),
    ("Buses and streetcars", "/api/patterns", "/api/patterns", "Route shapes and stop sequences for drawing routes."),
    ("Buses and streetcars", "/api/routes/{route_id}", "/api/routes/504", "One route's patterns, by direction."),
    ("Buses and streetcars", "/api/stops/{stop_id}", "/api/stops/15639", "Next arrivals at one stop, from TTC's predictions or the timetable."),
    ("Reliability", "/api/reliability", "/api/reliability", "Measured regularity by line and hour, today and the last 7 days, and the longest gaps today."),
    ("Reliability", "/api/report", "/api/report", "The reliability report: lines, stations and routes ranked over the collection period."),
    ("Reliability", "/api/report-card", "/api/report-card", "Months with a report card."),
    ("Reliability", "/api/report-card/{month}", "/api/report-card/{last_month}", "A month's grades for each line."),
    ("Transit", "/api/subway/recent", "/api/subway/recent", "The past hour's measured train arrivals on Lines 1 and 2, by direction"),
    ("Reliability", "/api/replay?line=&day=&direction=&start=", "/api/replay?line=1&day={today}&direction=0&start=7", "Every train's measured arrivals on a line, direction and three hours of a day in the last 90."),
    ("Reliability", "/api/unusual", "/api/unusual", "Service outside its learned normal now: subway gaps longer than 98% of those measured at this hour, and routes whose streets run well under their usual speed."),
    ("Reliability", "/api/forecast", "/api/forecast", "Torontrack's subway and bus arrival corrections: the live models, the models tried, and each day's accuracy against TTC's countdown."),
    ("Reliability", "/api/findings", "/api/findings", "What the collected data shows when sources are compared, with method and period."),
    ("Reliability", "/api/wrapped", "/api/wrapped", "The year in data."),
    ("Bike Share", "/api/map", "/api/map", "The subway map and every Bike Share dock with bikes and docks free now."),
    ("Bike Share", "/api/docks/{station_id}/typical", "/api/docks/7000/typical", "Bikes usually available at a dock over the next hours, by weekday and hour."),
    ("Bike Share", "/api/docks/{station_id}/trips", "/api/docks/7000/trips", "Where trips from a dock go, from Bike Share Toronto's ridership files."),
    ("City", "/api/street?at=", "/api/street?at=43.6532,-79.3832", "A place's ward: 311 requests, snow clearing, garbage day and road work nearby."),
    ("City", "/api/waste?at=", "/api/waste?at=43.6532,-79.3832", "Garbage, recycling and green bin days at a place."),
    ("City", "/api/roads", "/api/roads", "Construction zones and road closures in effect now."),
    ("City", "/api/events", "/api/events", "City festivals and community events this week, with coordinates."),
    ("City", "/api/food/search?q=", "/api/food/search?q=pizza", "Food premises by name, with their latest DineSafe result."),
    ("City", "/api/food/{premises_id}", "/api/food/001Vo000013Qlg8IAC", "One premises' DineSafe inspection history."),
    ("City", "/api/food/places", "/api/food/places", "Every inspected food premises, for a map."),
    ("City", "/api/weather", "/api/weather", "Current conditions and recent hours at the downtown station."),
    ("City", "/api/weather/today", "/api/weather/today", "A short weather brief: how to dress, rain or snow, wind and warnings."),
    ("City", "/api/air", "/api/air", "The Air Quality Health Index now and forecast."),
    ("City", "/api/beaches", "/api/beaches", "Beach water quality results."),
    ("City", "/api/patios", "/api/patios", "Licensed café and patio locations."),
    ("City", "/api/recreation", "/api/recreation", "Rinks, pools and other recreation places."),
    ("Streets", "/api/traffic", "/api/traffic", "Bus and streetcar speeds on each stop-to-stop segment in the last half hour, against the usual."),
    ("Streets", "/api/stops/{stop_id}/traffic", "/api/stops/15639/traffic", "Traffic on each route over the stops before one stop."),
    ("Streets", "/api/cameras", "/api/cameras", "City traffic cameras."),
    ("Streets", "/api/collisions", "/api/collisions", "Intersections with repeated collisions where someone was killed or seriously injured."),
    ("Streets", "/api/neighbourhoods/safety", "/api/neighbourhoods/safety", "Reported crime per 100,000 residents by neighbourhood, against the city."),
    ("This site", "/health", "/health", "ok, degraded or no_data: whether the site is serving fresh predictions."),
    ("This site", "/api/pipeline", "/api/pipeline", "Each source's freshness and status, as on the Pipeline status page."),
    ("This site", "/api/uptime", "/api/uptime", "The site's own availability by day."),
    ("This site", "/api/data", "/api/data", "Records collected per source, database size and growth."),
    ("This site", "/api/highlights", "/api/highlights", "A few measured figures: gaps between trains measured, arrival forecast accuracy and availability."),
    ("This site", "/api/stats", "/api/stats", "Project totals."),
    ("This site", "/api/datasets", "/api/datasets", "The open-data files: daily Parquet and CSV, with column descriptions."),
    ("This site", "/api/catalog", "/api/catalog", "This list of endpoints."),
]  # fmt: skip

# GET endpoints not offered to other sites, and why.
SITE_ONLY: dict[str, str] = {
    "/api/agenda": "Includes Ticketmaster listings, whose terms limit them to this site.",
    "/api/regional": "Metrolinx GO data, whose terms do not allow passing it on.",
    "/api/regional/trains": "Metrolinx GO data, whose terms do not allow passing it on.",
    "/api/regional/stations/{station_id}": "Metrolinx GO data, whose terms do not allow passing it on.",
    "/api/plan": "Trip planning is costly and limited to 20 plans a minute; for this site's map.",
    "/api/plan/status": "Part of trip planning.",
    "/api/places": "Place search for the trip planner.",
    "/api/radar/{kind}/{epoch}.png": "Weather radar images passed through for this site's map.",
    "/api/push": "Notification sign-up for this site.",
    "/api/incidents": "Toronto Fire Services' live incidents, published for viewing; shown here only.",
    "/api/cameras/{camera_id}.jpg": "City camera images passed through for this site's map.",
}

# Paths (prefixes) other sites may read, with CORS and a cross-origin resource policy.
OPEN_PREFIXES = ("/data/", "/calendar/", "/badge/")


def open_path(path: str) -> bool:
    """Whether another site may read this path."""
    if path.startswith(OPEN_PREFIXES) or path == "/health":
        return True
    if not path.startswith("/api/"):
        return False
    return not any(_matches(pattern, path) for pattern in SITE_ONLY)


def _matches(pattern: str, path: str) -> bool:
    """A route pattern such as /api/regional/stations/{station_id} against a path."""
    parts, actual = pattern.split("/"), path.split("/")
    return len(parts) == len(actual) and all(
        p == a or "{" in p for p, a in zip(parts, actual, strict=True)
    )


def catalog(today: date) -> dict:
    """The endpoints by group, with examples dated from `today` (Toronto)."""
    last_month = (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
    groups: dict[str, list[dict]] = {}
    for group, path, example, summary in ENDPOINTS:
        groups.setdefault(group, []).append(
            {
                "path": path,
                "example": example.format(today=today.isoformat(), last_month=last_month),
                "summary": summary,
            }
        )
    return {
        "groups": [{"name": name, "endpoints": items} for name, items in groups.items()],
        "site_only": [{"path": p, "reason": r} for p, r in SITE_ONLY.items()],
    }
