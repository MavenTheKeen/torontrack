# What the site does

This page walks through the public site at <https://torontrack.skynetlab.duckdns.org>.
How each part is built is covered in the linked documents.

## Map

The map shows the subway with estimated train positions, every TTC bus and streetcar with
its route and heading, and more than 9,000 surface stops with arrival estimates. Brampton
Transit, MiWay and York Region Transit (including Viva) are shown the same way, so the map
runs from Mississauga to Keswick ([neighbouring agencies](agencies.md)).

Lines 5 Eglinton and 6 Finch West are drawn as lines, but the TTC publishes no live data
for them yet, so their trains are placed by the timetable. Regional trains between
Kitchener and Oshawa are placed from Metrolinx's live GPS reports and show how late each
one is, with cancellations and service alerts at each station ([regional trains](regional.md)).

Between data refreshes, vehicles keep moving: subway trains run toward their predicted
arrival at the next station, and buses and streetcars move along their route at that
route's usual pace for the hour. Checked against 630,000 later position reports, this
roughly halves the error of drawing each vehicle where it last reported
([map](map.md)). Zoomed out, trains become small dots and then disappear, and hidden
layers are not animated, which keeps the page light on a phone.

Close up, every subway station shows its entrances, which side of the street each is on,
and whether it is step-free. Optional layers add car parks and bike parking. Bike Share
docks show live bikes and free docks.

Location is optional. When it is switched on, the map lists the nearest stations, stops
and docks; the position stays in the browser and is never sent to the server.

