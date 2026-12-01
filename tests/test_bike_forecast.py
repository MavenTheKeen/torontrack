"""Typical Bike Share availability by dock and hour."""

from datetime import timedelta

import pytest

from tests.test_ingestion_integration import FixtureClient
from transit import bike_forecast
from transit.bikeshare.ingestion import run
from transit.db import connect


@pytest.mark.integration
def test_typical_hours_come_from_fresh_reports_of_working_docks(settings, monkeypatch):
    monkeypatch.setattr(bike_forecast, "MIN_SAMPLES", 1)
    run(settings, "bikes", client=FixtureClient())
    url = settings.database_url
    with connect(url) as conn:
        at = conn.execute("SELECT max(collected_at) AS t FROM normalized.collections").fetchone()[
            "t"
        ]
        # The fixture's reports are old; make them fresh, except one dock's.
        conn.execute(
            """UPDATE normalized.observations o SET station_reported_at = c.collected_at
               FROM normalized.collections c WHERE c.collection_key = o.collection_key"""
        )
        docks = conn.execute(
            """SELECT station_id, num_bikes_available AS bikes FROM normalized.observations
               WHERE is_installed AND is_renting AND is_returning ORDER BY station_id"""
        ).fetchall()
        stale = docks[-1]["station_id"]
        conn.execute(
            """UPDATE normalized.observations SET station_reported_at = %s
               WHERE station_id = %s""",
            (at - timedelta(hours=2), stale),
        )
    result = bike_forecast.refresh(url, at + timedelta(minutes=1))
    assert result["status"] == "loaded" and result["docks"] == len(docks) - 1
    with connect(url) as conn:
        first = docks[0]
        found = bike_forecast.typical(conn, first["station_id"], at)
        [hour] = found["hours"]  # One collection: only this hour has a summary.
        assert hour["bikes_low"] == hour["bikes_median"] == hour["bikes_high"] == first["bikes"]
        assert hour["empty_pct"] == (100 if first["bikes"] == 0 else 0)
        assert bike_forecast.typical(conn, stale, at) is None
