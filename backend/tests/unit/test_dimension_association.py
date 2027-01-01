"""Lane B4 tests — dimension↔geometry association engine (synthetic ink).

Draws a synthetic drawing with cv2 (no paddle): a black dimension line with
arrowheads plus a label, and geometry candidates built programmatically.
"""
import numpy as np
import cv2
import pytest

from traceforge.processing import dimension_parsing as dp


def _token(text, conf, box):
    return {"text": text, "conf": conf, "box": list(box)}


def _mono_canvas(h, w):
    return np.full((h, w), 255, np.uint8)


def _line(cvs, p1, p2, w=2):
    cv2.line(cvs, (int(p1[0]), int(p1[1])), (int(p2[0]), int(p2[1])), 0, w)


def _arrowhead(cvs, tip, base, w=2):
    """Draw a closed triangular ink wedge pointing at `tip` perpendicul-ish."""
    d = np.asarray(base, float) - np.asarray(tip, float)
    n = d / max(np.linalg.norm(d), 1e-9)
    perp = np.array([-n[1], n[0]])
    tail = np.asarray(tip, float) + n * 14.0
    a = tip + n * 6.0 + perp * 5.0
    b = tip + n * 6.0 - perp * 5.0
    pts = np.array([tip, a, tail, b], np.int32)
    cv2.fillPoly(cvs, [pts], 0)
    return tail


def test_linear_dimension_associated_by_arrow_endpoints():
    # realistic layout: entity line L1 (40,160)-(240,160); dimension line
    # above it; extension lines down to L1 endpoints; arrowheads with tips
    # ON the endpoints (the drawing convention the engine must recover)
    cvs = _mono_canvas(220, 300)
    _line(cvs, (40, 100), (240, 100))            # dimension line
    _line(cvs, (40, 100), (40, 160))             # extension left
    _line(cvs, (240, 100), (240, 160))           # extension right
    _arrowhead(cvs, (40, 160), (40, 120))        # arrows tap L1 endpoints
    _arrowhead(cvs, (240, 160), (240, 120))
    region_mask = (cvs < 128).astype(np.uint8)   # annotation ink mask

    token = _token("150", 0.97, (110, 70, 60, 20))
    cand = {"type": "line", "p1": [40, 160], "p2": [240, 160]}
    asso, rej = dp.match_dimensions([token], [{"id": "r1", "mask": region_mask}], [cand])
    hits = {(a["token"]["text"], tuple(a["candidateEntities"])) for a in asso}
    assert ("150", ("L1",)) in hits
    a = next(a for a in asso if a["token"]["text"] == "150")
    assert a["method"] in ("arrow-endpoint", "leader", "type-consistency")
    assert a["evidenceCount"] >= 1
    assert 0 < a["associationConfidence"] <= 1
    assert a["reviewStatus"] == "needs-review"


def test_radius_associated_by_arrow_endpoint_on_circle_rim():
    cvs = _mono_canvas(220, 320)
    # radius dim ink: stroke from center (160,110) to rim (210,110) + arrowhead
    cvs2 = cvs
    _line(cvs2, (160, 110), (200, 110))
    _arrowhead(cvs2, (210, 110), (160, 110))
    mask = (cvs2 < 128).astype(np.uint8)
    token = _token("R25", 0.93, (150, 130, 55, 18))
    cand = {"type": "circle", "cx": 160.0, "cy": 110.0, "r": 50.0}
    asso, rej = dp.match_dimensions([token], [{"id": "r1", "mask": mask}], [cand])
    a = next((x for x in asso if x["token"]["text"] == "R25"), None)
    assert a is not None
    assert a["candidateEntities"] == ["C1"]
    assert a["method"] in ("arrow-endpoint", "leader", "type-consistency")


def test_radius_arc_via_arrow_endpoint():
    cvs = _mono_canvas(220, 320)
    _line(cvs, (160, 110), (200, 110))
    _arrowhead(cvs, (210, 110), (160, 110))
    mask = (cvs < 128).astype(np.uint8)
    token = _token("R25", 0.9, (150, 130, 55, 18))
    cand = {"type": "arc", "cx": 160.0, "cy": 110.0, "r": 50.0,
            "startAngleDeg": -25.0, "endAngleDeg": 25.0}
    asso, _ = dp.match_dimensions([token], [{"id": "r1", "mask": mask}], [cand])
    assert any(a["candidateEntities"] == ["A1"] for a in asso)


def test_proximity_alone_is_never_accepted():
    cvs = _mono_canvas(220, 320)  # explicitly EMPTY mask — no ink evidence
    token = _token("150", 0.9, (150, 95, 55, 18))  # dead near circle center
    cand = {"type": "circle", "cx": 160.0, "cy": 110.0, "r": 50.0}
    asso, rej = dp.match_dimensions([token], [{"id": "r1", "mask": cvs}], [cand])
    assert asso == []
    assert rej and "sufficient" in rej[0]["reason"]


def test_type_consistency_accepts_r_token_near_circle_without_ink():
    # token and NO ink at all: R-token matching circle is type-consistency
    token = _token("R25", 0.9, (150, 95, 55, 18))
    cand = {"type": "circle", "cx": 160.0, "cy": 110.0, "r": 50.0}
    asso, rej = dp.match_dimensions([token], [], [cand])
    a = next((x for x in asso if x["token"]["text"] == "R25"), None)
    assert a is not None
    assert a["method"] == "type-consistency"
    assert a["candidateEntities"] == ["C1"]


def test_leader_path_evidence():
    cvs = _mono_canvas(240, 320)
    # leader: long thin stroke from token neighborhood to circle rim
    cv2.line(cvs, (80, 40), (196, 96), 0, 1)
    mask = (cvs < 128).astype(np.uint8)
    token = _token("R25", 0.9, (60, 24, 46, 16))
    cand = {"type": "circle", "cx": 160.0, "cy": 110.0, "r": 50.0}
    asso, rej = dp.match_dimensions([token], [{"id": "r1", "mask": mask}], [cand])
    a = next((x for x in asso if x["token"]["text"] == "R25"), None)
    assert a is not None
    assert a["method"] in ("leader", "arrow-endpoint")


def test_detect_arrowheads_basic_wedge():
    cvs = _mono_canvas(60, 90)
    _arrowhead(cvs, (20, 30), (70, 30))
    heads = dp.detect_arrowheads((cvs < 128).astype(np.uint8))
    assert len(heads) >= 1
    tips = [np.array(h["tip"]) for h in heads]
    assert any(abs(tip[0] - 20) <= 4 and abs(tip[1] - 30) <= 4 for tip in tips)


def test_detect_arrowheads_glued_to_dimension_line():
    cvs = _mono_canvas(80, 200)
    _line(cvs, (20, 40), (180, 40))
    _arrowhead(cvs, (20, 40), (90, 40))
    _arrowhead(cvs, (180, 40), (110, 40))
    heads = dp.detect_arrowheads((cvs < 128).astype(np.uint8))
    assert len(heads) >= 2
    xs = [h["tip"][0] for h in heads]
    assert any(abs(x - 20) <= 5 for x in xs) and any(abs(x - 180) <= 5 for x in xs)


def test_association_empty_inputs():
    asso, rej = dp.match_dimensions([], [], [])
    assert asso == [] and rej == []
