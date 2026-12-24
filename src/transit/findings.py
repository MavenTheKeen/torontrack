"""Findings: what the data collected here shows when sources are put side by side.

Each finding is computed from the database on request (cached for an hour by the web app)
and returns a headline, the numbers behind it, a chart and how it was worked out. A
finding whose data is missing or too thin is left out rather than shown with a weak
number. Weather comes from ECCC's hourly observations at Toronto City (6158355), summed
into Toronto calendar days; a day counts only with at least 20 reported hours.
"""

import logging
from datetime import date, timedelta

from transit import beaches, food_licences

log = logging.getLogger(__name__)

WEATHER_DAYS = """
SELECT (observed_at AT TIME ZONE 'America/Toronto')::date AS day,
       max(temp_c) AS tmax, min(temp_c) AS tmin, sum(precip_mm) AS precip,
       coalesce(sum(precip_mm) FILTER (WHERE temp_c <= 0.5), 0) AS snow
FROM normalized.weather_hourly
GROUP BY 1
HAVING count(*) >= 20 AND count(precip_mm) >= 20
"""
WET_MM = 1.0  # A wet day: at least 1 mm of precipitation.
SNOW_MM = 2.0  # A snowy day: at least 2 mm fell at or below 0.5 °C.
BAND_C = 5
NO_EFFECT = 0.03  # A trip time change smaller than this is reported as no difference.
MIN_DAYS = 3  # Fewest days behind any compared average.


ACRONYMS = {"PAA", "OPTO", "TTC", "ATC", "CBTC", "SRT", "CCTV", "TR", "PA", "EMS", "TPS"}


def _cause(text: str) -> str:
    """'PAA - NO TROUBLE FOUND' -> 'PAA - no trouble found': sentence case, keeping the
    TTC's acronyms."""
    words = []
    for i, word in enumerate(text.split(" ")):
        letters = "".join(c for c in word if c.isalpha())
        word = word if letters in ACRONYMS else word.lower()
        words.append(word[:1].upper() + word[1:] if i == 0 else word)
    return " ".join(words)


def _route(row: dict) -> str:
    """'Route 11 Bayview': a bare '11 Bayview' reads as an address."""
    return f"Route {row['short_name'] or row['route_id']} {row['long_name'] or ''}".strip()


def _signed(value: float, places: int = 0) -> str:
    """With its sign, except when it rounds to zero: "+3", "-0.4", "0"."""
    rounded = round(value, places)
    return f"{rounded:+.{places}f}" if rounded else "0"


def _pct(value: float) -> int:
    return round(100 * value)


def bikeshare_rain(conn) -> dict | None:
    """Bike Share trips per day against the day's high temperature, dry and wet."""
    rows = conn.execute(
        f"""WITH w AS ({WEATHER_DAYS}),
                b AS (SELECT trip_date AS day, sum(departures) AS trips
                      FROM normalized.bikeshare_trip_station_days GROUP BY 1)
            SELECT floor(w.tmax / {BAND_C})::int * {BAND_C} AS band, w.precip >= %s AS wet,
                   extract(isodow FROM b.day) < 6 AS weekday, count(*) AS days,
                   avg(b.trips) AS trips, min(b.day) AS first, max(b.day) AS last
            FROM b JOIN w USING (day) GROUP BY 1, 2, 3""",
        (WET_MM,),
    ).fetchall()
    cells = {(r["band"], r["wet"], r["weekday"]): r for r in rows}
    # Compare wet and dry days within the same temperature band and kind of day, weighted
    # by the wet days, so a rainy autumn is not compared with a dry July.
    weighted = weight = 0.0
    for (band, wet, weekday), r in cells.items():
        dry = cells.get((band, False, weekday))
        if wet and dry and r["days"] >= MIN_DAYS and dry["days"] >= MIN_DAYS:
            weighted += r["days"] * float(r["trips"] / dry["trips"])
            weight += r["days"]
    if weight < 30:
        return None
    bands = sorted({b for b, _, _ in cells})
    series = []
    for wet, name in ((False, "Dry days"), (True, f"Wet days ({WET_MM:g} mm or more)")):
        values = []
        for band in bands:
            parts = [r for (b, w, _), r in cells.items() if b == band and w == wet]
            days = sum(r["days"] for r in parts)
            values.append(
                round(sum(float(r["trips"]) * r["days"] for r in parts) / days)
                if days >= MIN_DAYS
                else None
            )
        series.append({"name": name, "values": values})
    dry = dict(zip(bands, series[0]["values"], strict=True))
    if not dry.get(0) or not dry.get(25):
        return None
    fewer = _pct(1 - weighted / weight)
    first = min(r["first"] for r in rows)
    last = max(r["last"] for r in rows)
    return {
        "id": "bikeshare-weather",
        "numbers": {"wet_fewer_pct": fewer},
        "topic": "Bike Share",
        "stat": {"value": f"-{fewer}%", "label": "Bike Share trips on a wet day"},
        "title": f"A wet day costs Bike Share about {fewer}% of its trips",
        "summary": (
            f"At the same temperature and on the same kind of day, days with {WET_MM:g} mm "
            f"of rain or more had {fewer}% fewer trips than dry days. Temperature matters "
            f"more: a dry day with a high of 25 to 30 °C averaged {dry[25] / dry[0]:.1f} "
            f"times the trips of a dry day with a high of 0 to 5 °C ({dry[25]:,} against "
            f"{dry[0]:,})."
        ),
        "chart": {
            "kind": "lines",
            "x": [f"{b} to {b + BAND_C}" for b in bands],
            "x_label": "Day's high, °C",
            "y_label": "Trips per day",
            "series": series,
        },
        "method": (
            "Trips per day from Bike Share Toronto's ridership files, joined to that day's "
            "high temperature and total precipitation. Wet and dry days are compared within "
            f"each {BAND_C} °C band, separately for weekdays and weekends, and the ratios "
            "averaged by the number of wet days. Ridership grew over the period, which "
            "this comparison does not remove."
        ),
        "period": [first, last],
        "sources": ["Bike Share Toronto ridership", "ECCC hourly weather"],
    }


