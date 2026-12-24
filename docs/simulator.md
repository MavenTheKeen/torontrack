# Subway simulator

`#/simulator` is a 3D simulation of Line 1 Yonge-University, and `#/simulator/2` of Line 2
Bloor-Danforth. `#/simulator/trip` follows one journey on both ([My trip](forecaster.md)). A visitor holds a train at a
station and watches the gap in front of it travel down the line, the trains behind it
bunch, and the platforms fill. **Live** shows where the line's trains are now, by estimate,
and a delay can be tried on them. The page labels which of the two is on screen.

![A train held at Bloor-Yonge, with the gap ahead of it in red](screenshots/simulator.png)

## What is measured and what is simulated

| Part | Source |
| --- | --- |
| Track and station positions | `/api/map` (TTC's published track shape) |
| Time between trains, by hour | Measured: median gap in `/api/replay`, both directions together |
| Time from each station to the next | Measured: median in `/api/replay`, each direction |
| Riders, crowding, train loads | Simulated from assumed station weights and daily profile |
| Delays, stopping times, turning back at the ends | Simulated |
| Riders on Line 2 | Simulated: the Line 1 profile at 55% of its level, an assumption |
| Buildings and shoreline | Scenery. Trains are drawn larger than life. |

Calibration uses the last weekday before today (statutory holidays with fixed dates are
skipped): seven three-hour replays in each direction, requested from the browser when the
page opens. Gaps under 45 seconds (one train under two labels) and over an hour are left
out. An hour needs 40 gaps, and a pair of stations 5 runs, to count as measured; otherwise a
typical value is used. If no replay loads, the page says its times are typical values.

The page compares the measured end-to-end time (the sum of the medians) with the model's
own over two undisturbed midday hours. On 17 December 2026 the model was within 3% in both
directions (76 and 88 minutes against 78 and 90 measured).

## The model

`static/js/simulator-engine.mjs` has no drawing and no network. It advances in steps of one
simulated second:

- **Trains** accelerate and brake at 1 m/s², cruise at the speed that gives the measured
  time to the next station, and stay at least 300 m behind the train ahead (front to front).
- **Stops** take 15 seconds plus the time riders need to get on and off, up to 75 seconds.
  A late train meets a larger crowd, stops for longer and falls further behind, which is how
  bunching starts.
- **Riders** arrive at a rate set by the hour and the station. A full train (1,100 riders)
  leaves the rest on the platform.
- **Terminals** send a train out every headway if one is there. The round trip has a few
  minutes to spare, which absorbs a short delay; a longer one carries over to the way back.
- **Delays** either stop trains at a station (medical emergency, door problem, emergency on
  the track) or slow them around it (signal problem).

When a delay starts, the simulation is copied and the copy runs on without it. "Extra
waiting" is the difference between the two in rider time on platforms.

Changing the time of day or the time between trains restarts from a settled service.

Crowding levels are riders waiting on one platform: quiet under 120, busy under 300,
crowded under 650, packed above that.

## Live, and what if from now

While a train is held up, Live also gives a tested forecast of the longest gap
([forecaster](forecaster.md)).

The TTC publishes no train positions for the subway. `/api/lines/1` works them out from predicted
arrivals, so the page calls them estimated positions. `static/js/simulator-live.mjs`:

- merges trains listed under several numbers with the same place and arrival;
- reads new data every 20 seconds and works out where each train should be;
- takes usual times from the last day with the same kind of service: weekday, Saturday, or
  Sunday, whose service the fixed-date holidays share;
- charts the arrivals measured so far today (`/api/replay`);
- shows no riders or crowds, because none are published.

Predictions often slip between readings, so an estimate can stand still or move back.
`static/js/simulator-motion.mjs` therefore treats it as a target. Each drawn train keeps its own
position and speed, and runs so as to reach its next station when the newest prediction says,
within normal acceleration and 80 km/h. A train ahead of its estimate slows or waits; it never
runs backwards. One more than 1.5 stations away fades out and is put in its place. Trains stop at a
station only when the data has them there, and nothing moves when the data is stale. With reduced
motion the trains are placed again every five seconds, without fading.

A train can be clicked, or picked with "Follow a train", to follow it close up with its next
station and a countdown to the predicted arrival.

Measured on six minutes of recorded data, 24 December 2026 (`scripts/live_motion.py measure`):

| | Line 1 before | Line 1 after | Line 2 before | Line 2 after |
| --- | --- | --- | --- | --- |
| Backward moves of 5 m or more | 160 | 0 | 125 | 0 |
| Jumps faster than 90 km/h | 287 | 0 | 225 | 0 |
| Trains faded and moved | 0 | 2 | 0 | 1 |
| Time spent standing | 53% | 21% | 48% | 17% |
| Average distance from the estimate | 15 m | 175 m | 15 m | 200 m |

The last row is the cost: a drawn train takes time to reach a new estimate. The estimates
themselves have no published accuracy.

"What if" copies the trains as they are into the model and starts the chosen delay. The model
adds what is not known: the riders on board and waiting, at usual levels for the hour. From
then on everything is simulated, and the label gives the time it started from.

| Data | Live | What if |
| --- | --- | --- |
| Under 2 minutes old | Trains move | On |
| 2 to 15 minutes old | Trains frozen and faded, with the data's age | Off |
| Older, unavailable, or under 35% of the usual trains | Says it is missing and tries again | Off |
| Outside service hours | Says the line is closed and when the first train leaves | Off |
| Closure or reduced service reported by the TTC | Trains move, with the TTC's notice | Off: the model cannot turn trains back partway |

The last half hour of the simulated day (after 1 a.m.) also has no what if. The normal
simulation works in every case.

## Replaying past delays

These replays test the Line 1 model. Line 2 uses the same model and has not been replayed.

`scripts/simulator_replays.py` runs past Line 1 delays through the model and measures how far
it is from the trains that were measured. The rules, fixed before any delay was looked at:

1. A candidate is a Line 1 entry of at least 10 minutes in the TTC's delay log, from
   10 October to 23 December 2026, at one identified station with a direction, between 7 a.m.
   and 10 p.m. Union and the two ends of the line are left out.
2. No other entry of that length falls between an hour before it and 90 minutes after it.
3. Trains were measured in every ten minutes of that time, in both directions.
4. The usual times come from an earlier day with the same kind of service and no entry of that
   length, never from the day of the delay.
5. Three candidates are drawn with a fixed seed. Faults may be looked for only in the others.
   If the model changes after the three are seen, they no longer count and three more are
   drawn.

The model is given the arrivals measured up to the delay and the log's station, direction and
length. Everything it is scored on comes later: the arrival times of the trains already
running in that direction, the longest gap from the station onward, and how long until gaps
over 1.8 times the usual end. Two simple guesses are scored the same way: that nothing
happens, and that every train yet to pass the station is late by the logged minutes.

### Results

29 delays met the rules. The model was not changed after the three were seen. After the draw,
only the drawing of the charts was corrected.

Average miss on arrival times over the next 90 minutes, in minutes, for the trains already
running in that direction:

| Delay | Logged | Arrivals scored | Model | Nothing happens | All late |
| --- | --- | --- | --- | --- | --- |
| North York Centre towards Vaughan, 3 November, 8:05 a.m. | 10 min | 508 | 1.6 | **1.4** | 2.0 |
| College towards Vaughan, 4 November, 1:36 p.m. | 10 min | 231 | **2.3** | 3.9 | 4.6 |
| St Clair towards Finch, 23 November, 3:45 p.m. | 17 min | 289 | **3.1** | 4.1 | 12.1 |

Longest gap from the station onward, in minutes:

| Delay | Measured | Model | Nothing happens | All late |
| --- | --- | --- | --- | --- |
| North York Centre | 9.2 | 12.8 | 5.3 | **12.1** |
| College | 15.0 | 13.9 | 7.9 | **14.1** |
| St Clair | 23.3 | 20.4 | 10.1 | **21.0** |

- **Arrival times:** the model was closer than both guesses in two of the three. At
  North York Centre, assuming that nothing happened was slightly closer.
- **Longest gap:** the model was 1.1 to 3.6 minutes off. Adding the logged minutes to every
  train behind the delay was closer each time, by 0.2 to 0.7 minutes.
- **Recovery:** this measure says little. Gaps over 1.8 times the usual last ended 83, 43 and
  89 minutes after the delay, against 84, 60 and 88 in the model, but ordinary service has
  such gaps too.
- **In the charts,** simulated trains stay bunched to the end of the line. The measured ones
  spread out again sooner, most clearly at North York Centre.

![North York Centre: measured and simulated trains](screenshots/simulator-replay-1.svg)

![College: measured and simulated trains](screenshots/simulator-replay-2.svg)

![St Clair: measured and simulated trains](screenshots/simulator-replay-3.svg)

Three delays show how far the model was in those three, not how accurate it is in general.
The logged minutes need not equal the time a train was held, the measured arrivals are
themselves inferred from the TTC's predictions, and trains sent out after the delay are not
scored, because the model's cannot be matched to real ones. Crowding is not checked at all.

## Files

| File | Role |
| --- | --- |
| `static/js/simulator.mjs` | The page: controls, figures, time-distance chart, station list, clock |
| `static/js/simulator-engine.mjs` | The model and its calibration |
| `static/js/simulator-live.mjs` | Live trains: reading, placing and judging the data |
| `static/js/simulator-motion.mjs` | Live trains: how they are drawn between and across refreshes |
| `scripts/simulator_replays.py` | The replays of past delays |
| `static/js/simulator-scene.mjs` | The 3D view |
| `static/vendor/three/` | three.js, served from this site ([versions](../src/transit/web/static/vendor/README.md)) |

`boot.js` imports the page when it is opened, so other pages load none of it. The page works
without WebGL: the controls, chart and station list remain. With reduced motion the
simulation starts paused and the camera does not glide.

Tests: `tests/test_simulator.py`, `test_simulator_live.py`, `test_simulator_motion.py`
and `test_simulator_replays.py`
run the model and the page in headless Chromium with a
stubbed API and the site's Content Security Policy.
