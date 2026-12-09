import os

import pytest

from transit.config import Settings
from transit.db import connect, init_db


@pytest.fixture
def settings():
    """Only reset project tables in an explicitly disposable database."""
    url = os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set TEST_DATABASE_URL to run PostgreSQL integration checks")
    with connect(url) as conn:
        database = conn.execute("SELECT current_database() AS name").fetchone()["name"]
        if not database.endswith("_test"):
            pytest.fail("Integration database name must end in _test; tables are cleared")
    init_db(url)
    with connect(url) as conn:
        # An interrupted rollback test can leave its failure-injection trigger behind.
        conn.execute("DROP TRIGGER IF EXISTS reject_test_write ON normalized.observations")
        conn.execute("TRUNCATE ops.ingestion_runs CASCADE")
        conn.execute("TRUNCATE raw.payload_bodies, normalized.station_versions CASCADE")
        conn.execute("TRUNCATE raw.ttc_delay_files, ops.ttc_delay_refreshes CASCADE")
        conn.execute("TRUNCATE ops.source_backoff, ops.transformation_runs")
        conn.execute("TRUNCATE ops.alert_state, ops.alerts, ops.site_checks")
        conn.execute("TRUNCATE push.subscriptions, push.line_state, push.config")
        conn.execute(
            "TRUNCATE normalized.ttc_vehicles, normalized.ttc_surface_passages, "
            "normalized.ttc_surface_trips_seen, "
            "ops.ttc_vehicle_progress"
        )
        conn.execute("TRUNCATE normalized.regional_versions, ops.regional_refreshes CASCADE")
        conn.execute(
            """TRUNCATE normalized.regional_live_trains, normalized.regional_live_stops,
               normalized.regional_alerts, ops.regional_polls"""
        )
        conn.execute("TRUNCATE normalized.city_events, ops.city_event_refreshes CASCADE")
        conn.execute("TRUNCATE normalized.food_premises, ops.food_inspection_refreshes CASCADE")
        conn.execute("TRUNCATE normalized.food_licences, ops.food_licence_refreshes")
        conn.execute("TRUNCATE normalized.notable_eats, ops.notable_eat_refreshes")
        conn.execute(
            "TRUNCATE normalized.waste_areas, normalized.waste_collections, ops.waste_refreshes"
        )
        conn.execute(
            """TRUNCATE normalized.city_wards, normalized.service_requests_daily,
               ops.service_request_files, ops.service_request_refreshes"""
        )
        conn.execute(
            "TRUNCATE normalized.rec_facilities, normalized.rec_sessions, ops.rec_refreshes"
        )
        conn.execute(
            """TRUNCATE normalized.aqhi_observations, normalized.aqhi_forecasts,
               ops.aqhi_refreshes"""
        )
        conn.execute("TRUNCATE normalized.beach_samples, ops.beach_refreshes")
        conn.execute("TRUNCATE normalized.cafeto_patios, ops.cafeto_refreshes")
        conn.execute(
            """TRUNCATE normalized.ttc_segment_speeds, normalized.ttc_segment_speed_usual,
               normalized.ttc_area_speeds, ops.ttc_speed_rollup, normalized.traffic_cameras,
               normalized.ksi_collisions, normalized.neighbourhood_crime,
               normalized.neighbourhoods, normalized.street_intersections,
               normalized.fire_incidents, normalized.road_events_511,
               ops.traffic_safety_refreshes"""
        )
        conn.execute(
            """TRUNCATE normalized.weather_citypage, normalized.radar_frames,
               normalized.weather_grid, ops.weather_now_refreshes"""
        )
        conn.execute("TRUNCATE normalized.ticketed_events, ops.ticketed_event_refreshes")
        conn.execute(
            """TRUNCATE normalized.agency_versions, normalized.agency_vehicles,
               ops.agency_refreshes, ops.agency_polls CASCADE"""
        )
        conn.execute(
            """TRUNCATE normalized.bikeshare_trip_files, normalized.bikeshare_trip_station_days,
               normalized.bikeshare_trip_station_hours, normalized.bikeshare_trip_pairs,
               normalized.bikeshare_trip_stations, ops.bikeshare_trip_refreshes"""
        )
        conn.execute(
            """TRUNCATE raw.road_restriction_responses, normalized.road_restrictions,
               ops.road_restriction_refreshes, normalized.road_restriction_checks,
               normalized.road_restriction_routes"""
        )
        conn.execute(
            "TRUNCATE raw.weather_responses, normalized.weather_hourly, ops.weather_refreshes"
        )
        conn.execute(
            """TRUNCATE normalized.ttc_gtfs_versions, raw.ttc_realtime_snapshots,
               normalized.ttc_train_stop_events, normalized.ttc_current_predictions,
               normalized.ttc_alerts, ops.ttc_poll_runs, ops.ttc_feed_state,
               ops.ttc_static_refreshes CASCADE"""
        )
        conn.execute(
            """TRUNCATE forecast.models, forecast.daily_scores, forecast.surface_error_days,
               forecast.motion_days, forecast.normal_headways, normalized.ttc_surface_countdowns,
               normalized.ttc_surface_predictions CASCADE"""
        )
        # Incremental dbt models keep history between builds by design; tests start empty.
        for table in (
            "analytics.ttc_headways",
            "analytics.ttc_scheduled_service",
            "analytics.ttc_service_days",
            "analytics.ttc_collection_gaps",
            "analytics.ttc_surface_scheduled",
            "analytics.ttc_surface_headways",
            "analytics.ttc_surface_delivery_daily",
            "analytics.ttc_surface_trips_daily",
            "analytics.ttc_on_time_daily",
        ):
            if conn.execute("SELECT to_regclass(%s) AS t", (table,)).fetchone()["t"]:
                conn.execute(f"TRUNCATE {table}")
    return Settings(url)
