# Streetcar bunching lab

**Status: stopped. Neither test passed on 504 King. Nothing from the lab is on the site.**

The lab asked whether the bunching on 504 King can be reproduced from recorded passages well
enough to compare changes to service. The rules of each test were committed before it was run
([plan](plan-v1.3.md)).

| Test | Result |
| --- | --- |
| 1. Forecast the next hour's bunching from where the streetcars are | Failed on the choosing days |
| 2. Reproduce how gaps grow along the route | Failed on the hidden days: beat both baselines, but two of three stops missed the match limits |

**The test was changed after the first result was seen.** The second asked a different question,
with new rules, on the same data. There is no third.

No other route was tested. The network map, and the comparison of holding, short turns, spacing
and extra cars, were not started, because they depended on 504 passing.

## Data

504 King's stop passages from 13 October to 19 December 2026, exported once from the site's
database on 24 December with the owner's permission: read-only, one hour at a time. The site's
response time was checked after every day exported and stayed under 0.15 seconds. The export is
kept out of git.

Passages are worked out from vehicle positions about 30 seconds apart. They cover about 25
stops, and the measured stops changed with the timetable in early November.

## Test 1: the next hour

At the start of each hour from 7 a.m. to 8 p.m., each streetcar is moved on from its last stop
by the travel times learned from earlier days. The gaps that result, and how bunched the past
hour was, adjust the usual share for each stop, hour and kind of day.

Average miss in the share of bunched arrivals over the next hour, in percentage points, on 30
November to 6 December (1,231 stops and hours). Lower is better.

| | Miss | 95% interval of the difference from "without positions" |
| --- | --- | --- |
| Usual share, fitted without positions | **7.57** | |
| Streetcars projected | 7.66 | -0.06 to 0.27 worse |
| Same stop and hour on earlier days | 7.76 | |
| Projected, with the past hour | 7.96 | 0.20 to 0.59 worse |
| The past hour only | 8.02 | 0.31 to 0.59 worse |
| Route's average share | 14.78 | |

- Every version beats the route's average. None beats the same model without positions, which
  the test requires.
- Eight further settings were tried on the same days, including one that weighs each projected
  gap by how far ahead it is. None did better.
- Positions do say something about the next 10 to 20 minutes. Streetcars projected close
  together were bunched 10 to 15 points more often than usual within 10 minutes, and 3 to 8
  points more often after 45.
- Bunching follows the stop and the hour closely, and with some 20 arrivals an hour at a stop,
  chance alone gives a miss about as large as those above. An hour ahead at one stop leaves
  little to forecast.

The hidden days were not opened for this test.

## Test 2: how gaps grow along the route

The simulation gets the times streetcars passed the first measured stop of each direction on the
day tested. It then runs each to the next stops 200 times, with running times that depend on the
gap ahead and on how slow the streetcar in front was. Streetcars overtake as often as measured.
Some leave before stop 4169, where a branch turns off. All of this is learned from 5 to 29 November.

Three simpler versions were compared on 30 November to 6 December. A fifth, with a calibrated
spread of running times, was dropped because the data could not settle its value. The frozen
version already missed the wait limit narrowly there (5.1% and 6.0% against 5%). It was committed,
and then the hidden days were opened once.

On the hidden days, 7 to 18 December (170 stops and periods):

| | Simulation | Gaps unchanged | Usual day | Limit |
| --- | --- | --- | --- | --- |
| Average miss, share bunched (points) | **5.08** | 7.80 | 5.81 | |
| Average miss, average wait (seconds) | **26.2** | 60.6 | 42.4 | |

| Stop | Share bunched, measured and simulated | Average wait, measured and simulated | Match |
| --- | --- | --- | --- |
| 15640 | 36.3% and 36.5% | 202 s and 207 s | Yes |
| 4190 | 38.7% and 37.0% | 231 s and 219 s (5.2% short) | **No**, limit 5% |
| 4169 | 27.7% and 24.7% (3.0 points low) | 350 s and 359 s | **No**, limit 2 points |

- **Baselines:** the simulation was closer than both on both measures, with every 95% interval on
  its side. Against the usual day on share bunched it was only just so (0.06 to 1.47 points).
- **Match:** two of the three stops missed a limit, so the test failed.
- **19 December** is left out of these tables, which the rules had not foreseen. Almost no
  passages were recorded at the first stop in direction 1 that day, so the simulation had nothing
  to start from. As the rules are written, with that day kept, the test fails by more: at 4169 the
  share is 4.9 points low and the wait 15.6% long, and one period has no result.

## What was learned

- The gap ahead matters: streetcars with a short gap catch up further. A simulation without that
  gives too little bunching.
- Where branches part, bunching depends on which streetcars turn off, and the recorded passages do
  not say which branch each one serves. That stop was the hardest to reproduce.
- Only two or three stops a direction are measured on the central section, so the growth between
  them is not seen.

## Files

| File | Purpose |
| --- | --- |
| `scripts/streetcar_504.py` | `choose` gives the table of test 1; its `final` has not been run |
| `scripts/streetcar_504_sim.py` | Test 2: `choose` and `final`. `final` has been run and refuses to run again |
| `scripts/streetcar_record.py`, `streetcar_lab.py` | Record positions from the TTC's public feed and measure bunching from them |
| `tests/test_streetcar_504.py`, `test_streetcar_504_sim.py`, `test_streetcar_lab.py` | The measuring, the simulation and the no-looking-ahead rule, on made-up vehicles |
