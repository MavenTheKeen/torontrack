"""Pipeline health for the public status page, read from the ops tables each collector
and the dbt runner already write. Nothing here is estimated: every number is a count or
timestamp recorded when the work happened."""

import shutil
from datetime import datetime, timedelta

from transit.ttc.realtime import TORONTO

# How long each part may go without a success before it counts as delayed. TTC feeds
# are polled every 30 s; Bike Share collection and dbt run every 15 minutes.
LIMITS = {
    "trips_subway": timedelta(minutes=2),
    "alerts_subway": timedelta(minutes=3),
    "alerts_accessibility": timedelta(minutes=3),
    "vehicles": timedelta(minutes=2),
    "trips_surface": timedelta(minutes=3),
    "alerts_light_rail": timedelta(minutes=3),
    "bikeshare": timedelta(minutes=35),
    "dbt": timedelta(minutes=35),
    # Loaded hourly.
    "weather": timedelta(hours=2),
    # Loaded every 10 minutes.
    "roads": timedelta(minutes=30),
    "schedule": timedelta(days=3),
    # Loaded daily.
    "food_inspections": timedelta(days=2),
    # Live regional trains: positions and delays every 30 s, alerts every 2 minutes.
    "regional vehicles": timedelta(minutes=2),
    "regional trips": timedelta(minutes=2),
    "regional alerts": timedelta(minutes=10),
}
FEED_LABELS = {
    "trips_subway": "Subway train predictions",
    "alerts_subway": "Subway service alerts",
    "alerts_accessibility": "Elevator and escalator alerts",
    "vehicles": "Bus and streetcar positions",
    "trips_surface": "Bus and streetcar predictions",
    "alerts_light_rail": "Line 5 and 6 service alerts",
}
# Row counts come from planner statistics (pg_class.reltuples): close, and free to read.
VOLUME_TABLES = {
    "ttc_train_visits": "normalized.ttc_train_stop_events",
    "ttc_headways": "analytics.ttc_headways",
    "bikeshare_observations": "normalized.observations",
    "bikeshare_station_versions": "normalized.station_versions",
}
STATS_TABLES = {
    "train_gaps": "analytics.ttc_headways",
    "surface_gaps": "analytics.ttc_surface_headways",
    "feed_polls": "ops.ttc_poll_runs",
    "bikeshare_readings": "normalized.observations",
    # Every DineSafe inspection loaded, back to the start of the city's file in 2023.
    "food_inspections": "normalized.food_inspections",
}


def verdict(last_success: datetime | None, limit: timedelta, now: datetime) -> str:
    """By time since the last success only, so one failed poll that the collector retries
    does not flicker the page: 'ok' within the limit, 'delayed' up to four times it,
    'failing' beyond that or if it never succeeded."""
    if last_success is None:
        return "failing"
    age = now - last_success
    return "ok" if age <= limit else "delayed" if age <= 4 * limit else "failing"


# Environment Canada publishes each local day once, 4 to 14 hours after it ends (observed
# October 2026), so the newest hour is normally up to about 38 hours old. Older than
# WEATHER_DATA_OK, the loader may be fine but the data is not.
WEATHER_DATA_OK = timedelta(hours=42)
WEATHER_DATA_FAILING = timedelta(hours=72)
STATUS_ORDER = ("ok", "delayed", "failing")


def worst(*statuses: str) -> str:
    return max(statuses, key=STATUS_ORDER.index)


def completeness(done: int, expected: int) -> str:
    """A job can have succeeded recently and still have missed many of its runs: 'ok' with
    at least 90% of the expected runs, 'delayed' with at least half, else 'failing'."""
    share = done / expected if expected else 1
    return "ok" if share >= 0.9 else "delayed" if share >= 0.5 else "failing"


def data_age_verdict(latest: datetime | None, ok: timedelta, failing: timedelta, now) -> str:
    """By the age of the newest data itself, not of the job that loads it."""
    if latest is None:
        return "failing"
    age = now - latest
    return "ok" if age <= ok else "delayed" if age <= failing else "failing"


def _age(at: datetime | None, now: datetime) -> int | None:
    return None if at is None else max(0, round((now - at).total_seconds()))


