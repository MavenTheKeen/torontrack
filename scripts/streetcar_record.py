"""Records streetcar positions from the TTC's public vehicle feed to local files, for the
bunching lab (docs/streetcar-lab.md). The site keeps only each vehicle's newest position,
so the lab needs its own history.

    python scripts/streetcar_record.py --hours 72

Writes one gzipped CSV an hour (UTC) to .local/lab/positions, which git ignores. It reads
the TTC's feed, never this project's server.
"""

import argparse
import csv
import gzip
import time
from datetime import UTC, datetime
from pathlib import Path

import httpx
from google.transit import gtfs_realtime_pb2

from transit.ttc.sources import REALTIME_FEEDS

OUT = Path(__file__).resolve().parents[1] / ".local" / "lab" / "positions"
POLL_S = 15
COLUMNS = "time,vehicle,route,trip,lat,lon,bearing,speed,occupancy".split(",")


def is_streetcar(route: str) -> bool:
    """Streetcar routes are 501 to 512 and their night services 301 to 312."""
    return route.isdigit() and int(route) // 100 in (3, 5) and int(route) % 100 <= 12


def rows(feed) -> list[tuple]:
    found = []
    for entity in feed.entity:
        v = entity.vehicle
        if not is_streetcar(v.trip.route_id):
            continue
        p = v.position
        found.append(
            (
                v.timestamp or feed.header.timestamp,
                v.vehicle.id or v.vehicle.label,
                v.trip.route_id,
                v.trip.trip_id,
                round(p.latitude, 6),
                round(p.longitude, 6),
                round(p.bearing),
                round(p.speed, 1),
                v.occupancy_status if v.HasField("occupancy_status") else "",
            )
        )
    return found


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hours", type=float, default=24)
    end = time.time() + parser.parse_args().hours * 3600
    OUT.mkdir(parents=True, exist_ok=True)
    seen: dict[str, int] = {}
    with httpx.Client(timeout=10) as client:
        while time.time() < end:
            started = time.time()
            try:
                feed = gtfs_realtime_pb2.FeedMessage()
                feed.ParseFromString(
                    client.get(REALTIME_FEEDS["vehicles"]).raise_for_status().content
                )
                new = [r for r in rows(feed) if seen.get(r[1]) != r[0]]
                seen.update((r[1], r[0]) for r in new)
                path = OUT / f"{datetime.now(UTC):%Y-%m-%dT%H}.csv.gz"
                fresh = not path.exists()
                with gzip.open(path, "at", newline="", encoding="utf8") as f:
                    writer = csv.writer(f)
                    if fresh:
                        writer.writerow(COLUMNS)
                    writer.writerows(new)
            except Exception as error:  # A failed poll must not end a long recording.
                print(datetime.now(UTC).isoformat(timespec="seconds"), repr(error), flush=True)
            time.sleep(max(0, POLL_S - (time.time() - started)))


if __name__ == "__main__":
    main()
