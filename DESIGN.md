# Torontrack design document

This document describes how Torontrack is built, why it is built that way, and where it is
weak. It is written from the code in this repository as of 8 December 2026. Statements
that could not be verified from the code or from the production database are marked
**(unverified)**. Figures from production were measured on that date unless stated
otherwise.

## Contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [Data flow from the TTC feeds to the map](#3-data-flow-from-the-ttc-feeds-to-the-map)
4. [Components](#4-components)
   - 4.1 [Collectors](#41-collectors)
   - 4.2 [Scheduled jobs](#42-scheduled-jobs)
   - 4.3 [Database schema](#43-database-schema)
   - 4.4 [dbt models](#44-dbt-models)
   - 4.5 [Web application and API](#45-web-application-and-api)
   - 4.6 [Front end](#46-front-end)
   - 4.7 [Map tiles and routing](#47-map-tiles-and-routing)
   - 4.8 [Alerts and notifications](#48-alerts-and-notifications)
   - 4.9 [Deployment](#49-deployment)
5. [Technology choices](#5-technology-choices)
6. [Real-time ingestion, refresh and storage](#6-real-time-ingestion-refresh-and-storage)
7. [Error handling and feed failure](#7-error-handling-and-feed-failure)
8. [Testing](#8-testing)
9. [Performance and scaling limits](#9-performance-and-scaling-limits)
10. [Known weaknesses and next improvements](#10-known-weaknesses-and-next-improvements)
11. [Interview questions and answers](#11-interview-questions-and-answers)
12. [What could not be verified](#12-what-could-not-be-verified)
13. [Repository guide: every folder and file](#13-repository-guide-every-folder-and-file)

---

## 1. Overview

Torontrack is a public website and data pipeline for Toronto transit and city data. It
polls the TTC's GTFS-Realtime feeds every 10 seconds, stores every response before
parsing it, turns predictions and vehicle positions into a normalized history in
PostgreSQL, and serves a live map of subway trains, buses, streetcars, GO trains and
neighbouring agencies' buses, with smooth estimated motion between feed updates. On top
of that history it measures reliability (gaps between trains, excess wait time, scheduled
trips that never ran), compares the project's own observations with the TTC's official
delay log, and joins transit with Bike Share, weather, events, road restrictions, food
inspections, traffic and other City of Toronto open data to produce "findings". The whole
system runs on one virtual machine as a set of Docker Compose services: two always-on
collectors, a small cron-style scheduler, a FastAPI web process, PostgreSQL 16, dbt for
the analytical models, a self-hosted OpenStreetMap basemap and an OpenTripPlanner routing
server. The site is a plain HTML, CSS and JavaScript single-page application with no
build step, no cookies and no third-party requests from the browser.

Size of the codebase (8 December 2026):

| Part | Size |
| --- | --- |
| Python application (`src/transit`) | about 20,800 lines in 80 modules |
| Tests (`tests`, `airflow/tests`) | about 10,100 lines; 518 pytest tests plus 14 Airflow DAG tests |
| Front end (`src/transit/web/static`) | about 9,400 lines of JavaScript and CSS |
| Schema | 2 baseline schema files and 48 numbered migrations, about 250 tables |
| dbt | 8 staging and 22 analytics models |
| HTTP endpoints | 61 routes in `src/transit/web/app.py` |
| Commits | 234 since 14 October 2026 (the repository was re-created that day; earlier history is not in this repository) |

---

## 2. Architecture

### 2.1 Component diagram

```mermaid
flowchart LR
  subgraph Sources["Public sources"]
    TTCRT["TTC GTFS-Realtime<br/>trips, vehicles, alerts"]
    TTCS["TTC static GTFS<br/>(Toronto Open Data)"]
    AG["Brampton, MiWay, YRT<br/>GTFS + GTFS-RT"]
    MX["Metrolinx GO<br/>GTFS + GTFS-RT (key)"]
    BS["Bike Share GBFS 3.0"]
    CITY["City of Toronto CKAN<br/>roads, events, DineSafe,<br/>cameras, KSI, crime, 311 ..."]
    ECCC["Environment Canada<br/>weather, radar, AQHI"]
    TM["Ticketmaster<br/>Discovery API (key)"]
    TFS["Toronto Fire<br/>active incidents"]
    OSM["OpenStreetMap<br/>Protomaps, BBBike"]
  end

  subgraph VM["One VM, Docker Compose"]
    TC["ttc-collector<br/>(always on, 10 s / 30 s)"]
    AC["agencies-collector<br/>(always on, 15 s)"]
    SCH["scheduler<br/>(cron-style jobs)"]
    DBT["dbt<br/>(run by the scheduler)"]
    PG[("PostgreSQL 16<br/>raw / normalized /<br/>staging / analytics / ops")]
    WEB["web<br/>FastAPI + uvicorn<br/>(read-only DB role)"]
    OTP["planner<br/>OpenTripPlanner 2.10"]
    TILES[["map-data volume<br/>PMTiles, GeoJSON,<br/>places.sqlite"]]
    OD[["open-data volume<br/>Parquet, CSV"]]
    AL["alerts<br/>(pipeline health,<br/>web push, uptime)"]
    BK["backup<br/>(daily pg_dump)"]
  end

  PX["Reverse proxy<br/>Caddy, TLS"]
  BR["Browser<br/>HTML/CSS/JS, MapLibre,<br/>service worker"]
  NT["ntfy / push services"]

  TTCRT --> TC
  AG --> AC
  TTCS & MX & BS & CITY & ECCC & TM & TFS --> SCH
  OSM --> SCH
  TC --> PG
  AC --> PG
  SCH --> PG
  SCH --> DBT --> PG
  SCH --> TILES
  SCH --> OD
  SCH -->|planner inputs| OTP
  PG --> WEB
  TILES --> WEB
  OD --> WEB
  OTP --> WEB
  WEB --> PX --> BR
  PG --> AL --> NT
  AL -->|"checks /api/lines"| PX
  PG --> BK
```

### 2.2 The main rule: browsers only talk to this server

Only the collectors and the scheduler contact outside sources. The browser fetches HTML,
JavaScript, map tiles, fonts and JSON from one origin. This is enforced by the Content
Security Policy (`default-src 'self'` and `connect-src 'self'`, set in the `protect`
middleware of `src/transit/web/app.py`). Two consequences follow:

1. Visitor load never reaches the TTC or the City. A thousand open maps cause the same
   number of TTC requests as one: six feeds, every 10 or 30 seconds.
2. Every third-party asset had to be brought in-house: the basemap (PMTiles), fonts,
   MapLibre GL JS, camera images (proxied through `/api/cameras/{id}.jpg`) and radar
   images (`/api/radar/{kind}/{epoch}.png`).

### 2.3 Layers in the database

| Schema | Written by | Purpose |
| --- | --- | --- |
| `raw` | collectors, loaders | Responses exactly as received (protobuf bytes, JSON, content hashes). |
| `normalized` | collectors, loaders | Validated, typed rows: schedules keyed by version, predictions, train visits, vehicle positions, stop passages, city datasets. |
| `staging` | dbt | Views that clean and join normalized tables. |
| `analytics` | dbt | Incremental tables and tables: headways, reliability, pace, delivery. |
| `ops` | everything | Poll runs, record issues, refresh logs, dbt test results, alert state, uptime checks, page-view counts. |
| `push` | web (through functions only), alerts | Web-push subscriptions. |

---

## 3. Data flow from the TTC feeds to the map

This section follows one subway prediction and one bus position from the TTC to a dot
moving on a visitor's screen.

### 3.1 Step by step: a subway train

1. **Poll.** `ttc-collector` (`transit.ttc.collector.run_forever`) holds a PostgreSQL
   advisory lock (`locks.TTC_COLLECTOR`) so only one collector runs per database. Every
   10 seconds it fetches the "fast" feeds (`trips_subway`, `vehicles`); every 30 seconds
   the alert feeds and the surface trip updates (`due_feeds` decides which are due).
2. **Fetch with limits.** `transit.http.FeedClient` uses a 5-second connect and 20-second
   read timeout, at most three attempts with exponential backoff, honours `Retry-After`
   up to 60 seconds, and refuses bodies over a per-call byte limit.
3. **Store raw first.** `store.store_snapshot` inserts the protobuf bytes into
   `raw.ttc_realtime_snapshots` with their SHA-256 and the feed header timestamp.
   `ON CONFLICT (feed, feed_timestamp) DO NOTHING` means a publication polled twice is
   stored once, so storage grows with the TTC's update rate rather than the poll rate.
   This insert commits on its own.
4. **Normalize in a separate transaction.** `store.normalize_snapshot` decodes the
   protobuf (`transit.ttc.realtime`, pure functions), validates each record against the
   active static GTFS version, and writes:
   - `normalized.ttc_current_predictions`: predictions from the newest snapshot only
     (an `UNLOGGED` table, rewritten constantly).
   - `normalized.ttc_train_stop_events`: one row per train visit to a platform, keyed by
     the train's vehicle label, because the TTC's `trip_id` changes between polls for the
     same train. A prediction within 10 minutes of an existing visit for the same train
     and platform updates that visit.
   - Arrival inference: a visit is marked `passed_at` at the first snapshot that no
     longer lists that platform, if the train was due within 2 minutes when last listed
     and was listed in the last 10 minutes. A platform dropped early is a withdrawn
     prediction, not an arrival.
   - Every rejected or flagged record becomes a row in `ops.ttc_record_issues`; every poll
     is a row in `ops.ttc_poll_runs`.
5. **Serve.** `GET /api/trains` (cached 5 seconds in the web process) gives each train's
   previous station index, next station index, predicted arrival and the scheduled run
   time of the segment.
6. **Draw.** The browser fetches `/api/trains` every 10 seconds
   (`TRAIN_REFRESH_MS` in `map-layers.js`). `motion.js` moves each train from the previous
   station toward the next over the scheduled run time so that it arrives at the predicted
   time, and holds it at the station until a refresh says it left. When new data moves an
   estimate, the difference is spread over the next 10 seconds instead of jumping.

### 3.2 Step by step: a bus or streetcar

1. The `vehicles` feed gives GPS positions, not predictions, and its trip and stop IDs do
   not match the published schedule. The collector stores the raw snapshot (kept for only
   one hour, because each is large) and writes current positions to the unlogged
   `normalized.ttc_vehicles`.
2. **Match by geometry** (`transit.ttc.matching`): each vehicle is snapped to the nearest
   point on one of its route's stop patterns, loaded from static GTFS by
   `transit.ttc.surface`, which streams `stop_times.txt` trip by trip and keeps only running
   sums per pattern.
3. **Stop passages** (`transit.ttc.passages`): comparing a vehicle's matched position with
   its previous one gives the stops it passed in between, each timed by linear
   interpolation. These go to `normalized.ttc_surface_passages` (5.0 million rows since
   13 October 2026). The same step now also feeds street-speed bins for the traffic layer
   (`transit.traffic`).
4. **Pace.** dbt's `analytics.ttc_surface_pace` turns 28 days of passages into each
   route's usual pace (timetable seconds covered per real second) per direction and hour.
   The web process reads it hourly (the `slow` cache).
5. **Serve.** `/api/vehicles` gives each vehicle's pattern, fractional stop position,
   report time, whether it is stopped, and its pace. `/api/patterns` (about 200 KB
   compressed, sent once per schedule version with an ETag) gives every pattern's stops and
   timetable times.
6. **Draw.** The browser moves each vehicle forward along its pattern at the usual pace
   from its last report, holds a stopped vehicle for 20 seconds first, stops moving it
   2 minutes after the report and fades it at 2.5 minutes. This estimator was chosen by
   replaying 45 minutes of recorded evening-rush positions (154,227 reports from 1,841
   vehicles, about 630,000 comparisons): it roughly halves the median position error at the
   delays visitors actually see (`docs/map.md`).

### 3.3 Sequence diagram

```mermaid
sequenceDiagram
  participant TTC as TTC GTFS-RT
  participant C as ttc-collector
  participant DB as PostgreSQL
  participant S as scheduler + dbt
  participant W as web (FastAPI)
  participant B as Browser
  loop every 10 s
    C->>TTC: GET trips/subway, vehicles/position
    TTC-->>C: protobuf
    C->>DB: INSERT raw snapshot (commit)
    C->>DB: normalize: predictions, visits, positions, passages (commit)
  end
  loop every 15 min
    S->>DB: dbt build (headways, pace, reliability)
  end
  loop every 10 s per open map
    B->>W: GET /api/trains, /api/vehicles
    W->>W: in-memory cache (5 s)
    W->>DB: read-only query on a cache miss
    W-->>B: JSON (gzip)
    B->>B: animate between refreshes (motion.js)
  end
```

---

## 4. Components

### 4.1 Collectors

There are two always-on collectors and one per-minute process.

**`ttc-collector`** (`transit.ttc.collector`, command `transit ttc-collect`)

- Feeds (`transit.ttc.sources`): subway trip updates, subway alerts, accessibility
  (elevator) alerts, the combined alerts feed (kept only for Lines 5 and 6), bus and
  streetcar vehicle positions, and surface trip updates, all from `gtfsrt.ttc.ca`.
- Cadence: predictions and positions every 10 seconds, alerts and surface trip updates
  every 30 seconds. The reasoning is in the module docstring: the TTC publishes new
  positions every 10 to 30 seconds, each already about 30 seconds old, so a slower poll
  adds its own interval of delay.
- Hourly retention, daily index compaction (`store.apply_retention`,
  `store.compact_event_indexes`), and a summary log line each hour.
- Errors written to logs are sanitized (`_safe_error`): only messages the project writes
  itself are logged in full, anything else is reduced to the exception type, because a
  driver error can contain a connection string.

**`agencies-collector`** (`transit.agencies`, command `transit agencies-collect`)

- Polls Brampton Transit, MiWay and York Region Transit vehicle positions every
  15 seconds. Their static GTFS is loaded daily like the TTC's.

**Live regional trains** (`transit.regional_live`)

- Metrolinx GTFS-Realtime, which needs a key. Without a key nothing is polled and GO
  trains are placed by timetable alone.

**Bike Share** (`transit.bikeshare`)

- GBFS 3.0, collected every 15 minutes by the scheduler's `reliability` job (not an
  always-on process). Discovery, station information and station status are separate raw
  feeds that commit independently. Station metadata is versioned and payload bodies are
  content-addressed; this cut storage from 36.4 MB to 8.0 MB for the same data
  (`docs/decisions.md`).

**City and other loaders**

Each is a function behind a `transit <name>-refresh` command, run by the scheduler. They
share a pattern: fetch, parse into rows, replace or upsert in one transaction, and log the
outcome to an `ops.*_refreshes` table. Examples: road restrictions (every 10 minutes),
fire incidents and Ontario 511 (every 5 minutes), weather now (every 6 minutes), hourly
weather, Ticketmaster (every 6 hours), and daily loads of schedules, DineSafe, business
licences, waste collection, 311, recreation, traffic cameras, serious collisions and
neighbourhood crime rates.

### 4.2 Scheduled jobs

Production runs `transit.scheduler` (command `transit schedule`) instead of Airflow. It
is a small loop that runs `transit` subcommands on cron expressions in UTC, at most one
instance of each job at a time, with retries and per-job timeouts. The Airflow DAGs in
`airflow/dags` describe the same jobs and are kept for local use; a test
(`tests/test_scheduler.py`) and the Airflow import test keep the two in step.

| Job | Schedule (UTC) | What it runs |
| --- | --- | --- |
| `reliability` | every 15 min | Bike Share collection, TTC replay of pending snapshots, quick dbt run (models only) |
| `transform_nightly` | 10:37 UTC | Full dbt build: every model, including those tagged `nightly`, and every data test |
| `road_incidents` | every 5 min | Toronto Fire incidents, Ontario 511 events |
| `weather_now` | every 6 min | ECCC city page, radar frames, forecast grid |
| `road_restrictions` | every 10 min | City road restrictions, matched to routes |
| `weather_hourly` | hourly at :20 | ECCC hourly observations, AQHI |
| `ticketed_events` | every 6 h | Ticketmaster events |
| `ttc_static_gtfs`, `regional_schedule`, `agency_schedules` | daily 09:00-09:20 | Static schedules |
| `open_data_export` | daily 09:30 | Parquet and CSV files |
| `bikeshare_trips`, `city_events`, `ttc_official_delays` | daily | City open-data loads |
| `food_inspections`, `waste_collection`, `service_requests`, `recreation` | daily | City open-data loads |
| `planner_data` | daily 10:20 | Inputs for OpenTripPlanner |
| `bike_forecast` | daily 08:15 | Typical dock availability by hour |
| `street_safety` | daily 11:30 | Cameras, KSI collisions, crime rates, intersections |

There are 22 jobs in all (`scheduler.JOBS`).

### 4.3 Database schema

PostgreSQL 16. The original schema files (`src/transit/ttc/schema.sql`,
`src/transit/bikeshare/schema.sql`) are frozen baselines; every later change is a
numbered migration in `src/transit/migrations` (0001 to 0048), applied once, in order,
inside one transaction by `transit init-db`, and recorded in `ops.schema_migrations`.
Migrations are serialized with an advisory lock (`locks.SCHEMA_MIGRATION`).

Key tables by purpose:

| Area | Tables (examples) | Notes |
| --- | --- | --- |
| TTC raw | `raw.ttc_realtime_snapshots` | Protobuf bytes, SHA-256, feed timestamp, entity count. Unique on `(feed, feed_timestamp)`. |
| TTC schedule | `normalized.ttc_gtfs_versions`, `ttc_routes`, `ttc_stops`, `ttc_line_stops`, `ttc_trips`, `ttc_stop_times`, `ttc_calendar*`, `ttc_surface_routes`, `ttc_surface_stops`, `ttc_surface_patterns`, `ttc_surface_pattern_stops` | Keyed by `feed_version` = SHA-256 of the zip. A new schedule never rewrites old rows. |
| TTC live state | `ttc_current_predictions`, `ttc_vehicles`, `ttc_surface_predictions` | `UNLOGGED` (migration 0019): no write-ahead log, emptied after a crash, refilled in one poll. |
| TTC history | `ttc_train_stop_events`, `ttc_alerts`, `ttc_alert_versions`, `ttc_surface_passages`, `ttc_surface_trips` | Visits, every alert version, stop passages. |
| TTC ops | `ops.ttc_poll_runs`, `ops.ttc_record_issues`, `ops.ttc_static_refreshes` | One row per poll; one row per rejected or flagged record. |
| Bike Share | `raw.payload_bodies`, `raw.feed_payloads`, `normalized.collections`, `station_versions`, `observations_compact` | Content-addressed bodies, versioned stations. |
| Traffic (new) | `ttc_segment_speeds`, `ttc_segment_speed_usual`, `ttc_area_speeds`, `ops.ttc_speed_rollup` | 15-minute bins, usual by day type and hour. |
| City data | `road_restrictions`, `city_events`, `food_inspections`, `ksi_collisions`, `neighbourhood_crime`, `traffic_cameras`, `fire_incidents`, ... | Each with an `ops.*_refreshes` log. |
| Site | `ops.page_views`, `ops.site_checks`, `push.subscriptions` | Counts per page and day only; subscriptions written through functions. |

Retention (`config.py`, overridable by environment):

| Data | Kept |
| --- | --- |
| Raw TTC snapshots | 3 days (vehicle snapshots 1 hour) |
| Train visits (`ttc_train_stop_events`) | 90 days |
| Poll runs | 30 days |
| Stop passages | 90 days (the same window as train visits) |
| Analytics tables (headways, reliability) | kept indefinitely after the source rows expire |
| Bike Share observations | kept indefinitely (no retention yet) |

Production database size: 7.4 GB. Largest tables: `normalized.observations` (Bike Share,
1.2 GB), `ttc_train_stop_events` (1.2 GB), `raw.road_restriction_responses` (551 MB),
`analytics.ttc_surface_headways` (519 MB), `ttc_surface_passages` (404 MB).

### 4.4 dbt models

dbt-core 1.11 with dbt-postgres 1.9, in its own locked environment (`dbt/pyproject.toml`).
`transit transform` runs `dbt build` under an advisory lock (`locks.DBT_TRANSFORM`) and
stores each test outcome and each node's run time in `ops.transformation_runs`, so slow
models can be ranked with SQL. That record found one model taking 291 of a 302-second
build; rewriting a per-trip lookup as a join brought it to about 2 seconds. It later found
the 15-minute build at 284 seconds, so the database was rebuilding about a third of the
time. Three changes brought that down. A collector-outage view was being recomputed once
for each of 508 incidents in `ttc_delay_detection` (120 seconds; 4 with the view computed
once). The data tests, which scan the full Bike Share history, and the two models that
read weeks of history and change daily (`ttc_surface_pace`, `ttc_delay_detection`, tagged
`nightly`) moved to a nightly full build: the 15-minute job runs `dbt run --exclude
tag:nightly` (`transit transform --quick`). dbt runs four threads instead of two.

| Layer | Models | Examples |
| --- | --- | --- |
| `staging` (views) | 8 | `stg_ttc_arrivals` (visits marked passed, with service hour), `stg_ttc_platforms`, `stg_ttc_collection_gaps` (over 2 minutes without a new snapshot), `stg_ttc_surface_passages`, `stg_weather_hourly`, `stg_station_observations` |
| `analytics` (incremental and tables) | 22 | `ttc_headways` (incremental; rebuilds the last two service days), `ttc_scheduled_service`, `ttc_headway_reliability_hourly` (observed vs scheduled headways, with weather), `ttc_long_gaps`, `ttc_delay_detection`, `ttc_surface_pace`, `ttc_surface_pace_hourly`, `ttc_surface_delivery_daily`, `ttc_on_time_buffers`, `station_hourly` |

Definitions that the models and the live site share (`docs/reliability.md`):

- **Measurable headway**: not at a terminal, not under 60 seconds, not spanning a
  collection gap.
- **Long gap**: more than twice the scheduled headway and more than the scheduled headway
  plus 5 minutes.
- **Delay incident**: overlapping long gaps on one line, in either direction, are one
  incident, ranked by excess over schedule rather than raw length.
- **Excess wait time**: average wait sum(h^2) / (2 sum(h)) minus scheduled wait
  sum(h x s) / (2 sum(h)). The models store the three sums so any grouping combines
  exactly.

### 4.5 Web application and API

`transit.web.app:create_app` builds one FastAPI application, run by uvicorn as a single
process. It connects with a read-only database role (`transit_web`, created by
`db.ensure_readonly_role`: `default_transaction_read_only = on`, `SELECT` on the
`normalized`, `staging`, `analytics` and `ops` schemas, and `EXECUTE` on exactly two kinds
of writer function: push subscriptions and the page-view counter).

Endpoints (61 routes) by area:

| Area | Endpoints |
| --- | --- |
| Status and lines | `/api/status`, `/api/alerts`, `/api/lines`, `/api/lines/{route_id}`, `/api/stations/{key}`, `/api/last-trains`, `/api/agenda` |
| Live map | `/api/map`, `/api/trains`, `/api/surface`, `/api/vehicles`, `/api/patterns`, `/api/stops/{id}`, `/api/routes/{id}`, `/api/regional`, `/api/regional/trains`, `/api/regional/stations/{id}` |
| Streets | `/api/traffic`, `/api/stops/{id}/traffic`, `/api/cameras`, `/api/cameras/{id}.jpg`, `/api/collisions`, `/api/neighbourhoods/safety`, `/api/incidents`, `/api/roads` |
| City | `/api/events`, `/api/food/*`, `/api/waste`, `/api/street`, `/api/beaches`, `/api/patios`, `/api/recreation`, `/api/docks/{id}/*` |
| Weather | `/api/weather`, `/api/weather/today`, `/api/radar/{kind}/{epoch}.png`, `/api/air` |
| Analysis | `/api/reliability`, `/api/report`, `/api/report-card`, `/api/replay`, `/api/findings`, `/api/wrapped`, `/api/stats` |
| Planner | `/api/plan`, `/api/plan/status`, `/api/places` |
| Platform | `/api/pipeline`, `/api/uptime`, `/api/data`, `/api/datasets`, `/api/catalog`, `/api/view` (POST), `/api/push` (GET, POST), `/health`, `/sw.js` |

Mechanisms that apply to every endpoint:

1. **In-memory caches** (`TTLCache` in `app.py`): 15 seconds for most responses,
   5 seconds for train and vehicle positions, one hour for slow data. Concurrent misses
   on the same key wait for one computation ("single flight"). The one-hour cache
   rebuilds in a background thread and keeps serving the old value meanwhile, so no visitor
   waits for an hourly rebuild; a failed rebuild keeps the old value.
2. **Schedule-versioned responses** (`by_schedule`): the bus network and patterns (about
   800 KB compressed together) are built, encoded and gzipped once per schedule version and
   sent with an ETag; a returning browser gets a 304.
3. **Gzip** for bodies over 1 KB, at level 6 (half the CPU of level 9 for a body 2%
   larger, measured on the live vehicles response).
4. **Rate limiting**: a sliding one-minute window per client address, 120 requests by
   default (`WEB_RATE_LIMIT_PER_MINUTE`), then 429 with `Retry-After`; a lower separate
   limit for `/api/plan`.
5. **Security headers**: strict CSP (self only, no inline styles or scripts),
   `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`.
6. **Freshness**: each response carries `generated_at` and an attribution line. Line
   status says "degraded" when predictions are over 2 minutes old or alerts over 3 minutes
   old (`queries.PREDICTIONS_STALE`, `ALERTS_STALE`).
7. **API catalog**: `web/api_catalog.py` lists every public endpoint for the Developers
   page; a test fails if a GET endpoint is in neither the catalog nor the "site only" list.
   Sources whose terms do not allow redistribution (Ticketmaster, Metrolinx, Toronto Fire)
   are site-only.

### 4.6 Front end

Plain HTML, CSS and JavaScript in `src/transit/web/static`, with no framework and no build
step.

| File | Role |
| --- | --- |
| `index.html` | One page; loads every script with `defer`. |
| `js/boot.js` | Hash router (`#/map`, `#/line/1`, `#/stop/1234` ...), Explore page, refresh loop. |
| `js/core.js` | Shared helpers (`el`, `api`), Status page, weather icons. |
| `js/shared.js` | Helpers the pages and the map share, the stop page, and loading the map's scripts when a map is first opened. |
| `js/transit-pages.js`, `pages.js`, `planner.js` | Line, station, reliability, findings, data and planner pages. |
| `js/map-view.js`, `map-layers.js`, `map-streets.js` | The map: kinds (Transit, Food, City, Streets, Weather), layers, panels, legend. |
| `motion.js` | Vehicle motion between refreshes (tested from Python with Playwright). |
| `sw.js` | Service worker: caches the shell; offline copies of saved pages. |
| `js/simulator*.mjs` | The Line 1 and Line 2 simulators and My trip, loaded only when opened (`docs/simulator.md`). |
| `js/subway-*.mjs`, `js/subway-learned.json` | The subway delay forecast and what it learned (`docs/forecaster.md`). |
| `vendor/` | MapLibre GL JS, the PMTiles protocol and three.js, served locally. |

Design choices visible in the code:

- All scripts share one global scope. Top-level names must be unique; a duplicate
  silently replaces the earlier function (this caused one bug during development).
- DOM is built with an `el()` helper and `textContent` only; API text is never parsed as
  HTML.
- The page refreshes every 20 seconds while visible (`REFRESH_MS`), keeping typed text,
  focus, open panels and scroll position. A failed refresh keeps the last data on screen
  with a notice.
- The service worker shell cache is versioned (`SHELL_CACHE`) and must be bumped whenever
  static files change. With a weak connection it waits up to 8 seconds, then shows the last
  saved copy of status, line, station and events pages, marked as not live. Moving
  vehicles and trip plans are never served from a saved copy.
- Reduced motion is respected: page transitions, map animations and weather-icon
  animations switch off.

### 4.7 Map tiles and routing

**Basemap.** `transit map-tiles` (`transit.maptiles`) cuts a Toronto extract from
Protomaps' daily OpenStreetMap build into one PMTiles file in the `map-data` volume. The
web process serves it at `/map-data/`, and the browser reads it with the PMTiles protocol
through HTTP range requests. No tile server, API key or third party is involved.

**Extra layers.** `transit osm-layers` reads BBBike's Toronto OSM extract with `osmium`
for subway entrances, parking and bike parking, and `transit.place_index` builds
`places.sqlite`, an address and place search index used by the trip planner box. The
City's cycling network is written as GeoJSON by `transit.bike_lanes`.

**Trip planner.** OpenTripPlanner 2.10 runs in its own container (`docker/planner.sh`).
`transit planner-data` downloads its inputs daily (TTC, GO and neighbouring agencies'
GTFS and the OSM extract). The graph build uses up to 7 GB of heap (`-Xmx7g`) and serving
3 GB (`-Xmx3g`); in production the planner uses about 3.1 GB. The web app proxies
`/api/plan` to it with a 12-second timeout, its own rate limit, and on-time estimates built
from observed delivery (`web/ontime.py`, `analytics.ttc_on_time_buffers`). Without the
planner, `/api/plan` answers 503 and the rest of the site works.

### 4.8 Alerts and notifications

The `alerts` process (`transit alerts`) runs once a minute and does three things:

1. **Pipeline health** (`transit.alerts`): the same checks as the public pipeline page
   decide whether each TTC feed, Bike Share collection and the dbt build is healthy. A
   component unhealthy for 3 minutes (`SUSTAIN`) sends one ntfy notification, and one more
   on recovery, so a single slow poll never pages anyone.
2. **Uptime** (`transit.uptime`): requests `/api/lines` through the public address, so the
   proxy, web process and database are all on the path, and stores the result for the
   90-day availability chart. A separate GitHub Actions workflow checks `/health` from
   outside every 15 minutes and opens an issue when the site is down.
3. **Web push** (`transit.push`): sends encrypted (RFC 8291) and VAPID-signed (RFC 8292)
   notifications when a subscribed subway line's status changes, and a weekday commute
   check. The private key lives only in this process; the web process only records
   subscriptions through functions in the `push` schema.

### 4.9 Deployment

- **Packaging.** One application image (`Dockerfile`: Python 3.12 slim, uv, locked
  dependencies, non-root user 10001) runs every Python service with a different command.
  Base images come from `mirror.gcr.io` pinned by digest, after Docker Hub and Amazon's
  mirror rate limits broke CI.
- **Compose files.** `compose.yaml` (all services), `compose.prod.yaml` (read-only web
  login, Caddy with automatic TLS, daily backup container) and `compose.proxied.yaml`
  (production behind an existing reverse proxy on another host, which is the current
  setup). Profiles select optional services (`scheduler`, `planner`, `airflow`, `tools`).
- **Hardening.** Every app container drops all Linux capabilities and sets
  `no-new-privileges`; the web container has a read-only root filesystem with `/tmp` as
  tmpfs and mounts data volumes read-only; uvicorn trusts forwarded headers only from the
  proxy's address.
- **Secrets.** Files under `./secrets`, created by `deploy/make_secrets.sh`, mounted as
  Docker secrets and read through `*_FILE` environment variables in `config.py`. `.env`
  holds settings only.
- **Release.** `git pull && sh deploy/update.sh`: builds images, applies migrations
  (`init-db`), rebuilds dbt models, then restarts services and waits for the web health
  check.
- **CI.** GitHub Actions (`.github/workflows/ci.yml`): ruff lint and format, the full
  pytest suite against a real PostgreSQL with dbt and headless Chromium, a dependency audit,
  the Airflow DAG import test in a separate environment, and a Compose job that builds
  every image, starts PostgreSQL, builds dbt on an empty database, and starts the web,
  dashboard and Airflow services. `main` is branch-protected.

---

## 5. Technology choices

| Choice | Why | Trade-off |
| --- | --- | --- |
| **PostgreSQL for every layer** | One system for raw bytes, JSONB, normalized rows, analytics and operational logs. Advisory locks, `UNLOGGED` tables, `ON CONFLICT`, read-only roles and transactional DDL are all used directly. | One database is a single point of failure and the only scaling axis is the machine. |
| **Python 3.12, psycopg 3, httpx** | Strong GTFS-Realtime bindings, simple synchronous code; the collectors are I/O-bound and small. | Synchronous code means one process per collector rather than one async loop. |
| **A long-running collector, not scheduled tasks** | A 10-second poll as scheduled tasks would be over 20,000 process starts a day; Airflow is not built for sub-minute intervals. | The collector must manage its own retention, lock and health. |
| **A 60 MB scheduler instead of Airflow in production** | The DAGs only run CLI commands on cron schedules; Airflow used about 1.1 GB on a server that also builds a 5 GB routing graph. | No Airflow UI, history or backfill in production. The DAGs stay, tested, for local use. |
| **dbt for analytics** | Version-controlled SQL with tests and incremental models; the definitions of headways and gaps are readable as SQL. | A second Python environment; incremental logic needs care (late data, rebuild windows). |
| **FastAPI + uvicorn, single process** | Small, typed, fast enough with in-memory caches. A single process makes the in-memory cache and single-flight logic correct without shared state. | No horizontal scaling without moving the cache out of process. |
| **No front-end framework or build step** | Nothing to compile or upgrade; the CSP can forbid inline code; the page loads small files from one origin. | One global scope (name clashes are possible); no type checking; manual DOM code. |
| **MapLibre GL + self-hosted PMTiles** | No API key, no cost, no visitor data sent to a tile provider, and a strict CSP. | The basemap must be rebuilt by the project; styling is maintained by hand. |
| **OpenTripPlanner** | Mature multimodal routing that reads GTFS and OSM directly. | About 3 GB of memory at runtime and 7 GB to build the graph. |
| **Docker Compose on one VM** | Simple, reproducible, cheap; matches the project's size. | No automatic failover or rolling deploys. |
| **Recorded real responses in tests** | Tests reproduce real feed quirks (dropouts, changing trip IDs) without network access. | Recordings age; a format change in a source is only caught in production. |

---

## 6. Real-time ingestion, refresh and storage

### 6.1 Ingestion rules

1. **Raw first, always.** Every response is stored before it is parsed, in its own
   commit. A parser or validation fix can be replayed from stored bytes with
   `transit ttc-replay`, with no HTTP request.
2. **Store each publication once.** The feed header timestamp is unique per feed; the
   insert ignores duplicates. Bike Share bodies are content-addressed by hash.
3. **Normalize in a separate transaction.** Normalization replaces or upserts its rows
   atomically. A failed normalization leaves the raw row and the previous normalized state
   in place.
4. **Validate, do not guess.** Each record is accepted, accepted with a flag (a known
   source quirk), or rejected, and every flag or rejection is logged to
   `ops.ttc_record_issues`. Missing values stay `NULL`; they never become zeros.
5. **Version static data.** A schedule is identified by the SHA-256 of its zip. Old
   versions stay so that past observations remain joined to the schedule that was in force.

### 6.2 Refresh cadence end to end

| Stage | Interval | Source of the number |
| --- | --- | --- |
| TTC publishes vehicle positions | 10-30 s, each about 30 s old | collector docstring |
| Collector polls predictions and positions | 10 s | `collector.FAST_FEEDS`, CLI help |
| Collector polls alerts and surface trip updates | 30 s | collector docstring |
| Web cache for trains and vehicles | 5 s | `LIVE_SECONDS` |
| Browser refresh of trains and vehicles | 10 s | `TRAIN_REFRESH_MS` |
| Browser motion | every animation frame at street zoom; 50-250 ms otherwise | `docs/map.md` |
| Page data refresh | 20 s | `REFRESH_MS` |
| dbt run (models) | 15 min | scheduler `reliability` job |
| dbt build (models and tests) | daily | scheduler `transform_nightly` job, and every deploy |
| Usual pace read by the web | hourly | `slow` cache |

The worst-case age of a position on screen is therefore about: TTC lag (about 30 s) +
poll interval (up to 10 s) + web cache (up to 5 s) + browser refresh (up to 10 s), about
55 seconds. The motion estimator exists to hide this: it draws where the vehicle probably
is now, not where it was reported.

### 6.3 Storage volume

About 28,800 TTC poll runs a day were recorded in production (consistent with the 10 and
30 second cadences across six feeds after skips). The database is 7.4 GB after about eight
weeks of collection, with Bike Share observations and train visits the largest tables.
Retention keeps raw TTC protobuf for 3 days (1 hour for vehicle snapshots) and train
visits for 90 days; derived analytics tables keep their history after the source rows
expire, so the long-term report does not depend on raw retention.

---

## 7. Error handling and feed failure

### 7.1 What happens when a feed fails

| Failure | Behaviour |
| --- | --- |
| **Network error or 5xx** | `FeedClient` retries up to three times with exponential backoff. The poll run is recorded as failed in `ops.ttc_poll_runs`; the next poll is 10 or 30 seconds later. |
| **429 or long `Retry-After`** | Delays over 60 seconds end the attempt instead of retrying early. For Bike Share, the next allowed time is stored in `ops.source_backoff`, so a restarted process cannot ignore it. |
| **Oversized response** | Rejected at the byte limit before parsing. |
| **Malformed protobuf or schema** | Raised as a validation error; the raw row is kept; nothing normalized changes. |
| **Empty subway snapshot (feed dropout)** | About 1 in 10 snapshots on the first day listed no trains between two full ones. Such a snapshot is skipped and logged as `feed_dropout`, so the site is not blanked and no train is falsely marked as arrived. If the feed stays empty past 2 minutes, it is accepted (end of service or a real outage). |
| **Feed stops publishing** | Freshness checks mark the line status "degraded"; the site shows the data age; `alerts` notifies the operator after 3 minutes; the live delay detector refuses to run on stale data. |
| **Collection gap** | `stg_ttc_collection_gaps` records gaps over 2 minutes; headways spanning a gap are excluded from reliability metrics, so an outage of the collector is not reported as a TTC delay. |
| **Bike Share partial failure** | Each GBFS feed commits independently; a failed status fetch keeps discovery and metadata; a retry fetches only the missing feeds. A competing collection fails explicitly on the advisory lock. |
| **Daily loader fails** | The scheduler retries per job; the failure is in the job's `ops.*_refreshes` row and on the public pipeline page; yesterday's data stays in place because loads replace data only inside a successful transaction. |
| **Optional key missing** (Metrolinx, Ontario 511, Ticketmaster) | The refresh records `skipped`; the layer is empty or falls back (GO trains by timetable). Keys are masked in stored error messages. |
| **Database restart** | `UNLOGGED` current-state tables are emptied and refilled within one poll; logged history is intact. |
| **Web rebuild fails** | Hourly caches keep serving the previous value and retry later. Live endpoints return the error, and the browser keeps the last data on screen with a notice. |
| **Planner down** | `/api/plan` returns 503; nothing else is affected. |

### 7.2 Concurrency and safety nets

- Advisory lock IDs live in one module (`transit.locks`) because two features once shared
  an ID and a long-lived collector lock blocked every dbt build.
- A dead process releases its session lock automatically; the next run marks the
  interrupted attempt failed.
- Uniqueness constraints are the second line of defence behind the locks.
- Log messages from unknown exceptions are reduced to the exception type to avoid leaking
  connection strings.

---

## 8. Testing

### 8.1 What exists

| Layer | How it is tested |
| --- | --- |
| Parsing and validation | Unit tests on recorded real responses with controlled mutations (`tests/test_*`, fixtures in `tests/`). No test calls a live API except tests marked `live`. |
| Storage and SQL | Integration tests against a real PostgreSQL database whose name must end in `_test`; tables are truncated between tests (`tests/conftest.py`). Skipped locally without `TEST_DATABASE_URL`, always run in CI. |
| Migrations | Each migration is run against a database built at the previous schema. |
| dbt | `dbt build` in CI with column tests (`not_null`, `unique`, `accepted_values`) and 11 singular tests in `dbt/tests`. |
| Web API | FastAPI test client tests, plus a test that every GET endpoint is in the API catalog or marked site-only. |
| Front end | Headless Chromium (Playwright) loads every page at phone size, fails on console errors or failed requests, and runs axe accessibility checks; screenshots are kept as CI artifacts. `motion.js` has its own tests. |
| Scheduler and Airflow | The scheduler's jobs must match the Airflow DAGs; the DAGs are import-tested in a separate Airflow 3.4 environment. |
| Containers | CI builds every image, starts PostgreSQL, builds dbt on an empty database and checks web, dashboard and Airflow startup. |
| Production | `scripts/page_check.py` loads 23 page views of the live site; `scripts/motion_check.py` measures motion accuracy and smoothness against live data; the uptime workflow runs every 15 minutes. |

Counts: 518 pytest tests collected; locally 406 pass and 111 integration tests are
skipped without a database; CI runs all of them.

### 8.2 Gaps in testing

- No load test of the web process; capacity figures in section 9 are estimates.
- No contract test against live sources; a format change appears first in
  `ops.ttc_record_issues` or a failed refresh.
- The Ontario 511 parser is written from the documented field names and has not been run
  against a real response, because no key is configured **(unverified)**.
- JavaScript has syntax and browser tests but no unit tests apart from `motion.js`.

---

## 9. Performance and scaling limits

### 9.1 Measured in production (8 December 2026)

| Resource | Use |
| --- | --- |
| VM | 6 vCPUs, about 12 GB RAM, 99 GB disk (72% used) |
| PostgreSQL | about 3.4 GB RAM; database 7.4 GB |
| OpenTripPlanner | about 3.1 GB RAM |
| Web process | about 180 MB |
| TTC collector | about 110 MB, under 1% CPU |
| Agencies collector | about 64 MB, about 12% CPU at the moment of measurement |
| Scheduler, alerts, dashboard | 50-75 MB each |
| Live vehicles in the feed | about 1,600 |

### 9.2 Where the limits are

1. **Web throughput.** One uvicorn process. Because popular responses are cached for 5 to
   15 seconds and built once per key, database load is roughly constant in the number of
   visitors; the limit is the process's CPU for serializing and compressing responses and
   Python's single thread for request handling. The project has no load-test figure for
   requests per second **(unverified)**. Scaling out needs a shared cache (or a CDN in
   front of the cacheable endpoints) before adding workers, otherwise each worker repeats
   every computation.
2. **Database growth.** About 7.4 GB in eight weeks. Bike Share observations have no
   retention. At this rate the 99 GB disk lasts on the order of a year or two, but routing
   graphs, backups and images share it, so disk is the first hard limit.
3. **dbt build time.** The 15-minute run must finish inside its 12-minute timeout. It
   did not always: one model once took 291 seconds and was rewritten. The run now builds
   models only, without tests or the nightly models. As history grows, full-refresh
   models get slower; incremental models bound most of the work.
4. **Planner memory.** Building the routing graph needs about 7 GB heap. On a 12 GB
   machine that also runs PostgreSQL, a graph rebuild is the largest memory risk.
5. **Collector.** One process does all TTC polling and normalization. Normalizing a
   snapshot must finish well inside 10 seconds; at current volume it uses under 1% of a CPU,
   so this has large headroom.
6. **Browser.** About 1,500 vehicles are recomputed per frame in about 2 ms; only vehicles
   near the view are sent to the map renderer.

---

## 10. Known weaknesses and next improvements

### 10.1 Weaknesses

1. **Single machine, single database.** No replica, no failover. Backups are written to
   the same server; there are no off-server backups.
2. **Inferred, not observed, subway arrivals.** Arrival times are the last prediction
   before a platform drops out of the feed. This is the best the feed allows, but it is an
   estimate, and terminal stations need special handling.
3. **Lines 5 and 6 have no real-time data.** They are placed by timetable and have no
   reliability metrics.
4. **Bus matching is geometric.** Vehicles are snapped to their pattern's street path
   (from the GTFS shapes, for about 99% of scheduled trips) or, without one, to straight
   lines between stops; detours and short turns are unmatched until the vehicle rejoins a
   pattern.
5. **Street speeds are bus speeds.** The traffic layer measures buses and streetcars,
   including stops, not general traffic, and needs days of history before "usual" exists.
6. **In-process cache.** It forces a single web process.
7. **Global JavaScript scope.** Every script shares one namespace; a duplicate function name
   replaces another silently.
8. **Some sources are fragile.** The road-restriction feed is not always valid JSON; the
   fire feed has no coordinates and no stated licence (it is shown on the site only and not
   stored after an incident closes); 511 depends on a key that is not configured yet.
9. **No retention for Bike Share observations** and growing analytics tables.
10. **No authentication** on the Streamlit dashboard and Airflow; they are reachable only
    on localhost or through SSH.

### 10.2 What I would improve next, in order

1. **Off-server backups** and a tested restore, since the database is the only state that
   cannot be rebuilt from sources (raw feeds are not replayable from the TTC).
2. **Retention for Bike Share observations**, with daily summaries kept, to bound disk.
3. **A load test** of the cached endpoints to know the real capacity, then a CDN or shared
   cache in front of `/api/trains` and `/api/vehicles` if needed.
4. **JavaScript modules** (native ES modules, still with no build step) to remove the shared
   global scope.
5. **Source contract checks**: a daily job that fetches each source once and validates its
   shape, so a format change is caught before it reaches the collectors.
6. **Detour detection**: vehicles of one route repeatedly unmatched in the same place,
   flagged before TTC posts a detour.
7. **Partitioning** of the largest history tables by month, so retention is a partition
   drop instead of a large `DELETE`.

---

## 11. Interview questions and answers

**1. Why store raw responses before parsing them?**

Because a parser bug or a new validation rule should never cost data. Each raw snapshot
commits on its own, then normalization runs in a separate transaction. If normalization
fails, the raw row is still there and `transit ttc-replay` can rebuild normalized rows
from it without asking the TTC again. This mattered in practice: the rules for inferring
arrivals and skipping empty snapshots were refined after collection had started, and the
history could be rebuilt. Raw TTC protobuf is kept for 3 days (vehicles for 1 hour), which
is enough to replay after a fix but bounds disk.

**2. The TTC subway feed has no vehicle positions. How do you know when a train arrived?**

The feed lists, for each train, predicted arrivals at its next few platforms. I key visits
by the train's vehicle label, because the `trip_id` changes between polls for the same
train. A visit is marked passed when a snapshot no longer lists that platform, provided the
train was due there within 2 minutes when last listed and was seen in the last 10 minutes.
The last predicted time is the arrival estimate. If the platform reappears later, the mark
is withdrawn. Platforms dropped well before they were due are treated as withdrawn
predictions (short turns), not arrivals.

**3. What happens when the TTC feed briefly returns no trains?**

On the first day about 1 in 10 snapshots were empty between two full ones. Accepting them
would blank the map and mark every train due within 2 minutes as arrived, which would
produce fake headways. So an empty snapshot is stored raw, logged as a `feed_dropout`
issue, and otherwise ignored. If the feed stays empty for more than 2 minutes, it is
accepted, so the end of service or a real outage still shows within about 2 minutes.

**4. How do you avoid reporting your own collector outage as a TTC delay?**

Collection gaps (over 2 minutes without a new snapshot) are recorded as their own model.
Any headway that spans a collection gap is flagged and excluded from reliability metrics,
and the live delay detector only runs when predictions are fresh and there was no gap since
the last train. Delay incidents are also deduplicated: overlapping long gaps on a line are
one incident, ranked by how far they exceed the scheduled headway.

**5. Why did you replace Airflow with your own scheduler in production?**

The DAGs only ran CLI commands on cron schedules, but Airflow used about 1.1 GB of memory
on a machine that also needs about 7 GB to build the routing graph. The replacement runs
the same commands on the same schedules, one at a time per job, with the same retries and
timeouts, in about 60 MB. I kept the DAGs and test that the scheduler's job list matches
them, so the project still demonstrates Airflow and could move back.

**6. How does the site stay fast with many visitors on one small server?**

Three things. First, every response is cached in memory for 5 to 15 seconds, and
concurrent requests for the same key wait for one computation, so database load does not
grow with visitors. Second, data that changes only with a new schedule (the bus network,
about 800 KB compressed) is built and compressed once per schedule version and sent with an
ETag, so returning browsers get a 304. Third, slow analytics are rebuilt hourly in a
background thread while the old value is served. The limit is now a single Python process;
I have not load-tested it, so I would not claim a number.

**7. How do buses move smoothly on the map when positions only update every 10 to 30 seconds?**

Each bus is matched to its route's stop pattern, and the browser moves it forward from its
last report at the route's usual pace for that hour, measured from 28 days of stop
passages. A stopped bus is held for 20 seconds first; movement stops after 2 minutes and
the bus fades at 2.5. I chose this by replaying 45 minutes of recorded rush-hour data,
about 630,000 predictions, against alternatives; it roughly halved the median error compared
with showing the raw report. A pace that tries to meet the TTC's own predictions was tested
and was worse (87 m against 45 m median error).

**8. How is the web application kept from writing to the database?**

It connects as a separate login with `default_transaction_read_only = on` and only
`SELECT` on the data schemas. The only writes it can make are through two narrow database
functions: recording a push subscription a visitor asked for, and incrementing a page-view
count by page name and day. Containers also drop all Linux capabilities and the web
container's filesystem is read-only.

**9. Why self-host the map tiles?**

The site promises no third-party requests: no visitor IP addresses or locations go to a map
provider. Self-hosting also lets the Content Security Policy allow only the site's own
origin, and it costs nothing and needs no key. The basemap is one PMTiles file built from
Protomaps' daily OpenStreetMap extract and read by the browser with HTTP range requests, so
there is no tile server to run.

**10. What would you change if this had to serve the whole city reliably?**

Move the in-process cache to a shared layer or put a CDN in front of the cacheable
endpoints and run several web workers; add a PostgreSQL replica and off-server backups;
partition the large history tables by month so retention is cheap; and add contract checks
against each source. The pipeline's design (raw first, versioned schedules, data-based
health checks) would stay the same; the changes are about redundancy and capacity rather
than correctness.

---

## 12. What could not be verified

- The web process's maximum request rate: no load test exists.
- The Ontario 511 response format: the parser follows documented field names but has not
  seen a real response, because no key is configured.
- The licence of Toronto Fire Services' active incident feed: none was found, so the data is
  treated as site-only.
- The timing of the street-traffic and event-traffic findings: they appear only once enough
  days are processed, which had not happened at the time of writing.
- Commit history before 14 October 2026 is not in this repository.

---

## 13. Repository guide: every folder and file

This section lists every folder in the repository, what it contains and what part of the
system it serves. Line counts are approximate, taken from the code on 9 December 2026.

### 13.1 Top level

```
.
├── src/transit/        the application: collectors, loaders, scheduler, web API, front end
├── tests/              pytest suite and recorded real responses
├── dbt/                analytical SQL models (staging and analytics schemas)
├── airflow/            Airflow DAGs mirroring the production scheduler, for local use
├── dashboard/          Streamlit operator dashboard (localhost only)
├── deploy/             server setup, release, backup and reverse-proxy files
├── docker/             extra container definitions (planner, dbt)
├── scripts/            one-off and production check scripts, not part of the running system
├── docs/               feature and operations documentation, screenshots
├── secrets/            secret files mounted into containers (not in git)
└── .github/            CI, uptime check and Dependabot configuration
```

| File | Purpose |
|---|---|
| `README.md` | Public introduction: what the site does, screenshots, how to run it. |
| `DESIGN.md` | This document. |
| `SECURITY.md` | How to report a vulnerability and what the project protects. |
| `LICENSE` | Licence for the code. Data sources keep their own licences. |
| `pyproject.toml`, `uv.lock` | Python package definition (`transit`), dependencies pinned by `uv`, ruff and pytest settings. The `transit` command is declared here. |
| `.python-version` | Python 3.12, read by `uv`. |
| `Dockerfile` | The one application image used by every Python service (collectors, scheduler, web, alerts), each started with a different `transit` subcommand. |
| `compose.yaml` | All services, volumes and profiles for local and production use. |
| `compose.prod.yaml` | Production overrides: read-only web login, Caddy with automatic TLS, daily backup container. |
| `compose.proxied.yaml` | Production behind an existing reverse proxy on another host (the current setup). |
| `.env.example` | Every setting with its default; copied to `.env`. Settings only, never secrets. |
| `.dockerignore`, `.gitignore`, `.gitattributes` | Keep secrets, virtual environments and data out of images and git; fix line endings. |

### 13.2 `src/transit`: the application

One Python package. Each data source has its own module with the same shape: fetch, parse
into rows, write in one transaction, log the outcome to an `ops.*_refreshes` table. Pure
parsing functions are kept apart from database code so they can be tested without a database.

**Core and infrastructure**

| Module | What it does |
|---|---|
| `cli.py` | The `transit` command. Every service and scheduled job is a subcommand (`init-db`, `ttc-collect`, `transform`, `schedule`, `alerts`, `export`, and one `*-refresh` per source). |
| `config.py` | Reads all settings once at startup into one `Settings` object; secrets come from `*_FILE` paths. |
| `db.py` | Database connections, `init-db` (baseline schema plus migrations) and the read-only `transit_web` role. |
| `locks.py` | Every PostgreSQL advisory lock ID in one place, so two features can never share one. |
| `http.py` | `FeedClient`: timeouts, bounded retries with backoff, `Retry-After` handling and response size limits. |
| `scheduler.py` | The production job scheduler (22 jobs on cron expressions, one instance per job, retries, timeouts). |
| `transform.py` | Runs `dbt build` in its own environment under a lock and stores each test result and node time in `ops.transformation_runs`. |
| `alerts.py` | Pipeline-health checks once a minute; one ntfy message after 3 minutes unhealthy and one on recovery. |
| `uptime.py` | Requests `/api/lines` through the public address and records availability. |
| `push.py` | Encrypted, VAPID-signed browser notifications for subway line status and the weekday commute check. |
| `exports.py` | Daily Parquet and gzipped CSV files of the project's own data, each with a JSON description. |

**`src/transit/ttc`: TTC subway, buses and streetcars**

| Module | What it does |
|---|---|
| `sources.py` | The official TTC feed URLs. Only the collector uses them. |
| `collector.py` | The always-on collector: polls six feeds every 10 or 30 seconds, applies retention hourly, compacts indexes daily. |
| `realtime.py` | Decodes and validates GTFS-Realtime trip updates and alerts (pure functions, no database). |
| `store.py` | Stores raw snapshots, then normalizes them in a separate transaction: predictions, train visits, arrival inference, record issues. |
| `static_gtfs.py` | Parses the subway and light rail part of the static schedule; versions it by the zip's SHA-256. |
| `surface.py` | Parses buses and streetcars from the static schedule into routes, stops and stop patterns, streaming `stop_times.txt`. |
| `matching.py` | Snaps a vehicle's GPS position to the nearest point on one of its route's stop patterns, along the streets where the pattern's path is known. |
| `surface_shapes.py` | Fits each pattern's stops onto the GTFS shape most of its trips use and stores the street path, cut into stop-to-stop legs. |
| `passages.py` | Derives the stops a vehicle passed between two reports and times each one. |
| `delays.py` | Loads the TTC's official monthly subway delay log for comparison with the project's own measurements. |
| `schema.sql` | Frozen baseline schema for TTC tables. Later changes are migrations. |

**`src/transit/bikeshare`: Bike Share Toronto**

| Module | What it does |
|---|---|
| `parsing.py` | The GBFS 3.0 fields used; unknown fields stay in the raw payload. |
| `ingestion.py` | One collection (discovery, station information, station status) under an advisory lock; also replays stored payloads. |
| `store.py` | Content-addressed raw bodies, versioned station metadata, compact observations. |
| `trips.py` | Ridership files from City open data, reloaded only when a year's file changes. |
| `dashboard_data.py` | Read-only queries for the Streamlit dashboard. |
| `schema.sql` | Frozen baseline schema for Bike Share tables. |

**Forecasts and learning**

| Module | What it does |
|---|---|
| `forecast.py` | The project's own subway arrival times: learns how far the TTC's countdowns were off and corrects them; graded nightly. |
| `forecast_surface.py` | The same method for buses and streetcars, using measured stop passages. |
| `forecast_motion.py` | Tunes how vehicles move on the map by replaying the previous day against measured street speeds. |
| `normal_service.py` | Learns what normal service looks like from history and flags service running outside it. |
| `traffic.py` | Street speeds from bus and streetcar movement, in 15-minute bins with a usual value per day type and hour. |
| `bike_forecast.py` | Typical bikes and docks available at each station by hour. |

**Other transit sources**

| Module | What it does |
|---|---|
| `agencies.py` | Brampton Transit, MiWay and York Region Transit: static schedules and the 15-second position collector. |
| `regional.py` | GO Transit static schedule: lines, stations, track shapes, timetable positions. |
| `regional_live.py` | Live GO train positions from Metrolinx GTFS-Realtime (needs a key). |
| `planner.py` | Downloads OpenTripPlanner inputs daily and writes its configuration. |
| `places.py`, `place_index.py` | The address and place search used by the trip planner; `place_index.py` builds `places.sqlite`. |

**Map data**

| Module | What it does |
|---|---|
| `maptiles.py` | Cuts the Toronto basemap (PMTiles) from Protomaps' daily OpenStreetMap build. |
| `osm_layers.py` | Subway entrances, parking and bike parking from an OpenStreetMap extract. |
| `bike_lanes.py` | The City's cycling network as GeoJSON. |

**City and other open data** (each loaded by a `*-refresh` command)

| Module | What it does |
|---|---|
| `open_data.py` | Shared reader for the City of Toronto CKAN portal and load logging. |
| `roads.py`, `road_routes.py` | Road restrictions and closures, and the bus and streetcar routes each one lies on. |
| `fire.py` | Toronto Fire Services active incidents, placed by intersection. Site-only. |
| `ontario511.py` | Ontario 511 road events (needs a key; not yet run against a real response). |
| `cameras.py` | Traffic camera locations and image URLs (images proxied by the web process). |
| `collisions.py`, `safety.py` | Killed-or-seriously-injured collisions and neighbourhood crime rates from Toronto Police Service. |
| `neighbourhood.py` | City wards and 311 service requests, for "My street" and the findings. |
| `events.py`, `ticketmaster.py` | City festivals and events; Ticketmaster concerts, games and shows (site-only). |
| `food_inspections.py`, `food_licences.py`, `food_notable.py` | DineSafe inspections, food business licences, and notable places from Wikidata. |
| `waste.py` | Curbside collection areas and pickup days. |
| `recreation.py`, `beaches.py`, `patios.py` | Drop-in skating and swimming, beach water quality, CaféTO patios. |
| `weather.py`, `weather_now.py`, `weather_brief.py`, `air_quality.py` | Hourly observations, current conditions and radar, the plain-language brief, and the Air Quality Health Index. |
| `findings.py` | Puts sources side by side (transit with weather, events, roads, Bike Share) to produce the Findings page. |

**`src/transit/migrations`**

`0001` to `0048` numbered SQL files plus a `README.md`. Each file is one schema change, applied
once and in order by `transit init-db` and recorded in `ops.schema_migrations`. File names say what
they add, for example `0019_unlogged_current_state.sql`, `0034_site_checks_and_push.sql`,
`0042_forecast.sql`, `0045_normal_service.sql`.

### 13.3 `src/transit/web`: the API and the site

| Module | What it does |
|---|---|
| `app.py` | The FastAPI application: all routes, in-memory caches, gzip, rate limiting, security headers. |
| `queries.py` | Read-only SQL behind the subway, status, alerts and reliability endpoints. |
| `surface.py` | Bus and streetcar network, live vehicles and stop predictions. |
| `agencies.py`, `regional.py` | Neighbouring agencies and GO trains, in the same shapes as the TTC responses. |
| `access.py` | Station entrances, bike parking and elevator outages. |
| `planner.py`, `ontime.py` | Proxy to OpenTripPlanner, and how much earlier to leave to arrive on time 9 times in 10. |
| `pipeline.py` | Pipeline health read from the `ops` tables, shared by the public page and `alerts`. |
| `report.py`, `report_card.py`, `replay.py`, `wrapped.py` | The reliability report, the monthly report card, the day replay of one line, and the year summary. |
| `agenda.py` | The Events page: City events and Ticketmaster together. |
| `bikes.py` | Bike Share ridership per dock and network-wide. |
| `closures.py` | Planned subway closures as a calendar feed (`/calendar/closures.ics`). |
| `badges.py` | Small SVG status badges for other sites. |
| `api_catalog.py` | The list of public endpoints shown on the Developers page; a test keeps it complete. |

**`src/transit/web/static`: the front end** (served as-is, no build step)

| Path | What it does |
|---|---|
| `index.html` | The single page; loads every script with `defer`. |
| `app.css` | All styles, light and night themes. |
| `theme.js` | Applies the visitor's light or dark choice before the page draws. |
| `icons.js` | Line icons drawn on a 24-unit grid, used as inline SVG and map images. |
| `js/core.js` | Shared helpers (`el`, `api`), the Status page and weather icons. |
| `js/shared.js` | Helpers the pages and the map share, the stop page, and loading the map's scripts when a map is first opened. |
| `js/boot.js` | The hash router, the Explore page and the 20-second refresh loop. |
| `js/transit-pages.js`, `js/pages.js` | Line, station, reliability, findings, events, data and developer pages. |
| `js/planner.js` | The trip planner panel. |
| `js/map-view.js`, `js/map-layers.js`, `js/map-streets.js` | The map: its kinds (Transit, Food, City, Streets, Weather), layers, panels and legend. |
| `motion.js` | Moves trains and vehicles between refreshes. |
| `guidance.js` | Step-by-step trip guidance on the map. |
| `sw.js` | Service worker: shell cache (`SHELL_CACHE`) and offline copies of saved pages. |
| `manifest.webmanifest`, `icon*.png`, `icon.svg`, `apple-touch-icon.png` | Install-as-app metadata and icons. |
| `fonts/` | Barlow and Barlow Condensed web fonts with their licence (`OFL.txt`), self-hosted. |
| `map/fonts/` | Noto Sans glyph ranges used for map labels. |
| `js/simulator.mjs`, `js/simulator-engine.mjs`, `js/simulator-scene.mjs` | The subway simulator: its page, its model and its 3D view. |
| `js/simulator-trip.mjs`, `js/subway-trip.mjs`, `js/subway-forecast.mjs` | My trip, and the delay forecast it uses. |
| `vendor/maplibre-gl/`, `vendor/pmtiles/`, `vendor/three/` | MapLibre GL JS, the PMTiles protocol and three.js, served locally so no CDN is needed. |

### 13.4 `dbt`: analytical models

| Path | What it does |
|---|---|
| `dbt_project.yml`, `profiles.yml` | Project settings and the database connection (read from environment variables). |
| `pyproject.toml`, `uv.lock` | dbt's own locked Python environment, separate from the application's. |
| `models/sources.yml` | Declares the `normalized` and `ops` tables dbt reads. |
| `models/staging/` | 8 views (`stg_*`) that clean and join normalized tables: arrivals, platforms, collection gaps, vehicle gaps, surface passages, official delays, weather, station observations. |
| `models/analytics/` | 22 tables and incremental models: headways, scheduled service, reliability by hour and station, long gaps, delay detection, surface pace and delivery, on-time buffers, closure effects, Bike Share station summaries. `ttc.yml` and `schema.yml` hold their column tests. |
| `macros/` | `generate_schema_name` (models go to `staging` and `analytics` by name), `time_band`, `ttc_services`. |
| `tests/` | 11 singular SQL tests: invariants on headways and reliability, uniqueness checks, raw lineage, metadata coverage. |

### 13.5 `tests`

| Path | What it does |
|---|---|
| `conftest.py` | Fixtures; the database URL must end in `_test`, and tables are truncated between tests. |
| `ttc_helpers.py` | Small constructed TTC inputs using real stop IDs and names. |
| `fixtures/` | Recorded real responses: Bike Share GBFS JSON, a TTC alerts protobuf, an ECCC weather response, each with a README stating its origin. |
| `test_*.py` (75 files) | One file per module or feature. Names ending in `_integration` need PostgreSQL; `test_motion.py`, `test_simulator.py` and `test_pages.py` drive headless Chromium; `test_migrations.py` and `test_readonly_role.py` check the schema and the web role. |

### 13.6 Operations folders

| Path | What it does |
|---|---|
| `airflow/dags/` | 21 DAGs, one per scheduled job, each running the same `transit` subcommand as the production scheduler. |
| `airflow/Dockerfile`, `airflow/healthcheck.py` | The Airflow image and a health check stricter than Airflow's own. |
| `airflow/tests/test_dag.py` | Imports every DAG in an Airflow environment and checks its schedule and tasks. |
| `dashboard/app.py` | Streamlit dashboard for Bike Share data; no authentication, so it is reachable only on localhost or through SSH. |
| `deploy/server-setup.sh` | One-time setup of a fresh Ubuntu server. |
| `deploy/make_secrets.sh` | Creates the secret files in `./secrets`, moving any value still in `.env`. |
| `deploy/update.sh` | The release: build images, migrate, rebuild dbt, restart, wait for health. |
| `deploy/backup.sh` | Daily compressed `pg_dump` with a retention period; restore steps are in its header. |
| `deploy/Caddyfile` | Reverse proxy with automatic TLS and no access log. |
| `deploy/fix_sequences.sql` | Repairs table sequences after a restore. |
| `docker/planner.sh` | Builds the OpenTripPlanner graph when inputs change, then serves it. |
| `docker/transform.Dockerfile` | Image with dbt for the transform step. |
| `scripts/page_check.py` | Opens every page of the live site at phone size and reports errors. |
| `scripts/motion_check.py` | Measures map motion accuracy and smoothness against live data. |
| `scripts/capture_screenshots.py` | Captures README and docs screenshots and the demo GIF. |
| `scripts/architecture_diagram.py` | Draws `docs/architecture.svg`. |
| `scripts/browser_check.py`, `scripts/init_airflow_db.py` | Local dashboard smoke check; creates Airflow's separate metadata database. |
| `secrets/` | One file per secret (database passwords, API keys, VAPID key). Not in git; mounted as Docker secrets. |
| `.github/workflows/ci.yml` | Lint, full test suite with PostgreSQL and dbt, dependency audit, Airflow import test, Compose startup test. |
| `.github/workflows/uptime.yml` | Checks `/health` every 15 minutes and opens an issue when the site is down. |
| `.github/dependabot.yml` | Weekly dependency update pull requests. |

### 13.7 `docs`

| File | Topic |
|---|---|
| `features.md` | Tour of the public site, page by page. |
| `site.md`, `map.md`, `navigation.md`, `planner.md` | The web service and API, the map and vehicle motion, trip guidance, the trip planner. |
| `ttc.md`, `source.md`, `reliability.md`, `metrics.md` | TTC collection, the feeds as inspected before parsing, headway and outage definitions, Bike Share metrics. |
| `bikeshare.md`, `agencies.md`, `regional.md` | Bike Share, neighbouring agencies, GO trains. |
| `roads.md`, `events.md`, `food.md`, `waste.md`, `recreation.md`, `neighbourhood.md`, `weather.md`, `findings.md` | One file per city data source or feature. |
| `datasets.md` | The published open-data files. |
| `alerts.md` | Pipeline alerts, uptime and push notifications. |
| `deploy.md`, `development.md`, `setup-windows.md`, `airflow.md` | Running the project in production, locally, on Windows, and with Airflow. |
| `decisions.md` | Design decisions and the measurements behind them. |
| `demo.md` | A five-minute walkthrough for presenting the project. |
| `architecture.svg`, `screenshots/` | The README diagram and page screenshots. |
