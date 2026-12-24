# Plan for v1.3

Written on 24 December 2026, before any result was seen. Outcomes and decisions are added at
the end as work proceeds. The rules below are not changed after the hidden data is opened.

## Data

| Data | Source | Note |
| --- | --- | --- |
| Subway arrivals, Lines 1, 2 and 4, 10 October to 23 December | The published daily files (`/data`) | Inferred from the TTC's predictions, not observed directly |
| Streetcar positions from 24 December | The TTC's public feed, recorded by `scripts/streetcar_record.py` | The site's own database holds 90 days of streetcar passages, but reading it means using the live server, which is ruled out |
| Schedules and shapes | The TTC's published GTFS file | |

The live server is not logged in to or changed. Only its public files and pages are read.

## 1. Delay forecaster

**Split by date, forward in time.**

| Days | Use |
| --- | --- |
| 10 October to 22 November | Learning usual times, holds and corrections |
| 23 November to 5 December | Choosing between versions of the model |
| 6 to 23 December | Hidden. Opened once, by a separate command, when the model is final |

**What counts as a delay.** Found from arrivals alone, as they were known at the time: a train
has gone at least 3 minutes over its usual time to the next station, and no train has reached
that station for at least 3 minutes longer than the usual gap. The forecast is made at that
moment from arrivals at least 30 seconds old. The TTC's log is not used, because it is
published weeks later. One delay per line and direction an hour.

**What is forecast.** Over the next 60 minutes in that direction: arrival times of the trains
already running, and the longest gap at any station from the delay onward.

**Simple guesses,** given the same information:
- *Nothing happens:* each train keeps its usual time from its last arrival, and no earlier
  than now.
- *All late:* the held train and every train behind it are late by the delay so far. A second
  version adds the typical remaining delay. The better of the two is the one to beat.

**To pass,** on the hidden days, separately for each line: a smaller average miss than both
guesses on both measures, with the 95% interval of each difference (resampling whole days)
entirely on the model's side. A line that fails shows no forecast.

**My trip.** Trips between random stations on Lines 1 and 2 at random times, on the hidden
days, half of them starting during a delay. The trains that ran decide when the trip would
have ended. Compared with the current planner's rules (scheduled time plus its 90th
percentile buffer, `web/ontime.py`):
- on-time rate against a requested arrival time;
- extra waiting: minutes spent early at the destination or on platforms;
- false alarms: told to change route or leave earlier when the usual plan would have done as
  well.

To pass: an on-time rate no more than one percentage point lower with less extra waiting, or
a higher rate with no more waiting; a suggested other route must be faster more often than
slower; and the range stated as 80% must hold 75% to 90% of the time.

**Checks on the page.** The forecast runs in the browser, from a small file of learned times
and the measured arrivals the site already serves. The code that is tested is the code that
visitors run.

## 2. Streetcar bunching lab

504 King first. Two streetcars are bunched when one follows the other by under a quarter of
the usual gap, or under 90 seconds. A model started from positions at the beginning of an
hour must reproduce, on days it has not seen, the share of bunched arrivals by stop and hour:
closer than both the route's average share and the same stop and hour on earlier days.

Needed: at least 5 full days to learn from and 3 hidden days, regular service. If that cannot
be had, the lab is recorded as blocked, nothing from it is shown, and parts b to d, which
depend on it, are not started. The recording and analysis scripts are kept so that it can
continue.

If it passes, each route is tested in the same way, then holding, short turns, spacing and
extra cars are compared by waiting time saved. Analysis runs offline; the site would only
serve a saved file.

## 3. Release page

README, features, screenshots, a short GIF and release notes for v1.3, covering what is live
or has passed, and nothing that failed or is hidden. Not published or tagged.

## Decisions made before the hidden days were opened

- A station with no train for 45 minutes is treated as closed: it is left out of the longest
  gap, for the model, the guesses and the measured trains alike, and no trip is offered there.
  Part closures at weekends had made every method look worse than it was.
- The longest gap is estimated by one rule shared by both lines, because each direction alone
  had too few delays to learn from.
- The time to leave allows for the 92nd percentile of past misses, learned from the length of
  the trip, how often trains run and how far ahead it is asked for.
- Another way is suggested only on trains already running, and only above the smallest
  forecast gain that was faster three times as often as slower on the learning days. On 23
  November to 5 December ten were suggested: three faster, four the same, three slower. The
  hidden days decide whether it is shown.
- The comparison is with the planner's rules rebuilt for the subway (`web/ontime.py`), not
  with the planner itself, which cannot be asked about the past.

## Outcomes

| Part | Outcome |
| --- | --- |
| 1a. Delay forecast | Passed on Lines 1 and 2. Shown in Live |
| 1b. Line 2 and transfers | Done. Riders on Line 2 are an assumption |
| 1c. My trip | Wait and arrival range passed and are shown, with the trip followed in 3D. When to leave and another way failed and are hidden |
| 1d. Against the planner's rules | On time 93.8% against 92.2%, with 10.25 minutes of extra waiting against 9.94; 96 of 114 warnings were false |

Figures and limits: [forecaster](forecaster.md).

| Part | Outcome |
| --- | --- |
| 2a. 504 King | Blocked: no complete day of positions, and 8 are needed. Recording and measuring scripts are written and tested |
| 2b to 2d. Every route, network view, changes to service | Not started, because they depend on 2a |

What would unblock it: [streetcar lab](streetcar-lab.md).

| Part | Outcome |
| --- | --- |
| 3. Release page | README, features, screenshots, GIF and draft release notes updated. Not tagged or published |

The planner and guidance screenshots were not retaken. On 24 December 2026 the live planner
returned only walking for trips within Toronto, while GO Transit and MiWay trips worked.

## 504 King, from the site's own passages

Written on 24 December 2026, before any of this data was read. The owner allowed one exception:
a read-only export of 504 King's stop passages from the live database. No other route is
exported without asking again.

| Days | Use |
| --- | --- |
| From the first passage to 29 November | Learning |
| 30 November to 6 December | Choosing between versions |
| 7 to 19 December | Hidden: saved in a separate folder, unread, and opened once by a separate command when the model is final |
| From 20 December | Not used: holiday timetable |

- **Forecast tested:** at the start of each hour from 7 a.m. to 9 p.m., the model gets only the
  passages before it, and what was learned from earlier days. It gives, for each direction and
  measured stop, the share of the next hour's arrivals that are bunched.
- **Bunched:** following the one before by under 90 seconds, or under a quarter of the usual gap.
  The usual gap is the median for the direction, stop, hour and kind of day on the learning days.
- **Simple guesses:** the route's average share on the learning days, and the average share for
  the same direction, stop, hour and kind of day on the learning days.
- **Score:** the average miss in the share, over stops and hours with at least 4 arrivals,
  weighted by arrivals.
- **To pass,** on the hidden days: a smaller miss than both guesses, with the 95% interval of each
  difference (resampling whole days) entirely on the model's side.
- An hour is left out, for every method, if collection was interrupted for 5 minutes or more. If
  fewer than 5 learning or 3 hidden weekdays remain, the result is blocked, not failed.
- **Added before the hidden days were opened:** the model must also beat itself without the
  passages of the past hour, fitted in the same way. Otherwise a pass could come from better
  averages and not from where the streetcars are.

**Outcome:** failed on the choosing days, so the hidden days were not opened and parts 2b to 2d were
not started. This replaces the earlier entry for 2a. Figures: [streetcar lab](streetcar-lab.md).
