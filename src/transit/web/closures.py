"""Planned subway and light rail closures as a calendar feed (/calendar/closures.ics).

A closure is a TTC service alert with no service or reduced service, and a start and end,
that is planned: TTC published it at least an hour before it began, or calls it planned.
Unplanned incidents (a fire, a medical emergency) begin when they are reported, so they
are left out. Advance notices are left out as well, since their active period is when TTC
displays the notice, not when service stops. Closures that ended in the last 30 days stay
in the feed, so calendar apps keep them rather than dropping them once they are over.
"""

from datetime import UTC, datetime, timedelta

KEEP_DAYS = 30
PLANNED_LEAD_SECONDS = 3600
FEEDS = ("alerts_subway", "alerts_light_rail")


def planned(conn, now: datetime) -> list[dict]:
    rows = conn.execute(
        """SELECT a.feed, a.alert_id, a.first_seen_at, v.effect, v.header_text,
                  v.description_text, v.url, v.active_periods, v.route_ids
           FROM normalized.ttc_alerts a
           JOIN normalized.ttc_alert_versions v
             ON v.feed = a.feed AND v.alert_id = a.alert_id
            AND v.version_hash = a.current_version_hash
           WHERE a.feed = ANY(%s) AND v.effect IN ('NO_SERVICE', 'REDUCED_SERVICE')
             AND NOT v.advance_notice""",
        (list(FEEDS),),
    ).fetchall()
    since = (now - timedelta(days=KEEP_DAYS)).timestamp()
    closures = []
    for r in rows:
        seen = r["first_seen_at"].timestamp()
        says_planned = "planned" in (r["header_text"] or "").lower()
        for p in r["active_periods"] or []:
            start, end = p.get("start"), p.get("end")
            if not start or not end or end < since:
                continue
            if not says_planned and start < seen + PLANNED_LEAD_SECONDS:
                continue
            closures.append(
                {
                    "uid": f"{r['feed']}-{r['alert_id']}-{start}@torontrack",
                    "start": datetime.fromtimestamp(start, UTC),
                    "end": datetime.fromtimestamp(end, UTC),
                    "lines": sorted(r["route_ids"] or []),
                    "effect": r["effect"],
                    "summary": r["header_text"] or "Planned closure",
                    "description": r["description_text"],
                    "url": r["url"],
                }
            )
    return sorted(closures, key=lambda c: (c["start"], c["uid"]))


def _escape(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\\n")
        .replace("\n", "\\n")
    )


def _fold(line: str) -> list[str]:
    """RFC 5545 lines are at most 75 octets; longer ones continue after a space."""
    out, current = [], b""
    for ch in line:
        encoded = ch.encode("utf-8")
        if len(current) + len(encoded) > (75 if not out else 74):
            out.append(current.decode("utf-8"))
            current = b""
        current += encoded
    out.append(current.decode("utf-8"))
    return [out[0]] + [" " + part for part in out[1:]]


def _stamp(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def ics(closures: list[dict], now: datetime, site: str = "") -> str:
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Torontrack//Planned closures//EN",
        "CALSCALE:GREGORIAN",
        "X-WR-CALNAME:TTC planned closures",
        "X-WR-CALDESC:Planned subway and light rail closures from TTC service alerts",
        "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
        "X-PUBLISHED-TTL:PT6H",
    ]
    for c in closures:
        kind = "No service" if c["effect"] == "NO_SERVICE" else "Reduced service"
        prefix = ", ".join(f"Line {line}" for line in c["lines"])
        summary = f"{prefix}: {kind}" if prefix else kind
        details = [c["summary"]]
        if c["description"] and c["description"] != c["summary"]:
            details.append(c["description"])
        details.append("Source: TTC service alerts. Check ttc.ca before you travel.")
        lines += [
            "BEGIN:VEVENT",
            f"UID:{c['uid']}",
            f"DTSTAMP:{_stamp(now)}",
            f"DTSTART:{_stamp(c['start'])}",
            f"DTEND:{_stamp(c['end'])}",
            f"SUMMARY:{_escape(summary)}",
            f"DESCRIPTION:{_escape(chr(10).join(details))}",
            "TRANSP:TRANSPARENT",
        ]
        if c["url"]:
            lines.append(f"URL:{c['url']}")
        elif site:
            lines.append(f"URL:{site}")
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return "".join(part + "\r\n" for line in lines for part in _fold(line))
