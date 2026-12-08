# ruff: noqa: E501 (recorded source rows)
"""Street traffic and safety sources: the parts that need no database."""

import json
from datetime import UTC, datetime, timedelta

import pytest

from transit import cameras, collisions, fire, ontario511, safety, traffic

T0 = datetime(2026, 12, 7, 17, 0, 5, tzinfo=UTC)
# Five stops 100 m apart on a straight line: segments 0-1, 1-2, 2-3 and 3-4.
PATTERN = {
    "pattern_id": 1,
    "stops": ["a", "b", "c", "d", "e"],
    "dist": traffic.cumulative([(0, 0), (100, 0), (200, 0), (300, 0), (400, 0)]),
}


def step(start, end, seconds=20, pattern_id=1):
    previous = {"pattern_id": pattern_id, "position": start, "reported_at": T0}
    current = {"pattern_id": 1, "position": end, "reported_at": T0 + timedelta(seconds=seconds)}
    return traffic.step_segments(previous, current, PATTERN)


def test_cumulative_distances_follow_the_stops():
    assert PATTERN["dist"] == [0, 100, 200, 300, 400]


def test_a_step_is_shared_between_segments_by_distance():
    # 1.5 to 2.5: 50 m on segment 1 and 50 m on segment 2, ten seconds each.
    assert step(1.5, 2.5) == [(1, 50.0, 10.0), (2, 50.0, 10.0)]


def test_terminal_segments_are_left_out():
    assert step(0.2, 1.2) == [(1, 20.0, 4.0)]
    assert step(3.1, 3.9) == []


def test_standing_still_adds_time_without_distance():
    assert step(2.4, 2.4) == [(2, 0.0, 20.0)]


def test_untrusted_steps_record_nothing():
    assert step(2.0, 1.0) == []  # Backwards.
    assert step(1.0, 2.0, seconds=300) == []  # After a long silence.
    assert step(1.0, 2.0, pattern_id=2) == []  # A new trip.


def test_steps_add_up_in_15_minute_bins():
    totals = {}
    traffic.add(totals, PATTERN, step(1.5, 2.5), T0)
    traffic.add(totals, PATTERN, step(2.4, 2.4), T0 + timedelta(minutes=1))
    start = datetime(2026, 12, 7, 17, 0, tzinfo=UTC)
    assert totals[(start, "b", "c")] == [50.0, 10.0, 1]
    assert totals[(start, "c", "d")] == [50.0, 30.0, 2]


def test_levels_and_day_types():
    assert traffic.level(None) == "unknown"
    assert traffic.level(0.9) == "normal"
    assert traffic.level(0.6) == "slow"
    assert traffic.level(0.4) == "very_slow"
    assert traffic.day_type(datetime(2026, 12, 5, 17, tzinfo=UTC)) == "saturday"
    # Sunday 11 p.m. in Toronto is already Monday in UTC.
    assert traffic.day_type(datetime(2026, 12, 7, 4, tzinfo=UTC)) == "sunday"


def test_cameras_need_a_city_image_and_a_point():
    rows = [
        {"REC_ID": 8001, "MAINROAD": "YORK ST", "CROSSROAD": "BREMNER BLVD",
         "IMAGEURL": "http://opendata.toronto.ca/x/loc8001.jpg",
         "geometry": json.dumps({"type": "Point", "coordinates": [-79.38, 43.64]})},
        {"REC_ID": 8002, "MAINROAD": "KING ST", "IMAGEURL": "https://example.com/a.jpg",
         "geometry": json.dumps({"type": "Point", "coordinates": [-79.38, 43.64]})},
    ]  # fmt: skip
    assert cameras.read(rows) == [
        (
            8001,
            "York St",
            "Bremner Blvd",
            "https://opendata.toronto.ca/x/loc8001.jpg",
            -79.38,
            43.64,
        )
    ]


def test_camera_images_are_cached_for_a_minute():
    class Client:
        calls = 0

        def fetch_bytes(self, url, host, max_bytes):
            Client.calls += 1
            assert host == cameras.IMAGE_HOST
            return b"\xff\xd8jpeg"

    now = [0.0]
    cache = cameras.ImageCache(Client(), clock=lambda: now[0])
    cache.get(1, "https://opendata.toronto.ca/a.jpg")
    now[0] = 30
    cache.get(1, "https://opendata.toronto.ca/a.jpg")
    assert Client.calls == 1
    now[0] = 61
    cache.get(1, "https://opendata.toronto.ca/a.jpg")
    assert Client.calls == 2


