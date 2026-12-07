"""Draw docs/architecture.svg, the "How it works" diagram in the README.

The diagram is a plain SVG with SMIL animation: dots run along each connection, faster
where data moves every few seconds and slower where it moves on a schedule. GitHub shows
it as an image, so it carries its own background and fonts that every system has.

    python scripts/architecture_diagram.py
"""

from pathlib import Path
from xml.sax.saxutils import escape

OUT = Path(__file__).resolve().parent.parent / "docs" / "architecture.svg"
W, H = 960, 830

LAYERS = {  # name: (fill, stroke)
    "source": ("#1f2a4a", "#4a5a88"),
    "collect": ("#b0124f", "#e0447f"),
    "store": ("#0f5c73", "#3a9ab5"),
    "serve": ("#5b2a86", "#9259c4"),
    "user": ("#2e7d32", "#5fb463"),
}

# (layer, x, y, width, height, title, lines)
BOXES = {
    "ttc": ("source", 45, 62, 270, 150, "TTC GTFS-Realtime",
            ["Subway predictions", "Bus and streetcar positions", "Service and elevator alerts"]),
    "agencies": ("source", 345, 62, 270, 150, "Neighbouring agencies",
                 ["Brampton Transit, MiWay", "YRT/Viva", "Metrolinx GO trains"]),
    "open": ("source", 645, 62, 270, 150, "Open data and APIs",
             ["Bike Share GBFS, GTFS schedules", "Environment Canada, AQHI",
              "City of Toronto open data", "Ticketmaster, Wikidata", "OpenStreetMap"]),
    "ttcc": ("collect", 45, 272, 270, 84, "ttc-collector", ["Every 10 seconds"]),
    "agc": ("collect", 345, 272, 270, 84, "agencies-collector", ["Every 15 seconds"]),
    "sched": ("collect", 645, 272, 270, 84, "scheduler", ["Every 6 minutes to daily"]),
    "pg": ("store", 45, 418, 420, 84, "PostgreSQL 16 and dbt",
           ["raw, normalized and analytics schemas, tested"]),
    "otp": ("store", 495, 418, 200, 84, "OpenTripPlanner", ["Trip planner graph"]),
    "tiles": ("store", 725, 418, 190, 84, "Map tiles", ["Self-hosted street map"]),
    "alerts": ("serve", 45, 564, 200, 84, "alerts process", ["Line changes, health"]),
    "export": ("serve", 265, 564, 200, 84, "Open data export", ["Daily CSV, Parquet"]),
    "api": ("serve", 495, 564, 200, 84, "FastAPI", ["Read-only JSON, cached"]),
    "caddy": ("serve", 725, 564, 190, 84, "Caddy", ["HTTPS"]),
    "push": ("user", 45, 710, 200, 84, "Notifications", ["Subscribed browsers"]),
    "ops": ("user", 265, 710, 200, 84, "Operator", ["ntfy alerts, heartbeat"]),
    "site": ("user", 495, 710, 420, 84, "Torontrack",
             ["HTML, CSS and JavaScript with MapLibre; installable"]),
}  # fmt: skip

BANDS = [(48, "Sources"), (258, "Collection"), (404, "Storage and models"),
         (550, "Serving"), (696, "People")]  # fmt: skip

# (path, seconds per trip, dots on the path)
FAST, LIVE, SCHEDULED = 1.4, 1.8, 3.6
LINKS = [
    ("M180,212 V272", FAST, 2),
    ("M480,212 V272", FAST, 2),
    ("M780,212 V272", SCHEDULED, 1),
    ("M180,356 V418", LIVE, 2),
    ("M480,356 C480,390 400,384 400,418", LIVE, 2),
    ("M700,356 C700,392 440,380 440,418", SCHEDULED, 1),
    ("M780,356 C780,392 595,384 595,418", SCHEDULED, 1),
    ("M860,356 V418", SCHEDULED, 1),
    ("M145,502 V564", LIVE, 1),
    ("M365,502 V564", SCHEDULED, 1),
    ("M440,502 C440,540 560,526 560,564", LIVE, 2),
    ("M595,502 V564", LIVE, 1),
    ("M820,502 C820,540 670,526 670,564", SCHEDULED, 1),
    ("M465,606 H495", SCHEDULED, 1),
    ("M695,606 H725", LIVE, 1),
    ("M145,648 V710", LIVE, 1),
    ("M220,648 C220,684 365,676 365,710", SCHEDULED, 1),
    ("M820,648 V710", LIVE, 2),
]

FONT = "-apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"


def box(layer, x, y, w, h, title, lines):
    fill, stroke = LAYERS[layer]
    top = y + (h - 22 - 19 * len(lines)) / 2 + 16
    text = [f'<text x="{x + 18}" y="{top:.0f}" class="t">{escape(title)}</text>']
    text += [
        f'<text x="{x + 18}" y="{top + 22 + 19 * i:.0f}" class="s">{escape(line)}</text>'
        for i, line in enumerate(lines)
    ]
    return (
        f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" '
        f'stroke="{stroke}" stroke-width="1.5"/>' + "".join(text)
    )


def link(path, seconds, dots):
    parts = [f'<path d="{path}" class="l"/>']
    for k in range(dots):
        begin = -seconds * k / dots
        parts.append(
            f'<circle r="3.6" class="d"><animateMotion dur="{seconds}s" '
            f'begin="{begin:.2f}s" repeatCount="indefinite" path="{path}"/></circle>'
        )
    return "".join(parts)


def svg() -> str:
    pulses = "".join(
        f'<circle cx="{x + w - 22}" cy="{y + 22}" r="5" class="live">'
        f'<animate attributeName="opacity" values="1;0.25;1" dur="{seconds}s" '
        f'repeatCount="indefinite"/></circle>'
        for (_, x, y, w, *_), seconds in (
            (BOXES["ttcc"], FAST),
            (BOXES["agc"], LIVE),
        )
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" '
        f'height="{H}" role="img" aria-labelledby="title desc">'
        "<title id=\"title\">How Torontrack works</title>"
        '<desc id="desc">Live TTC and neighbouring agency feeds are polled every 10 to 15 '
        "seconds and the other sources on a schedule; everything is stored in PostgreSQL "
        "and modelled with dbt; FastAPI, the trip planner and the map tiles are served "
        "through Caddy to the site, and an alerts process sends notifications.</desc>"
        f"<style>text{{font-family:{FONT}}}"
        ".t{font-size:18px;font-weight:700;fill:#fff}"
        ".s{font-size:14px;fill:#e3e8f5}"
        ".b{font-size:13px;font-weight:700;letter-spacing:.12em;fill:#8f9bc0}"
        ".l{fill:none;stroke:#3d4a78;stroke-width:2}"
        ".d{fill:#ffd166}.live{fill:#7dffb0}</style>"
        f'<rect width="{W}" height="{H}" rx="16" fill="#0d1430"/>'
        + "".join(f'<text x="45" y="{y}" class="b">{label.upper()}</text>' for y, label in BANDS)
        + "".join(link(*spec) for spec in LINKS)
        + "".join(box(*spec) for spec in BOXES.values())
        + pulses
        + "</svg>\n"
    )


if __name__ == "__main__":
    OUT.write_text(svg(), encoding="utf-8")
    print(f"Wrote {OUT}")
