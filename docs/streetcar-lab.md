# Streetcar bunching lab

**Status: blocked for lack of data. Nothing from it is on the site.**

The lab is meant to answer two questions: can a model started from vehicle positions reproduce
the bunching that was observed on 504 King, and if so, which changes to service would save
riders the most waiting. The rules are in the [plan](plan-v1.3.md).

## Why it is blocked

The test needs at least 5 full days of regular service to learn from and 3 more that stay
hidden. No past streetcar positions are published: the TTC's feed gives only the present, and
the site's own history is in the live database, which this work was not to touch. Recording
began on 24 December 2026, so there was no complete day, and the days that follow are
holidays with reduced service.

| Part | State |
| --- | --- |
| Prove the method on 504 King | Blocked: 0 of the 8 complete days needed |
| Every other route | Not started; depends on 504 |
| Network map of where bunching starts | Not started; depends on 504 |
| Holding, short turns, spacing, extra cars | Not started; depends on 504 |

No route has passed or failed. None is listed as either.

## What exists

- `scripts/streetcar_record.py` records every streetcar's position every 15 seconds from the
  TTC's public feed to `.local/lab/positions`, which git ignores.
- `scripts/streetcar_lab.py days` says which recorded days are complete: a position in at least
  90% of the minutes of every hour from 6 a.m. to midnight.
- `scripts/streetcar_lab.py measure --route 504` places the positions on the route's track,
  works out when each streetcar passed each stop, and counts bunched arrivals: those under 90
  seconds, or a quarter of the usual gap, behind the one before.
- `tests/test_streetcar_lab.py` checks the measuring on made-up vehicles.

The measuring step was tried on the first hour and a half recorded. Every trip was found in
the schedule, and 504 King gave 1,340 stop passages. That shows that the step runs, not that
its figures are right or typical, so they are not reported.

## To continue

Either:

1. Keep the recorder running through at least 8 days of regular service, from January, on a
   computer that stays on: `python scripts/streetcar_record.py --hours 240`
2. Export `normalized.ttc_surface_passages` from the live database, read-only. It keeps 90
   days, which would be enough at once. This needs the owner's permission.

Then write the model, choose it on the learning days, and open the hidden days once.