Subway lines follow TTC's published track shapes. A stretch of line under a TTC service
alert is drawn as a band around the line: red for no service, with the line broken, and
amber for delays, reduced or modified service ([map](map.md#disrupted-stretches-of-line)).
Buses and streetcars running bunched are ringed. A small key explains the Bike Share
colours when docks are shown.

![Line 1 on its track at Union, with buses and streetcars, those running bunched ringed](screenshots/site-map-downtown.png)

The basemap is built from OpenStreetMap and served by the application itself, so the
browser makes no requests to a third-party map service.

| Trip planner | Station entrances |
| --- | --- |
| ![Directions from Casa Loma to 100 Queen St W, typed as a place and an address, with the travel modes to use](screenshots/site-planner.png) | ![Spadina station's entrances, each with its side of the street and whether it is step-free](screenshots/site-entrances.png) |

## Trip planner

Directions combine subway, streetcar, bus, regional train, Bike Share and walking across
Toronto, Brampton, Mississauga and York Region. Routing comes from a self-hosted
OpenTripPlanner built from five schedules (TTC, GO and UP Express, Brampton Transit,
MiWay, YRT) and an OpenStreetMap extract of the Golden Horseshoe. TTC, Brampton Transit,
MiWay and YRT rides use live times; regional trains use timetables
([trip planner](planner.md)).

The start and end can be typed as an address, a place, an intersection, a station or a
stop. On frequent TTC service, each trip says when to leave to arrive on time about 9
times in 10, from how those rides ran over the last four weeks
([on-time estimates](planner.md#on-time-estimates)). The search index is built from OpenStreetMap and served by the site, so planning
does not need the visitor's location. Each mode of travel can be switched off. Subway
rides name the entrance to use and the exit to take. Step-free trips use only accessible
stations, and a trip through a station with an elevator out of service carries the TTC's
alert. Rides that depend on the last train of the night, or one within 20 minutes of it,
are flagged ([last trains](planner.md)).

A planned trip can be followed step by step: walking turns, where to board, a live
arrival estimate while waiting for a TTC bus or streetcar, and the stops left on each
ride ([trip guidance](navigation.md)). The site can be installed to a phone's home screen.

| Trip guidance | Where Bike Share trips go |
| --- | --- |
| ![Guidance on foot to Dupont station, with the next turn and the arrival time](screenshots/site-guidance.png) | ![A Bike Share dock's trips by hour and its top destinations, drawn as lines](screenshots/site-bike-trips.png) |

## Service status

The status page lists current TTC disruptions, a diagram of each subway line with
estimated train positions, and arrivals at every station. When trains stop appearing at
consecutive platforms for much longer than the scheduled interval, the line is marked as
a possible delay, labelled as not confirmed by the TTC. Each station page lists today's
first and last train in each direction. Planned subway closures can be subscribed to as a
calendar feed (`/calendar/closures.ics`) from the Status page. The header shows how old
each page's data is and marks it when a source is behind.

The Status page is divided into sections (Outside, Lines, Alerts, Closures and Elevators)
with a row of links that jump to each. Each subway line is a card in the line's colour:
one row with today's hour-by-hour reliability when service is normal, and the full width
with TTC's message and anything this site detected when it is not.

Each line page opens with the line's status and five headline numbers: trains running
now, the scheduled interval, the longest gap right now, the share of regular gaps today
and the longest gap today with where it was. The two directions follow side by side, then
today's reliability hour by hour, the diagram of train positions, and links to the day
replay and the long-term report.

Stations, stops and lines can be saved with the Save button on their page or map panel.
Saved items head the status page with their next arrivals or line status. They are kept
in the browser's local storage (key `torontrack-saved`, up to 12 items) and are never
sent to the server.

With a weak or no connection (underground, for example), the status, line, station, stop,
reliability and events pages open from the copy saved on the last visit, marked with the
time it was saved and that its times are not live. The service worker waits up to 8
seconds for the network before using the copy. Moving vehicles, the map's data and trip
plans are never shown from a saved copy.

## Reliability

The reliability page shows today's worst delays on each line. Long gaps between trains
that overlap in time count as one delay, ranked by how many minutes they ran over the
scheduled gap; a 12-minute gap where trains are scheduled every 12 minutes is not a
delay. An hourly table compares each line with its schedule today and over the last week.

The long-term report measures excess wait time: how much longer riders wait than the
schedule implies, by line, time of day, platform and weather. It also covers bus
bunching, bus service on days with and without road closures, scheduled bus and streetcar
service that never appeared on the live feed, and elevator outage durations. TTC's official delay log is loaded for comparison
([reliability](reliability.md), [metric definitions](metrics.md)).

| Reliability report |
| --- |
| ![Extra wait by line and time of day](screenshots/site-report.png) |

The report card grades each finished month: every subway line, the bus and streetcar
network and the routes with the most and least extra wait, on this project's own scale, with
the change from the month before and TTC's delay log once published
([report card](reliability.md#monthly-report-card)).

The day replay (`#/reliability/replay`, a view of the Reliability page, also linked from each subway line page) draws every train on a line, in one direction, over three
hours of any of the last 90 days, as a time-distance chart: each train is a line from
station to station, and gaps over twice the station's usual and over eight minutes are
marked ([day replay](reliability.md#day-replay)).

![Day replay: every Line 1 train over three hours, with long gaps marked](screenshots/site-replay.png)

## Subway simulator and My trip

| Line 1 | Line 2 |
| --- | --- |
| ![A train held at Bloor-Yonge in the Line 1 simulator, with the gap ahead of it in red](screenshots/simulator.png) | ![The Line 2 simulator during a delay at Bloor-Yonge](screenshots/simulator-line-2.png) |
| **My trip** | **On a phone** |
| ![Eglinton to Jane: arrival range, likely wait and each step, beside the route in 3D](screenshots/simulator-trip.png) | ![My trip on a phone](screenshots/phone-trip.png) |

- **Simulation** (`#/simulator`, `#/simulator/2`): hold a train at a station and watch the gap
  travel, trains bunch and platforms fill. Times are calibrated on measured trains; riders are
  simulated ([simulator](simulator.md)).
- **Live:** where the trains are now, by estimate, with a delay to try on them. While a train
  is held up it forecasts the longest gap.
- **My trip** (`#/simulator/trip`): likely wait and arrival range for one journey on Lines 1
  and 2, followed in 3D. Trips can be saved on the device. It gives the usual way and does not
  suggest when to leave or another way, because neither passed its test
  ([forecaster](forecaster.md)).

The My trip pictures use the arrivals measured on 23 December 2026 at 5:42 p.m.

## Bike Share

Each dock shows live availability and a summary of its trips over the last twelve months:
departures by hour and its most common destinations, drawn on the map. The summaries
cover 21.5 million trips since January 2024 ([Bike Share](bikeshare.md)). The city's
cycling network is available as a map layer.

## Events and road restrictions

The events page lists the next two weeks of city festivals and community events, and
concerts, games and shows from Ticketmaster, each with the nearest station and walking
time. Large arena and stadium events are flagged because they crowd nearby stations.
Evening events list the last train home from their station, and any event can be added
to a calendar or filtered to evenings or to events near the visitor ([events](events.md)).

![The events page: today's events with filters by area and kind, and a day picker for two weeks](screenshots/site-events.png)

City construction zones and road closures are drawn on the map with the bus and streetcar
routes they affect ([road restrictions](roads.md)).

## Weather map

The map's fourth kind shows the next twelve hours of forecast precipitation, cloud and wind,
one hour at a time chosen with a slider, with clouds drifting and the wind drawn as moving
particles, or the last hour of rain and snow radar. It shows the
air quality at each Toronto station and opens the forecast, with an hourly chart and what
the findings say the coming weather tends to do ([weather map](weather.md#weather-map)).
The circles are the Air Quality Health Index, labelled on the map with a key to its
ranges, and the forecast panel explains what each range means.

![The weather map: forecast precipitation and the air quality at a station, with the key](screenshots/map-weather.png)

## Outside today

The Status page opens with a short weather brief (`/api/weather/today`) built from
Environment and Climate Change Canada's city page: the temperature, the condition, what
it feels like, today's high and tonight's low, and a few plain tips for the next 12
hours. The tips follow fixed thresholds so the same weather always gives the same advice:

- **Dressing:** from the feels-like temperature (ECCC's wind chill when the city page
  gives none): a jacket at 12°C or below, a warm coat at 5°C, a winter coat, hat and
  gloves at -5°C, more at -15°C and an extreme cold note at -28°C; water at 30°C and above.
- **Rain or snow:** when an hour in the next 12 has a 30% chance or more, with the kind
  (rain, snow, freezing rain or thunderstorms) from the forecast's wording and "likely"
  at 60% or more.
- **Wind:** gusts of 50 km/h or wind of 40 km/h and more; "very strong" from 70 km/h gusts.
- **Warnings:** any warning or statement in force, linked to Environment Canada.

Downtown's Air Quality Health Index follows, on the 1 to 10+ scale
([air quality](weather.md#air-quality)).

## City map

The map's third kind shows drop-in skating and swimming today at city rinks, pools and
community centres, with what is on now and next, beach water quality in season and CaféTO
patios, and today's events with major venues highlighted
([skating, swimming and beaches](recreation.md)).

![The city map: rinks, pools, beaches and today's events, with major venues ringed in yellow](screenshots/map-city.png)

## Streets map

The map's fourth kind is about the streets. Each option can be switched on or off from the
chips under the map switcher.

- **Traffic.** Every bus and streetcar position is placed on its route's pattern, and the
  distance covered between two reports is shared over the stop-to-stop stretches it
  crossed, with the time standing still counted against the stretch it stood on. The
  first and last stretch of a trip are left out, since layovers would read as congestion.
  Distances and times are summed in 15-minute bins; after 20 minutes a bin is added to the
  usual for that stretch, day type (weekday, Saturday, Sunday) and hour, and bins older
  than two days are dropped. A stretch is coloured by its speed over the last 30 minutes
  (at least 3 reports and 90 seconds) against its usual (at least 40 reports): slower than
  usual below 75%, much slower below 50%. The street speed is the speed of buses and
  streetcars, stops included, not of cars.
- **Traffic on the way in.** Each bus and streetcar stop page compares, for every route
  through it, the time over the last six stops before it with the usual, and names the
  slowest stretch.
- **Fire incidents.** Toronto Fire Services' active incident list, refreshed every five
  minutes. Medical calls are left out. The list gives a street and its cross streets but
  no coordinates, so each incident is placed midway between its two cross streets using
  the City's intersection file, or at the one crossing found. The list is shown on the
  site only and is not stored after an incident closes.
- **Road events.** Ontario 511 incidents, closures and construction in and around Toronto.
  The 511 API needs a free developer key (`ONTARIO_511_API_KEY`, a secret file); without
  one the refresh is recorded as skipped and the layer stays empty.
- **Traffic cameras.** The City's traffic cameras, with the latest image (refreshed about
  every minute) shown in the camera's panel. Images are fetched by the site, never by the
  browser.
- **Collisions.** Intersections with at least three collisions in ten years in which
  someone was killed or seriously injured (Toronto Police Service KSI data), with the
  share involving pedestrians, cyclists and motorcyclists. Only one row per collision is
  kept; no ages, names or injuries per person.
- **Neighbourhoods.** The 158 neighbourhoods shaded by a chosen offence's rate per 100,000
  residents in the latest year against the city rate.

## Arrival forecasts

Station pages and the map use Torontrack's own subway arrival times rather than TTC's
countdown as published (`transit.forecast`, migration 0042, page `#/forecast`).

1. **What is learned.** The collector keeps what the countdown said 10, 5 and 2 minutes
   before each arrival. For every group of arrivals (line, direction, platform, weekday or
   weekend, time of day, lead) the model stores the 10th, 50th and 90th percentile of the
   error over the last 28 service days.
2. **Small groups.** A group's percentiles are shrunk toward the larger group above it
   (platform, then line and time of day, then line, then all lines) with weight
   n / (n + 50), so a platform with few arrivals follows its line.
3. **Nightly cycle.** The scheduler's `forecast` job (`transit forecast-train`, 03:30
   Toronto time) first scores the previous day: TTC's countdown and the live correction,
   neither of which saw that day (`forecast.daily_scores`). It then trains a candidate on
   the 28 days before, tests it on the previous day, and promotes it only if its average
   error is below TTC's and no worse than the live correction's. Every candidate is kept in
   `forecast.models` with its scores and the reason it was or was not promoted.
4. **Serving.** The web process reads the live correction once an hour. The median shifts
   each predicted arrival and the outer percentiles give the likely range; the shift fades
   to nothing as the train reaches the platform, is capped at five minutes, and never makes
   a train's later stops come before its earlier ones. Lines with no correction of their
   own, including the light rail lines, keep TTC's or the timetable's times.
5. **Cost.** Training reads about 3 million countdowns in a few seconds of database time;
   the web process does a dictionary lookup per arrival.
6. **Buses and streetcars** (`transit.forecast_surface`, migration 0043). After each
   surface trip update the collector keeps the prediction for each vehicle and stop when it
   was first 10, 5 and 2 minutes away (`normalized.ttc_surface_countdowns`, kept three
   days). The same nightly job pairs the previous service day's countdowns (03:00 to 03:00)
   with the stop passages measured from vehicle positions, the same vehicle at the same stop
   nearest in time, and keeps only a histogram of the errors in 15-second steps per route,
   direction, time of day and lead (`forecast.surface_error_days`). Training sums 28 days of
   histograms and follows the subway method without the stop level; percentiles from bins
   are within half a bin of exact. Stop pages show the corrected time and likely range for
   TTC predictions of vehicles matched to a pattern; Torontrack's own estimates and
   neighbouring agencies' predictions are unchanged.
7. **Motion on the map** (`transit.forecast_motion`, migration 0044). Vehicles move at
   their route's usual pace, multiplied by (live speed / usual speed) ^ weight for the
   segment they are on, with one weight for buses and one for streetcars between 0 and 1.
   Each night the previous service day is replayed between consecutive measured passages
   (about 48,000 steps, 45 seconds of database time): the time each step took against the
   time each weight would have predicted from the segment speeds of the half hour before.
   Error sums per day, mode and weight are kept (`forecast.motion_days`); the candidate is
   the weight with the least error over the 14 days before, tested on the previous day
   against no blending and the live weights. `pace_source` in `/api/vehicles` is `traffic`
   where the blend changed a vehicle's pace. Usual segment speeds need about a week of
   history, so the first tuning follows that.
8. **Normal service** (`transit.normal_service`, migration 0045, `GET /api/unusual`). The
   nightly job also rebuilds the 50th, 90th and 98th percentiles of measured gaps between
   subway trains over 28 service days, by line, direction, day type and service hour
   (`forecast.normal_headways`). A live gap is shown in "Running unusually now" on the
   Status page when it is longer than 98% of the gaps measured at that hour (with at least
   200 measured) and at least two minutes over the timetable's headway. A bus or streetcar
   route is shown when the median live speed over at least five of its segments is under
   75% of their usual speed for the hour. The 98th percentile is on average about six
   times the median gap, so only genuine disruptions qualify; the card is hidden otherwise.

## Findings

A Findings page compares the sources side by side: rain and Bike Share use, rain and
measured bus and subway service, snow and subway delays, the causes of subway delay,
potholes after freeze-thaw, beach water quality after rain, inspection results by how long
a place has been open, the routes whose buses bunch most, scheduled bus and streetcar
service never seen on the live feed, the stations whose elevators are out longest, Line 1
downtown gaps on major event evenings, and how far behind TTC's countdown trains arrive on
each line. A finding appears once enough data has been collected for it. A row of tiles at
the top gives each finding's headline number and links to it; each finding shows that
number, its chart, method and period ([findings](findings.md)).

![The findings page: each finding with its headline number and chart, strongest first](screenshots/site-findings.png)

## My street

An address or place card on the map lists its next garbage, Green Bin, recycling and yard
waste collections ([curbside collection](waste.md)), road work within 500 m, and the most
common 311 requests in its ward over the last 30 days ([wards and 311](neighbourhood.md)).
Saving it, on this device only, adds it to the Status page.

## Food inspections

Toronto Public Health's inspection results for every restaurant and food shop can be shown
on the map and found by name in the map search. A premises panel gives the latest result
with its date and infractions, a timeline of earlier results, and the earlier inspections
([food inspections](food.md)).

![The food map: places to eat by kind, clustered when zoomed out](screenshots/map-food.png)

## Notifications

A line's page offers **Notify me**: the browser shows a notification when that line's
reported status changes and when it returns to normal, with no account
([alerts](alerts.md#notifications-for-visitors)). On weekday mornings, a saved line that
runs worse than usual brings a commute check.

## Data tracker

`#/data` counts everything the site holds, by source, live: what it collects (subway
visits, bus and streetcar passages, Bike Share readings, feed polls), what it measures
from that (gaps between vehicles), and the open datasets it loads. Counters climb between
refreshes at each source's rate over the last 24 hours, and a chart shows records
collected per day over 30 days, and page views by page over 30 days (counted by page
name and day only). The Status page shows the running total at the top.

## Explore

`#/explore`, the fifth tab, lists every page past the live status: the four map modes,
the reliability views, Findings, the year in data, the data tracker, pipeline status,
My street and events. Pages reached from it keep the tab marked.

## The year in data

`#/wrapped` (`/api/wrapped`) gathers the year's highlights into cards: the most and least
regular subway lines, the roughest day, delay hours and their top cause from TTC's log,
scheduled bus trips never seen on the live feed, the station with the most elevator
downtime, Bike Share trips and the busiest dock, 311 requests, food inspections, and the
weather's range. A source with no data for the year leaves out its card. Until January
15 the page shows the year just ended; the Status page links to it in December and early
January.

## Pipeline status

The pipeline page shows the health of every feed and job: when each last succeeded, how
many runs it completed against how many were expected, how old the newest data is, and
how many records validation rejected or flagged in the last hour, with the reasons
([site and API](site.md)).

## Public API

The Developers page (`#/developers`) lists the public endpoints by group, with a live
example of each, the rate limit and the attribution each source requires. Listed
endpoints, `/health`, the open-data files, the closures calendar and the line status
badges (`/badge/line/{line}.svg`) may be read from other sites. Endpoints whose sources do
not allow passing data on (Ticketmaster listings, Metrolinx data) or that are costly (trip
planning) are marked site-only ([site and API](site.md#public-api)).

![The Developers page: quick-start examples and the endpoint list](screenshots/site-developers.png)

## Open data

Observed train gaps and Bike Share dock readings are published daily as Parquet and CSV
files with checksums and column descriptions ([open data](datasets.md)).

| Service status | Station panel | Bike Share dock |
| --- | --- | --- |
| ![Subway status on a phone](screenshots/phone-status.png) | ![Union station: a possible delay on Line 1, then the next trains with their likely range](screenshots/phone-station.png) | ![Dock with live bikes and trip history](screenshots/phone-dock.png) |
