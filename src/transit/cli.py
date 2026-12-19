"""Torontrack: collect, replay and transform without an orchestrator."""

import argparse
import json
import sys
from datetime import UTC, date, datetime, time

from transit import (
    agencies,
    air_quality,
    alerts,
    beaches,
    bike_forecast,
    bike_lanes,
    cameras,
    collisions,
    events,
    exports,
    fire,
    food_inspections,
    food_licences,
    food_notable,
    forecast,
    forecast_motion,
    forecast_surface,
    maptiles,
    neighbourhood,
    normal_service,
    ontario511,
    patios,
    planner,
    recreation,
    regional,
    regional_live,
    roads,
    safety,
    scheduler,
    ticketmaster,
    waste,
    weather,
    weather_now,
)
from transit.bikeshare import trips as bikeshare_trips
from transit.bikeshare.ingestion import CollectionBusy, run
from transit.bikeshare.parsing import FeedValidationError, discover, parse_information, parse_status
from transit.config import DISCOVERY_URL, WEB_DB_ROLE, Settings
from transit.db import connect, ensure_readonly_role, init_db
from transit.http import FeedClient, FetchError
from transit.transform import run_transform
from transit.ttc import collector as ttc_collector
from transit.ttc import delays as ttc_delays
from transit.ttc import realtime as ttc_realtime
from transit.ttc import store as ttc_store
from transit.ttc.sources import REALTIME_FEEDS, REALTIME_HOST


