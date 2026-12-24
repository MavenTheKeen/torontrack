# Torontrack 1.3

Draft. Not yet released.

Torontrack 1.3 adds a 3D subway simulator with a live mode, a delay forecast tested on days it
had never seen, and My trip. Every page has been redesigned, and the site sends and draws less.

![A train held on Line 1 in the simulator, then a trip from Eglinton to Jane played through](screenshots/simulator.gif)

## New

**Subway simulator**
- A 3D simulation of Lines 1 and 2: hold a train and watch the gap, the bunching and the
  crowds spread. Times between trains are measured; riders and crowding are simulated.
- Live mode: where the trains are now, by estimate, and a delay tried on them as they are.
- The Line 1 model replayed against three past delays, with the results published.

**Delay forecast and My trip**
- While a train on Line 1 or 2 is held up, a forecast of the longest gap to come. On 693 delays
  from 6 to 23 December it was closer than assuming that nothing happens or that every train
  is late, for arrival times and for the longest gap.
- My trip: the likely wait and arrival range between two stations on Lines 1 and 2, with the
  ride followed in 3D. Saved trips stay on the device.

**Arrival forecasts**
- Torontrack's own subway, bus and streetcar arrival times, learned nightly and used only where
  they beat the TTC's countdown, with a likely range and published accuracy.
- Buses and streetcars move along the streets they run on.

**Streets**
- A Streets map with traffic measured from bus and streetcar positions, fire incidents, Ontario
  511 events, City cameras, serious collisions and neighbourhood crime rates.

**Status and events**
- A weather brief, the Air Quality Health Index with advice, and service running outside its
  learned normal.
- Events filtered by Toronto district or nearby town.
- A notification when a line's trains are much further apart than usual.

**Findings**
- Bus bunching, elevator outages, and rain, snow and event traffic against service.

## Changes
- A redesign of every page: the answer first, details folded, one shared set of cards, status
  colours and navigation, in light and dark.
- The Status page leads with the lines and shows where service is held up.
- Unchanged data is no longer sent again, and the map's scripts load only on the map.
- A forecast hour slider and drifting clouds on the weather map.

## Fixed
- A response asked for while it was still being compressed could fail with an error.
- The trip planner lost TTC trips when one agency's timetable could not be downloaded or had a
  faulty stop. It now goes on with the last good file and mends the stop.
- Events no longer widen the page on phones.
- City camera images published as PNG are shown.

## Known limits
- My trip does not say when to leave or suggest another way. Both were tested and did not pass
  ([forecaster](forecaster.md)).
- The simulator's riders, and its walking times between lines, are assumptions.

All data is open data; see the README for sources and licences.