def ttc_feeds(conn, now: datetime) -> list[dict]:
    last = {
        r["feed"]: r
        for r in conn.execute(
            """SELECT DISTINCT ON (feed) feed, finished_at, status
               FROM ops.ttc_poll_runs WHERE status <> 'failed'
               ORDER BY feed, started_at DESC"""
        )
    }
    hour = {
        r["feed"]: r
        for r in conn.execute(
            """SELECT feed, count(*) AS polls,
                      count(*) FILTER (WHERE status = 'stored') AS stored,
                      count(*) FILTER (WHERE status = 'unchanged') AS unchanged,
                      count(*) FILTER (WHERE status = 'failed') AS failed
               FROM ops.ttc_poll_runs WHERE started_at > %s GROUP BY feed""",
            (now - timedelta(hours=1),),
        )
    }
    # Distinct records, not occurrences: an alert or train that keeps the same problem is
    # flagged again in every snapshot (every 10 or 30 s), which would count it ~120 times.
    # A snapshot-level issue (no entity, such as a feed dropout) counts once per snapshot.
    issues: dict[str, dict] = {}
    for r in conn.execute(
        """SELECT i.feed, i.action, i.issue,
                  count(DISTINCT (coalesce(i.entity_id, '#' || i.snapshot_id),
                                  coalesce(i.stop_id, ''))) AS records
           FROM ops.ttc_record_issues i
           WHERE i.snapshot_id IN (SELECT snapshot_id FROM ops.ttc_poll_runs
                                   WHERE started_at > %s AND snapshot_id IS NOT NULL)
           GROUP BY 1, 2, 3 ORDER BY records DESC""",
        (now - timedelta(hours=1),),
    ):
        feed = issues.setdefault(r["feed"], {"rejected": 0, "flagged": 0, "flag_reasons": []})
        feed[r["action"]] = feed.get(r["action"], 0) + r["records"]
        if r["action"] == "flagged":
            feed["flag_reasons"].append({"issue": r["issue"], "records": r["records"]})
    feeds = []
    for feed, label in FEED_LABELS.items():
        success = last.get(feed, {}).get("finished_at")
        counts = {**(hour.get(feed) or {}), **issues.get(feed, {})}
        feeds.append(
            {
                "feed": feed,
                "label": label,
                "status": verdict(success, LIMITS[feed], now),
                "last_success": success,
                "age_seconds": _age(success, now),
                "last_hour": {
                    **{
                        k: int(counts.get(k, 0))
                        for k in ("polls", "stored", "unchanged", "failed", "rejected", "flagged")
                    },
                    "flag_reasons": counts.get("flag_reasons", []),
                },
            }
        )
    return feeds


def ttc_dropouts_today(conn, now: datetime) -> dict:
    """Trip snapshots skipped today because most trains vanished (see docs/ttc.md)."""
    start = now.astimezone(TORONTO).replace(hour=0, minute=0, second=0, microsecond=0)
    row = conn.execute(
        """SELECT count(*) AS snapshots,
                  count(*) FILTER (WHERE EXISTS (
                      SELECT 1 FROM ops.ttc_record_issues i
                      WHERE i.snapshot_id = r.snapshot_id AND i.issue = 'feed_dropout'))
                    AS dropouts
           FROM ops.ttc_poll_runs r
           WHERE feed = 'trips_subway' AND status = 'stored' AND started_at >= %s""",
        (start,),
    ).fetchone()
    snapshots, dropouts = row["snapshots"], row["dropouts"]
    return {
        "snapshots": snapshots,
        "dropouts": dropouts,
        "pct": round(100 * dropouts / snapshots, 1) if snapshots else None,
    }


def bikeshare(conn, now: datetime) -> dict:
    runs = conn.execute(
        """SELECT max(collected_at) FILTER (WHERE status = 'succeeded') AS last_success,
                  count(*) FILTER (WHERE status = 'succeeded' AND collected_at > %(day)s)
                    AS succeeded_24h,
                  (SELECT count(*) FROM ops.ingestion_attempts
                   WHERE status = 'failed' AND started_at > %(day)s) AS failed_attempts_24h
           FROM ops.ingestion_runs""",
        {"day": now - timedelta(hours=24)},
    ).fetchone()
    checks = conn.execute(
        """SELECT check_name, passed, details FROM ops.quality_checks
           WHERE collection_id = (SELECT collection_id FROM ops.ingestion_runs
                                  WHERE status = 'succeeded'
                                  ORDER BY collected_at DESC LIMIT 1)
           ORDER BY check_name"""
    ).fetchall()
    success = runs["last_success"]
    expected = 96  # One collection every 15 minutes.
    return {
        "status": worst(
            verdict(success, LIMITS["bikeshare"], now),
            completeness(runs["succeeded_24h"], expected),
        ),
        "last_success": success,
        "age_seconds": _age(success, now),
        "succeeded_24h": runs["succeeded_24h"],
        "expected_24h": expected,
        "failed_attempts_24h": runs["failed_attempts_24h"],
        "quality_checks": [dict(c) for c in checks],
    }