def main():
    try:
        settings = Settings.from_env(require_database=False)
    except ValueError as exc:
        print(f"Failed: {exc}", file=sys.stderr)
        return 1
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init-db", help="Create schemas/tables (safe to repeat)")
    collect = commands.add_parser("collect", help="Collect live GBFS; reuse an ID only for a retry")
    collect.add_argument("--collection-id")
    replay = commands.add_parser("replay", help="Normalize stored raw feeds without HTTP")
    replay.add_argument("--collection-id", required=True)
    commands.add_parser("smoke", help="Explicit live API parse check; writes no database data")
    transform = commands.add_parser("transform", help="Run isolated dbt build and record results")
    transform.add_argument("--dbt-executable", default="dbt")
    transform.add_argument("--project-dir", default="dbt")
    transform.add_argument(
        "--full-refresh",
        action="store_true",
        help="Rebuild incremental models from retained data (after changing their columns)",
    )
    transform.add_argument(
        "--quick",
        action="store_true",
        help="Models only, without tests or the nightly models (the 15-minute refresh)",
    )
    commands.add_parser("ttc-gtfs-refresh", help="Load TTC static GTFS if it changed")
    ttc_collect = commands.add_parser(
        "ttc-collect", help="Poll TTC realtime feeds (predictions and positions every 10 s)"
    )
    ttc_collect.add_argument("--once", action="store_true", help="Poll each feed once and exit")
    ttc_replay = commands.add_parser("ttc-replay", help="Re-normalize stored TTC snapshots")
    which = ttc_replay.add_mutually_exclusive_group(required=True)
    which.add_argument("--snapshot-id", type=int)
    which.add_argument("--pending", action="store_true", help="All not-yet-normalized")
    commands.add_parser("ttc-retention", help="Delete expired TTC raw snapshots and history")
    commands.add_parser("ttc-smoke", help="Explicit live TTC parse check; writes no data")
    commands.add_parser("ttc-health", help="Exit 1 unless every TTC feed polled in 2 minutes")
    delays = commands.add_parser(
        "ttc-delays-refresh", help="Load TTC's official subway delay log if it changed"
    )
    delays.add_argument("--reload", action="store_true", help="Re-normalize even if unchanged")
    weather_cmd = commands.add_parser(
        "weather-refresh", help="Load Environment Canada hourly weather for Toronto"
    )
    weather_cmd.add_argument(
        "--since", type=date.fromisoformat, help="YYYY-MM-DD; backfill from this day"
    )
    commands.add_parser("roads-refresh", help="Load City of Toronto road restrictions")
    commands.add_parser("events-refresh", help="Load the City of Toronto events calendar")
    commands.add_parser(
        "waste-refresh", help="Load City of Toronto curbside collection areas and schedule"
    )
    commands.add_parser(
        "neighbourhood-refresh", help="Load City of Toronto wards and 311 service requests"
    )
    commands.add_parser(
        "recreation-refresh", help="Load City of Toronto drop-in skating and swimming"
    )
    commands.add_parser("bike-forecast-refresh", help="Summarise each dock's typical bikes by hour")
    commands.add_parser("air-quality-refresh", help="Load the AQHI for Toronto from ECCC")
    commands.add_parser(
        "weather-now-refresh", help="Load ECCC's Toronto city page weather and radar images"
    )
    commands.add_parser("beaches-refresh", help="Load Toronto beach water quality samples")
    commands.add_parser("patios-refresh", help="Load CaféTO patio locations")
    commands.add_parser("cameras-refresh", help="Load the City's traffic camera list")
    commands.add_parser(
        "collisions-refresh", help="Load collisions where someone was killed or seriously injured"
    )
    commands.add_parser("safety-refresh", help="Load neighbourhood crime rates")
    commands.add_parser("intersections-refresh", help="Load the City's street intersections")
    commands.add_parser(
        "forecast-train",
        help="Score yesterday's arrival times and map motion, and train the next corrections",
    )
    commands.add_parser("fire-refresh", help="Load Toronto Fire Services active incidents")
    commands.add_parser("ontario511-refresh", help="Load Ontario 511 road events")
    commands.add_parser(
        "food-inspections-refresh", help="Load City of Toronto food inspections (DineSafe)"
    )
    commands.add_parser(
        "food-licences-refresh", help="Load City of Toronto business licences of food places"
    )
    commands.add_parser("food-notable-refresh", help="Load notable places to eat from Wikidata")
    commands.add_parser(
        "ticketed-events-refresh",
        help="Load concerts, games and shows from Ticketmaster (needs TICKETMASTER_API_KEY)",
    )
    trips_cmd = commands.add_parser(
        "bikeshare-trips-refresh", help="Load Bike Share ridership files that changed"
    )
    trips_cmd.add_argument(
        "--year", type=int, action="append", help="Reload this year regardless; repeatable"
    )
    commands.add_parser("regional-refresh", help="Load the regional train schedule if it changed")
    commands.add_parser(
        "agencies-refresh", help="Load neighbouring agencies' schedules if they changed"
    )
    commands.add_parser(
        "agencies-collect", help="Poll neighbouring agencies' bus positions every 15 s"
    )
    commands.add_parser(
        "agencies-health", help="Exit 1 unless every agency was polled in 2 minutes"
    )
    commands.add_parser("schedule", help="Run the scheduled jobs (production, in place of Airflow)")
    commands.add_parser("schedule-health", help="Exit 1 unless the scheduler is running")
    map_cmd = commands.add_parser(
        "map-tiles", help="Build the site's Toronto street map from OpenStreetMap"
    )
    map_cmd.add_argument("--out", default=settings.map_dir or "map-data")
    map_cmd.add_argument("--build", help="Protomaps build file, e.g. 20261013.pmtiles")
    lanes_cmd = commands.add_parser(
        "bike-lanes", help="Build the map's bike lane layer from the city's cycling network"
    )
    lanes_cmd.add_argument("--out", default=settings.map_dir or "map-data")
    osm_cmd = commands.add_parser(
        "osm-layers",
        help="Build the map's station entrance, parking and bike parking layers from OpenStreetMap",
    )
    osm_cmd.add_argument("--out", default=settings.map_dir or "map-data")
    osm_cmd.add_argument("--source", help="Local .osm.pbf to read instead of downloading one")
    planner_cmd = commands.add_parser(
        "planner-data", help="Download the trip planner's schedules and streets if they changed"
    )
    planner_cmd.add_argument("--out", default=settings.planner_dir or "planner-data")
    alerts_cmd = commands.add_parser("alerts", help="Send phone alerts on pipeline health")
    alerts_cmd.add_argument("--once", action="store_true", help="Check once and exit")
    export = commands.add_parser("export", help="Write completed days as open-data files")
    export.add_argument("--out", default=settings.export_dir or "exports")
    export.add_argument(
        "--day", type=date.fromisoformat, action="append", help="YYYY-MM-DD; repeatable"
    )
    export.add_argument("--force", action="store_true", help="Rewrite days already exported")
    args = parser.parse_args()
    try:
        if args.command == "schedule":
            scheduler.run_forever()
            return 0
        if args.command == "schedule-health":
            return 0 if scheduler.healthy() else 1
        if args.command == "ttc-smoke":
            client = FeedClient()
            try:
                result = {}
                for feed, url in REALTIME_FEEDS.items():
                    snapshot = ttc_realtime.decode(client.fetch_bytes(url, host=REALTIME_HOST))
                    result[feed] = {
                        "feed_timestamp": snapshot.feed_timestamp.isoformat(),
                        "entities": len(snapshot.message.entity),
                    }
            finally:
                client.close()
        elif args.command == "map-tiles":
            # Bike lanes and the OpenStreetMap layers are map data too; built after the
            # basemap, which they do not need. osm_layers needs pyosmium's native library,
            # which only the app image installs, so it is imported only here.
            from transit import osm_layers

            result = {
                "basemap": maptiles.build(args.out, build_key=args.build),
                "bike_lanes": bike_lanes.build(args.out),
                "osm_layers": osm_layers.build(args.out),
            }
        elif args.command == "bike-lanes":
            result = bike_lanes.build(args.out)
        elif args.command == "osm-layers":
            from transit import osm_layers

            result = osm_layers.build(args.out, source=args.source)
        elif args.command == "planner-data":
            client = FeedClient()
            try:
                result = planner.prepare(args.out, client)
            finally:
                client.close()
        elif args.command == "smoke":
            client = FeedClient()
            try:
                urls = discover(client.fetch(DISCOVERY_URL))
                stations = parse_information(client.fetch(urls["station_information"]))
                statuses = parse_status(client.fetch(urls["station_status"]))
                result = {
                    "live_api": "parsed",
                    "stations": len(stations),
                    "statuses": len(statuses),
                }
            finally:
                client.close()
        else:
            if settings.database_url is None:
                raise ValueError("Set DATABASE_URL before running database commands")
            if args.command.startswith("ttc-"):
                result = run_ttc(args, settings)
            elif args.command == "weather-refresh":
                client = FeedClient()
                try:
                    since = (
                        datetime.combine(args.since, time(), ttc_realtime.TORONTO)
                        if args.since
                        else None
                    )
                    result = weather.refresh(
                        settings.database_url, client, datetime.now(UTC), since
                    )
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Weather refresh failed: {result['error']}")
            elif args.command == "bikeshare-trips-refresh":
                client = FeedClient()
                try:
                    result = bikeshare_trips.refresh(settings.database_url, client, args.year)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Ridership refresh failed: {result['error']}")
            elif args.command == "events-refresh":
                client = FeedClient()
                try:
                    result = events.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Events refresh failed: {result['error']}")
            elif args.command == "waste-refresh":
                client = FeedClient()
                try:
                    result = waste.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Waste collection refresh failed: {result['error']}")
            elif args.command == "cameras-refresh":
                client = FeedClient()
                try:
                    result = cameras.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Traffic cameras refresh failed: {result['error']}")
            elif args.command == "collisions-refresh":
                client = FeedClient()
                try:
                    result = collisions.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Collisions refresh failed: {result['error']}")
            elif args.command == "safety-refresh":
                client = FeedClient()
                try:
                    result = safety.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Neighbourhood crime rates refresh failed: {result['error']}")
            elif args.command == "forecast-train":
                result = {
                    "subway": forecast.train(settings.database_url),
                    "surface": forecast_surface.train(settings.database_url),
                }
                with connect(settings.database_url) as conn:
                    version = conn.execute(
                        """SELECT feed_version FROM normalized.ttc_gtfs_versions
                           ORDER BY loaded_at DESC, feed_version LIMIT 1"""
                    ).fetchone()
                if version:
                    result["motion"] = forecast_motion.train(
                        settings.database_url, version["feed_version"]
                    )
                result["normal_service"] = normal_service.refresh(settings.database_url)
            elif args.command == "intersections-refresh":
                client = FeedClient()
                try:
                    result = fire.refresh_intersections(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Intersections refresh failed: {result['error']}")
            elif args.command == "fire-refresh":
                client = FeedClient()
                try:
                    result = fire.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Fire incidents refresh failed: {result['error']}")
            elif args.command == "ontario511-refresh":
                client = FeedClient()
                try:
                    result = ontario511.refresh(
                        settings.database_url, client, settings.ontario511_api_key
                    )
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Ontario 511 refresh failed: {result['error']}")
            elif args.command == "patios-refresh":
                client = FeedClient()
                try:
                    result = patios.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Patios refresh failed: {result['error']}")
            elif args.command == "beaches-refresh":
                client = FeedClient()
                try:
                    result = beaches.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Beaches refresh failed: {result['error']}")
            elif args.command == "weather-now-refresh":
                client = FeedClient()
                try:
                    result = weather_now.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Weather now refresh failed: {result['error']}")
            elif args.command == "bike-forecast-refresh":
                result = bike_forecast.refresh(settings.database_url)
            elif args.command == "air-quality-refresh":
                client = FeedClient()
                try:
                    result = air_quality.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Air quality refresh failed: {result['error']}")
            elif args.command == "recreation-refresh":
                client = FeedClient()
                try:
                    result = recreation.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Recreation refresh failed: {result['error']}")
            elif args.command == "neighbourhood-refresh":
                client = FeedClient()
                try:
                    result = neighbourhood.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"311 requests refresh failed: {result['error']}")
            elif args.command == "food-inspections-refresh":
                client = FeedClient()
                try:
                    result = food_inspections.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Food inspections refresh failed: {result['error']}")
            elif args.command == "food-licences-refresh":
                client = FeedClient()
                try:
                    result = food_licences.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Food licences refresh failed: {result['error']}")
            elif args.command == "food-notable-refresh":
                client = FeedClient()
                try:
                    result = food_notable.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Notable places refresh failed: {result['error']}")
            elif args.command == "ticketed-events-refresh":
                client = FeedClient()
                try:
                    result = ticketmaster.refresh(
                        settings.database_url, client, settings.ticketmaster_api_key
                    )
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Ticketmaster refresh failed: {result['error']}")
            elif args.command == "roads-refresh":
                client = FeedClient()
                try:
                    result = roads.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Road restrictions refresh failed: {result['error']}")
            elif args.command == "regional-refresh":
                client = FeedClient()
                try:
                    result = regional.refresh(settings.database_url, client)
                finally:
                    client.close()
                if result["status"] == "failed":
                    raise FetchError(f"Regional schedule refresh failed: {result['error']}")
            elif args.command == "agencies-refresh":
                client = FeedClient()
                try:
                    result = agencies.refresh(settings.database_url, client)
                finally:
                    client.close()
                failed = [k for k, r in result.items() if r["status"] == "failed"]
                if failed:
                    print(json.dumps(result, default=str))
                    raise FetchError(f"Agency schedule refresh failed for {', '.join(failed)}")
            elif args.command == "agencies-collect":
                agencies.run_forever(
                    settings.database_url, metrolinx_api_key=settings.metrolinx_api_key
                )
                result = {"collector": "stopped"}
            elif args.command == "agencies-health":
                with connect(settings.database_url) as conn:
                    late = agencies.healthy(conn, datetime.now(UTC))
                    if settings.metrolinx_api_key:
                        late += regional_live.healthy(conn, datetime.now(UTC))
                if late:
                    raise ValueError(f"No successful recent poll for {', '.join(late)}")
                result = {"agencies_collector": "healthy"}
            elif args.command == "alerts":
                alerts.run(
                    settings.database_url,
                    settings.ntfy_url,
                    settings.heartbeat_url,
                    args.once,
                    site_url=settings.site_url,
                    vapid_private_key=settings.vapid_private_key,
                )
                return 0
            elif args.command == "export":
                result = exports.export(
                    settings.database_url, args.out, datetime.now(UTC), args.day, args.force
                )
            elif args.command == "init-db":
                result = {"schema": "ready", "migrations_applied": init_db(settings.database_url)}
                # Deployments give the public site its own read-only login.
                if settings.web_db_password:
                    ensure_readonly_role(
                        settings.database_url, WEB_DB_ROLE, settings.web_db_password
                    )
                    result["readonly_role"] = WEB_DB_ROLE
            elif args.command == "transform":
                result = run_transform(
                    settings.database_url,
                    args.dbt_executable,
                    args.project_dir,
                    args.full_refresh,
                    quick=args.quick,
                )
            else:
                result = run(settings, args.collection_id, replay=args.command == "replay")
        print(json.dumps(result, default=str))
    except (
        ValueError,
        FetchError,
        FeedValidationError,
        CollectionBusy,
        ttc_collector.CollectorBusy,
        agencies.CollectorBusy,
    ) as exc:
        print(f"Failed: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(
            f"Failed: {type(exc).__name__}. Check database/service health and ingestion attempts.",
            file=sys.stderr,
        )
        return 1
    return 0


