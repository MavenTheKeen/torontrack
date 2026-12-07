from datetime import UTC, datetime

from transit.weather_brief import brief, hour_text, precip_kind, wind_chill

NOW = datetime(2026, 12, 7, 16, 55, tzinfo=UTC)  # 11:55 a.m. in Toronto


def page(**changes):
    base = {
        "observed_at": "2026-12-07T16:00:00Z",
        "condition": "Mostly Cloudy",
        "temperature": 4.5,
        "feels_like": None,
        "wind_kmh": 20,
        "gust_kmh": None,
        "hourly": [],
        "daily": [
            {"name": "Today", "temperature": 5},
            {"name": "Tonight", "temperature": 0},
            {"name": "Tuesday", "temperature": 5},
        ],
        "warnings": [],
    }
    return base | changes


def hour(at, chance, condition="Cloudy", wind=10):
    return {"at": at, "precip_chance": chance, "condition": condition, "wind_kmh": wind}


def test_no_city_page_gives_no_brief():
    assert brief(None, NOW) is None


def test_wind_chill_follows_eccc_and_applies_only_when_cold_and_windy():
    assert wind_chill(-10, 30) == -20
    assert wind_chill(15, 30) is None
    assert wind_chill(-10, 2) is None


def test_hours_read_as_toronto_clock_times():
    assert hour_text(datetime(2026, 12, 7, 17, tzinfo=UTC)) == "noon"
    assert hour_text(datetime(2026, 12, 7, 20, tzinfo=UTC)) == "3 p.m."
    assert hour_text(datetime(2026, 12, 8, 5, tzinfo=UTC)) == "midnight"


def test_precipitation_kind_comes_from_the_condition_text():
    assert precip_kind("Chance of flurries") == "snow"
    assert precip_kind("Periods of freezing rain") == "freezing rain"
    assert precip_kind("Chance of showers. Risk of thunderstorms") == "thunderstorms"
    assert precip_kind("Chance of showers") == "rain"


def test_a_chilly_windy_day_with_showers_later():
    result = brief(
        page(
            gust_kmh=73,
            hourly=[
                hour("2026-12-07T17:00:00Z", 10),
                hour("2026-12-07T19:00:00Z", 40, "Chance of showers"),
                hour("2026-12-07T20:00:00Z", 20),
            ],
            warnings=[{"description": "SPECIAL WEATHER STATEMENT", "url": "https://x"}],
        ),
        NOW,
    )
    assert result["feels_like"] == 0
    assert [t["text"] for t in result["tips"]] == [
        "Chilly: bring a warm coat",
        "Rain possible from about 2 p.m.: take an umbrella",
        "Very strong winds, gusts to 73 km/h",
    ]
    assert result["periods"] == [
        {"name": "Today", "temperature": 5},
        {"name": "Tonight", "temperature": 0},
    ]
    assert result["warnings"] == [{"title": "Special weather statement", "url": "https://x"}]


def test_snow_this_hour_and_bitter_cold():
    result = brief(
        page(temperature=-12, feels_like=-22, hourly=[hour("2026-12-07T17:00:00Z", 70, "Snow")]),
        NOW,
    )
    assert [t["kind"] for t in result["tips"]] == ["cold", "snow"]
    assert result["tips"][1]["text"] == "Snow likely now: allow extra travel time"


def test_a_mild_calm_dry_day_needs_no_tips():
    result = brief(
        page(temperature=18, wind_kmh=10, hourly=[hour("2026-12-07T18:00:00Z", 10)]), NOW
    )
    assert result["tips"] == []
    assert result["feels_like"] is None


def test_hours_past_the_lookahead_are_ignored_and_heat_is_flagged():
    result = brief(
        page(temperature=31, feels_like=37, hourly=[hour("2026-12-08T12:00:00Z", 90, "Rain")]),
        NOW,
    )
    assert [t["text"] for t in result["tips"]] == ["Very hot: drink water often and find shade"]


def test_strong_sustained_wind_without_a_gust():
    result = brief(page(temperature=15, hourly=[hour("2026-12-07T18:00:00Z", 0, wind=45)]), NOW)
    assert result["tips"] == [{"kind": "wind", "text": "Strong winds, up to 45 km/h"}]


def test_measured_bus_slowdown_follows_rain_or_snow():
    wet = page(temperature=15, hourly=[hour("2026-12-07T19:00:00Z", 70, "Snow")])
    result = brief(wet, NOW, {"rain": 5.6, "snow": 18.7})
    assert result["tips"][-1] == {
        "kind": "bus",
        "text": "Buses and streetcars: usually 19% slower on snowy weekdays",
    }
    assert [t["kind"] for t in brief(wet, NOW, {"rain": 5.6})["tips"]] == ["snow"]
    assert [t["kind"] for t in brief(wet, NOW, {"snow": 1.0})["tips"]] == ["snow"]
