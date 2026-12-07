# Subway reliability analytics

dbt models turn observed train arrivals into headway and outage metrics. They run in the
same `dbt build` as the Bike Share models (every 15 minutes from Airflow locally), and
the public site's Reliability page and `/api/reliability` read them.

Reliability numbers describe this project's observations, which start when collection
started. They are estimates from predicted arrival times, not official TTC statistics.

## Models

| Model | Type | Contents |
| --- | --- | --- |
| `staging.stg_ttc_platforms` | view | Platforms of the newest static GTFS version, with line order and a terminal flag. |
| `staging.stg_ttc_arrivals` | view | Train visits marked passed, with station and service hour (hours since local midnight of the service day; can exceed 23 after midnight, like GTFS). |
| `staging.stg_ttc_collection_gaps` | view | Periods over 2 minutes without a new trip-update snapshot. |
| `analytics.ttc_headways` | incremental | Time since the previous train at the same platform and service day, with `implausible` (under 60 s), `spans_collection_gap` and `outside_service` (a train passed more than 10 minutes before the platform's first scheduled train or 30 minutes after its last, such as a work train before opening, so the gap spans the overnight closure) flags. Keeps history after train visits expire; each run rebuilds the last two service days. |
| `analytics.ttc_scheduled_service` | incremental | Scheduled trains per platform and service hour on each observed day, using the static GTFS version whose calendar covers that day. |
| `analytics.ttc_headway_reliability_hourly` | table | Observed versus scheduled headways per line, direction, day and hour, with the day type, that hour's weather (`dry`, `rain` or `snow`; null until Environment Canada publishes the hour) and the sums for excess wait time. |
| `analytics.ttc_station_reliability` | table | The same measures per platform and day, for ranking platforms. |
| `analytics.ttc_collection_gaps` | incremental | Every collection gap, kept after poll runs expire, for the report's coverage. |
| `analytics.ttc_service_days` | incremental | Day type of each observed service day (`weekday`, `saturday`, `sunday`, `holiday`) from TTC's calendar: a date whose regular service a calendar exception removes runs a holiday schedule. |
| `analytics.ttc_long_gaps` | table | Every long gap, once per pair of consecutive trains, with its excess over the scheduled headway. |
| `analytics.ttc_elevator_outages` | view | Elevator/escalator outages with durations. |

## Definitions

- **Measurable headway**: not at a terminal, not implausibly short, and not spanning a
  collection gap. Only these count in reliability metrics.
- **Regular headway**: at most 1.5 times the scheduled headway for that platform and hour.
- **Long gap**: more than twice the scheduled headway and more than the scheduled headway
  plus 5 minutes. The live site uses the same rule.
- **Delay (gap incident)**: long gaps on one line whose times overlap, in either
  direction, are one incident. A held train shows the same gap at every platform
  downstream, and a disruption usually delays several trains in both directions, so
  counting gaps would count one delay many times. Each incident is reported at the gap
  that ran furthest over its scheduled headway, and incidents are ranked by that excess,
  not by raw length: a 12-minute gap where trains are scheduled every 12 minutes is not a
  delay. The reliability page's "Delays today" column counts incidents by the hour they
  began, and "trains delayed" counts distinct trains (by direction) whose arrival ended
  one of the incident's long gaps.
- **Excess wait time (EWT)**: how much longer than the schedule promises a rider who
  arrives at a random moment waits on average. With observed headways h and scheduled
  headways s, the average wait is sum(h²) / (2 sum(h)) and the scheduled wait is
  sum(h × s) / (2 sum(h)); EWT is the difference. Uneven gaps raise it even when trains
  run as often as scheduled, which an average headway misses; it is the measure
  Transport for London reports for frequent services. The models store the three sums so
  any hours, days, lines or platforms combine exactly. EWT below zero means waits were
  shorter than scheduled.
- **Outage duration** runs from when this project first saw the alert to when it left
  the feed (or now, if still active). Outages already present when collection began are
  flagged `began_before_collection`; their durations are lower bounds.

## Detected delays (live)

`/api/status` adds a **detected** status, labelled "Possible delay, not confirmed by TTC",
only when TTC reports nothing for the line. A line is flagged when at least two adjacent
non-terminal platforms in one direction have had no train for longer than the long-gap
threshold, no train is due within a minute, predictions are fresh, and there was no
collection gap since the last train. The message names the platform with the longest
wait, e.g. "No southbound train at Bloor-Yonge in 11 min".

## Checking against TTC's own log

`analytics.ttc_delay_detection` pairs each incident in TTC's [official delay
log](ttc.md#official-delay-log) with what this project observed. It takes incidents with
a gap between trains, at a matched station and line, while the collector was running, and
finds the longest observed gap at that station and line (and direction, when the log gives
one) overlapping the incident: from 5 minutes before it to 5 minutes after the reported
gap. An incident counts as `detected` when the observed gap is at least 75% of the gap TTC
reported; observed gaps are measured between inferred arrivals, so they rarely match to
the minute. Incidents during a collection gap are marked `in_coverage = false`.

This answers how many of TTC's own incidents this project's data would have caught. The
reverse question, long gaps this project saw that TTC did not log, needs care: many short
holds are never logged. The model is empty until TTC publishes a month this project
collected (collection began 2026-10-09; October should appear in late November).

## Buses and streetcars

Bus and streetcar headways come from stop passages recorded from live positions
([stop passages](ttc.md#stop-passages)), at measurement stops about every 10 scheduled
minutes along each pattern, never at a terminal.

| Model | Grain |
| --- | --- |
| `stg_ttc_surface_passages` | One passage with its service day (04:00 to 04:00) and hour |
| `stg_ttc_vehicle_gaps` | Over 2 minutes without a new vehicle snapshot |
| `ttc_surface_scheduled` (incremental) | Scheduled vehicles per route, direction, measured stop and hour, from trip starts per pattern placed at the stop by the pattern's scheduled offset (one hour off for some trips near the top of an hour) |
| `ttc_surface_headways` (incremental) | Time since the previous vehicle of the route and direction at the stop, with that hour's scheduled headway; the same vehicle twice in a row (a loop) and gaps spanning a collection gap are flagged |
| `ttc_surface_reliability_daily` | Per route, direction and day: headways, bunched, long gaps and the excess-wait sums |
| `ttc_on_time_daily` (incremental) | Per route, direction, part of the day and completed day: the 90th percentile wait on frequent service and, for buses and streetcars, the 90th percentile of actual over scheduled ride time; one new day per build |
| `ttc_on_time_buffers` | The last 28 measured days of `ttc_on_time_daily`, for the [trip planner](planner.md#on-time-estimates) |
| `ttc_surface_delivery_daily` (incremental) | Per route, direction and day: the share of scheduled vehicles seen on the live feed, and hours with vehicles scheduled and none seen |
| `ttc_surface_trips_daily` (incremental) | Per route, direction and day: scheduled trips, those no vehicle reported running, and those reported for under half their scheduled length |

Only frequent service counts: hours where the schedule has a vehicle at least every 15
minutes, and headways of at most 2 hours, because a longer one is a route's break between
service periods (a peak express between rushes, a night route between nights) rather than
a wait. On less frequent routes riders time their trips to the timetable, so the gap
between buses is not their wait. **Bunched** is a headway under a quarter of the scheduled
one (vehicles arriving together); a **long gap** uses the subway rule. Excess wait time
uses the same sums. The report ranks routes with at least 300 measured headways.

Passage times are interpolated between position reports 20 to 75 seconds apart, so a
headway is good to about half a minute: fine against a 5- to 15-minute schedule, too
coarse to call two vehicles exactly together.

Scheduled service seen compares the vehicles scheduled past each measurement stop with
those observed passing it, over hours with no collection gap. Stops mostly undercount (a
vehicle near a terminal or on a branch can be missed), so a route's daily figure is the
upper quartile of its stops, and the report uses only directions with at least three
stops. In a check of 3,021 route-direction days from 15 October to 3 November 2026, the
median was 98% and the lower quartile 95%. Trips scheduled from 04:00 count toward the
next service day. Some routes still read low every day and the cause has not been
confirmed, so the report lists them as not seen rather than cancelled. A vehicle with its
tracker off or on a detour looks the same as one that did not run, and a route with no
passage all day has no row.

Since 6 November 2026 scheduled trips are also checked one by one
(`ttc_surface_trips_daily`): TTC's live trip IDs are those of the timetable, so a trip
that no vehicle reported from an hour before its scheduled start to an hour after its end
is counted as not seen. Only trips that started after collection began, ended at least an
hour before the newest report and do not overlap a collection gap count. On the first
evening measured (6 November, 17:00 to 03:00), 98.6% of 13,580 scheduled trips were
seen, and 99.3% of the trip IDs vehicles reported matched the timetable. Where trip data
exists, the report shows this count in place of the stop-based estimate; the monthly
report card still uses the estimate, which covers October.

Each scheduled trip is matched to the reported trips with one grouped join on trip ID.
The first version looked up each trip separately in an unindexed intermediate result,
which took about five minutes of every fifteen-minute build; the join returns the same
rows in about two seconds. In an outer join, `least()` and `greatest()` ignore the
missing side, so the overlap is only taken where a reported trip matched; otherwise an
unseen trip would count as fully run.

Days with and without road restrictions along each route are compared in
`ttc_surface_closure_effect`; see [road restrictions](roads.md#closures-and-bus-reliability).

## Day replay

`#/reliability/replay` (the Day replay view of the Reliability page; each subway line page links to it for that line) draws a time-distance chart of every subway train on one line and direction for
three hours of any day in the last 90 (the arrivals' retention), from `/api/replay`
(`src/transit/web/replay.py`). Rows are stations in the line's direction-0 order, so both
directions read the same way; each polyline is one train's completed arrivals, broken
where it jumps over 3 stations or 15 minutes. A gap between trains at a station is marked
in red when it is over twice that station's median gap in the window and over 8 minutes.
Play moves a cursor across the window in 30 seconds and counts the trains on the line.
Without a day the server shows yesterday, by its own clock. Responses are cached for 10
minutes in a cache of at most 64 windows.

## Monthly report card

`#/reliability/card` shows each finished month (`src/transit/web/report_card.py`). Lines,
the bus and streetcar network and routes with at least 300 measured gaps are graded by excess
wait time: A up to 30 seconds, B up to 60, C up to 120, D up to 240, F beyond that. The same
scale applies to every mode, and less frequent routes find it harder to score well. A month
with fewer than 10 measured days is not graded. The
scale is this project's choice, not a TTC or industry standard. TTC's delay log is compared
once it covers the month; it is usually published some time after the month ends.

## Changing incremental models

`ttc_headways`, `ttc_scheduled_service`, `ttc_service_days` and `ttc_collection_gaps` are
incremental, so they keep history after the train visits (90 days) and poll runs
(30 days) they are built from expire. With `on_schema_change: fail`, a build stops
rather than silently mixing old and new columns. After changing their
columns, rebuild once with `transit transform --full-refresh` (recorded in
`ops.transformation_runs` like any build). A full refresh rebuilds headways from the
train visits still retained (90 days), so history older than that would be lost; past
that point, add the column with a migration-style `ALTER TABLE` and backfill instead.

## Tests

Structural tests (unique keys, not null, accepted values, relationships) and model
invariants (non-negative headways, consistent counts and percentiles) fail the build.
`ttc_implausible_headway_share` is a warning: it signals a change in TTC's feed without
failing the shared Bike Share build. `tests/test_ttc_dbt_integration.py` runs the real
dbt project on controlled arrivals, including a second incremental run.
