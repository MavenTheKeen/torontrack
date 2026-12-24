# Streetcar bunching lab

**Status: the method did not pass on 504 King. Nothing from it is on the site.**

The lab asks two questions: can the bunching on 504 King be forecast from where its streetcars
are, and if so, which changes to service would save riders the most waiting. The rules were
written down before the data was read ([plan](plan-v1.3.md#504-king-from-the-sites-own-passages)).

| Part | State |
| --- | --- |
| Prove the method on 504 King | Failed on the choosing days. The hidden days were not opened |
| Every other route | Not started; depends on 504 |
| Network map of where bunching starts | Not started; depends on 504 |
| Holding, short turns, spacing, extra cars | Not started; depends on 504 |

No other route has been tested, so none is listed as passing or failing.

## Data

504 King's stop passages from 13 October to 19 December 2026, exported once from the site's
database on 24 December with the owner's permission: read-only, one hour at a time. The site's
response time was checked after every day exported and stayed under 0.15 seconds. The export is
kept out of git.

Passages are worked out from vehicle positions about 30 seconds apart. They cover about 25
stops, and the measured stops changed with the timetable in early November.

## Method

At the start of each hour from 7 a.m. to 8 p.m., each streetcar is moved on from its last stop
by the travel times learned from earlier days. The gaps that result, and how bunched the past
hour was, adjust the usual share for each stop, hour and kind of day.

## Result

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

The hidden days, 7 to 19 December, stay unread so that a better method can still be tested on
them.

## To continue

Two questions may be answerable, and each needs new rules before any more work:

1. **Bunching in the next 15 minutes,** where positions do carry information.
2. **A simulation of the usual day.** Comparing holding or spacing does not need an hourly
   forecast. It needs a model that reproduces how gaps grow along the route on hidden days.

## Files

| File | Purpose |
| --- | --- |
| `scripts/streetcar_504.py` | `choose` gives the table above; `final` opens the hidden days, and has not been run |
| `scripts/streetcar_record.py`, `streetcar_lab.py` | Record positions from the TTC's public feed and measure bunching from them |
| `tests/test_streetcar_504.py`, `test_streetcar_lab.py` | The measuring and the no-looking-ahead rule, on made-up vehicles |