def dbt(conn, now: datetime) -> dict:
    latest = conn.execute(
        """SELECT status, started_at, finished_at,
                  (SELECT count(*) FROM jsonb_array_elements(dbt_results) e
                   WHERE e->>'status' IN ('pass', 'success')) AS passed,
                  (SELECT count(*) FROM jsonb_array_elements(dbt_results) e
                   WHERE e->>'status' = 'warn') AS warned,
                  (SELECT count(*) FROM jsonb_array_elements(dbt_results) e
                   WHERE e->>'status' IN ('fail', 'error')) AS failed
           FROM ops.transformation_runs ORDER BY started_at DESC LIMIT 1"""
    ).fetchone()
    success = conn.execute(
        """SELECT max(finished_at) AS at FROM ops.transformation_runs
           WHERE status = 'succeeded'"""
    ).fetchone()["at"]
    return {
        "status": verdict(success, LIMITS["dbt"], now),
        "last_success": success,
        "age_seconds": _age(success, now),
        "latest": dict(latest) if latest else None,
    }


def weather(conn, now: datetime) -> dict:
    row = conn.execute(
        """SELECT (SELECT max(finished_at) FROM ops.weather_refreshes
                   WHERE status = 'loaded') AS last_success,
                  max(observed_at) AS latest_observation, count(*) AS hours
           FROM normalized.weather_hourly"""
    ).fetchone()
    latest = row["latest_observation"]
    return {
        "status": worst(
            verdict(row["last_success"], LIMITS["weather"], now),
            data_age_verdict(latest, WEATHER_DATA_OK, WEATHER_DATA_FAILING, now),
        ),
        "last_success": row["last_success"],
        "age_seconds": _age(row["last_success"], now),
        "latest_observation": latest,
        "data_age_seconds": _age(latest, now),
        "data_ok_seconds": round(WEATHER_DATA_OK.total_seconds()),
        "hours": row["hours"],
    }


def roads(conn, now: datetime) -> dict:
    row = conn.execute(
        """SELECT (SELECT max(finished_at) FROM ops.road_restriction_refreshes
                   WHERE status IN ('loaded', 'unchanged')) AS last_success,
                  count(*) FILTER (WHERE starts_at <= %(now)s AND ends_at > %(now)s)
                      AS in_effect
           FROM normalized.road_restrictions WHERE removed_at IS NULL""",
        {"now": now},
    ).fetchone()
    return {
        "status": verdict(row["last_success"], LIMITS["roads"], now),
        "last_success": row["last_success"],
        "age_seconds": _age(row["last_success"], now),
        "in_effect": row["in_effect"],
    }


def food_inspections(conn, now: datetime) -> dict | None:
    """DineSafe loads; None until the first refresh has been tried."""
    row = conn.execute(
        """SELECT (SELECT max(finished_at) FROM ops.food_inspection_refreshes
                   WHERE status IN ('loaded', 'unchanged')) AS last_success,
                  (SELECT count(*) FROM ops.food_inspection_refreshes) AS attempts,
                  (SELECT max(inspected_on) FROM normalized.food_inspections) AS latest,
                  (SELECT count(*) FROM normalized.food_premises) AS premises"""
    ).fetchone()
    if not row["attempts"]:
        return None
    return {
        "status": verdict(row["last_success"], LIMITS["food_inspections"], now),
        "last_success": row["last_success"],
        "age_seconds": _age(row["last_success"], now),
        "latest_inspection": row["latest"],
        "premises": row["premises"],
    }


def schedule(conn, now: datetime) -> dict:
    """TTC's static schedule: failing once the newest one has run out, since every comparison
    with the timetable then stops; a refresh that only fails is delayed until then."""
    row = conn.execute(
        """SELECT (SELECT max(service_end) FROM normalized.ttc_gtfs_versions) AS service_end,
                  (SELECT max(finished_at) FROM ops.ttc_static_refreshes
                   WHERE status IN ('loaded', 'unchanged')) AS last_success,
                  (SELECT error FROM ops.ttc_static_refreshes
                   ORDER BY refresh_id DESC LIMIT 1) AS last_error"""
    ).fetchone()
    end = row["service_end"]
    expired = end is None or now.astimezone(TORONTO).date() > end
    return {
        "status": "failing" if expired else verdict(row["last_success"], LIMITS["schedule"], now),
        "last_success": row["last_success"],
        "age_seconds": _age(row["last_success"], now),
        "service_end": end,
        "expired": expired,
        "last_error": row["last_error"],
    }


