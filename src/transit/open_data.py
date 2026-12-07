"""Reading a table from the City of Toronto open data portal (CKAN) and recording loads.

Each dataset is a package; its table is the resource with the datastore active, downloaded
whole as JSON from /datastore/dump.
"""

import json
from datetime import datetime

from transit.http import FeedClient, FetchError
from transit.ttc.sources import STATIC_HOST


def records(client: FeedClient, package: str, max_bytes: int, name: str | None = None) -> list:
    """Every row of the package's datastore table (or the one whose name contains `name`)
    as a dict."""
    meta = json.loads(
        client.fetch_bytes(
            f"https://{STATIC_HOST}/api/3/action/package_show?id={package}", host=STATIC_HOST
        )
    )
    tables = [
        r
        for r in meta["result"]["resources"]
        if r.get("datastore_active") and (name is None or name in r.get("name", ""))
    ]
    if not tables:
        raise FetchError(f"No table in {package}")
    body = json.loads(
        client.fetch_bytes(
            f"https://{STATIC_HOST}/datastore/dump/{tables[0]['id']}?format=json",
            host=STATIC_HOST,
            max_bytes=max_bytes,
        )
    )
    fields = [f["id"] for f in body["fields"]]
    return [dict(zip(fields, row, strict=True)) for row in body["records"]]


def log(conn, source: str, started: datetime, result: dict) -> None:
    conn.execute(
        """INSERT INTO ops.traffic_safety_refreshes
               (source, started_at, finished_at, status, rows, error)
           VALUES (%s, %s, now(), %s, %s, %s)""",
        (source, started, result["status"], result.get("rows"), result.get("error")),
    )


def point(geometry) -> tuple[float, float] | None:
    """(lon, lat) of a GeoJSON point given as text or a dict, or None."""
    try:
        g = json.loads(geometry) if isinstance(geometry, str) else geometry
        if g.get("type") == "MultiPoint":
            lon, lat = g["coordinates"][0][:2]
        elif g.get("type") == "Point":
            lon, lat = g["coordinates"][:2]
        else:
            return None
        return round(float(lon), 6), round(float(lat), 6)
    except (AttributeError, KeyError, IndexError, TypeError, ValueError):
        return None
