# Line 1 simulator

`#/simulator` is a 3D simulation of Line 1 Yonge-University. A visitor holds a train at a
station and watches the gap in front of it travel down the line, the trains behind it
bunch, and the platforms fill. It is a simulation, not a live view, and the page says so.

![A train held at Bloor-Yonge, with the gap ahead of it in red](screenshots/simulator.png)

## What is measured and what is simulated

| Part | Source |
| --- | --- |
| Track and station positions | `/api/map` (TTC's published track shape) |
| Time between trains, by hour | Measured: median gap in `/api/replay`, both directions together |
| Time from each station to the next | Measured: median in `/api/replay`, each direction |
| Riders, crowding, train loads | Simulated from assumed station weights and daily profile |
| Delays, stopping times, turning back at the ends | Simulated |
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

## Replaying past delays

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

## Files

| File | Role |
| --- | --- |
| `static/js/simulator.mjs` | The page: controls, figures, time-distance chart, station list, clock |
| `static/js/simulator-engine.mjs` | The model and its calibration |
| `static/js/simulator-scene.mjs` | The 3D view |
| `static/vendor/three/` | three.js, served from this site ([versions](../src/transit/web/static/vendor/README.md)) |

`boot.js` imports the page when it is opened, so other pages load none of it. The page works
without WebGL: the controls, chart and station list remain. With reduced motion the
simulation starts paused and the camera does not glide.

Tests: `tests/test_simulator.py` runs the model and the page in headless Chromium with a
stubbed API and the site's Content Security Policy.