def regional(conn, now: datetime) -> dict | None:
    """Metrolinx's live feeds (transit.regional_live); None where no key is set and they
    have never been polled."""
    rows = conn.execute(
        "SELECT feed, succeeded_at, rows, error FROM ops.regional_polls ORDER BY feed"
    ).fetchall()
    if not rows:
        return None
    feeds = {
        r["feed"]: {
            "status": verdict(r["succeeded_at"], LIMITS[f"regional {r['feed']}"], now),
            "age_seconds": _age(r["succeeded_at"], now),
            "rows": r["rows"],
            "error": r["error"],
        }
        for r in rows
    }
    live = conn.execute(
        """SELECT count(*) AS trains FROM normalized.regional_live_trains
           WHERE NOT cancelled AND (reported_at > %(since)s OR delay_at > %(since)s)""",
        {"since": now - timedelta(minutes=3)},
    ).fetchone()
    return {
        "status": worst(*(f["status"] for f in feeds.values())),
        "feeds": feeds,
        "live_trains": live["trains"],
    }


def official_delays(conn) -> dict | None:
    """The latest check of TTC's own delay log, and how far that log reaches."""
    if conn.execute("SELECT to_regclass('ops.ttc_delay_refreshes') AS r").fetchone()["r"] is None:
        return None
    row = conn.execute(
        """SELECT finished_at, status,
                  (SELECT max(latest_delay_at) FROM ops.ttc_delay_refreshes
                   WHERE status = 'loaded') AS log_reaches,
                  (SELECT max(finished_at) FROM ops.ttc_delay_refreshes
                   WHERE status = 'loaded') AS last_loaded
           FROM ops.ttc_delay_refreshes ORDER BY refresh_id DESC LIMIT 1"""
    ).fetchone()
    return dict(row) if row else None


def _row_estimates(conn, tables: dict) -> dict:
    return {
        name: r["rows"]
        for name, table in tables.items()
        for r in conn.execute(
            """SELECT CASE WHEN to_regclass(%(t)s) IS NULL THEN NULL
                           ELSE greatest((SELECT reltuples FROM pg_class
                                          WHERE oid = to_regclass(%(t)s)), 0)::bigint
                      END AS rows""",
            {"t": table},
        )
    }


def compact(count: int) -> str:
    """Rounded down, so a published figure stays true as the count grows."""
    if count >= 1_000_000:
        return f"{count // 100_000 / 10:g}M+"
    if count >= 1_000:
        return f"{count // 1_000}K+"
    return str(count)


def project_stats(conn, now: datetime) -> dict:
    """The running totals quoted outside the site, such as the README badges."""
    counts = {name: rows or 0 for name, rows in _row_estimates(conn, STATS_TABLES).items()}
    row = conn.execute(
        """SELECT (SELECT coalesce(sum(trips), 0)::bigint
                   FROM normalized.bikeshare_trip_files) AS trips,
                  (SELECT min(first_seen_at) FROM normalized.ttc_train_stop_events) AS since"""
    ).fetchone()
    counts["bikeshare_trips"] = row["trips"]
    return {
        "collecting_since": row["since"],
        "days_collecting": (now - row["since"]).days if row["since"] else 0,
        "counts": counts,
        "display": {name: compact(count) for name, count in counts.items()},
    }


def data_volume(conn) -> dict:
    counts = _row_estimates(conn, VOLUME_TABLES)
    since = conn.execute(
        """SELECT (SELECT min(first_seen_at) FROM normalized.ttc_train_stop_events) AS ttc_since,
                  (SELECT min(collected_at) FROM normalized.collections) AS bikeshare_since,
                  pg_database_size(current_database()) AS database_bytes,
                  (SELECT max(version) FROM ops.schema_migrations) AS schema_version"""
    ).fetchone()
    return {"rows": counts, **dict(since)}


# Share of the server's disk in use at which the database is reported delayed, then failing.
# The database grows about 110 MB a day (December 2026), so 85% leaves weeks to act.
DISK_DELAYED = 0.85
DISK_FAILING = 0.92