def person(cid, **flags):
    base = {
        "collision_id": cid, "accdate": "2025-03-01T18:30:00", "stname1": "QUEEN ST W",
        "stname2": "SPADINA AVE", "acclass": "Non-Fatal Injury", "pedestrian": "false",
        "cyclist": "false", "motorcyclist": "false", "rdsfcond": "Wet", "light": "Dark",
        "neighbourhood": "Kensington-Chinatown", "invage": 34, "injury": "Major",
        "geometry": json.dumps({"type": "Point", "coordinates": [-79.3958, 43.6486]}),
    }  # fmt: skip
    return base | flags


def test_collisions_become_one_row_each_without_personal_details():
    rows = collisions.read(
        [person("1"), person("1", pedestrian="true", acclass="Fatal"), person("2", cyclist="true")]
    )
    assert len(rows) == 2
    first = rows[0]
    assert first[0] == "1" and first[4] is True and first[5] is True and first[6] is False
    assert 34 not in first and "Major" not in first


def test_neighbourhood_rates_are_read_by_year_and_kind():
    row = {
        "HOOD_ID": 174, "AREA_NAME": "South Eglinton-Davisville",
        "POPULATION_2024": 28000, "POPULATION_2025": 28317,
        "ASSAULT_2025": 123, "ASSAULT_RATE_2025": 434.4, "HOMICIDE_2025": None,
        "HOMICIDE_RATE_2025": None,
        "geometry": json.dumps({"type": "Polygon", "coordinates": [[[-79.3863542, 43.6978398], [-79.38, 43.69], [-79.37, 43.7], [-79.3863542, 43.6978398]]]}),
    }  # fmt: skip
    hoods, rates = safety.read([row])
    assert hoods[0][:3] == (174, "South Eglinton-Davisville", 28317)
    assert json.loads(hoods[0][3])["coordinates"][0][0] == [-79.38635, 43.69784]
    assert rates == [(174, 2025, "assault", 123, 434.4)]


FIRE_XML = b"""<tfs_active_incidents><update_from_db_time>2026-12-07 12:35:01</update_from_db_time>
<event><prime_street>WHEELER AVE, TT</prime_street><cross_streets>QUEEN ST E / NORWAY AVE</cross_streets>
<dispatch_time>2026-12-07T10:01:42</dispatch_time><event_num>F1</event_num>
<event_type>Fire - Residential</event_type><alarm_lev>1</alarm_lev><beat>227</beat>
<units_disp>A322, C30, P224</units_disp></event>
<event><prime_street>M5S</prime_street><cross_streets/><dispatch_time>2026-12-07T12:07:34</dispatch_time>
<event_num>F2</event_num><event_type>MEDICAL</event_type><alarm_lev>0</alarm_lev><units_disp>P312</units_disp></event>
<event><prime_street> </prime_street><cross_streets>YONGE ST / FINCH AVE E</cross_streets>
<dispatch_time>2026-12-07T11:44:11</dispatch_time><event_num>F3</event_num>
<event_type>Wires Down - Hydro</event_type><alarm_lev>0</alarm_lev><units_disp>P114</units_disp></event>
</tfs_active_incidents>"""


def test_fire_incidents_leave_out_medical_calls():
    incidents = fire.parse(FIRE_XML)
    assert [i["event_num"] for i in incidents] == ["F1", "F3"]
    assert incidents[0]["street"] == "WHEELER AVE"
    assert incidents[0]["cross"] == ["QUEEN ST E", "NORWAY AVE"]
    assert incidents[0]["units"] == 3 and incidents[0]["alarm_level"] == 1


def test_fire_incidents_are_placed_mid_block_or_at_the_crossing():
    known = {
        ("QUEEN ST E", "WHEELER AVE"): (-79.30, 43.66),
        ("NORWAY AVE", "WHEELER AVE"): (-79.30, 43.68),
        ("FINCH AVE E", "YONGE ST"): (-79.41, 43.78),
    }

    def lookup(a, b):
        return known.get(tuple(sorted((a, b))))

    first, third = fire.parse(FIRE_XML)
    assert fire.place(lookup, first) == (-79.3, 43.67)
    assert fire.place(lookup, third) == (-79.41, 43.78)


def test_intersections_index_every_pair_of_streets():
    rows = [{"INTERSECTION_DESC": "Grand Ave / Melrose St / Grand Avenue Park Trl",
             "geometry": json.dumps({"type": "Point", "coordinates": [-79.5, 43.6]})}]  # fmt: skip
    pairs = fire.read_intersections(rows)
    assert ("GRAND AVE", "MELROSE ST", -79.5, 43.6) in pairs
    assert len(pairs) == 3


