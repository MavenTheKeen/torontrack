# ruff: noqa: E501  (coordinate fixtures read best one a line)
import io
import zipfile

from tests.ttc_helpers import static_zip
from transit.ttc import static_gtfs
from transit.web.queries import station_measures

# A line that runs south, turns at the bottom and runs north again, about 1 km each way.
U_TRACK = [[43.66, -79.39], [43.65, -79.39], [43.645, -79.385], [43.65, -79.38], [43.66, -79.38]]


def test_stations_are_placed_in_order_along_a_track_that_doubles_back():
    # West side going down, the bottom, then the east side going up: the east side's
    # stations are level with the west side's but must land after the bottom.
    stations = [
        [43.659, -79.3901],
        [43.651, -79.3899],
        [43.6451, -79.385],
        [43.651, -79.3801],
        [43.659, -79.3799],
    ]
    found = station_measures(U_TRACK, stations)
    assert found is not None
    assert all(b > a for a, b in zip(found, found[1:], strict=False))
    assert found[2] > 1100 and found[3] > found[2] + 500


def test_a_station_far_from_the_track_rejects_the_shape():
    assert station_measures(U_TRACK, [[43.66, -79.39], [43.70, -79.30]]) is None


def test_straight_lines_between_stations_measure_their_own_points():
    found = station_measures(U_TRACK, U_TRACK)
    assert found[0] == 0 and found[-1] > found[1] > 0


def with_shapes(zip_bytes: bytes) -> bytes:
    """The test feed with shapes: Line 1's full trips in direction 0 get shape A; one of
    them is given a short shape B, which must not be chosen."""
    source = zipfile.ZipFile(io.BytesIO(zip_bytes))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as target:
        for name in source.namelist():
            text = source.read(name).decode("utf-8")
            if name == "trips.txt":
                rows = text.strip().split("\n")
                header, body = rows[0].split(","), rows[1:]
                trip = header.index("trip_id")
                fixed = []
                for line in body:
                    cells = line.split(",")
                    shape = (
                        "B" if cells[trip] == "102" else "A" if cells[trip].startswith("10") else ""
                    )
                    fixed.append(",".join([*cells, shape]))
                text = "\n".join([",".join([*header, "shape_id"]), *fixed]) + "\n"
            target.writestr(name, text)
        target.writestr(
            "shapes.txt",
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            "A,43.70,-79.40,1\nA,43.66,-79.38,2\nA,43.64,-79.38,3\nB,43.70,-79.40,1\nB,43.69,-79.40,2\n",
        )
    return out.getvalue()


def test_the_line_shape_is_the_one_its_full_trips_use():
    feed = static_gtfs.parse(with_shapes(static_zip()))
    assert feed.shapes == {"1": [[43.7, -79.4], [43.66, -79.38], [43.64, -79.38]]}
    assert static_gtfs.parse(static_zip()).shapes == {}
