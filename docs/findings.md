# Findings

The Findings page (`#/findings`, `GET /api/findings`; charts draw in as they scroll into
view unless motion is reduced) compares the sources collected here
and states what they show, each with its method, period and sources. Each finding carries
a headline number (`stat`), and its chart may mark one bar (`highlight`) as the one the
headline is about. The strongest findings come first: three are shown in full and the rest
open from their headlines. A comparison that found no real difference is marked
(`no_effect`) and listed last, without its number. Findings are
computed from the database by `transit.findings` and cached for an hour. A finding whose
data is missing or too thin is left out rather than shown with a weak number, and the
wording follows the result: a small difference is reported as no clear difference, or,
where no difference would not be worth reading, the finding is left out.

Weather for every finding comes from ECCC's hourly observations at Toronto City
(6158355), summed into Toronto calendar days; a day counts only with at least 20 reported
hours of temperature and precipitation. The hourly history was backfilled from January
2021 for this purpose ([weather](weather.md)).

| Finding | Data | Method |
|---|---|---|
| Rain and Bike Share | Ridership files from 2024, daily weather | Wet days (1 mm or more) against dry days within the same 5 °C band of the day's high and the same kind of day (weekday or weekend), weighted by wet days. Ridership growth over the period is not removed. |
| Snow and subway delays | TTC subway delay log from 2025, December to March | Delays and delay minutes per day on snowy days (2 mm or more fell at or below 0.5 °C) against other winter days. |
| Causes of subway delay | TTC subway delay log | Delay minutes by the TTC's cause code and description; the eight largest. |
| Potholes and freeze-thaw | 311 requests from 2021, daily weather | Pothole requests per month against the days in the previous month with a low below and a high above 0 °C; Pearson's r. A request is not a measured pothole. |
| Beaches and rain | Beach samples from 2021, daily weather | Share of beach days over Toronto's E. coli standard (100 per 100 mL, geometric mean of sites) by the previous day's rain downtown. |
| Inspection results and age | DineSafe inspections of the last two years, business licences | Share of inspections not passed by years licensed at the address. Places that closed are missing, so older places are survivors; the result is a difference, not a cause. Left out when the youngest and oldest groups differ by under two points. |
| Rain and TTC service | Measured bus, streetcar and subway gaps since October 2026, daily weather | Share of bus and streetcar gaps that were long (over twice the scheduled headway) and the average gap between subway trains, on wet weekdays (1 mm or more) against dry ones. Shown once each has 10 days. |
| Bus bunching | Measured bus and streetcar gaps since October 2026 | Share of arrivals at a stop less than a quarter of the scheduled headway after the vehicle before, by route; routes with at least 20,000 measured gaps over 28 days or more. |
| Elevator outages | TTC elevator alerts since October 2026 | Hours each station's elevators were listed as out of service, from the first poll that listed an alert to the first that did not; outages already listed when collection began count from then. |
| Arena and stadium crowds | Measured Line 1 gaps, venue start times kept from Ticketmaster listings since December 2026 | Median gap between trains at Union, St Andrew and King from 8 p.m., on evenings when an event at Scotiabank Arena, Rogers Centre or Coca-Cola Coliseum started 2 to 4 hours earlier, against other evenings. Shown once there are 10 event evenings. |
| Countdown accuracy | TTC subway predictions, kept at 10, 5 and 2 minutes before each arrival since December 2026 | Median minutes between the 2-minute countdown and the arrival, by line, and the share of arrivals within a minute of the countdown at each lead, over the last 28 days; the arrival is the final prediction of a visit the train completed. Shown once there are 7 days and 1,000 arrivals per line. |
| Weather and street traffic | Bus and streetcar stop passages since October 2026, ECCC daily weather | Timetable time over real time on weekdays from 7 a.m. to 7 p.m. (the pace, from `analytics.ttc_surface_pace_hourly`), on dry days against wet (1 mm or more) and snowy (2 mm or more at or below 0.5 °C) days. Shown once there are 10 dry days and 3 of a kind; the Status page weather tip uses the same numbers. |
| Event evenings and street traffic | Stop passages, venue start times from Ticketmaster listings | The pace from 6 p.m. to midnight of routes passing within 500 m of Scotiabank Arena, Rogers Centre or Coca-Cola Coliseum, on evenings with an event at one of them against other evenings. Shown once there are 10 event evenings. |
| Collision hotspots | Toronto Police Service killed or seriously injured collisions, last ten years | The eight intersections with the most collisions in which someone was killed or seriously injured, counted once per collision. |
