"""Neighbourhood crime rates from Toronto Police Service, for each of the City's 158
neighbourhoods and each year since 2014: reported assaults, auto thefts, bicycle thefts,
break and enters, homicides, robberies, shootings, thefts from vehicles and thefts over
$5,000, as counts and per 100,000 residents.

These are past reports by area only. Rates use the people who live in a neighbourhood, so
places many people visit (downtown, malls, entertainment districts) show high rates for
the same risk to any one person, and reporting differs by offence and place. The site
compares each neighbourhood with the city as a whole and says so; it does not forecast.

Contains information licensed under the Open Government Licence – Toronto.
"""

import json
from datetime import UTC, datetime

from transit import open_data
from transit.db import connect
from transit.http import FeedClient, FetchError

PACKAGE = "neighbourhood-crime-rates"
KINDS = {
    "ASSAULT": "assault",
    "AUTOTHEFT": "auto_theft",
    "BIKETHEFT": "bike_theft",
    "BREAKENTER": "break_and_enter",
    "HOMICIDE": "homicide",
    "ROBBERY": "robbery",
    "SHOOTING": "shooting",
    "THEFTFROMMV": "theft_from_vehicle",
    "THEFTOVER": "theft_over",
}
LABELS = {
    "assault": "Assaults",
    "auto_theft": "Auto thefts",
    "bike_theft": "Bicycle thefts",
    "break_and_enter": "Break and enters",
    "homicide": "Homicides",
    "robbery": "Robberies",
    "shooting": "Shootings",
    "theft_from_vehicle": "Thefts from vehicles",
    "theft_over": "Thefts over $5,000",
}
MIN_NEIGHBOURHOODS = 150


def _round(geometry: dict, places: int = 5) -> dict:
    def walk(c):
        return (
            [walk(x) for x in c]
            if isinstance(c[0], list)
            else [round(c[0], places), round(c[1], places)]
        )

    return {"type": geometry["type"], "coordinates": walk(geometry["coordinates"])}


def read(rows: list[dict]) -> tuple[list[tuple], list[tuple]]:
    """(neighbourhoods, rates): (hood id, name, latest population, geometry JSON) and
    (hood id, year, kind, incidents, rate)."""
    hoods, rates = [], []
    for r in rows:
        try:
            hood = int(r["HOOD_ID"])
            geometry = (
                json.loads(r["geometry"]) if isinstance(r["geometry"], str) else r["geometry"]
            )
        except (KeyError, TypeError, ValueError):
            continue
        years = sorted({k[-4:] for k in r if k[-4:].isdigit() and k.startswith("POPULATION_")})
        population = next(
            (r.get(f"POPULATION_{y}") for y in reversed(years) if r.get(f"POPULATION_{y}")), None
        )
        hoods.append((hood, r["AREA_NAME"], population, json.dumps(_round(geometry))))
        for source, kind in KINDS.items():
            for y in years:
                count, rate = r.get(f"{source}_{y}"), r.get(f"{source}_RATE_{y}")
                if count is None and rate is None:
                    continue
                rates.append((hood, int(y), kind, count, rate))
    return hoods, rates


def refresh(database_url: str, client: FeedClient, now: datetime | None = None) -> dict:
    started = now or datetime.now(UTC)
    result = {"status": "failed"}
    with connect(database_url) as conn:
        try:
            hoods, rates = read(open_data.records(client, PACKAGE, 30 << 20))
            if len(hoods) < MIN_NEIGHBOURHOODS:
                raise FetchError(f"Only {len(hoods)} neighbourhoods; not loaded")
            with conn.transaction(), conn.cursor() as cur:
                cur.execute("DELETE FROM normalized.neighbourhood_crime")
                cur.execute("DELETE FROM normalized.neighbourhoods")
                with cur.copy(
                    """COPY normalized.neighbourhoods (hood_id, name, population, geometry)
                       FROM STDIN"""
                ) as copy:
                    for row in hoods:
                        copy.write_row(row)
                with cur.copy(
                    """COPY normalized.neighbourhood_crime (hood_id, year, kind, incidents, rate)
                       FROM STDIN"""
                ) as copy:
                    for row in rates:
                        copy.write_row(row)
            result.update(status="loaded", rows=len(rates))
        except (FetchError, KeyError, ValueError, TypeError) as exc:
            result["error"] = str(exc)[:1000]
        open_data.log(conn, "neighbourhood_crime", started, result)
    return result


def compared(conn) -> dict | None:
    """The latest year's rates for each neighbourhood with the city rate for each kind, and
    each neighbourhood's outline."""
    year = conn.execute("SELECT max(year) AS y FROM normalized.neighbourhood_crime").fetchone()["y"]
    if year is None:
        return None
    city = {
        r["kind"]: r
        for r in conn.execute(
            """SELECT c.kind, sum(c.incidents) AS incidents,
                      sum(c.incidents)::float * 100000 / nullif(sum(n.population), 0) AS rate
               FROM normalized.neighbourhood_crime c
               JOIN normalized.neighbourhoods n USING (hood_id)
               WHERE c.year = %s GROUP BY 1""",
            (year,),
        )
    }
    hoods: dict = {}
    for r in conn.execute(
        """SELECT n.hood_id, n.name, n.population, n.geometry, c.kind, c.incidents, c.rate
           FROM normalized.neighbourhoods n
           LEFT JOIN normalized.neighbourhood_crime c
             ON c.hood_id = n.hood_id AND c.year = %s
           ORDER BY n.hood_id""",
        (year,),
    ):
        h = hoods.setdefault(
            r["hood_id"],
            {"id": r["hood_id"], "name": r["name"], "population": r["population"],
             "geometry": r["geometry"], "kinds": {}},
        )  # fmt: skip
        if r["kind"]:
            base = city.get(r["kind"])
            ratio = (
                round(r["rate"] / base["rate"], 2)
                if r["rate"] is not None and base and base["rate"]
                else None
            )
            h["kinds"][r["kind"]] = {
                "incidents": r["incidents"],
                "rate": r["rate"] and round(r["rate"], 1),
                "ratio": ratio,
            }
    return {
        "year": year,
        "labels": LABELS,
        "city": {
            k: {"incidents": v["incidents"], "rate": v["rate"] and round(v["rate"], 1)}
            for k, v in city.items()
        },
        "neighbourhoods": list(hoods.values()),
    }
