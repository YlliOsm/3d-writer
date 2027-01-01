"""Typed dimension records (LANE R2-DIMS) - unit tests.

Covers the brief's test list at the module level:
- record schema keys (id/text/conf/box/value/associations/evidence + inner
  entityId/measuredPx/kind + tokenOverlap/axisCoincidence),
- parsing matrix: "150" (+ mm note -> unit mm; no note -> unit null), "150mm",
  "10.5", diameter symbol -> kind diameter, "R20" -> radius, "1:2" ->
  parsing fraction with value None, "abc"-class noise -> excluded + counted,
- association: token box over a synthetic segment -> {entityId, measuredPx
  ~ segment length}; far-away token keeps the honest entityId-None state,
- determinism: same input -> byte-identical records,
- session cap: records <= 200, recordCount still total,
- the frozen record-schema invariants (kinds, parsing enum).
The convert integration (stub-host warning, crash-grading, real-token path)
lives in test_convert_page.py's R2 additions.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path

from traceforge.processing.convert import run_dimension_stage
from traceforge.processing.dimensions import (
    ASSOC_AXIS_TOL_PX,
    ASSOC_MIN_PLAUSIBLE_PX,
    ASSOC_SEARCH_RADIUS_PX,
    MAX_DIMENSION_RECORDS,
    RECORD_ASSOCIATION_KINDS,
    build_dimension_records,
    parse_dim_text,
)

DIAMETER_TXT = "\u00d8" + "48"  # diameter-glyph token, ASCII-safe in source


# ------------------------------------------------------------------ helpers --
def _line_entity(eid: str, p1: tuple[float, float], p2: tuple[float, float]) -> dict:
    """Compiled-entity shape (what convert.py feeds the stage)."""
    return {
        "id": eid,
        "type": "line",
        "geometry": {"type": "line", "x1": p1[0], "y1": p1[1], "x2": p2[0], "y2": p2[1]},
        "layerId": "visible",
        "stroke": {"dash": "solid"},
        "reviewStatus": "pending",
        "sourceEvidence": {"pageId": "1", "pixelRef": None},
        "provenance": {"origin": "detect"},
        "constraints": [],
    }


def _tok(text: str, conf: float, box: list[float]) -> dict:
    return {"text": text, "conf": conf, "box": box}  # ocr-session shape (xywh)


# ------------------------------------------------------------ frozen schema --
def test_dimension_record_schema_keys():
    candidates = [
        _line_entity("C0000", (100.0, 200.0), (300.0, 200.0)),
        _line_entity("C0001", (150.0, 60.0), (350.0, 60.0)),
    ]
    tokens = [
        _tok("150", 0.97, [140, 190, 80, 20]),          # over C0000 -> span
        _tok(DIAMETER_TXT, 0.92, [330, 250, 40, 16]),   # no nearby segment
        _tok(DIAMETER_TXT, 0.92, [150, 52, 60, 16]),    # axis of C0001 -> matching
        _tok("1:2", 0.99, [90, 380, 30, 16]),           # fraction, no association
    ]
    records, unparsed = build_dimension_records(tokens, candidates)
    assert unparsed == 0
    assert len(records) == 4
    for record in records:
        assert set(record) == {
            "id", "text", "conf", "box", "value", "parsing", "associations", "evidence"
        }
        assert set(record["evidence"]) == {"tokenOverlap", "axisCoincidence"}
        assert record["parsing"] in ("plain", "fraction", "deduced-number")
        assert record["conf"] == record["conf"] and 0.0 <= record["conf"] <= 1.0
        assert len(record["box"]) == 4  # corner form [x1, y1, x2, y2]
        x1, y1, x2, y2 = record["box"]
        assert x2 >= x1 and y2 >= y1
        for assoc in record["associations"]:
            assert set(assoc) == {"entityId", "measuredPx", "kind"}
            assert assoc["entityId"] is None or isinstance(assoc["entityId"], str)
            assert assoc["kind"] in RECORD_ASSOCIATION_KINDS or assoc["kind"] is None
        matched = [a for a in record["associations"] if a["entityId"] is not None]
        for assoc in matched:
            assert assoc["measuredPx"] is not None and assoc["measuredPx"] > 0
    ids = [r["id"] for r in records]
    assert ids == ["D%04d" % i for i in range(len(records))]


def test_parsing_matrix_plain_mm_note_and_bare():
    candidates: list = []
    # bare number WITHOUT a sheet-wide mm note -> unit stays None (never assume)
    recs, _ = build_dimension_records([_tok("150", 0.9, [0, 0, 10, 10])], candidates)
    assert recs[0]["value"] == {"magnitude": 150.0, "unit": None}
    assert recs[0]["parsing"] == "plain"

    # explicit mm somewhere on the sheet (ISO 129 note) -> bare numbers are mm
    note = _tok("ALL DIMENSIONS IN mm", 0.9, [0, 500, 160, 14])
    recs2, unparsed2 = build_dimension_records([note, _tok("150", 0.9, [0, 0, 10, 10])], candidates)
    assert unparsed2 == 1  # the note text itself is not a dimension record
    found = [r for r in recs2 if r["text"] == "150"]
    assert found and found[0]["value"] == {"magnitude": 150.0, "unit": "mm"}

    # "150mm" carries the explicit unit itself, note or not
    recs3, _ = build_dimension_records([_tok("150mm", 0.95, [0, 0, 44, 14])], candidates)
    assert recs3[0]["value"] == {"magnitude": 150.0, "unit": "mm"}
    assert recs3[0]["parsing"] == "plain"

    # decimals parse as plain values, no rounding surprises
    recs4, _ = build_dimension_records([_tok("10.5", 1.0, [0, 0, 24, 12])], candidates)
    assert recs4[0]["value"] == {"magnitude": 10.5, "unit": None}


def test_parsing_matrix_diameter_radius_fraction_and_noise():
    candidates = [_line_entity("C0000", (100.0, 200.0), (300.0, 200.0))]
    tokens = [
        _tok(DIAMETER_TXT, 0.92, [40, 40, 40, 16]),
        _tok("R20", 0.88, [200, 100, 40, 16]),
        _tok("1:2", 0.99, [90, 380, 30, 16]),
        _tok("abc", 0.75, [500, 500, 30, 16]),
        _tok("Rzq-88!", 0.6, [520, 520, 40, 14]),
    ]
    records, unparsed = build_dimension_records(tokens, candidates)
    assert unparsed == 2  # "abc"-class noise: excluded, NEVER guessed into records
    assert [r["text"] for r in records] == [DIAMETER_TXT, "R20", "1:2"]

    diameter = records[0]
    assert diameter["parsing"] == "deduced-number"
    assert diameter["value"] == {"magnitude": 48.0, "unit": None}
    assert diameter["associations"][0]["kind"] == "diameter"

    radius = records[1]
    assert radius["parsing"] == "deduced-number"
    assert radius["associations"][0]["kind"] == "radius"

    fraction = records[2]
    assert fraction["parsing"] == "fraction"
    assert fraction["value"] is None  # scale callout: evidence only, no magnitude


def test_association_token_over_segment_and_missed_token():
    candidates = [_line_entity("C0000", (100.0, 200.0), (300.0, 200.0))]
    # token box sitting over the segment (centre on axis, boxes intersect)
    recs, _ = build_dimension_records([_tok("150", 0.97, [140, 190, 80, 20])], candidates)
    assoc = recs[0]["associations"][0]
    assert assoc["entityId"] == "C0000"
    assert assoc["measuredPx"] == 200.0  # segment length in px
    assert assoc["kind"] in RECORD_ASSOCIATION_KINDS
    assert 0.0 < recs[0]["evidence"]["tokenOverlap"] <= 1.0
    assert 0.0 < recs[0]["evidence"]["axisCoincidence"] <= 1.0

    # far-away token: honest unassociated state (no invented geometry)
    recs2, _ = build_dimension_records([_tok("60", 0.9, [700, 500, 30, 16])], candidates)
    assert recs2[0]["associations"] == [{"entityId": None, "measuredPx": None, "kind": None}]
    assert recs2[0]["evidence"] == {"tokenOverlap": None, "axisCoincidence": None}

    # the best of two segments wins deterministically (score, then id)
    candidates2 = [
        _line_entity("C0001", (340.0, 205.0), (380.0, 205.0)),  # farther from centre
        _line_entity("C0000", (100.0, 200.0), (300.0, 200.0)),  # strong match
    ]
    recs3, _ = build_dimension_records([_tok("150", 0.97, [140, 190, 80, 20])], candidates2)
    assert recs3[0]["associations"][0]["entityId"] == "C0000"


# ------------------------------------ LANE R2-FIX: association ranking ------
def test_association_prefers_long_axis_line_over_arrowhead_decoy():
    """Pinned outcome class 1 (LANE R2-FIX): a token sitting between two
    axis candidates - a 500 px dimension span and a 6 px arrowhead tick -
    must associate the 500 px span.  The old axis-proximity-best rule
    picked the tick because its stroke overlapped the token box."""
    span = _line_entity("C0010", (100.0, 80.0), (600.0, 80.0))  # 500 px, axis 20 px below the centre
    tick = _line_entity("C0011", (295.0, 58.0), (301.0, 58.0))  # 6 px stroke touching the lettering
    records, _ = build_dimension_records([_tok("150", 0.9, [255, 50, 80, 20])], [span, tick])
    assoc = records[0]["associations"][0]
    assert assoc["entityId"] == "C0010"
    assert assoc["measuredPx"] == 500.0
    assert assoc["kind"] == "span"
    # regression guard: under the OLD (overlap + axis) score the tick won
    old_score_span = 0.0 + (1.0 - 20.0 / ASSOC_AXIS_TOL_PX)
    old_score_tick = 40.0 / (80 * 20) + (1.0 - 2.0 / ASSOC_AXIS_TOL_PX)
    assert old_score_tick > old_score_span


def test_diameter_text_associates_ring_family_circle_not_nearby_arc():
    """Pinned outcome class 2 (LANE R2-FIX): diameter lettering inside a
    ring family associates the containing ring candidate (kind diameter,
    measuredPx = the ring diameter), never a nearby short arc decoy."""
    outer = {"id": "C0200", "type": "circle",
             "geometry": {"type": "circle", "cx": 300.0, "cy": 300.0, "r": 80.0}}
    inner = {"id": "C0201", "type": "circle",
             "geometry": {"type": "circle", "cx": 300.0, "cy": 300.0, "r": 40.0}}
    arc_decoy = {"id": "C0202", "type": "arc",
                 "geometry": {"type": "arc", "cx": 300.0, "cy": 300.0, "r": 60.0,
                              "startAngleDeg": 15.0, "endAngleDeg": 65.0,
                              "direction": "cw"}}
    # lettering inside the ring band: 72 px from the hub, inside r=80
    token = _tok(DIAMETER_TXT, 0.95, [270, 220, 40, 16])
    records, _ = build_dimension_records([token], [outer, inner, arc_decoy])
    assoc = records[0]["associations"][0]
    assert assoc["entityId"] == "C0200"   # smallest CONTAINING ring of the family
    assert assoc["measuredPx"] == 160.0   # the diameter (2r), honest to the text kind
    assert assoc["kind"] == "diameter"
    assert records[0]["evidence"] == {"tokenOverlap": None, "axisCoincidence": None}

    # a radius letter inside a single ring associates with measuredPx = r
    radius_records, _ = build_dimension_records(
        [_tok("R" + "30", 0.95, [280, 280, 40, 16])],
        [{"id": "C0203", "type": "circle",
          "geometry": {"type": "circle", "cx": 300.0, "cy": 300.0, "r": 50.0}},
         arc_decoy],
    )
    radius_assoc = radius_records[0]["associations"][0]
    assert radius_assoc["entityId"] == "C0203"
    assert radius_assoc["measuredPx"] == 50.0
    assert radius_assoc["kind"] == "radius"


def test_association_search_radius_cap_far_plausible_candidate_stays_none():
    """LANE R2-FIX item 2: the per-record search radius caps the association
    window; a plausible candidate an order of magnitude beyond it (10x the
    ASSOC_SEARCH_RADIUS_PX window) can never win - the record honestly
    reports the entityId-None state instead."""
    far = _line_entity("C0300", (2500.0, 58.0), (3000.0, 58.0))  # ~2385 px from the centre
    assert 2385.0 > 10.0 * ASSOC_SEARCH_RADIUS_PX
    records, _ = build_dimension_records([_tok("60", 0.9, [100, 50, 30, 16])], [far])
    assert records[0]["associations"] == [
        {"entityId": None, "measuredPx": None, "kind": None}
    ]
    assert records[0]["evidence"] == {"tokenOverlap": None, "axisCoincidence": None}

    # sanity: the same candidate pulled inside the window is a real match
    near = _line_entity("C0300", (80.0, 58.0), (580.0, 58.0))
    records2, _ = build_dimension_records([_tok("60", 0.9, [100, 50, 30, 16])], [near])
    assert records2[0]["associations"][0]["entityId"] == "C0300"
    assert records2[0]["associations"][0]["measuredPx"] == 500.0


# ------------------------------------------------- LANE R2-FIX: regression --
FIXTURE_PATH = Path(__file__).resolve().parents[1] / "fixtures" / "live_records_page1.json"


def _xywh(record: dict) -> list[float]:
    """Frozen record corner box -> the verbatim OcrToken xywh it came from
    (lossless inverse of the builder's rounding)."""
    x1, y1, x2, y2 = record["box"]
    return [x1, y1, round(x2 - x1, 3), round(y2 - y1, 3)]


def _recorded_decoy_candidate(record: dict) -> dict:
    """The record's deployed tiny winner, positioned from its own saved
    evidence (axisCoincidence -> the offset, measuredPx -> the length)."""
    assoc = record["associations"][0]
    x1, y1, x2, y2 = record["box"]
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    dist = (1.0 - record["evidence"]["axisCoincidence"]) * ASSOC_AXIS_TOL_PX
    length = assoc["measuredPx"]
    if x2 - x1 >= y2 - y1:  # horizontal lettering: decoy runs horizontal
        return _line_entity(assoc["entityId"],
                            (cx - length / 2.0, cy - dist),
                            (cx + length / 2.0, cy - dist))
    return _line_entity(assoc["entityId"],
                        (cx - dist, cy - length / 2.0),
                        (cx - dist, cy + length / 2.0))


def _long_alternative_candidate(record: dict, eid: str) -> dict:
    """Pinned precondition (LANE R2-FIX): one 400 px axis-aligned
    direction alternative crossing the token centre - the "longer
    axis-aligned alternative within its window" the replay asserts
    against, beyond the recorded arrowhead-class winner."""
    x1, y1, x2, y2 = record["box"]
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    half = 200.0
    if x2 - x1 >= y2 - y1:
        return _line_entity(eid, (cx - half, cy), (cx + half, cy))
    return _line_entity(eid, (cx, cy - half), (cx, cy + half))


def test_live_records_page1_fixture_replay_small_decoy_no_longer_wins():
    """Regression replay of the deployed real-OCR job 4, page 1
    (backend/tests/fixtures/live_records_page1.json, the exact 7 records
    saved verbatim from the deploy API response): tokens are reconstructed
    losslessly from the frozen record boxes; every previously
    tiny-winner record additionally carries the pinned long axis-aligned
    alternative.  Under the R2-FIX ranking no association smaller than
    ASSOC_MIN_PLAUSIBLE_PX may remain where a longer axis-aligned
    alternative was inside its window; records the deploy honestly left
    unassociated (no curated geometry) stay entityId None."""
    source = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    assert len(source) == 7
    by_id = {r["id"]: r for r in source}
    d0 = by_id["D0000"]
    assert d0["text"] == "10"
    assert d0["associations"][0]["entityId"] == "C01f1"
    assert d0["associations"][0]["measuredPx"] == 37.016  # the deployed junk match

    tokens = [{"text": r["text"], "conf": r["conf"], "box": _xywh(r)} for r in source]
    candidates: list[dict] = []
    alternate_for_index: dict[int, str] = {}
    for index, record in enumerate(source):
        assoc = record["associations"][0]
        if assoc["entityId"] is None:
            # D0004 / D0005: the deploy reported the honest Nones - the
            # replay keeps that state when no geometry was curated
            assert record["evidence"]["axisCoincidence"] is None
            continue
        candidates.append(_recorded_decoy_candidate(record))
        eid = "C90%02d" % len(alternate_for_index)
        candidates.append(_long_alternative_candidate(record, eid))
        alternate_for_index[index] = eid

    replayed, unparsed = build_dimension_records(tokens, candidates)
    assert unparsed == 0
    assert [r["id"] for r in replayed] == ["D%04d" % k for k in range(7)]
    for index, (original, replay_record) in enumerate(zip(source, replayed)):
        assert replay_record["text"] == original["text"]
        assoc = replay_record["associations"][0]
        if index not in alternate_for_index:
            assert assoc == {"entityId": None, "measuredPx": None, "kind": None}
            continue
        assert original["evidence"]["axisCoincidence"] is not None
        assert assoc["entityId"] == alternate_for_index[index]  # tiny decoy beaten
        assert assoc["measuredPx"] == 400.0
        assert assoc["measuredPx"] >= ASSOC_MIN_PLAUSIBLE_PX
    # the deployed D0000's 37 px match is gone: it improved to the long
    # alternative rather than keeping the arrowhead-class stroke
    d0_index = [r["id"] for r in source].index("D0000")
    assert d0_index in alternate_for_index
    assert replayed[d0_index]["associations"][0]["measuredPx"] == 400.0


def test_determinism_same_input_same_records():
    candidates = [
        _line_entity("C0000", (100.0, 200.0), (300.0, 200.0)),
        {"id": "C0002", "type": "circle",
         "geometry": {"type": "circle", "cx": 140.0, "cy": 150.0, "r": 45.0}},
        _line_entity("C0001", (150.0, 60.0), (350.0, 60.0)),
    ]
    tokens = [
        _tok("150", 0.97, [140, 190, 80, 20]),
        _tok(DIAMETER_TXT, 0.92, [330, 250, 40, 16]),
        _tok("1:2", 0.99, [90, 380, 30, 16]),
        _tok("abcxyz", 0.85, [700, 400, 40, 20]),
    ]
    a, unp_a = build_dimension_records(tokens, candidates)
    b, unp_b = build_dimension_records(copy.deepcopy(tokens), copy.deepcopy(candidates))
    assert unp_a == unp_b == 1
    assert a == b
    assert [r["id"] for r in a] == ["D0000", "D0001", "D0002"]


# --------------------------------------------------------- session summary ---
def test_run_dimension_stage_summary_shape_and_cap():
    candidates = [_line_entity("C0000", (100.0, 200.0), (300.0, 200.0))]
    tokens = [
        _tok("150", 0.97, [140, 190, 80, 20]),
        _tok("abcxyz", 0.85, [700, 400, 40, 20]),
    ]
    summary = run_dimension_stage(tokens, candidates)
    assert set(summary) == {"recordCount", "unparsed", "records", "elapsedS"}
    assert summary["recordCount"] == 1
    assert summary["unparsed"] == 1
    assert len(summary["records"]) == 1
    assert isinstance(summary["elapsedS"], float)

    # cap: 210 parseable tokens -> recordCount 210, at most 200 records kept
    many = [_tok("150", 0.5, [0, 0, 10, 10]) for _ in range(MAX_DIMENSION_RECORDS + 10)]
    capped = run_dimension_stage(many, [])
    assert capped["recordCount"] == MAX_DIMENSION_RECORDS + 10
    assert len(capped["records"]) == MAX_DIMENSION_RECORDS
    confs = [r["conf"] for r in capped["records"]]
    assert confs == sorted(confs, reverse=True)  # descending-conf order


def test_run_dimension_stage_records_ordered_desc_conf():
    candidates: list = []
    tokens = [
        _tok("150", 0.97, [0, 0, 10, 10]),
        _tok("60", 0.55, [10, 0, 10, 10]),
        _tok("48", 0.88, [20, 0, 10, 10]),
        _tok("9:9", 0.99, [30, 0, 10, 10]),
    ]
    summary = run_dimension_stage(tokens, candidates)
    confs = [r["conf"] for r in summary["records"]]
    assert confs == sorted(confs, reverse=True)
    assert summary["recordCount"] == 4  # fraction tokens are parsed records too
