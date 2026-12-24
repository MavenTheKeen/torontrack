# Torontrack

A free, ad-free live map of Toronto: transit in real time and how reliable it really is,
places to eat with their health inspections, what is on in the city today, and the
weather, built entirely on open data and tracked continuously since October 2026.

[![Try it live](https://img.shields.io/badge/Try_it_live-torontrack.skynetlab.duckdns.org-e8336d?style=for-the-badge)](https://torontrack.skynetlab.duckdns.org)
[![Verify pipeline](https://github.com/MavenTheKeen/torontrack/actions/workflows/ci.yml/badge.svg)](https://github.com/MavenTheKeen/torontrack/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[![Days collecting](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftorontrack.skynetlab.duckdns.org%2Fapi%2Fstats&query=%24.days_collecting&label=days%20collecting&color=e8336d)](https://torontrack.skynetlab.duckdns.org/#/pipeline)
[![Feed polls](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftorontrack.skynetlab.duckdns.org%2Fapi%2Fstats&query=%24.display.feed_polls&label=TTC%20feed%20polls&color=e8336d)](https://torontrack.skynetlab.duckdns.org/#/pipeline)
[![Train gaps measured](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftorontrack.skynetlab.duckdns.org%2Fapi%2Fstats&query=%24.display.train_gaps&label=train%20gaps%20measured&color=e8336d)](https://torontrack.skynetlab.duckdns.org/#/reliability)
[![Bus and streetcar gaps measured](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftorontrack.skynetlab.duckdns.org%2Fapi%2Fstats&query=%24.display.surface_gaps&label=bus%20and%20streetcar%20gaps&color=e8336d)](https://torontrack.skynetlab.duckdns.org/#/reliability)
[![Bike Share trips](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftorontrack.skynetlab.duckdns.org%2Fapi%2Fstats&query=%24.display.bikeshare_trips&label=Bike%20Share%20trips&color=e8336d)](docs/bikeshare.md)
[![Food inspections](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ftorontrack.skynetlab.duckdns.org%2Fapi%2Fstats&query=%24.display.food_inspections&label=food%20inspections&color=e8336d)](docs/food.md)

![The transit, food, city and weather maps in turn, then the Findings page](docs/screenshots/demo.gif)

**New in 1.3:** a 3D subway simulator with a live mode, a tested delay forecast, My trip, and
a redesign of every page ([release notes](docs/release-v1.3.md)).

![A train held on Line 1 in the simulator, then a trip from Eglinton to Jane played through](docs/screenshots/simulator.gif)

## Features

| Transit | Food |
| --- | --- |
| ![Live transit map](docs/screenshots/site-map.png) | ![Food map](docs/screenshots/map-food.png) |
| **City** | **Weather** |
| ![City map with rinks, pools, beaches and today's events](docs/screenshots/map-city.png) | ![Weather map with precipitation and air quality](docs/screenshots/map-weather.png) |
| **Line problems on the map** | **Day replay** |
| ![Line 1 on its track at Union, with buses and streetcars, those running bunched ringed](docs/screenshots/site-map-downtown.png) | ![Every Line 1 train over three hours as a time-distance chart](docs/screenshots/site-replay.png) |

### Transit
- A live map of TTC subway trains, buses and streetcars, GO Transit trains, and Brampton
  Transit, MiWay, YRT and Viva buses, and Bike Share stations, with smooth estimated
  motion between feed updates. Subway lines follow TTC's published track shapes.
- Stretches of line under a TTC service alert drawn on the map: red where there is no
  service, amber for delays or reduced service. Buses and streetcars running bunched are
  ringed.
- Station and stop panels with arrival predictions, the first and last train each way,
  elevator and escalator status, entrances, and service alerts, including Lines 5
  Eglinton and 6 Finch West.
- A trip planner for Toronto, Brampton, Mississauga and York Region, using live trip
  updates and a recommended departure time to arrive on time about nine times in ten.
  Step-free trips avoid stations with an elevator out of service, and rides that depend
  on the last train of the night are flagged.
- Reliability of every subway line and surface route: measured gaps between vehicles,
  delay incidents ranked by minutes lost, 90th percentile waits, scheduled trips that
  never ran, and a monthly report card.
- A day replay on the Reliability page and each subway line's page: every train on a line
  over three hours of any of the last 90 days, drawn as a time-distance chart with long
  gaps marked.
- A 3D simulator of Lines 1 and 2: hold a train and watch the gap, the bunching and the
  crowds spread down the line. Headways and run times are calibrated on measured trains;
  riders and crowding are simulated. A live mode shows where the trains are now, by
  estimate, and tries a delay on them ([simulator](docs/simulator.md)).
- A forecast of the longest gap while a Line 1 or 2 train is held up. On 18 days kept hidden
  until the end, it was closer than assuming that nothing happens or that every train is
  late ([forecaster](docs/forecaster.md)).
- My trip: the likely wait and arrival range between any two stations on Lines 1 and 2, with
  the ride followed in 3D. Saved trips stay on the device.
- A Status page with current service problems, a short weather brief (what to wear, rain
  or snow, strong wind, warnings), saved stations, stops and lines, and a calendar feed of
  planned subway closures to subscribe to.
- Line notifications in the browser, with no account, and a weekday morning check when
  a saved line runs worse than usual.

### Food
- A food map of about 14,000 restaurants, cafés, bars and bakeries, filterable by kind,
  each with its latest Toronto Public Health (DineSafe) inspection results.
- The year each place was first licensed at its address.
- Notable places from Wikidata marked on the map.

### City
- A City map of drop-in skating and swimming today at city rinks, pools and community
  centres, beach water quality, CaféTO patios, and today's events, with major venues
  highlighted.
- An Events page of concerts, games, shows and city festivals over two weeks, each with
  the nearest station, walking time, the last train home and any trouble on the line,
  filters for evenings and events nearby, and calendar files.
- Address cards with the next garbage, Green Bin and recycling collection, road work
  nearby, and recent 311 requests in the ward, saved in the browser only.

### Streets
- A Streets map with traffic measured from TTC bus and streetcar positions: each stretch
  between stops coloured by its speed now against its usual speed for the hour and day.
- Active Toronto Fire Services incidents (medical calls excluded) placed between their cross
  streets, Ontario 511 road events, City traffic camera images, serious-collision hotspots
  from ten years of Toronto Police Service records, and neighbourhood crime rates against
  the city average.
- Traffic on the way in on each bus and streetcar stop page, and a weather tip on the
  Status page when buses usually run slower in snow or rain.

### Weather
- A weather map with animated wind, drifting clouds, a twelve-hour precipitation forecast
  chosen hour by hour with a slider, the last hour of radar, and the Air Quality Health
  Index at each Toronto station on its official colour scale, with a key.
- A forecast card with conditions, warnings, an hourly chart, and what the data says the
  coming weather tends to do to Bike Share, subway delays, beaches and potholes.

### Arrival forecasts
- Torontrack's own subway, bus and streetcar arrival times. Each night a job learns how far TTC's countdown
  was off for each line or route, direction and time of day (and subway platform), tests the correction on a day
  it has not seen, and promotes it only if it beats both TTC's countdown and the live
  correction. Station and stop pages show the corrected time with a likely range, the map moves
  trains by it, and an Arrival forecasts page publishes each day's accuracy and every
  model tried ([features](docs/features.md#arrival-forecasts)).
- Bus and streetcar motion tuned nightly: a replay of the previous day decides how much
  of each street's live speed to blend into the usual pace, live only when it wins.
- A learned picture of normal service: the Status page flags subway gaps rarer than 98% of
  those measured at that hour, and routes whose streets run far below their usual speed.

### Findings
- A Findings page with analyses across the collected data, recomputed from the database:
  how rain affects Bike Share, how snow affects subway delays, the main causes of delays,
  how rain affects bus and subway service, when potholes are reported, beach safety after
  rain, inspection results by how long a place has been open, the routes whose buses bunch
  most, bus and streetcar service missing from the live feed, the stations whose elevators
  are out longest, downtown subway gaps on major event evenings, how far behind TTC's
  countdown trains arrive on each line, how much slower buses run in rain and snow and near
  major events, and the intersections with the most serious collisions. Each finding leads with its headline number.
- The year in data: the year's highlights from every source on one page.

### Public API and open data
- A Developers page listing about 40 public endpoints with live examples. Public
  endpoints, the open-data files, the closures calendar and line status badges can be
  read from other sites; sources whose terms do not allow passing data on stay site-only.
- Line status badges as SVG images for READMEs and other sites.
- Daily Parquet and CSV downloads, a live tracker of every record the site holds, and a
  pipeline page showing feed health and validation results.

### Platform
- An installable web app that opens saved pages offline, with each page showing how old
  its data is.
- Light and dark themes, a layout built for phones, and no third-party requests from the
  browser; map tiles, fonts and images are all served by the site itself.
- Every page checked in a phone-sized browser with accessibility tests on every push, and
  the live site checked from outside every 15 minutes.

See the [full feature list](docs/features.md) for details.

## Engineering highlights

- **Raw data stored before parsing.** Every feed response is stored before it is parsed.
  Validation and normalization are a separate step that can be re-run from the stored
  bytes, so a parser fix applies to history without refetching anything.
- **Visible validation.** Each TTC snapshot goes through more than a dozen checks that
  reject or flag records, and every rejected or flagged record is stored with its reason.
  The pipeline page shows, per feed, how many distinct records were rejected or flagged in
  the last hour and why.
- **Track shapes with stations placed in order.** Each station is placed at the nearest
  point of its line's GTFS shape at or after the previous station, so a line that doubles
  back, as Line 1 does at Union, keeps each station on its own side; trains are then
  placed by distance along the track.
- **Data-aware health checks.** A job that ran five minutes ago can still be
  loading day-old data or missing a third of its runs. Each check combines time since the
  last success, the share of expected runs completed, and the age of the newest record.
- **Tests on recorded responses.** More than 480 tests run on recorded TTC, Bike Share and
  city responses, including PostgreSQL integration tests and a full dbt build, in GitHub
  Actions on every push.

The whole stack (collectors, PostgreSQL, dbt, the web app and a self-hosted
OpenTripPlanner covering Toronto, Brampton, Mississauga and York Region) runs on one
two-core server.

## Data quality findings

Problems found in the source data, and how each is handled:

- **TTC trip IDs do not identify trains.** The same train usually gets a different
  `trip_id` on consecutive polls, so trains are tracked by vehicle label
  ([train identity](docs/ttc.md#train-identity-and-arrivals)).
- **The subway feed has no positions or arrival events,** only predictions. A platform
  counts as passed only if the train was due there when it was last listed.
- **The TTC feed sometimes returns no trains at all** (about one snapshot in ten on the
  first day of collection). These snapshots are skipped rather than read as a service
  outage ([validation](docs/ttc.md#validation)).
- **Realtime bus trip IDs do not join reliably to the schedule.** Vehicles are matched to
  route patterns by geometry and heading instead: 96% of the fleet in about 0.3 seconds.
- **Alert types contradict their text.** A planned closure can be marked
  `REDUCED_SERVICE` while the text says there is no service, so each alert's status is
  derived from both and the mismatch is flagged.
- **Metrolinx's live feeds mix buses and trains, and its GPS fixes beat its delays.**
  Only trips on the loaded rail lines are kept. Placing a train by its reported delay
  alone is off by a median of 229 m from its GPS fix, so the fix is projected onto the
  track instead ([live trains](docs/regional.md#live-trains)).
- **Neighbouring agencies disagree on time zones.** MiWay's schedule says
  `America/New_York`, the others `America/Toronto`; OpenTripPlanner refuses to build
  until one zone is set for the whole graph ([trip planner](docs/planner.md)).
- **The 2025 Bike Share ridership files** repeat the start station's name as the end
  station's name in 6.8 million of 7.8 million trips, so all joins use station IDs
  ([ridership](docs/bikeshare.md#ridership-every-trip)).
- **TTC alerts list every line at an interchange.** A Line 5 closure from Mount Dennis
  to Kennedy is also tagged with Lines 1 and 2, whose platforms are at its interchanges.
  An alert counts against the lines its text names.
- **TTC's official delay log** truncates station names to 22 characters and uses former
  names; 99.4% of incidents with a gap in service are still matched to a station
  ([delay log](docs/ttc.md#official-delay-log)).

More findings (road restriction JSON with unescaped backslashes, an events feed that
repeats each event once per date) are in the source documents.

## Open data

The collection is published daily as Parquet and gzipped CSV, free to reuse with
attribution: every observed subway headway, Bike Share dock availability every 15 minutes,
and every elevator and escalator outage TTC has reported, from 9 October 2026 onward. Files
are listed on the site's [Reliability page](https://torontrack.skynetlab.duckdns.org/#/reliability),
with row counts and SHA-256 checksums in
[index.json](https://torontrack.skynetlab.duckdns.org/data/index.json)
([dataset documentation](docs/datasets.md)).

## Decisions and tradeoffs

The TTC collector is a long-running process rather than a scheduled task, because it
polls every 10 seconds around the clock. Trains are tracked by vehicle label because trip
IDs change between polls. Map tiles are self-hosted, so the site needs no API key, sends
nothing about visitors to a third party and keeps a Content Security Policy with no
outside origins. Production runs a 60 MB scheduler instead of Airflow, which needed
1.1 GB on a server that also builds a 5 GB routing graph. The reasoning for these and
other choices is in [engineering decisions](docs/decisions.md).

## How it works

<img src="docs/architecture.svg" width="100%" alt="How Torontrack works: live TTC and agency feeds polled every 10 to 15 seconds and other sources on a schedule, stored in PostgreSQL and modelled with dbt, then served by FastAPI through Caddy to the site">

The moving dots show data flowing: fast where it is collected every few seconds, slower
where it is loaded on a schedule. The diagram is drawn by
[scripts/architecture_diagram.py](scripts/architecture_diagram.py).

Browsers only ever talk to this server, through Caddy; only the collectors and the scheduler
call the TTC, Metrolinx, the city and the other sources. A separate alerts process sends
subway line notifications to subscribed browsers and pipeline health alerts to the
operator. The stack is Python 3.12, PostgreSQL 16, dbt, FastAPI, MapLibre GL JS,
OpenTripPlanner 2.10, Caddy and Docker Compose, with Airflow 3 DAGs for local use. The
front end is plain HTML, CSS and JavaScript with no build step.

What the site does, page by page, is in [features](docs/features.md).

## Documentation

- **Overview:** [features](docs/features.md), [engineering decisions](docs/decisions.md),
  [running it locally](docs/development.md), [deployment](docs/deploy.md)
- **Sources:** [TTC](docs/ttc.md), [neighbouring agencies](docs/agencies.md),
  [regional trains](docs/regional.md), [Bike Share](docs/bikeshare.md),
  [road restrictions](docs/roads.md), [events](docs/events.md), [weather](docs/weather.md),
  [food inspections](docs/food.md), [curbside collection](docs/waste.md),
  [wards and 311](docs/neighbourhood.md), [skating and swimming](docs/recreation.md)
- **Site:** [site and API](docs/site.md), [street map](docs/map.md),
  [trip planner](docs/planner.md), [trip guidance](docs/navigation.md)
- **Analysis:** [findings](docs/findings.md), [reliability](docs/reliability.md),
  [metric definitions](docs/metrics.md), [open data](docs/datasets.md),
  [source verification](docs/source.md)
- **Operations:** [Airflow](docs/airflow.md), [phone alerts](docs/alerts.md),
  [Windows setup](docs/setup-windows.md), [demo walkthrough](docs/demo.md)

## Licence and data sources

The code is under the [MIT License](LICENSE). The data is not: each source below keeps
its own licence and terms, and anything derived from it carries its attribution.

- Toronto Transit Commission GTFS and GTFS-Realtime open data. Predictions may be
  inaccurate. This project is not affiliated with the TTC.
- [Bike Share Toronto](https://bikesharetoronto.com/) / Toronto Parking Authority (live
  availability and ridership). Cycling network, road restrictions, events, DineSafe food
  inspections and business licences: City of Toronto. Contains information licensed under the
  [Open Government Licence – Toronto](https://www.toronto.ca/city-government/data-research-maps/open-data/open-data-licence/).
- Regional trains: data used in this product or service is provided with the permission
  of Metrolinx. This project is not affiliated with Metrolinx.
- Brampton Transit, MiWay and York Region Transit open data, each under its agency's
  terms ([neighbouring agencies](docs/agencies.md)).
- Weather: Environment and Climate Change Canada. Contains information licensed under the
  [Open Government Licence – Canada](https://open.canada.ca/en/open-government-licence-canada).
- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)
  (ODbL); basemap tiles by [Protomaps](https://protomaps.com/). Map rendering by
  [MapLibre GL JS](https://maplibre.org/) (BSD-3-Clause). Trip planning by
  [OpenTripPlanner](https://www.opentripplanner.org/) (LGPL).
- Serious collisions and neighbourhood crime rates: Toronto Police Service, published by the
  City of Toronto under the Open Government Licence – Toronto. Traffic cameras and street
  intersections: City of Toronto, same licence.
- Active fire incidents: Toronto Fire Services, shown on the site only and not kept after
  an incident closes.
- Road events: Ontario 511, Ministry of Transportation of Ontario.
- Concerts, games and shows: Ticketmaster Discovery API.
- Notable places to eat: [Wikidata](https://www.wikidata.org/) (CC0).
