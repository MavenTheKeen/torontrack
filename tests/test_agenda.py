"""The Events page's agenda (transit.web.agenda): categories, major venues, ongoing city
events and the nearest station."""

from datetime import UTC, date, datetime, timedelta

from transit.web import agenda

UNION = {
    "name": "Union",
    "kind": "subway",
    "key": "union",
    "lines": ["1"],
    "lat": 43.6453,
    "lon": -79.3806,
}
EXHIBITION = {**UNION, "name": "Exhibition", "kind": "regional", "key": None, "lines": ["LW"]}
EXHIBITION.update(lat=43.6363, lon=-79.4187)
STATIONS = [UNION, EXHIBITION]


def test_categories_come_from_city_categories_or_ticketmaster_segments():
    assert agenda.city_category(["Live Performances", "Music"]) == "concerts"
    assert agenda.city_category(["Sports"]) == "sports"
    assert agenda.city_category(["Family/Children", "Live Performances", "Theatre"]) == "arts"
    assert agenda.city_category(["Farmers' Market", "Other"]) == "community"
    assert agenda.ticketed_category("Sports", "Hockey") == "sports"
    assert agenda.ticketed_category("Music", "Rock") == "concerts"
    assert agenda.ticketed_category("Arts & Theatre", "Musical") == "arts"
    assert agenda.ticketed_category("Miscellaneous", "Comedy") == "arts"
    assert agenda.ticketed_category("Family", None) == "community"


def test_major_venues_and_the_nearest_station_with_walking_time():
    assert agenda.is_major("Scotiabank Arena") and agenda.is_major("BUDWEISER STAGE")
    assert not agenda.is_major("Massey Hall") and not agenda.is_major(None)
    # Scotiabank Arena is about 220 m from Union: 3 minutes at 80 m a minute.
    arena = agenda.nearest_station(43.6435, -79.3791, STATIONS)
    assert arena == {
        "name": "Union",
        "kind": "subway",
        "key": "union",
        "lines": ["1"],
        "walk_min": 3,
    }
    # BMO Field is nearest the regional station.
    assert agenda.nearest_station(43.6332, -79.4186, STATIONS)["name"] == "Exhibition"
    # The subway (7 minutes away here) is preferred unless a regional station is over
    # 3 minutes closer.
    go_5_min = {**EXHIBITION, "name": "Regional", "lat": 43.6447, "lon": -79.3830}
    go_1_min = {**go_5_min, "lon": -79.3866}
    assert agenda.nearest_station(43.6447, -79.3870, [UNION, go_5_min])["name"] == "Union"
    assert agenda.nearest_station(43.6447, -79.3870, [UNION, go_1_min])["kind"] == "regional"
    # Nothing within a 20-minute walk (Scarborough Town Centre here).
    assert agenda.nearest_station(43.7757, -79.2578, STATIONS) is None


def test_build_marks_ongoing_city_events_and_merges_both_sources():
    days = agenda.window(datetime(2026, 10, 15, 16, tzinfo=UTC))
    assert days[0] == date(2026, 10, 15) and len(days) == agenda.DAYS
    market = {
        "event_id": "m", "name": "Farmers' Market", "categories": ["Farmers' Market"],
        "featured": False, "free": True, "website": None, "venue": "Nathan Phillips Square",
        "address": None, "lat": 43.6525, "lon": -79.3839,
    }  # fmt: skip
    concert = {
        **market,
        "event_id": "c",
        "name": "Jazz Night",
        "categories": ["Music"],
        "free": False,
    }
    first = datetime(2026, 10, 15, 14, tzinfo=UTC)
    city = [{**market, "starts_at": first + timedelta(days=i)} for i in range(5)]
    city.append({**concert, "starts_at": datetime(2026, 10, 16, 23, 30, tzinfo=UTC)})
    game = {
        "event_id": "G1", "name": "Maple Leafs vs. Bruins", "segment": "Sports", "genre": "Hockey",
        "starts_at": datetime(2026, 10, 16, 23, tzinfo=UTC), "local_date": date(2026, 10, 16),
        "time_tbd": False, "status": "onsale", "venue": "Scotiabank Arena", "address": None,
        "lat": 43.6435, "lon": -79.3791, "url": "https://www.ticketmaster.ca/event/G1",
    }  # fmt: skip
    body = agenda.build(city, [game], STATIONS, days)
    assert body["sources"] == {"ticketmaster": True}
    on_16 = [e for e in body["events"] if e["date"] == "2026-10-16"]
    # In time order: the market (10:00), the game (19:00), the concert (19:30).
    assert [e["name"] for e in on_16] == ["Farmers' Market", "Maple Leafs vs. Bruins", "Jazz Night"]
    market_row, game_row, concert_row = on_16
    assert market_row["ongoing"] is True and concert_row["ongoing"] is False
    assert game_row["major"] is True and game_row["category"] == "sports"
    assert game_row["station"]["name"] == "Union" and game_row["status"] is None
    assert concert_row["category"] == "concerts" and concert_row["free"] is False
    # A city event at midnight is all-day and listed first.
    midnight = {**concert, "event_id": "x", "name": "Light Installation",
                "starts_at": datetime(2026, 10, 16, 4, tzinfo=UTC)}  # fmt: skip
    first_row = agenda.build([midnight, *city], [], STATIONS, days)["events"]
    assert [e["all_day"] for e in first_row if e["date"] == "2026-10-16"][:2] == [True, False]