def test_511_events_outside_toronto_are_left_out():
    events = [
        {"ID": "ONT-1", "EventType": "accidentsAndIncidents", "RoadwayName": "Highway 401",
         "Description": "Collision, two right lanes blocked", "Latitude": 43.72, "Longitude": -79.45,
         "LastUpdated": 1765130000, "Severity": "Major"},
        {"ID": "ONT-2", "EventType": "roadwork", "Latitude": 45.4, "Longitude": -75.7},
    ]  # fmt: skip
    [row] = ontario511.parse(events)
    assert row[:5] == ("ONT-1", "accidentsandincidents", "Highway 401",
                       "Collision, two right lanes blocked", "Major")  # fmt: skip
    assert row[7] == datetime.fromtimestamp(1765130000, UTC)


def test_511_without_a_key_is_skipped(monkeypatch):
    logged = {}

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(ontario511, "connect", lambda url: Conn())
    monkeypatch.setattr(ontario511.open_data, "log", lambda conn, s, t, r: logged.update(r))
    assert ontario511.refresh("db", object(), None)["status"] == "skipped"
    assert logged["status"] == "skipped"


@pytest.mark.parametrize("name,expected", [("WHEELER AVE, TT", "WHEELER AVE"), (" ", None)])
def test_street_names_drop_the_former_municipality(name, expected):
    assert fire.street(name) == expected


@pytest.mark.integration
def test_speeds_are_stored_rolled_up_and_compared_with_the_usual(settings):
    from tests.ttc_helpers import T0 as GTFS_T0
    from tests.ttc_helpers import static_zip
    from transit.db import connect
    from transit.ttc import static_gtfs, surface

    with connect(settings.database_url) as conn:
        feed = static_gtfs.parse(static_zip())
        static_gtfs.load(conn, feed, "test://gtfs", GTFS_T0)
        surface.load(conn, surface.parse(static_zip()), feed.feed_version)
        a, b = [
            r["stop_id"]
            for r in conn.execute(
                """SELECT ps.stop_id FROM normalized.ttc_surface_pattern_stops ps
                   WHERE ps.feed_version = %s
                   ORDER BY ps.pattern_id, ps.stop_order LIMIT 2""",
                (feed.feed_version,),
            )
        ]
        now = datetime(2026, 12, 7, 22, 10, tzinfo=UTC)  # A Monday, 5:10 p.m. in Toronto.
        # The usual at 5 p.m. on weekdays: 20 km/h over 100 steps.
        conn.execute(
            """INSERT INTO normalized.ttc_segment_speed_usual
               VALUES (%s, %s, 'weekday', 17, 20000, 3600, 100)""",
            (a, b),
        )
        totals = {}
        pattern = {"stops": [a, b]}
        # 1 km in 6 minutes: 10 km/h, half the usual.
        for k in range(4):
            traffic.add(totals, pattern, [(0, 250.0, 90.0)], now - timedelta(minutes=k))
        with conn.transaction(), conn.cursor() as cur:
            traffic.store(cur, totals)
        [segment] = traffic.live(conn, feed.feed_version, now)
        assert (segment["kmh"], segment["usual_kmh"], segment["ratio"]) == (10.0, 20.0, 0.5)
        assert segment["level"] == "slow"
        assert segment["id"] == f"{a}-{b}"
        # An hour later the bin is complete and added to the usual and the area history.
        traffic.roll_up(conn, feed.feed_version, now + timedelta(hours=1))
        usual = conn.execute(
            "SELECT steps FROM normalized.ttc_segment_speed_usual WHERE hour = 17"
        ).fetchone()
        assert usual["steps"] == 104
        area = conn.execute("SELECT sum(steps) AS s FROM normalized.ttc_area_speeds").fetchone()
        assert area["s"] == 4
        # Rolling up again adds nothing twice.
        traffic.roll_up(conn, feed.feed_version, now + timedelta(hours=1, minutes=5))
        again = conn.execute(
            "SELECT steps FROM normalized.ttc_segment_speed_usual WHERE hour = 17"
        ).fetchone()
        assert again["steps"] == 104
        # The stop after the slow segment sees it as its slowest stretch upstream.
        [route] = traffic.upstream(conn, feed.feed_version, b, [segment])
        assert route["ratio"] == 0.5 and route["level"] == "slow"
        assert route["slowest"]["from_name"] == segment["from"]


def test_camera_images_may_be_png_despite_the_jpg_name():
    assert cameras.image_type(bytes.fromhex("89504e470d0a1a0a") + b"rest") == "image/png"
    assert cameras.image_type(bytes.fromhex("ffd8ff")) == "image/jpeg"
    assert cameras.image_type(b"<html>") is None
