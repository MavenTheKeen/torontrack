"""City of Toronto traffic cameras: where each is and the URL of its latest image.

The list is replaced on each load. The site fetches an image only when a visitor opens a
camera and keeps it for a minute, the rate the City refreshes them, so browsers never
contact the City's server.

Contains information licensed under the Open Government Licence – Toronto.
"""

import threading
import time
from datetime import UTC, datetime
from urllib.parse import urlsplit

from transit import open_data
from transit.db import connect
from transit.http import FeedClient, FetchError

PACKAGE = "traffic-cameras"
IMAGE_HOST = "opendata.toronto.ca"
MIN_CAMERAS = 100
IMAGE_MAX_BYTES = 2 << 20
IMAGE_TTL = 60  # seconds
IMAGE_CACHE_SIZE = 64


def read(rows: list[dict]) -> list[tuple]:
    """(camera id, main road, cross road, image URL, lon, lat) for each usable camera."""
    out = []
    for r in rows:
        where = open_data.point(r.get("geometry"))
        url = (r.get("IMAGEURL") or "").strip().replace("http://", "https://", 1)
        try:
            camera = int(r["REC_ID"])
        except (KeyError, TypeError, ValueError):
            continue
        if where is None or urlsplit(url).hostname != IMAGE_HOST or not r.get("MAINROAD"):
            continue
        cross = (r.get("CROSSROAD") or "").strip() or None
        out.append((camera, r["MAINROAD"].strip().title(), cross and cross.title(), url, *where))
    return out


def refresh(database_url: str, client: FeedClient, now: datetime | None = None) -> dict:
    started = now or datetime.now(UTC)
    result = {"status": "failed"}
    with connect(database_url) as conn:
        try:
            cameras = read(open_data.records(client, PACKAGE, 5 << 20))
            if len(cameras) < MIN_CAMERAS:
                raise FetchError(f"Only {len(cameras)} traffic cameras; not loaded")
            with conn.transaction(), conn.cursor() as cur:
                cur.execute("DELETE FROM normalized.traffic_cameras")
                with cur.copy(
                    """COPY normalized.traffic_cameras (camera_id, main_road, cross_road,
                           image_url, lon, lat) FROM STDIN"""
                ) as copy:
                    for row in cameras:
                        copy.write_row(row)
            result.update(status="loaded", rows=len(cameras))
        except (FetchError, KeyError, ValueError, TypeError) as exc:
            result["error"] = str(exc)[:1000]
        open_data.log(conn, "traffic_cameras", started, result)
    return result


def listed(conn) -> list[list]:
    """[lon, lat, camera id, main road, cross road] for every camera."""
    return [
        [r["lon"], r["lat"], r["camera_id"], r["main_road"], r["cross_road"]]
        for r in conn.execute(
            "SELECT lon, lat, camera_id, main_road, cross_road FROM normalized.traffic_cameras"
        )
    ]


def image_type(body: bytes) -> str | None:
    if body.startswith(b"\xff\xd8"):
        return "image/jpeg"
    if body.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    return None


class ImageCache:
    """The latest image of each camera, fetched on demand and kept for IMAGE_TTL."""

    def __init__(self, client: FeedClient, clock=time.monotonic):
        self.client, self.clock = client, clock
        self.items: dict[int, tuple[float, bytes]] = {}
        self.lock = threading.Lock()

    def get(self, camera: int, url: str) -> bytes:
        with self.lock:
            hit = self.items.get(camera)
            if hit and self.clock() - hit[0] < IMAGE_TTL:
                return hit[1]
        body = self.client.fetch_bytes(url, host=IMAGE_HOST, max_bytes=IMAGE_MAX_BYTES)
        # The City names its images .jpg but serves PNG for most cameras.
        if image_type(body) is None:
            raise FetchError("Camera image is not a JPEG or PNG")
        with self.lock:
            if len(self.items) >= IMAGE_CACHE_SIZE:
                oldest = min(self.items, key=lambda k: self.items[k][0])
                del self.items[oldest]
            self.items[camera] = (self.clock(), body)
        return body