def test_a_ticketed_attraction_on_most_days_is_ongoing():
    days = agenda.window(datetime(2026, 10, 15, 16, tzinfo=UTC))
    nightly = {
        "name": "Legends of Horror", "segment": "Miscellaneous", "genre": None, "time_tbd": False,
        "status": "onsale", "venue": "Casa Loma", "address": None, "lat": 43.678, "lon": -79.4094,
        "url": None, "sessions": 9,
    }  # fmt: skip
    rows = [
        {
            **nightly,
            "event_id": f"h{i}",
            "local_date": days[i],
            "starts_at": datetime(2026, 10, 15 + i, 23, tzinfo=UTC),
        }  # fmt: skip
        for i in range(5)
    ]
    events = agenda.build([], rows, STATIONS, days)["events"]
    assert all(e["ongoing"] for e in events) and events[0]["sessions"] == 9


# A square ward around downtown, so a point inside is ward 10 (Spadina-Fort York).
DOWNTOWN = [[-79.40, 43.63], [-79.37, 43.63], [-79.37, 43.66], [-79.40, 43.66], [-79.40, 43.63]]
WARDS = [
    {"ward": 10, "min_lon": -79.40, "min_lat": 43.63, "max_lon": -79.37, "max_lat": 43.66,
     "rings": [DOWNTOWN]},
]  # fmt: skip


def test_areas_are_toronto_districts_by_ward_or_the_town_ticketmaster_names():
    assert agenda.area_of(43.6435, -79.3791, "Toronto", WARDS) == "Toronto & East York"
    # Outside every ward, a Toronto address is still Toronto, without a district.
    assert agenda.area_of(43.78, -79.23, "Scarborough", WARDS) == "Toronto"
    assert agenda.area_of(43.86, -79.31, "markham", WARDS) == "Markham"
    assert agenda.area_of(43.87, -79.44, "Richmond  Hill", WARDS) == "Richmond Hill"
    assert agenda.area_of(43.79, -79.55, "Woodbridge", WARDS) == "Vaughan"
    assert agenda.area_of(43.81, -79.45, "Thornhill", WARDS) == "Vaughan"  # West of Yonge.
    assert agenda.area_of(43.81, -79.40, "Thornhill", WARDS) == "Markham"
    assert agenda.area_of(43.59, -79.64, None, WARDS) == "Toronto"  # No town given.
    assert agenda.in_toronto("North York") and agenda.in_toronto("Toronto")
    assert not agenda.in_toronto("Markham")
    every_ward = {w for wards in agenda.DISTRICTS.values() for w in wards}
    assert every_ward == set(range(1, 26))


def test_build_gives_each_event_its_area():
    days = agenda.window(datetime(2026, 10, 15, 16, tzinfo=UTC))
    show = {
        "event_id": "S1", "name": "Comedy Night", "segment": "Arts & Theatre", "genre": "Comedy",
        "starts_at": datetime(2026, 10, 16, 23, tzinfo=UTC), "local_date": date(2026, 10, 16),
        "time_tbd": False, "status": "onsale", "venue": "Flato Markham Theatre",
        "address": None, "city": "Markham", "lat": 43.8597, "lon": -79.3083, "url": None,
    }  # fmt: skip
    downtown = {**show, "event_id": "S2", "city": "Toronto", "lat": 43.6435, "lon": -79.3791}
    body = agenda.build([], [show, downtown], STATIONS, days, WARDS)
    areas = {e["id"]: (e["area"], e["in_toronto"]) for e in body["events"]}
    assert areas == {"tm:S1": ("Markham", False), "tm:S2": ("Toronto & East York", True)}
    assert body["districts"][0] == "Toronto & East York"