def disk_health(usage=None) -> dict:
    """The server's disk, as the container sees it: its root file system is an overlay on
    the same disk as the database volume."""
    usage = usage or shutil.disk_usage("/")
    used = usage.used / usage.total
    status = "failing" if used >= DISK_FAILING else "delayed" if used >= DISK_DELAYED else "ok"
    return {
        "status": status,
        "disk_used_share": round(used, 3),
        "disk_free_gb": round(usage.free / 2**30, 1),
        "problem": f"The server's disk is {used:.0%} full ({usage.free / 2**30:.0f} GB free): "
        "clear Docker's build cache (docker builder prune) or add space (docs/deploy.md)."
        if status != "ok"
        else None,
    }


def database_health(conn, usage=None) -> dict:
    """Indexes left invalid, as an interrupted CREATE INDEX or REINDEX CONCURRENTLY leaves
    them: no query uses one, but every write still updates it. In December 2026 three such
    copies of the subway table's indexes had grown to 4.8 GB unnoticed. Also the disk."""
    invalid = [
        r["name"]
        for r in conn.execute(
            """SELECT n.nspname || '.' || c.relname AS name
               FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE NOT i.indisvalid ORDER BY 1"""
        )
    ]
    disk = disk_health(usage)
    index_problem = (
        f"{len(invalid)} invalid indexes, such as {invalid[0]}: drop them with "
        "DROP INDEX CONCURRENTLY (docs/deploy.md)."
        if invalid
        else None
    )
    return {
        "status": "failing" if invalid else disk["status"],
        "age_seconds": 0,
        "invalid_indexes": invalid,
        "disk_used_share": disk["disk_used_share"],
        "disk_free_gb": disk["disk_free_gb"],
        "problem": " ".join(p for p in (index_problem, disk["problem"]) if p) or None,
    }


def pipeline_status(conn, now: datetime) -> dict:
    feeds = ttc_feeds(conn, now)
    parts = {
        "bikeshare": bikeshare(conn, now),
        "dbt": dbt(conn, now),
        "weather": weather(conn, now),
        "roads": roads(conn, now),
        "schedule": schedule(conn, now),
        "database": database_health(conn),
    }
    regional_part = regional(conn, now)
    if regional_part:
        parts["regional"] = regional_part
    food_part = food_inspections(conn, now)
    if food_part:
        parts["food_inspections"] = food_part
    statuses = [f["status"] for f in feeds] + [p["status"] for p in parts.values()]
    overall = "failing" if "failing" in statuses else "delayed" if "delayed" in statuses else "ok"
    return {
        "overall": overall,
        "ttc": {"feeds": feeds, "dropouts_today": ttc_dropouts_today(conn, now)},
        **parts,
        "official_delays": official_delays(conn),
        "data": data_volume(conn),
    }


# The data tracker (#/data): what the site holds, by source. Collected sources grow every
# minute; their rows are PostgreSQL's live tuple counts, which follow inserts within
# seconds, and their rate is the last 24 hours' rows.
TRACKED = (
    # key, label, group, table, time column (collected sources only)
    ("subway", "Subway train visits", "collected", "normalized.ttc_train_stop_events",
     "first_seen_at"),
    ("surface", "Bus and streetcar stop passages", "collected",
     "normalized.ttc_surface_passages", "passed_at"),
    ("bikes", "Bike Share dock readings", "collected", "normalized.observations", None),
    ("polls", "Live feed polls", "collected", "ops.ttc_poll_runs", "started_at"),
    ("train_gaps", "Gaps between trains measured", "derived", "analytics.ttc_headways", None),
    ("surface_gaps", "Gaps between buses and streetcars measured", "derived",
     "analytics.ttc_surface_headways", None),
    ("food", "Food safety inspections", "loaded", "normalized.food_inspections", None),
    ("weather", "Hours of weather", "loaded", "normalized.weather_hourly", None),
    ("delays", "TTC subway delay log entries", "loaded", "normalized.ttc_official_delays",
     None),
    ("beaches", "Beach water samples", "loaded", "normalized.beach_samples", None),
)  # fmt: skip
# Loaded datasets stored as daily or per-file counts: the number of records they stand for.
SUMMED = (
    ("trips", "Bike Share trips",
     "SELECT coalesce(sum(trips), 0) AS n FROM normalized.bikeshare_trip_files"),
    ("requests", "311 service requests",
     "SELECT coalesce(sum(requests), 0) AS n FROM normalized.service_requests_daily"),
)  # fmt: skip
GROWTH_DAYS = 30


