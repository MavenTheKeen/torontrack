"""Status badges: small SVG images of a line's status for other sites and READMEs
(/badge/line/{line}.svg), drawn here so no third-party badge service sees the request."""

from html import escape

COLOURS = {
    "normal": "#1a7f37",
    "modified_service": "#6e5a00",
    "delays": "#a8530b",
    "reduced_service": "#a8530b",
    "no_service": "#b3261e",
}
UNKNOWN = "#5f6368"
LABEL_COLOUR = "#3b3f46"


def _width(text: str) -> int:
    """Rough width of text in 11 px Verdana, wide enough not to clip."""
    narrow = sum(text.count(c) for c in "ijlrtf.,:; '")
    wide = sum(1 for c in text if c.isupper() or c in "mwMW")
    return round(6.3 * len(text) - 3 * narrow + 1.5 * wide) + 12


def svg(label: str, value: str, colour: str) -> str:
    left, right = _width(label), _width(value)
    total = left + right
    title = escape(f"{label}: {value}")
    label, value = escape(label), escape(value)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{total}" height="20" role="img" '
        f'aria-label="{title}"><title>{title}</title>'
        f'<rect width="{left}" height="20" fill="{LABEL_COLOUR}"/>'
        f'<rect x="{left}" width="{right}" height="20" fill="{colour}"/>'
        '<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">'
        f'<text x="{left / 2}" y="14" text-anchor="middle">{label}</text>'
        f'<text x="{left + right / 2}" y="14" text-anchor="middle">{value}</text>'
        "</g></svg>"
    )


def line_badge(statuses: list[dict], line: str) -> str | None:
    """The badge for a line from /api/status's lines; None for an unknown line."""
    status = next((s for s in statuses if s["line"] == line), None)
    if status is None:
        return None
    return svg(f"TTC Line {line}", status["label"], COLOURS.get(status["status"], UNKNOWN))
