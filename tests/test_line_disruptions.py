# ruff: noqa: E501  (alert fixtures read best one a line)
from transit.web.queries import alert_lines, line_disruptions

NETWORK = {
    "keys": {"1": ["finch", "sheppard", "eglinton", "st-clair", "bloor"], "5": ["mount-dennis", "eglinton", "kennedy"]},
    "stations": [
        {"key": "finch", "stop_ids": ["f1", "f2"]},
        {"key": "sheppard", "stop_ids": ["s1", "s2"]},
        {"key": "eglinton", "stop_ids": ["e1", "e2", "e5a", "e5b"]},
        {"key": "st-clair", "stop_ids": ["c1", "c2"]},
        {"key": "bloor", "stop_ids": ["b1", "b2"]},
        {"key": "mount-dennis", "stop_ids": ["m5"]},
        {"key": "kennedy", "stop_ids": ["k5"]},
    ],
}  # fmt: skip


def alert(status, lines, stop_ids, header, timing="active", kind="service"):
    return {"kind": kind, "timing": timing, "status": status, "lines": lines, "stop_ids": stop_ids, "header": header}  # fmt: skip


def test_an_alert_is_about_the_lines_its_text_names():
    assert alert_lines(
        ["1", "2", "5"], "Line 5 Eglinton: No service between Mount Dennis and Kennedy"
    ) == ["5"]
    assert alert_lines(["1", "2"], "No service at Bloor-Yonge") == ["1", "2"]
    assert alert_lines(["1"], "Line 9: unknown") == ["1"]


def test_a_closure_between_stations_covers_that_stretch():
    found = line_disruptions(
        NETWORK,
        [alert("no_service", ["1"], ["s1", "e1", "e5a", "c2"], "Line 1 Yonge-University: No service between Sheppard and St Clair")],
    )  # fmt: skip
    assert found == {
        "1": [{"from": 1, "to": 3, "status": "no_service", "summary": found["1"][0]["summary"]}]
    }


def test_one_station_whole_line_and_ignored_alerts():
    found = line_disruptions(
        NETWORK,
        [
            alert("delays", ["1"], ["b1"], "Line 1: Delays at Bloor"),
            alert("no_service", ["5"], [], "Line 5 Eglinton: No service"),
            alert("delays", ["1"], [], "Line 1: Delays", timing="upcoming"),
            alert("no_service", ["1"], ["f1"], "Elevator out", kind="accessibility"),
        ],
    )
    assert [(d["from"], d["to"], d["status"]) for d in found["1"]] == [(4, 4, "delays")]
    assert [(d["from"], d["to"]) for d in found["5"]] == [(0, 2)]


def test_the_most_severe_is_drawn_last():
    found = line_disruptions(
        NETWORK,
        [alert("no_service", ["1"], ["f1", "s1"], "Line 1: No service"), alert("delays", ["1"], ["e1"], "Line 1: Delays")],
    )  # fmt: skip
    assert [d["status"] for d in found["1"]] == ["delays", "no_service"]