def data_totals(conn) -> dict:
    """Live row counts of the tracked tables and the database size: cheap, from statistics."""
    rows = conn.execute(
        """SELECT t.name, s.n_live_tup AS n
           FROM unnest(%s::text[], %s::text[]) AS t(name, tbl)
           LEFT JOIN pg_stat_user_tables s ON s.relid = to_regclass(t.tbl)""",
        ([k for k, *_ in TRACKED], [t[3] for t in TRACKED]),
    ).fetchall()
    row = conn.execute(
        """SELECT pg_database_size(current_database()) AS b,
                  (SELECT min(collected_at) FROM normalized.collections) AS since"""
    ).fetchone()
    return {
        "rows": {r["name"]: r["n"] or 0 for r in rows},
        "database_bytes": row["b"],
        "collecting_since": row["since"],
    }


def data_growth(conn, now: datetime) -> dict:
    """Rows added per Toronto day over the last GROWTH_DAYS for the collected sources, their
    rows in the last 24 hours, and the record counts of the summed datasets. Hourly."""
    today = now.astimezone(TORONTO).date()
    since = datetime.combine(today - timedelta(days=GROWTH_DAYS - 1), datetime.min.time(), TORONTO)
    day_ago = now - timedelta(days=1)
    queries = {
        key: f"""SELECT ({column} AT TIME ZONE 'America/Toronto')::date AS d, count(*) AS n,
                        count(*) FILTER (WHERE {column} >= %(day_ago)s) AS recent
                 FROM {table} WHERE {column} >= %(since)s AND {column} < %(now)s GROUP BY 1"""
        for key, _, group, table, column in TRACKED
        if column
    }
    queries["bikes"] = """SELECT (c.collected_at AT TIME ZONE 'America/Toronto')::date AS d,
                                 count(*) AS n,
                                 count(*) FILTER (WHERE c.collected_at >= %(day_ago)s) AS recent
                          FROM normalized.collections c
                          JOIN normalized.observations o USING (collection_key)
                          WHERE c.collected_at >= %(since)s AND c.collected_at < %(now)s
                          GROUP BY 1"""
    days = [today - timedelta(days=GROWTH_DAYS - 1 - i) for i in range(GROWTH_DAYS)]
    daily, per_day = {}, {}
    for key, sql in queries.items():
        found = {
            r["d"]: r for r in conn.execute(sql, {"since": since, "now": now, "day_ago": day_ago})
        }
        daily[key] = [found[d]["n"] if d in found else 0 for d in days]
        per_day[key] = sum(r["recent"] for r in found.values())
    summed = {key: conn.execute(sql).fetchone()["n"] for key, _, sql in SUMMED}
    return {"days": days, "daily": daily, "per_day": per_day, "summed": summed}


def page_views(conn, now: datetime, days: int = 30) -> dict:
    """Views by page over the last `days` Toronto days (ops.page_views)."""
    today = now.astimezone(TORONTO).date()
    rows = conn.execute(
        """SELECT page, sum(views)::int AS views, min(day) AS first
           FROM ops.page_views WHERE day > %s GROUP BY 1 ORDER BY 2 DESC, 1""",
        (today - timedelta(days=days),),
    ).fetchall()
    return {
        "days": days,
        "since": min((r["first"] for r in rows), default=None),
        "pages": [{"page": r["page"], "views": r["views"]} for r in rows],
    }


def data_tracker(totals: dict, growth: dict, now: datetime) -> dict:
    sources = []
    for key, label, group, _, _ in TRACKED:
        sources.append(
            {
                "key": key,
                "label": label,
                "group": group,
                "rows": totals["rows"].get(key, 0),
                "per_day": growth["per_day"].get(key),
            }
        )
    for key, label, _ in SUMMED:
        sources.append(
            {
                "key": key,
                "label": label,
                "group": "loaded",
                "rows": growth["summed"][key],
                "per_day": None,
            }
        )
    return {
        "as_of": now,
        "total_rows": sum(s["rows"] for s in sources),
        "collected_per_day": sum(s["per_day"] or 0 for s in sources),
        "collecting_since": totals["collecting_since"],
        "database_bytes": totals["database_bytes"],
        "sources": sources,
        "growth": {
            "days": growth["days"],
            "series": [
                {"key": k, "label": label, "values": growth["daily"][k]}
                for k, label, *_ in TRACKED
                if k in growth["daily"]
            ],
        },
    }