def snow_delays(conn) -> dict | None:
    """Subway delays in the TTC's own log on snowy winter days against other winter days."""
    rows = conn.execute(
        f"""WITH w AS ({WEATHER_DAYS}),
                d AS (SELECT (delay_at AT TIME ZONE 'America/Toronto')::date AS day,
                             count(*) FILTER (WHERE min_delay > 0) AS delays,
                             sum(min_delay) AS minutes
                      FROM normalized.ttc_official_delays GROUP BY 1)
            SELECT w.snow >= %s AS snowy, count(*) AS days, avg(d.delays) AS delays,
                   avg(d.minutes) AS minutes, min(d.day) AS first, max(d.day) AS last
            FROM d JOIN w USING (day)
            WHERE extract(month FROM d.day) IN (12, 1, 2, 3)
            GROUP BY 1""",
        (SNOW_MM,),
    ).fetchall()
    by = {r["snowy"]: r for r in rows}
    if True not in by or False not in by or by[True]["days"] < 10:
        return None
    snowy, other = by[True], by[False]
    more = _pct(float(snowy["minutes"] / other["minutes"]) - 1)
    return {
        "id": "snow-delays",
        "numbers": {"snow_more_minutes_pct": more},
        "topic": "Subway",
        "stat": {"value": f"+{more}%", "label": "subway delay minutes on a snowy day"},
        "title": f"Snow makes subway delays longer, not more frequent: {more}% more delay time",
        "summary": (
            f"On {snowy['days']} snowy winter days the TTC logged "
            f"{float(snowy['delays']):.0f} subway delays a day, close to the "
            f"{float(other['delays']):.0f} on {other['days']} other winter days, but they "
            f"added up to {float(snowy['minutes']):.0f} minutes against "
            f"{float(other['minutes']):.0f}."
        ),
        "chart": {
            "kind": "bars",
            "x": ["Other winter days", "Snowy days"],
            "y_label": "Delay minutes per day",
            "highlight": 1,
            "series": [
                {
                    "name": "Delay minutes per day",
                    "values": [round(float(other["minutes"])), round(float(snowy["minutes"]))],
                }
            ],  # fmt: skip
        },
        "method": (
            "The TTC's published subway delay log, December to March. A snowy day had at "
            f"least {SNOW_MM:g} mm of precipitation in hours at or below 0.5 °C at the "
            "downtown weather station. Delays of zero minutes are not counted as delays."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": ["TTC subway delay data", "ECCC hourly weather"],
    }


def delay_causes(conn) -> dict | None:
    """The causes behind the most subway delay minutes in the TTC's log."""
    rows = conn.execute(
        """SELECT coalesce(c.description, d.code, 'No code') AS cause,
                  sum(d.min_delay) AS minutes, count(*) AS delays,
                  min(d.delay_at) AS first, max(d.delay_at) AS last
           FROM normalized.ttc_official_delays d
           LEFT JOIN normalized.ttc_delay_codes c USING (code)
           WHERE d.min_delay > 0
           GROUP BY 1 ORDER BY 2 DESC"""
    ).fetchall()
    if len(rows) < 8:
        return None
    total = sum(r["minutes"] for r in rows)
    top = rows[:8]
    lead = top[0]
    return {
        "id": "delay-causes",
        "topic": "Subway",
        "stat": {
            "value": f"{_pct(lead['minutes'] / total)}%",
            "label": f"of subway delay time: {_cause(lead['cause']).lower()}",
        },
        "title": f"{_cause(lead['cause'])} costs the subway more time than any other cause",
        "summary": (
            f"Of {total:,} minutes of subway delay logged, {_pct(lead['minutes'] / total)}% "
            f"were put down to {lead['cause'].lower()} ({lead['delays']:,} delays). The eight "
            f"largest causes account for {_pct(sum(r['minutes'] for r in top) / total)}%."
        ),
        "chart": {
            "kind": "hbars",
            "x": [_cause(r["cause"]) for r in top],
            "y_label": "Delay minutes",
            "highlight": 0,
            "series": [{"name": "Delay minutes", "values": [r["minutes"] for r in top]}],
        },
        "method": (
            "Every subway delay in the TTC's published log with a delay above zero minutes, "
            "summed by the TTC's own cause code and its description."
        ),
        "period": [min(r["first"] for r in rows).date(), max(r["last"] for r in rows).date()],
        "sources": ["TTC subway delay data"],
    }


POTHOLE = "request_type ILIKE '%%pot hole%%' OR request_type ILIKE '%%pothole%%'"


def potholes(conn) -> dict | None:
    """Pothole reports to 311 by month against freeze-thaw days in the month before."""
    rows = conn.execute(
        f"""WITH w AS ({WEATHER_DAYS}),
                ft AS (SELECT date_trunc('month', day)::date AS month,
                              count(*) FILTER (WHERE tmin < 0 AND tmax > 0) AS cycles,
                              count(*) AS days
                       FROM w GROUP BY 1),
                p AS (SELECT date_trunc('month', day)::date AS month, sum(requests) AS reports
                      FROM normalized.service_requests_daily WHERE {POTHOLE} GROUP BY 1)
            SELECT p.month, p.reports, ft.cycles, ft.days
            FROM p JOIN ft ON ft.month = p.month - interval '1 month'
            WHERE ft.days >= 25
            ORDER BY 1"""
    ).fetchall()
    if len(rows) < 24:
        return None
    xs = [float(r["cycles"]) for r in rows]
    ys = [float(r["reports"]) for r in rows]
    n = len(rows)
    mx, my = sum(xs) / n, sum(ys) / n
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    r = sxy / (sxx * syy) ** 0.5
    by_month = {}
    for row in rows:
        by_month.setdefault(row["month"].month, []).append(float(row["reports"]))
    months = sorted(by_month)
    averages = [round(sum(by_month[m]) / len(by_month[m])) for m in months]
    strength = "closely" if r >= 0.7 else "clearly" if r >= 0.5 else "loosely"
    peak = months[averages.index(max(averages))]
    low = months[averages.index(min(averages))]
    names = [date(2000, m, 1).strftime("%b") for m in months]
    return {
        "id": "potholes",
        "numbers": {"peak_month": peak, "correlation": round(r, 2)},
        "topic": "Streets",
        "stat": {
            "value": f"{max(averages):,}",
            "label": f"pothole reports in a typical {date(2000, peak, 1):%B}",
        },
        "title": f"Pothole reports peak in {date(2000, peak, 1):%B}, after the freeze-thaw",
        "summary": (
            f"311 pothole reports average {max(averages):,} in {date(2000, peak, 1):%B} and "
            f"{min(averages):,} in {date(2000, low, 1):%B}. Month by month, reports "
            f"{strength} track "
            f"the number of days in the month before that froze and thawed (correlation "
            f"{r:.2f} over {n} months)."
        ),
        "chart": {
            "kind": "bars",
            "x": names,
            "y_label": "Pothole reports per month",
            "highlight": months.index(peak),
            "series": [{"name": "Average reports", "values": averages}],
        },
        "method": (
            "311 service requests whose type mentions potholes, counted by month, against "
            "the number of days in the previous month whose low was below 0 °C and high "
            "above it at the downtown weather station. The correlation is Pearson's r. A "
            "report is a request, not a measured pothole: several can describe one hole."
        ),
        "period": [rows[0]["month"], rows[-1]["month"]],
        "sources": ["City of Toronto 311 service requests", "ECCC hourly weather"],
    }


RAIN_BANDS = ((0, 1, "Under 1 mm"), (1, 10, "1 to 10 mm"), (10, 1000, "10 mm or more"))


def beach_rain(conn) -> dict | None:
    """Beach days over Toronto's E. coli standard by the rain of the day before."""
    rows = conn.execute(
        f"""WITH w AS ({WEATHER_DAYS}),
                b AS ({beaches.DAILY})
            SELECT w.precip AS rain, b.geomean, b.day
            FROM b JOIN w ON w.day = b.day - 1"""
    ).fetchall()
    groups = {label: [0, 0] for _, _, label in RAIN_BANDS}  # beach days, unsafe
    for r in rows:
        for low, high, label in RAIN_BANDS:
            if low <= float(r["rain"]) < high:
                groups[label][0] += 1
                groups[label][1] += round(float(r["geomean"])) > beaches.UNSAFE
    labels = [label for _, _, label in RAIN_BANDS]
    if any(groups[label][0] < 50 for label in labels):
        return None
    shares = [groups[label][1] / groups[label][0] for label in labels]
    return {
        "id": "beach-rain",
        "numbers": {"dry_unsafe_pct": _pct(shares[0]), "wet_unsafe_pct": _pct(shares[-1])},
        "topic": "Beaches",
        "stat": {
            "value": f"{_pct(shares[-1])}%",
            "label": "of beach days unsafe after 10 mm of rain",
        },
        "title": (
            f"After 10 mm of rain, {_pct(shares[-1])}% of beach days fail the E. coli "
            f"standard, against {_pct(shares[0])}% after a dry day"
        ),
        "summary": (
            f"Across {len(rows):,} beach sampling days, a beach's water was over Toronto's "
            f"standard of {beaches.UNSAFE} E. coli per 100 mL on {_pct(shares[0])}% of days "
            f"after a day with under 1 mm of rain, {_pct(shares[1])}% after 1 to 10 mm and "
            f"{_pct(shares[-1])}% after 10 mm or more."
        ),
        "chart": {
            "kind": "bars",
            "x": labels,
            "x_label": "Rain the day before",
            "y_label": "Beach days over the standard, %",
            "highlight": len(labels) - 1,
            "series": [{"name": "Over the standard", "values": [round(100 * s) for s in shares]}],
        },
        "method": (
            "Toronto Public Health's beach samples: each beach's result for a day is the "
            "geometric mean of its sites, compared with Toronto's standard of 100 E. coli per "
            "100 mL (Ontario and Canada use 200). Rain is the previous calendar day's total "
            "at the downtown weather station, not at the beach."
        ),
        "period": [min(r["day"] for r in rows), max(r["day"] for r in rows)],
        "sources": ["Toronto Public Health beach water quality", "ECCC hourly weather"],
    }


AGE_BANDS = ((0, 5, "Under 5 years"), (5, 20, "5 to 19 years"), (20, 200, "20 years or more"))


def food_age(conn, today: date) -> dict | None:
    """Inspection results by how long a premises has been licensed at its address."""
    since = food_licences.since_listed(conn)
    if len(since) < 1000:
        return None
    rows = conn.execute(
        """SELECT premises_id, count(*) AS inspections,
                  count(*) FILTER (WHERE status <> 'Pass') AS failed
           FROM normalized.food_inspections WHERE inspected_on >= %s
           GROUP BY 1""",
        (today - timedelta(days=730),),
    ).fetchall()
    totals = {label: [0, 0, 0] for _, _, label in AGE_BANDS}  # premises, inspections, failed
    for r in rows:
        first = since.get(r["premises_id"])
        if not first:
            continue
        years = (today - first).days / 365.25
        for low, high, label in AGE_BANDS:
            if low <= years < high:
                t = totals[label]
                t[0] += 1
                t[1] += r["inspections"]
                t[2] += r["failed"]
    labels = [label for _, _, label in AGE_BANDS]
    if any(totals[label][1] < 500 for label in labels):
        return None
    rates = [totals[label][2] / totals[label][1] for label in labels]
    young, old = rates[0], rates[-1]
    if abs(young - old) < 0.02:
        return None  # No real difference: not worth a finding.
    if old < young:
        title = (
            f"Places open 20 years or more fail {_pct(old)}% of inspections, "
            f"newer ones {_pct(young)}%"
        )
    else:
        title = f"Places open 20 years or more fail more often: {_pct(old)}% against {_pct(young)}%"
    return {
        "id": "food-age",
        "topic": "Food",
        "stat": {
            "value": f"{_pct(old)}%",
            "label": "of inspections not passed at places open 20 years or more",
        },
        "title": title,
        "summary": (
            f"Over the last two years, {100 * young:.1f}% of inspections at places licensed at "
            f"their address for under five years ended in a conditional pass or a closure, "
            f"against {100 * rates[1]:.1f}% for 5 to 19 years and {100 * old:.1f}% for 20 years or "
            f"more ({totals[labels[-1]][0]:,} places)."
        ),
        "chart": {
            "kind": "bars",
            "x": labels,
            "y_label": "Inspections not passed, %",
            "series": [{"name": "Not passed", "values": [round(100 * x, 1) for x in rates]}],
        },
        "method": (
            "DineSafe inspections of the last two years at premises matched to a business "
            "licence at the same address under a similar name; age is from the earliest such "
            "licence. A result other than Pass counts as not passed. Places that closed are "
            "missing, so older places are survivors: this shows a difference, not a cause."
        ),
        "period": [today - timedelta(days=730), today],
        "sources": ["Toronto Public Health DineSafe", "City of Toronto business licences"],
    }


def ghost_routes(conn) -> dict | None:
    """The bus and streetcar routes with the largest share of scheduled service not seen
    on the live vehicle feed."""
    rows = conn.execute(
        """WITH names AS (
             SELECT DISTINCT ON (route_id) route_id, short_name, long_name
             FROM normalized.ttc_surface_routes ORDER BY route_id, feed_version DESC)
           SELECT d.route_id, min(n.short_name) AS short_name, min(n.long_name) AS long_name,
                  count(DISTINCT d.service_date) AS days,
                  1 - sum(d.delivered * d.scheduled_trips) / sum(d.scheduled_trips) AS missing,
                  sum(d.empty_hours) AS empty_hours,
                  min(d.service_date) AS first, max(d.service_date) AS last
           FROM analytics.ttc_surface_delivery_daily d
           LEFT JOIN names n USING (route_id)
           WHERE d.stops >= 3
           GROUP BY 1
           HAVING count(DISTINCT d.service_date) >= 28 AND sum(d.scheduled_trips) >= 1000
           ORDER BY 5 DESC"""
    ).fetchall()
    if len(rows) < 20:
        return None
    top = rows[:10]
    lead = top[0]
    overall = conn.execute(
        """SELECT 1 - sum(delivered * scheduled_trips) / sum(scheduled_trips) AS missing
           FROM analytics.ttc_surface_delivery_daily WHERE stops >= 3"""
    ).fetchone()["missing"]

    return {
        "id": "ghost-routes",
        "numbers": {"route": lead["route_id"], "missing": round(float(lead["missing"]), 3)},
        "topic": "Buses",
        "stat": {
            "value": f"{_pct(float(lead['missing']))}%",
            "label": f"of route {lead['short_name'] or lead['route_id']} trips not seen live",
        },
        "title": f"{_route(lead)} has the most scheduled service missing from the live feed",
        "summary": (
            f"About {_pct(float(lead['missing']))}% of {_route(lead)}'s scheduled trips "
            f"were not seen on the TTC's live vehicle feed, against "
            f"{_pct(float(overall))}% across all routes. Missing trips are not proof of "
            f"cancellation: a bus with its tracker off looks the same."
        ),
        "chart": {
            "kind": "hbars",
            "highlight": 0,
            "x": [_route(r) for r in top],
            "y_label": "Share of scheduled trips not seen (%)",
            "series": [
                {"name": "Not seen (%)", "values": [_pct(float(r["missing"])) for r in top]}
            ],
        },
        "method": (
            "For each route, direction and service day, the share of scheduled vehicles seen "
            "passing its measurement stops (the upper quartile of its stops, so a stop that "
            "is often missed does not count against the route), weighted by scheduled trips. "
            "Routes with at least 28 days and 1,000 scheduled trips; hours overlapping a gap "
            "in the site's own collection are left out."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": ["TTC GTFS schedule", "TTC GTFS-realtime vehicle positions"],
    }


# Downtown Line 1 stations that serve Scotiabank Arena, Rogers Centre and Coca-Cola
# Coliseum crowds. Evenings are 8 p.m. to midnight, when crowds leave; an event evening has
# an event at one of those venues that started 2 to 4 hours before the train.
CROWD_STATIONS = ("union", "st-andrew", "king")
CROWD_VENUES = ("scotiabank arena", "rogers centre", "coca-cola coliseum")
CROWD_MIN_NIGHTS = 10


def event_crowds(conn) -> dict | None:
    """Line 1 gaps between trains at the downtown stations on evenings when an arena or
    stadium crowd leaves, against other evenings."""
    rows = conn.execute(
        """WITH gaps AS (
             SELECT h.service_date, h.headway_seconds,
                    EXISTS (SELECT 1 FROM normalized.major_venue_starts e
                            WHERE e.venue = ANY(%(venues)s)
                              AND h.arrived_at BETWEEN e.starts_at + interval '2 hours'
                                                   AND e.starts_at + interval '4 hours')
                      AS crowd
             FROM analytics.ttc_headways h
             WHERE h.route_id = '1' AND h.station_key = ANY(%(stations)s)
               AND NOT h.implausible AND NOT h.spans_collection_gap AND NOT h.outside_service
               AND NOT h.is_terminal
               AND extract(hour FROM h.arrived_at AT TIME ZONE 'America/Toronto') >= 20
               AND h.service_date >= (SELECT min(starts_at)::date
                                      FROM normalized.major_venue_starts))
           SELECT crowd, count(*) AS gaps, count(DISTINCT service_date) AS nights,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY headway_seconds) AS median,
                  avg((headway_seconds > 600)::int) AS long_share,
                  min(service_date) AS first, max(service_date) AS last
           FROM gaps GROUP BY crowd""",
        {"venues": list(CROWD_VENUES), "stations": list(CROWD_STATIONS)},
    ).fetchall()
    by = {r["crowd"]: r for r in rows}
    crowd, other = by.get(True), by.get(False)
    if not crowd or not other or crowd["nights"] < CROWD_MIN_NIGHTS:
        return None
    worse = float(crowd["median"]) - float(other["median"])
    return {
        "id": "event-crowds",
        "numbers": {
            "nights": crowd["nights"],
            "median_crowd": round(float(crowd["median"])),
            "median_other": round(float(other["median"])),
        },
        "topic": "Subway",
        "no_effect": abs(worse) < 30,
        "title": (
            "Line 1 downtown runs about as usual when arena and stadium crowds leave"
            if abs(worse) < 30
            else f"Line 1 downtown gaps are {abs(worse) / 60:.1f} min "
            f"{'longer' if worse > 0 else 'shorter'} when arena and stadium crowds leave"
        ),
        "summary": (
            f"On {crowd['nights']} evenings with an event at Scotiabank Arena, Rogers Centre "
            f"or Coca-Cola Coliseum, the median gap between Line 1 trains at Union, St Andrew "
            f"and King as the crowd left was {float(crowd['median']) / 60:.1f} minutes, "
            f"against {float(other['median']) / 60:.1f} on other evenings. Gaps over 10 "
            f"minutes were {_pct(float(crowd['long_share']))}% of the total against "
            f"{_pct(float(other['long_share']))}%."
        ),
        "chart": {
            "kind": "bars",
            "x": ["Other evenings", "Event evenings"],
            "y_label": "Median gap between trains (min)",
            "highlight": 1,
            "series": [
                {
                    "name": "Median gap (min)",
                    "values": [
                        round(float(other["median"]) / 60, 1),
                        round(float(crowd["median"]) / 60, 1),
                    ],
                }
            ],
        },
        "method": (
            "Measured gaps between Line 1 trains at Union, St Andrew and King from 8 p.m. to "
            "the end of service. A gap is on an event evening when an event at one of the "
            "three venues started 2 to 4 hours before the train arrived. Only nights since "
            "the site began recording venue start times are compared, and at least "
            f"{CROWD_MIN_NIGHTS} event evenings are needed."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": [
            "TTC GTFS-realtime predictions",
            "Ticketmaster Discovery API (venue start times)",
        ],
    }


COUNTDOWN_LEADS = (10, 5, 2)
COUNTDOWN_MIN_SAMPLES = 1000  # Arrivals per line at 2 minutes out.
COUNTDOWN_MIN_DAYS = 7


def countdown_accuracy(conn) -> dict | None:
    """How much later than the 2-minute countdown subway trains reach the platform, by
    line, and how often the countdown is within a minute at 10, 5 and 2 minutes out."""
    rows = conn.execute(
        """SELECT e.route_id, v.lead, count(*) AS samples,
                  avg((abs(extract(epoch FROM e.predicted_arrival - v.said)) <= 60)::int)
                    AS within_minute,
                  percentile_cont(0.5) WITHIN GROUP
                    (ORDER BY extract(epoch FROM e.predicted_arrival - v.said)) AS median_late,
                  min(e.service_date) AS first, max(e.service_date) AS last
           FROM normalized.ttc_train_stop_events e
           CROSS JOIN LATERAL (VALUES (10, e.countdown_10), (5, e.countdown_5),
                                      (2, e.countdown_2)) AS v (lead, said)
           WHERE v.said IS NOT NULL AND e.passed_at IS NOT NULL
             AND e.service_date >= current_date - 28
           GROUP BY 1, 2"""
    ).fetchall()
    two = sorted(
        (r for r in rows if r["lead"] == 2 and r["samples"] >= COUNTDOWN_MIN_SAMPLES),
        key=lambda r: r["route_id"],
    )
    if len(two) < 2:
        return None
    first, last = min(r["first"] for r in rows), max(r["last"] for r in rows)
    if (last - first).days + 1 < COUNTDOWN_MIN_DAYS:
        return None

    def within(lead):
        part = [r for r in rows if r["lead"] == lead]
        n = sum(r["samples"] for r in part)
        return sum(float(r["within_minute"]) * r["samples"] for r in part) / n

    worst = max(two, key=lambda r: float(r["median_late"]))
    best = min(two, key=lambda r: float(r["median_late"]))
    late = float(worst["median_late"]) / 60
    return {
        "id": "countdown-accuracy",
        "numbers": {f"within_minute_{n}": round(within(n), 3) for n in COUNTDOWN_LEADS},
        "topic": "Subway",
        "stat": {
            "value": f"+{late:.1f} min",
            "label": f'Line {worst["route_id"]} arrival after "2 minutes"',
        },
        "title": (
            f"When the countdown says 2 minutes, a Line {worst['route_id']} train typically "
            f"arrives {late:.1f} minutes later than that"
        ),
        "summary": (
            f"Across {sum(r['samples'] for r in rows):,} subway arrivals, the countdown was "
            f"within a minute of the arrival {_pct(within(10))}% of the time at 10 minutes "
            f"out, {_pct(within(5))}% at 5 and {_pct(within(2))}% at 2. Misses lean late, "
            f"not early: at 2 minutes the typical Line {worst['route_id']} train came "
            f"{late:.1f} minutes after the countdown, a Line {best['route_id']} train "
            f"{float(best['median_late']) / 60:.1f}."
        ),
        "chart": {
            "kind": "hbars",
            "x": [f"Line {r['route_id']}" for r in two],
            "y_label": "Typical minutes later than the 2-minute countdown",
            "highlight": two.index(worst),
            "series": [
                {
                    "name": "Minutes later",
                    "values": [max(0.0, round(float(r["median_late"]) / 60, 1)) for r in two],
                }
            ],
        },
        "method": (
            "For each subway train and platform, the site keeps the prediction from the first "
            "feed update in which the train was 9 to 10, 4 to 5 and 1 to 2 minutes away, and "
            "compares it with the final prediction of a visit the train completed, which is "
            "when it reached the platform. The chart shows the median difference at 2 minutes "
            "out for each line. The last 28 days; shown once there are "
            f"{COUNTDOWN_MIN_DAYS} days and at least {COUNTDOWN_MIN_SAMPLES:,} arrivals per line."
        ),
        "period": [first, last],
        "sources": ["TTC GTFS-realtime predictions"],
    }


BUNCH_MIN_HEADWAYS = 20000


def bus_bunching(conn) -> dict | None:
    """The bus and streetcar routes whose vehicles most often arrive bunched."""
    rows = conn.execute(
        """WITH names AS (
             SELECT DISTINCT ON (route_id) route_id, short_name, long_name
             FROM normalized.ttc_surface_routes ORDER BY route_id, feed_version DESC)
           SELECT r.route_id, min(n.short_name) AS short_name, min(n.long_name) AS long_name,
                  sum(r.bunched) AS bunched, sum(r.headways) AS headways,
                  sum(r.bunched)::float / sum(r.headways) AS share,
                  min(r.service_date) AS first, max(r.service_date) AS last
           FROM analytics.ttc_surface_reliability_daily r
           LEFT JOIN names n USING (route_id)
           GROUP BY 1
           HAVING sum(r.headways) >= %s AND count(DISTINCT r.service_date) >= 28
           ORDER BY 6 DESC""",
        (BUNCH_MIN_HEADWAYS,),
    ).fetchall()
    if len(rows) < 20:
        return None
    overall = sum(r["bunched"] for r in rows) / sum(r["headways"] for r in rows)
    top, lead = rows[:8], rows[0]

    share = float(lead["share"])
    return {
        "id": "bus-bunching",
        "numbers": {"route": lead["route_id"], "share": round(share, 3)},
        "topic": "Buses",
        "stat": {"value": f"{_pct(share)}%", "label": f"of {_route(lead)} arrivals bunched"},
        "title": (
            f"{_route(lead)} bunches more than any other route: {_pct(share)}% of its "
            f"vehicles arrive right behind another"
        ),
        "summary": (
            f"On {_route(lead)}, {_pct(share)}% of arrivals at a stop came within a quarter "
            f"of the scheduled gap of the vehicle before, against {_pct(overall)}% across "
            f"{len(rows)} busy routes. Bunching leaves a long wait behind the pair."
        ),
        "chart": {
            "kind": "hbars",
            "x": [_route(r) for r in top],
            "y_label": "Arrivals bunched, %",
            "highlight": 0,
            "series": [{"name": "Bunched (%)", "values": [_pct(float(r["share"])) for r in top]}],
        },
        "method": (
            "Measured gaps between consecutive TTC buses and streetcars at each stop, from the "
            "live vehicle positions. An arrival is bunched when it came less than a quarter of "
            "the scheduled headway after the vehicle before. Routes with at least "
            f"{BUNCH_MIN_HEADWAYS:,} measured gaps over 28 days or more."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": ["TTC GTFS-realtime vehicle positions", "TTC GTFS schedule"],
    }


def elevator_outages(conn) -> dict | None:
    """The subway stations whose elevators were out of service longest."""
    rows = conn.execute(
        """SELECT station_name, count(*) AS outages,
                  sum(duration_minutes) / 60.0 AS hours, min(first_seen_at) AS first
           FROM analytics.ttc_elevator_outages
           WHERE device_type ILIKE 'elevator%%' AND duration_minutes IS NOT NULL
           GROUP BY 1 ORDER BY 3 DESC"""
    ).fetchall()
    if len(rows) < 20:
        return None
    first = min(r["first"] for r in rows).date()
    top, lead = rows[:8], rows[0]
    total = sum(float(r["hours"]) for r in rows)
    hours = round(float(lead["hours"]))
    return {
        "id": "elevator-outages",
        "numbers": {"station": lead["station_name"], "hours": hours},
        "topic": "Accessibility",
        "stat": {"value": f"{hours:,} h", "label": f"elevators out at {lead['station_name']}"},
        "title": (
            f"{lead['station_name']} station's elevators were out of service longer than any "
            f"other station's: {hours:,} hours"
        ),
        "summary": (
            f"Elevators at {len(rows)} subway stations were out of service for {round(total):,} "
            f"hours in all. {lead['station_name']} alone accounts for {_pct(hours / total)}%, "
            f"over {lead['outages']} outages; the eight stations below account for "
            f"{_pct(sum(float(r['hours']) for r in top) / total)}%."
        ),
        "chart": {
            "kind": "hbars",
            "x": [r["station_name"] for r in top],
            "y_label": "Hours out of service",
            "highlight": 0,
            "series": [{"name": "Hours", "values": [round(float(r["hours"])) for r in top]}],
        },
        "method": (
            "TTC service alerts for elevators, each from the first poll that listed it to the "
            "first that did not. An outage already listed when collection began counts from "
            "that moment, so its hours are a lower bound. Hours at a station add up across "
            "its elevators."
        ),
        "period": [first, date.today()],
        "sources": ["TTC GTFS-realtime service alerts"],
    }


RAIN_TTC_MIN_DAYS = 10


def rain_ttc(conn) -> dict | None:
    """Measured bus and subway service on wet weekdays against dry ones."""
    rows = conn.execute(
        f"""WITH w AS ({WEATHER_DAYS}),
                b AS (SELECT service_date AS day,
                             sum(long_gaps)::float / sum(headways) AS long_share,
                             sum(bunched)::float / sum(headways) AS bunched_share
                      FROM analytics.ttc_surface_reliability_daily
                      WHERE day_type = 'weekday' GROUP BY 1),
                s AS (SELECT service_date AS day, avg(headway_seconds) AS headway
                      FROM analytics.ttc_headways
                      WHERE NOT implausible AND NOT spans_collection_gap
                        AND NOT outside_service AND extract(isodow FROM service_date) < 6
                      GROUP BY 1)
            SELECT w.precip >= %s AS wet, count(*) AS days,
                   avg(b.long_share) AS long_share, avg(b.bunched_share) AS bunched_share,
                   avg(s.headway) AS headway, min(b.day) AS first, max(b.day) AS last
            FROM b JOIN s USING (day) JOIN w USING (day)
            GROUP BY 1""",
        (WET_MM,),
    ).fetchall()
    by = {r["wet"]: r for r in rows}
    if any(by.get(k) is None or by[k]["days"] < RAIN_TTC_MIN_DAYS for k in (True, False)):
        return None
    wet, dry = by[True], by[False]
    dl, wl = 100 * float(dry["long_share"]), 100 * float(wet["long_share"])
    change = float(wet["headway"]) / float(dry["headway"]) - 1
    small = abs(wl - dl) < 1.5 and abs(change) < 0.05
    title = (
        f"Rain barely changes TTC service: long gaps between buses go from {dl:.1f}% to {wl:.1f}%"
        if small
        else f"Rain stretches TTC service: long gaps between buses go from {dl:.1f}% to {wl:.1f}%"
    )
    return {
        "id": "rain-ttc",
        "numbers": {"dry_long_pct": round(dl, 1), "wet_long_pct": round(wl, 1)},
        "topic": "Weather",
        "no_effect": small,
        "stat": {"value": f"{_signed(wl - dl, 1)} pts", "label": "long bus gaps on a wet weekday"},
        "title": title,
        "summary": (
            f"On {wet['days']} wet weekdays ({WET_MM:g} mm of rain or more), {wl:.1f}% of gaps "
            f"between buses and streetcars were long, against {dl:.1f}% on {dry['days']} dry "
            f"weekdays. The average gap between subway trains was {_pct(abs(change))}% "
            f"{'longer' if change >= 0 else 'shorter'}. "
            "Bike Share, by contrast, loses about a quarter of its trips on a wet day."
        ),
        "chart": {
            "kind": "bars",
            "x": ["Dry weekdays", "Wet weekdays"],
            "y_label": "Bus and streetcar gaps that were long, %",
            "highlight": 1,
            "series": [{"name": "Long gaps (%)", "values": [round(dl, 1), round(wl, 1)]}],
        },
        "method": (
            "Measured gaps between TTC buses and streetcars at each stop, and between subway "
            "trains at each platform, on weekdays. A long gap is more than twice the scheduled "
            "headway. A wet day had at least 1 mm of precipitation at the downtown weather "
            "station. Only days since live measurement began are compared."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": ["TTC GTFS-realtime", "ECCC hourly weather"],
    }


# Street traffic from bus and streetcar pace (analytics.ttc_surface_pace_hourly): timetable
# seconds covered per real second, so 0.9 means a trip took 1/0.9 = 11% longer than planned.
TRAFFIC_HOURS = (7, 19)  # Weekday daytime, 7 a.m. to 7 p.m.
TRAFFIC_MIN_DRY = 10


def weather_traffic(conn) -> dict | None:
    """How much longer buses and streetcars take on wet and snowy weekdays than dry ones."""
    rows = conn.execute(
        f"""WITH w AS ({WEATHER_DAYS}),
                d AS (SELECT service_date AS day,
                             sum(scheduled_seconds) / sum(actual_seconds) AS pace
                      FROM analytics.ttc_surface_pace_hourly
                      WHERE day_type = 'weekday' AND hour >= %s AND hour < %s
                      GROUP BY 1 HAVING sum(legs) >= 2000)
            SELECT CASE WHEN w.snow >= %s THEN 'snow' WHEN w.precip >= %s THEN 'rain'
                        ELSE 'dry' END AS kind,
                   count(*) AS days, avg(d.pace) AS pace, min(d.day) AS first, max(d.day) AS last
            FROM d JOIN w USING (day) GROUP BY 1""",
        (*TRAFFIC_HOURS, SNOW_MM, WET_MM),
    ).fetchall()
    by = {r["kind"]: r for r in rows}
    dry = by.get("dry")
    if not dry or dry["days"] < TRAFFIC_MIN_DRY:
        return None
    kinds = [k for k in ("rain", "snow") if by.get(k) and by[k]["days"] >= MIN_DAYS]
    if not kinds:
        return None
    longer = {k: float(dry["pace"]) / float(by[k]["pace"]) - 1 for k in kinds}
    worst = max(kinds, key=lambda k: longer[k])
    label = {"dry": "Dry weekdays", "rain": "Wet weekdays", "snow": "Snowy weekdays"}
    words = {"rain": "wet", "snow": "snowy"}
    order = ["dry", *kinds]
    same = abs(longer[worst]) < NO_EFFECT
    return {
        "id": "weather-traffic",
        "numbers": {f"{k}_longer_pct": round(100 * v, 1) for k, v in longer.items()},
        "topic": "Weather",
        "no_effect": same,
        "stat": {
            "value": f"{_signed(100 * longer[worst])}%",
            "label": f"bus trip time on a {words[worst]} weekday",
        },
        "title": (
            f"Buses and streetcars take about as long on {words[worst]} weekdays as on dry ones"
            if same
            else f"Buses and streetcars take {abs(100 * longer[worst]):.0f}% "
            f"{'longer' if longer[worst] >= 0 else 'less time'} on {words[worst]} weekdays"
        ),
        "summary": " ".join(
            f"On {by[k]['days']} {words[k]} weekdays, trips took "
            + (
                "the same time as"
                if abs(longer[k]) < 0.005
                else f"{abs(100 * longer[k]):.0f}% "
                f"{'longer' if longer[k] >= 0 else 'less time'} than"
            )
            + f" on {dry['days']} dry ones."
            for k in kinds
        )
        + " The Status page uses these numbers when rain or snow is forecast.",
        "chart": {
            "kind": "bars",
            "x": [label[k] for k in order],
            "y_label": "Trip time against dry weekdays (%)",
            "highlight": order.index(worst),
            "series": [
                {
                    "name": "Trip time (%)",
                    "values": [0] + [round(100 * longer[k], 1) for k in kinds],
                }
            ],
        },
        "method": (
            "Time taken by TTC buses and streetcars between measurement stops against the "
            "timetable, from 7 a.m. to 7 p.m. on weekdays, over every route. A wet day had at "
            f"least {WET_MM:g} mm of precipitation and a snowy day at least {SNOW_MM:g} mm "
            "falling at or below 0.5 °C, at the downtown weather station. Legs under a minute "
            "of timetable or over four times it are left out."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": [
            "TTC GTFS-realtime vehicle positions",
            "TTC GTFS schedule",
            "ECCC hourly weather",
        ],
    }


# Routes with a stop within EVENT_ROUTE_M of one of the venues, from 6 p.m. to midnight.
VENUES = {
    "scotiabank arena": (43.6435, -79.3791),
    "rogers centre": (43.6414, -79.3894),
    "coca-cola coliseum": (43.6365, -79.4152),
}
EVENT_ROUTE_M = 500
EVENT_HOURS = (18, 24)


def event_traffic(conn) -> dict | None:
    """Bus and streetcar trip times near the arena and stadium on event evenings."""
    near = " OR ".join(
        f"(111130 * sqrt(power(s.lat - {lat}, 2) + power((s.lon - ({lon})) * 0.7224, 2))"
        f" < {EVENT_ROUTE_M})"
        for lat, lon in VENUES.values()
    )
    rows = conn.execute(
        f"""WITH version AS (SELECT feed_version FROM normalized.ttc_gtfs_versions
                             ORDER BY loaded_at DESC LIMIT 1),
                routes AS (SELECT DISTINCT p.route_id
                           FROM normalized.ttc_surface_patterns p
                           JOIN version v USING (feed_version)
                           JOIN normalized.ttc_surface_pattern_stops ps
                             ON ps.feed_version = p.feed_version AND ps.pattern_id = p.pattern_id
                           JOIN normalized.ttc_surface_stops s
                             ON s.feed_version = ps.feed_version AND s.stop_id = ps.stop_id
                           WHERE {near}),
                nights AS (SELECT DISTINCT (starts_at AT TIME ZONE 'America/Toronto')::date AS day
                           FROM normalized.major_venue_starts
                           WHERE venue = ANY(%(venues)s)
                             AND extract(hour FROM starts_at AT TIME ZONE 'America/Toronto')
                                 BETWEEN 17 AND 21),
                d AS (SELECT service_date AS day,
                             sum(scheduled_seconds) / sum(actual_seconds) AS pace
                      FROM analytics.ttc_surface_pace_hourly
                      WHERE route_id IN (SELECT route_id FROM routes)
                        AND hour >= %(h0)s AND hour < %(h1)s
                        AND service_date >= (SELECT min(starts_at)::date
                                             FROM normalized.major_venue_starts)
                      GROUP BY 1)
            SELECT d.day IN (SELECT day FROM nights) AS event, count(*) AS days,
                   avg(d.pace) AS pace, min(d.day) AS first, max(d.day) AS last,
                   (SELECT count(*) FROM routes) AS routes
            FROM d GROUP BY 1""",
        {"venues": list(VENUES), "h0": EVENT_HOURS[0], "h1": EVENT_HOURS[1]},
    ).fetchall()
    by = {r["event"]: r for r in rows}
    event, other = by.get(True), by.get(False)
    if not event or not other or event["days"] < CROWD_MIN_NIGHTS:
        return None
    longer = float(other["pace"]) / float(event["pace"]) - 1
    return {
        "id": "event-traffic",
        "numbers": {"nights": event["days"], "longer_pct": round(100 * longer, 1)},
        "topic": "Events",
        "no_effect": abs(longer) < NO_EFFECT,
        "stat": {
            "value": f"{_signed(100 * longer)}%",
            "label": "bus and streetcar trip time near the venues",
        },
        "title": (
            "Buses and streetcars near the arena and stadium run as usual on event evenings"
            if abs(longer) < NO_EFFECT
            else f"Buses and streetcars near the arena and stadium take {abs(100 * longer):.0f}% "
            f"{'longer' if longer > 0 else 'less time'} on event evenings"
        ),
        "summary": (
            f"On {event['days']} evenings with an event at Scotiabank Arena, Rogers Centre or "
            f"Coca-Cola Coliseum, the {event['routes']} routes that stop within {EVENT_ROUTE_M} m "
            f"of them took {abs(100 * longer):.0f}% {'longer' if longer >= 0 else 'less time'} "
            f"from 6 p.m. to midnight than on {other['days']} other evenings."
        ),
        "chart": {
            "kind": "bars",
            "x": ["Other evenings", "Event evenings"],
            "y_label": "Trip time against other evenings (%)",
            "highlight": 1,
            "series": [{"name": "Trip time (%)", "values": [0, round(100 * longer, 1)]}],
        },
        "method": (
            "Time taken by TTC buses and streetcars between measurement stops against the "
            f"timetable, from 6 p.m. to midnight, on every route with a stop within "
            f"{EVENT_ROUTE_M} m of one of the three venues. An event evening has an event "
            "starting there between 5 and 9 p.m. Only evenings since the site began recording "
            f"venue start times are compared, and at least {CROWD_MIN_NIGHTS} event evenings "
            "are needed."
        ),
        "period": [min(r["first"] for r in rows), max(r["last"] for r in rows)],
        "sources": [
            "TTC GTFS-realtime vehicle positions",
            "Ticketmaster Discovery API (venue start times)",
        ],
    }


COLLISION_YEARS = 10


def collision_hotspots(conn, today: date) -> dict | None:
    """The intersections with the most collisions killing or seriously injuring someone."""
    since = today.replace(year=today.year - COLLISION_YEARS, day=1)
    rows = conn.execute(
        """SELECT least(street1, street2) AS a, greatest(street1, street2) AS b,
                  count(*) AS n, count(*) FILTER (WHERE pedestrian OR cyclist) AS walking_cycling
           FROM normalized.ksi_collisions
           WHERE street1 IS NOT NULL AND street2 IS NOT NULL AND occurred_at >= %s
           GROUP BY 1, 2 ORDER BY 3 DESC, 1 LIMIT 8""",
        (since,),
    ).fetchall()
    total = conn.execute(
        """SELECT count(*) AS n, count(*) FILTER (WHERE pedestrian OR cyclist) AS wc,
                  count(*) FILTER (WHERE (pedestrian OR cyclist)
                                   AND light ILIKE 'dark%%') AS wc_dark,
                  min(occurred_at)::date AS first, max(occurred_at)::date AS last
           FROM normalized.ksi_collisions WHERE occurred_at >= %s""",
        (since,),
    ).fetchone()
    if not rows or not total["n"] or total["n"] < 1000:
        return None

    def name(r):
        return f"{r['a'].title()} and {r['b'].title()}"

    top = rows[0]
    dark = total["wc_dark"] / total["wc"] if total["wc"] else 0
    return {
        "id": "collision-hotspots",
        "numbers": {"collisions": total["n"], "top": top["n"]},
        "topic": "Streets",
        "stat": {
            "value": f"{_pct(total['wc'] / total['n'])}%",
            "label": "involved someone walking or cycling",
        },
        "title": f"{name(top)} has had the most serious collisions of any Toronto intersection",
        "summary": (
            f"Of {total['n']:,} collisions in which someone was killed or seriously injured "
            f"since {since.year}, {_pct(total['wc'] / total['n'])}% involved a pedestrian or "
            f"cyclist, and {_pct(dark)}% of those happened in the dark. {name(top)} had "
            f"{top['n']}, the most of any intersection. The Streets map marks every "
            "intersection with three or more."
        ),
        "chart": {
            "kind": "hbars",
            "highlight": 0,
            "x": [name(r) for r in rows],
            "y_label": "Collisions killing or seriously injuring someone",
            "series": [{"name": "Collisions", "values": [r["n"] for r in rows]}],
        },
        "method": (
            "Toronto Police Service records of collisions in which someone was killed or "
            "seriously injured, one per collision, counted at each pair of named streets. "
            "Collisions placed along a road rather than at an intersection are not counted "
            "here. In the dark means the police recorded the light as dark or dark with "
            "artificial light."
        ),
        "period": [total["first"], total["last"]],
        "sources": ["Toronto Police Service KSI collisions (City of Toronto Open Data)"],
    }


def all_findings(conn, today: date) -> list[dict]:
    """Every finding with enough data, strongest first. Comparisons that found no real
    difference come last: they are worth publishing, not leading with."""
    found = []
    for build in (
        lambda: countdown_accuracy(conn),
        lambda: snow_delays(conn),
        lambda: beach_rain(conn),
        lambda: bikeshare_rain(conn),
        lambda: ghost_routes(conn),
        lambda: bus_bunching(conn),
        lambda: elevator_outages(conn),
        lambda: collision_hotspots(conn, today),
        lambda: delay_causes(conn),
        lambda: potholes(conn),
        lambda: food_age(conn, today),
        lambda: weather_traffic(conn),
        lambda: rain_ttc(conn),
        lambda: event_traffic(conn),
        lambda: event_crowds(conn),
    ):
        try:
            result = build()
        except Exception:  # One broken finding must not take the page down.
            log.exception("Finding failed")
            conn.rollback()
            continue
        if result:
            found.append({"no_effect": False, **result})
    return sorted(found, key=lambda f: f["no_effect"])
