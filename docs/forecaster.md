# Subway delay forecast and My trip

When a train on Line 1 or 2 is held up, the site estimates when the trains will arrive over
the next hour and how long the longest wait will be. **My trip** (`#/simulator/trip`) uses the
same forecast for one journey. Everything it shows is labelled as an estimate.

## What visitors see

| Part | Shown | Why |
| --- | --- | --- |
| Forecast while a train is held, in Live | Yes, Lines 1 and 2 | Closer than both simple guesses on both lines |
| My trip: likely wait and arrival range | Yes | The 80% ranges held 78.0% and 80.9% of the time |
| When to leave | **No** | On time slightly more often than the planner's rules, but with more waiting |
| A quicker way by subway | **No** | No reliable rule was found for when to suggest one |

My trip therefore gives the usual way only, and states that it does not suggest another.

## How it works

The forecast runs in the visitor's browser. The server's part is one small request,
`GET /api/subway/recent`: the past hour of measured arrivals on Lines 1 and 2, kept for 15
seconds. What was learned from past days is a saved 10 KB file, `static/js/subway-learned.json`.

1. **A delay** is a train at least 3 minutes over its usual time to the next station, where no
   train has arrived for at least 3 minutes longer than the usual gap. Only arrivals at least
   30 seconds old are used.
2. **Arrivals:** each train runs at the usual times for the hour and kind of day, corrected for
   the pace of recent trains and for how long holds of that length usually last. Trains behind
   keep a minimum distance.
3. **Longest gap:** one learned rule for both lines, from the gap already open.
4. **A trip** waits for the next forecast train, rides it, and changes lines with an assumed
   walk: 2 minutes at Bloor-Yonge, 1.5 at St George, 4 at Spadina. Its ranges come from past
   misses, by length of trip and by whether a delay was under way.

No trip is offered where nothing has run for 45 minutes, or when the data is over 10 minutes
old. Saved trips stay on the device (`localStorage`), at most six.

## How it was tested

The rules were written down first ([plan](plan-v1.3.md)). Days are split by date: usual times
and corrections were learned from 10 October to 22 November 2026, versions were compared on 23
November to 5 December, and 6 to 23 December stayed hidden until the model was final. Every
forecast used only what was known at that moment. The test runs the same files as the page.

The two guesses are *nothing happens* (each train keeps its usual time) and *all late* (the
held train and those behind it are late by the delay so far, or by the typical final delay).

### Delays, on the hidden days

Average miss in minutes. Lower is better.

| | Delays | Forecast | Nothing happens | All late | All late, typical delay |
| --- | --- | --- | --- | --- | --- |
| Line 1, arrival times | 405 | **2.11** | 3.04 | 3.32 | 3.43 |
| Line 1, longest gap | 405 | **3.85** | 4.80 | 4.93 | 4.71 |
| Line 2, arrival times | 288 | **2.58** | 2.79 | 3.73 | 3.96 |
| Line 2, longest gap | 288 | **3.08** | 3.78 | 3.90 | 3.62 |

Every difference holds at 95% when whole days are resampled. The smallest is Line 2's arrival
times against *nothing happens*: 0.13 to 0.29 minutes better.

### Trips, on the hidden days

2,501 trips between random stations, compared with the rules of the site's trip planner
(scheduled time plus its buffer) rebuilt for the subway.

| | Forecast | Planner's rules |
| --- | --- | --- |
| On time, all trips | 93.8% | 92.2% |
| Extra waiting, all trips | 10.25 min | 9.94 min |
| On time, during delays | 93.4% | 91.5% |
| Extra waiting, during delays | 10.62 min | 9.99 min |

- **When to leave** had to be on time as often with less waiting, or more often with no more.
  It was on time more often (by 0.7 to 2.5 points) with more waiting (by 0.04 to 0.56 minutes),
  so it failed.
- **False alarms:** the forecast gave 114 warnings that the usual plan would be late. In 96
  the usual plan would have been on time.
- **Another way** was suggested once in the hidden days, to no benefit. Only about 2% of trips
  have a way by subway that is 3 or more minutes faster.
- **Arrival time** missed by 2.91 minutes on average, against 3.32 for the usual time.

After the hidden days were opened, the ranges were learned again from the usual way only, since
that is the only way shown. The learning days were the same. The figures above that changed are
the wait range (80.8% to 80.9%) and extra waiting during delays (10.61 to 10.62 minutes).

## Limits

- Arrivals are inferred from the TTC's predictions, not observed directly. An error there is
  in both the forecast and what it is scored against.
- A delay is seen only once it has lasted about 3 minutes, and nothing is known of its cause.
- Changing times and the time to reach the platform are assumed, not measured.
- The hidden days have now been used. A new version needs new ones, from 24 December onward.
- The comparison is with the planner's rules, not the planner itself.

## Files and commands

| File | Purpose |
| --- | --- |
| `static/js/subway-forecast.mjs` | Finds the delay and forecasts arrivals and the longest gap |
| `static/js/subway-trip.mjs` | Ways between stations, one ride, a trip under way |
| `static/js/simulator-trip.mjs` | The page, and the forecast line in Live |
| `static/js/subway-learned.json` | What was learned; only the parts that passed |
| `scripts/subway_forecast.py`, `subway_trips.py` | `fetch` downloads the published days; `choose` compares versions; `final` runs the hidden days and writes the learned file |
| `tests/test_subway_trip.py` | The rules above on made-up trains, and the page on phone and desktop |
