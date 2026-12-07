"""Ontario 511 road events (incidents, collisions, closures and construction) in and around
Toronto, from the Ministry of Transportation's 511 developer API.

The API needs a free developer key (ONTARIO_511_API_KEY). Without one the refresh records
that it was skipped and the map shows no 511 events. Events outside the Toronto area are
left out; the list is replaced on every load.

Source: Ontario 511, Ministry of Transportation of Ontario.
"""

import json
from datetime import UTC, datetime
from urllib.parse import urlencode

from transit import open_data
from transit.db import connect
from transit.http import FeedClient, FetchError

HOST = "511on.ca"
# West, south, east, north: Toronto with the highways just past its boundary.
AREA = (-79.75, 43.55, -79.05, 43.95)


def _time(value) -> datetime | None:
    if value in (None, "", 0):
        return None
    try:
        return datetime.fromtimestamp(int(value), UTC)
    except (TypeError, ValueError, OverflowError):
        try:
            return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return None


def parse(events: list[dict]) -> list[tuple]:
    """(event id, kind, road, description, severity, lanes, starts at, updated at, lon, lat)
    for each event in the Toronto area."""
    west, south, east, north = AREA
    out = []
    for e in events:
        try:
            lat, lon = float(e["Latitude"]), float(e["Longitude"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (west <= lon <= east and south <= lat <= north) or not e.get("ID"):
            continue
        out.append(
            (
                str(e["ID"]),
                str(e.get("EventType") or "event").lower(),
                e.get("RoadwayName") or None,
                (e.get("Description") or "").strip()[:600] or None,
                e.get("Severity") or None,
                e.get("LanesAffected") or None,
                _time(e.get("StartDate")),
                _time(e.get("LastUpdated")),
                round(lon, 6),
                round(lat, 6),
            )
        )
    return out


def refresh(
    database_url: str, client: FeedClient, key: str | None, now: datetime | None = None
) -> dict:
    started = now or datetime.now(UTC)
    result = {"status": "failed"}
    with connect(database_url) as conn:
        if not key:
            result = {"status": "skipped", "error": "No ONTARIO_511_API_KEY set"}
        else:
            try:
                query = urlencode({"key": key, "format": "json", "lang": "en"})
                events = json.loads(
                    client.fetch_bytes(
                        f"https://{HOST}/api/v2/get/event?{query}", host=HOST, max_bytes=20 << 20
                    )
                )
                rows = parse(events if isinstance(events, list) else [])
                with conn.transaction(), conn.cursor() as cur:
                    cur.execute("DELETE FROM normalized.road_events_511")
                    with cur.copy(
                        """COPY normalized.road_events_511 (event_id, kind, road, description,
                               severity, lanes, starts_at, updated_at, lon, lat) FROM STDIN"""
                    ) as copy:
                        for row in rows:
                            copy.write_row(row)
                result.update(status="loaded", rows=len(rows))
            except (FetchError, ValueError, TypeError) as exc:
                # Never let the key reach the log.
                result["error"] = str(exc).replace(key, "***")[:1000]
        open_data.log(conn, "ontario_511", started, result)
    return result


def listed(conn) -> list[dict]:
    return [
        {
            "id": r["event_id"],
            "kind": r["kind"],
            "road": r["road"],
            "description": r["description"],
            "severity": r["severity"],
            "lanes": r["lanes"],
            "starts_at": r["starts_at"] and r["starts_at"].isoformat(),
            "point": [r["lon"], r["lat"]],
        }
        for r in conn.execute(
            "SELECT * FROM normalized.road_events_511 ORDER BY updated_at DESC NULLS LAST"
        )
    ]
