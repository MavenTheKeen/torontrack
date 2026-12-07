"""A short plain-language weather brief for the Status page.

Built from the stored Environment and Climate Change Canada city page summary
(weather_now.summarize): what it feels like now, whether to dress for cold or heat,
whether rain or snow is likely in the next twelve hours, whether the wind is strong, and
any warnings in force. The thresholds are fixed so the same weather always gives the
same advice.
"""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TORONTO = ZoneInfo("America/Toronto")
LOOKAHEAD = timedelta(hours=12)

# (feels-like ceiling in degrees C, advice), coldest first.
COLD = [
    (-28, "Extreme cold: cover all skin, frostbite can set in within minutes"),
    (-15, "Bitter cold: winter coat, hat, gloves and a scarf"),
    (-5, "Cold: winter coat, hat and gloves"),
    (5, "Chilly: bring a warm coat"),
    (12, "Cool: bring a jacket"),
]
HOT = [(35, "Very hot: drink water often and find shade"), (30, "Hot: carry water")]

LIKELY_PCT, POSSIBLE_PCT = 60, 30
SLOWER_SHOWN_PCT = 3  # Smaller slowdowns are not worth a tip.
STRONG_GUST, VERY_STRONG_GUST, STRONG_WIND = 50, 70, 40  # km/h


def wind_chill(temperature: float | None, wind_kmh: float | None) -> int | None:
    """ECCC's wind chill index, defined at 10 degrees C or colder and 5 km/h or more."""
    if temperature is None or wind_kmh is None or temperature > 10 or wind_kmh < 5:
        return None
    v = wind_kmh**0.16
    return round(13.12 + 0.6215 * temperature - 11.37 * v + 0.3965 * temperature * v)


def hour_text(at: datetime) -> str:
    hour = at.astimezone(TORONTO).hour
    if hour in (0, 12):
        return "midnight" if hour == 0 else "noon"
    return f"{hour % 12} {'a.m.' if hour < 12 else 'p.m.'}"


def precip_kind(condition: str | None) -> str:
    text = (condition or "").lower()
    if "thunder" in text:
        return "thunderstorms"
    if "freezing" in text or "ice pellets" in text:
        return "freezing rain"
    if "snow" in text or "flurr" in text:
        return "snow"
    return "rain"


def _number(value) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _at(value) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def brief(page: dict | None, now: datetime, slower: dict | None = None) -> dict | None:
    """The brief, or None without a city page. `slower` gives how much longer bus and
    streetcar trips usually take on wet and snowy weekdays, in percent (from the
    weather-traffic finding); a tip says so when that weather is expected."""
    if not page:
        return None
    temperature = _number(page.get("temperature"))
    wind = _number(page.get("wind_kmh"))
    feels = _number(page.get("feels_like"))
    if feels is None:
        feels = wind_chill(temperature, wind)
    hours = [
        h
        for h in page.get("hourly") or []
        if (at := _at(h.get("at"))) and now - timedelta(hours=1) < at <= now + LOOKAHEAD
    ]
    tips = []

    gauge = feels if feels is not None else temperature
    if gauge is not None:
        advice = next((text for ceiling, text in COLD if gauge <= ceiling), None)
        advice = advice or next((text for floor, text in HOT if gauge >= floor), None)
        if advice:
            tips.append({"kind": "cold" if gauge <= 12 else "hot", "text": advice})

    wet = [h for h in hours if (_number(h.get("precip_chance")) or 0) >= POSSIBLE_PCT]
    if wet:
        first = wet[0]
        peak = max(_number(h.get("precip_chance")) or 0 for h in wet)
        kind = precip_kind(first.get("condition"))
        odds = "likely" if peak >= LIKELY_PCT else "possible"
        start = _at(first["at"])
        when = "now" if start <= now + timedelta(minutes=30) else f"from about {hour_text(start)}"
        text = f"{kind.capitalize()} {odds} {when}"
        text += {
            "rain": ": take an umbrella",
            "snow": ": allow extra travel time",
            "freezing rain": ": icy sidewalks and roads",
            "thunderstorms": ": take an umbrella",
        }[kind]
        tips.append({"kind": kind.replace(" ", "-"), "text": text})
        usual = (slower or {}).get("snow" if kind == "snow" else "rain")
        if usual is not None and usual >= SLOWER_SHOWN_PCT:
            word = "snowy" if kind == "snow" else "wet"
            tips.append(
                {
                    "kind": "bus",
                    "text": f"Buses and streetcars: usually {round(usual)}% slower "
                    f"on {word} weekdays",
                }
            )

    gust = _number(page.get("gust_kmh")) or 0
    sustained = max([wind or 0] + [_number(h.get("wind_kmh")) or 0 for h in hours])
    if gust >= STRONG_GUST or sustained >= STRONG_WIND:
        strength = "Very strong" if gust >= VERY_STRONG_GUST or sustained >= 60 else "Strong"
        reach = f"gusts to {round(gust)}" if gust > sustained else f"up to {round(sustained)}"
        tips.append({"kind": "wind", "text": f"{strength} winds, {reach} km/h"})

    periods = [
        {"name": d.get("name"), "temperature": d.get("temperature")}
        for d in (page.get("daily") or [])[:2]
        if d.get("name") and d.get("temperature") is not None
    ]
    return {
        "observed_at": page.get("observed_at"),
        "temperature": temperature,
        "feels_like": feels
        if feels is not None and round(feels) != round(temperature or 0)
        else None,
        "condition": page.get("condition"),
        "tips": tips,
        "periods": periods,
        "warnings": [
            {"title": (w.get("description") or "").capitalize(), "url": w.get("url")}
            for w in page.get("warnings") or []
            if w.get("description")
        ],
    }