def run_ttc(args, settings):
    database_url = settings.database_url
    raw_days = settings.ttc_raw_retention_days
    event_days = settings.ttc_event_retention_days
    if args.command == "ttc-gtfs-refresh":
        client = FeedClient()
        try:
            result = ttc_collector.refresh_static(database_url, client)
        finally:
            client.close()
        if result["status"] == "failed":
            raise FetchError(f"Static GTFS refresh failed: {result['error']}")
        return result
    if args.command == "ttc-delays-refresh":
        client = FeedClient()
        try:
            result = ttc_delays.refresh(database_url, client, reload=args.reload)
        finally:
            client.close()
        if result["status"] == "failed":
            raise FetchError(f"Delay log refresh failed: {result['error']}")
        return result
    if args.command == "ttc-collect":
        if not args.once:
            ttc_collector.run_forever(
                database_url,
                interval=settings.ttc_poll_seconds,
                fast_interval=settings.ttc_fast_poll_seconds,
                raw_days=raw_days,
                event_days=event_days,
                vehicle_raw_hours=settings.ttc_vehicle_raw_retention_hours,
            )
            return {"collector": "stopped"}
        client = FeedClient()
        try:
            return ttc_collector.poll_once(database_url, client)
        finally:
            client.close()
    with connect(database_url) as conn:
        if args.command == "ttc-health":
            healthy = conn.execute(
                """SELECT feed FROM ops.ttc_poll_runs
                   WHERE status <> 'failed' AND started_at > now() - interval '2 minutes'
                   GROUP BY feed"""
            ).fetchall()
            missing = set(REALTIME_FEEDS) - {r["feed"] for r in healthy}
            if missing:
                raise ValueError(f"No successful recent poll for {', '.join(sorted(missing))}")
            return {"ttc_collector": "healthy"}
        if args.command == "ttc-retention":
            return ttc_store.apply_retention(conn, raw_days, event_days)
        if args.snapshot_id is not None:
            return ttc_store.normalize_snapshot(conn, args.snapshot_id)
        pending = conn.execute(
            """SELECT snapshot_id FROM raw.ttc_realtime_snapshots
               WHERE normalized_at IS NULL ORDER BY feed_timestamp"""
        ).fetchall()
        return [ttc_store.normalize_snapshot(conn, r["snapshot_id"]) for r in pending]


if __name__ == "__main__":
    sys.exit(main())
