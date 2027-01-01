"""Lane R4-CONSTRAINTS unit tests: hypothesis extraction + promotion ladder.

Covers the LANE-R4-CONSTRAINTS.md deliverables on top of the EXISTING
geometry_graph output (backend/traceforge/processing/geometry_graph.py):

- coincident from shared endpoints (closed 4-line polygon -> 4 hypotheses,
  mutually confidence-ordered),
- exact line-circle tangency -> exactly 1 tangent hypothesis,
- same-center / different-radius circles -> concentric hypothesis,
- promotion ladder red line: a user-set dimension NEVER auto-promotes a
  hypothesis out of suggestion level (explicit user approval only),
- equal-evidence conflict case -> exactly 2 conflicting entries recorded,
  nothing silently resolved,
- determinism: same input twice -> byte-equal JSON output,
- symmetric hypotheses when a centerline relation exists,
- perEntity index shape contract.
"""
from __future__ import annotations

import json

from traceforge.processing import geometry_graph as gg
from traceforge.processing.constraints import (
    constraint_hypotheses,
    extract_hypotheses,
    find_conflicts,
    ladder_rank,
)


# ---------------------------------------------------------------- helpers ----
def _line(p1, p2):
    return {"type": "line", "p1": list(p1), "p2": list(p2)}


def _circle(cx, cy, r):
    return {"type": "circle", "cx": float(cx), "cy": float(cy), "r": float(r)}


# --------------------------------------------------------------- coincident --
def test_closed_polygon_four_coincident_hypotheses():
    # square, exact shared corners (0..100 px), tolerance 3.0 (graph default)
    cands = [
        _line([0, 0], [100, 0]),
        _line([100, 0], [100, 100]),
        _line([100, 100], [0, 100]),
        _line([0, 100], [0, 0]),
    ]
    graph = gg.build_geometry_graph(cands)
    out = constraint_hypotheses(graph)
    coinc = [h for h in out["suggestions"] if h["type"] == "coincident"]
    assert len(coinc) == 4
    for h in coinc:
        assert h["source"] == "graph-relation"
        assert len(h["entityIds"]) == 2
        assert h["entityIds"] == sorted(set(h["entityIds"]))
        assert isinstance(h["confidence"], float)
        assert h["type"] == "coincident"
    # mutually confidence-ordered: the sorted suggestion list must not have
    # a confidence increase inside the coincident block (taper is monotone)
    confs = [h["confidence"] for h in coinc]
    assert confs == sorted(confs, reverse=True)

    # support per-entity pinned keys
    assert set(ladder_rank(h) for h in extract_hypotheses(graph)) <= set(range(5))


def test_polygon_hypotheses_payload_shape():
    cands = [
        _line([0, 0], [50, 0]),
        _line([50, 0], [50, 50]),
        _line([50, 50], [0, 50]),
        _line([0, 50], [0, 0]),
    ]
    graph = gg.build_geometry_graph(cands)
    h = constraint_hypotheses(graph)["suggestions"][0]
    assert set(h.keys()) == {"type", "entityIds", "confidence", "source"}
    assert isinstance(h["confidence"], float)


# ----------------------------------------------------------------- tangent ---
def test_exact_tangent_line_circle_single_hypothesis():
    # line y = 10 horizontal, circle r = 10 centered at origin: |d| == r
    cands = [_line([-40, 10], [40, 10]), _circle(0, 0, 10)]
    graph = gg.build_geometry_graph(cands)
    tang = [h for h in extract_hypotheses(graph) if h["type"] == "tangent"]
    assert len(tang) == 1
    assert tang[0]["entityIds"] == ["C1", "L1"]  # sorted unique per contract
    assert tang[0]["source"] == "graph-relation"


# -------------------------------------------------------------- concentric ---
def test_concentric_circles_same_center_different_radii():
    cands = [_circle(0, 0, 10), _circle(0, 0, 17)]
    graph = gg.build_geometry_graph(cands)
    conc = [h for h in extract_hypotheses(graph) if h["type"] == "concentric"]
    assert len(conc) == 1
    assert conc[0]["entityIds"] == ["C1", "C2"]


# ------------------------------------------------- adjacent angle bins -------
def test_parallel_hypothesis_from_graph_relation():
    cands = [_line([0, 0], [100, 0]), _line([0, 20], [100, 20])]
    graph = gg.build_geometry_graph(cands)
    kinds = [h["type"] for h in extract_hypotheses(graph)]
    assert "parallel" in kinds
    assert "collinear" not in kinds  # separated axes are parallel, not collinear


def test_collinear_and_perpendicular_angle_bins():
    # collinear continuation of one straight edge
    cands = [_line([0, 0], [100, 0]), _line([130, 0], [230, 0])]
    graph = gg.build_geometry_graph(cands)
    kinds = [h["type"] for h in extract_hypotheses(graph)]
    assert "collinear" in kinds
    assert "parallel" not in kinds

    # exactly perpendicular pair
    cands = [_line([0, 0], [0, 100]), _line([0, 0], [100, 0])]
    graph = gg.build_geometry_graph(cands)
    kinds = [h["type"] for h in extract_hypotheses(graph)]
    assert "perpendicular" in kinds


# ---------------------------------------------------------- promotion ladder --
def test_user_dimension_never_promotes_red_line():
    cands = [_line([0, 0], [100, 0]), _line([0, 20], [100, 20])]
    graph = gg.build_geometry_graph(cands)
    out = constraint_hypotheses(graph, user_evidence=[
        {"kind": "user-dimension", "type": "parallel",
         "entityIds": ["L1", "L2"], "value": 20.0},
    ])
    # SPEC red line: a user dimension on the same entities is NOT user
    # approval of the relationship; the hypothesis stays suggestion-level
    # and no promotion (driving constraint) was derived from geometry+dim.
    assert out["promotions"] == []
    for h in out["suggestions"]:
        assert h["type"] == "parallel"
        assert "promoted" not in h
        assert h.get("conflict") is not True


def test_suggestion_is_ceiling_without_user_input():
    cands = [_line([0, 0], [100, 0]), _line([0, 20], [100, 20])]
    graph = gg.build_geometry_graph(cands)
    out = constraint_hypotheses(graph)
    assert out["promotions"] == []
    assert all(h["confidence"] is not None for h in out["suggestions"])


def test_explicit_user_approval_is_the_only_promotion():
    cands = [_line([0, 0], [100, 0]), _line([0, 20], [100, 20])]
    graph = gg.build_geometry_graph(cands)
    ev = {"kind": "user-approval", "type": "parallel", "entityIds": ["L1", "L2"]}
    out = constraint_hypotheses(graph, user_evidence=[ev])
    assert len(out["promotions"]) == 1
    p = out["promotions"][0]
    assert p["type"] == "parallel" and p["entityIds"] == ["L1", "L2"]
    assert p["promotedBy"] == "user-approval"
    # the geometric counterpart stays a suggestion; the promotion does not
    # delete it (nothing silently resolved)
    assert any(h["type"] == "parallel" for h in out["suggestions"])


# ---------------------------------------------------------------- conflicts --
def test_equal_evidence_conflict_records_both_entries_exactly_two():
    # Hand-built graph per the documented geometry_graph schema: the same
    # trajectory (L1, L2) is implicated twice with equal ladder rank and
    # equal confidence  -  one near-parallel relation note (claimed angle
    # delta 0.5 deg) and an angle-bin near-perpendicular reading (|90 -
    # angleBetween| == 0.5 deg). Contradictory evidence must BOTH be
    # recorded and marked, never silently resolved.
    import math

    a1 = math.atan2(10.0, 100.0)                  # L1 direction angle
    a2 = a1 + math.radians(89.5)                  # exactly 89.5 deg apart
    l2_p2 = [0.0 + 100.0 * math.cos(a2), 60.0 + 100.0 * math.sin(a2)]
    graph = {
        "entities": [
            {"id": "L1", "type": "line", "p1": [0.0, 0.0], "p2": [100.0, 10.0]},
            {"id": "L2", "type": "line", "p1": [0.0, 60.0], "p2": l2_p2},
        ],
        "endpoints": {
            "L1": [[0.0, 0.0], [100.0, 10.0]],
            "L2": [[0.0, 60.0], list(l2_p2)],
        },
        "adjacency": {"L1": ["L2"], "L2": ["L1"]},
        "sharedEndpoints": [],
        "relations": [
            {"type": "near-parallel", "entities": ["L1", "L2"],
             "detail": {"angleDeltaDeg": 0.5, "separationPx": 60.0}},
        ],
        "stats": {"counts": {"line": 2, "circle": 0, "arc": 0}},
    }
    out = constraint_hypotheses(graph)
    conflicts = out["conflicts"]
    assert len(conflicts) == 2
    for c in conflicts:
        assert c["conflict"] is True
    kinds = sorted(c["type"] for c in conflicts)
    assert kinds == ["parallel", "perpendicular"]
    for c in conflicts:
        assert list(c["entityIds"]) == ["L1", "L2"]


def test_conflict_rule_ignores_unequal_evidence():
    h1 = {"type": "parallel", "entityIds": ["L1", "L2"], "confidence": 0.9,
          "source": "graph-relation"}
    h2 = {"type": "perpendicular", "entityIds": ["L1", "L2"], "confidence": 0.5,
          "source": "graph-relation"}
    assert find_conflicts([h1, h2]) == []


def test_duplicate_pair_same_type_merged_not_conflict():
    out = constraint_hypotheses({
        "entities": [
            {"id": "L1", "type": "line", "p1": [-40.0, 10.0], "p2": [40.0, 10.0]},
            {"id": "C1", "type": "circle", "cx": 0.0, "cy": 0.0, "r": 10.0},
            # second line coincident with the first -> SAME trajectory, and
            # both are individually tangent to C1 at distinct matching picks
            {"id": "L2", "type": "line", "p1": [-40.0, 10.0], "p2": [40.0, 10.0]},
        ],
        "endpoints": {
            "L1": [[-40.0, 10.0], [40.0, 10.0]],
            "L2": [[-40.0, 10.0], [40.0, 10.0]],
            "C1": [],
        },
        "adjacency": {"L1": [], "L2": [], "C1": []},
        "sharedEndpoints": [],
        "relations": [
            {"type": "near-tangent", "entities": ["L1", "C1"],
             "detail": {"distancePx": 10.0, "radiusPx": 10.0}},
            {"type": "near-tangent", "entities": ["L2", "C1"],
             "detail": {"distancePx": 10.0, "radiusPx": 10.0}},
        ],
        "stats": {"counts": {"line": 2, "circle": 1, "arc": 0}},
    })
    tang = [h for h in out["suggestions"] if h["type"] == "tangent"]
    assert len(tang) == 2  # two distinct trajectories (L1,C1) and (L2,C1)
    assert out["conflicts"] == []


# -------------------------------------------------------------- symmetric ----
def test_symmetric_from_centerline_axis():
    # vertical centerline x = 50 as the mirror axis (dashdot), two circles
    # mirrored about it
    axis = _line([50, -50], [50, 150])
    axis["dash"] = "dashdot"
    cands = [axis, _circle(10, 0, 8), _circle(90, 0, 8)]
    graph = gg.build_geometry_graph(cands)
    sym = [h for h in extract_hypotheses(graph) if h["type"] == "symmetric"]
    assert len(sym) == 1
    assert sym[0]["source"] == "centerline"
    # trajectory = both mirrored partners + the centerline axis they run on
    assert sym[0]["entityIds"] == ["C1", "C2", "L1"]


# --------------------------------------------------------------- perEntity ---
def test_per_entity_index_shape():
    cands = [
        _line([0, 0], [100, 0]),
        _line([100, 0], [100, 100]),
        _line([100, 100], [0, 100]),
        _line([0, 100], [0, 0]),
    ]
    graph = gg.build_geometry_graph(cands)
    out = constraint_hypotheses(graph)
    per = out["perEntity"]
    assert set(per) == {"L1", "L2", "L3", "L4"}
    for eid, hyps in per.items():
        for h in hyps:
            assert eid in h["entityIds"]
            assert set(h.keys()) == {"type", "entityIds", "confidence", "source"}
        # per-entity lists follow the same global confidence-descending order
        confs = [h["confidence"] for h in hyps]
        assert confs == sorted(confs, reverse=True)


# ------------------------------------------------------------- determinism ---
def test_determinism_byte_equal_output():
    cands = [
        _line([0, 0], [100, 0]),
        _line([100, 0], [100, 100]),
        _line([100, 100], [0, 100]),
        _line([0, 100], [0, 0]),
        _circle(150, 50, 20),
        _circle(150, 50, 35),
    ]
    graph = gg.build_geometry_graph(cands)
    a = constraint_hypotheses(graph)
    b = constraint_hypotheses(graph)
    assert json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)
    # and the whole result is JSON-serializable in sorted-key stable form
    assert json.loads(json.dumps(a, sort_keys=True)) == a


# ------------------------------------------- LANE-R4-FIX byte-equal harness ---
# Spatially pruned fast extraction must not change results for documents
# under the 60-entity cutover: extract_hypotheses routes those verbatim to
# the internal _bruteforce reference path. The harness below additionally
# runs BOTH paths (reference vs pruned) on each synthetic doc and asserts
# json.dumps equality of the sorted suggestion payloads plus their derived
# conflict lists.
def _harness_doc_mixed():
    return [
        _line([0, 0], [100, 0]),
        _line([100, 0], [100, 100]),
        _line([100, 100], [0, 100]),
        _line([0, 100], [0, 0]),
        _line([-40, 10], [40, 10]),
        _circle(0, 0, 10),
        _circle(0, 0, 17),
        _line([130, 0], [230, 0]),          # collinear continuation
        _line([0, 0], [100, 0.5]),           # slight joint, shared endpoints
        _line([10, 60], [110, 60]),          # parallel separated axes
    ]


def _harness_doc_symmetric():
    return [
        dict(_line([50, -50], [50, 150]), dash="dashdot"),
        _circle(10, 0, 8),
        _circle(90, 0, 8),
        _line([30, 20], [40, 30]),
        _line([70, 20], [60, 30]),           # exact mirror partner
        {"type": "arc", "cx": 30.0, "cy": 80.0, "r": 5.0,
         "startAngleDeg": 0.0, "endAngleDeg": 90.0},
        {"type": "arc", "cx": 70.0, "cy": 80.0, "r": 5.0,
         "startAngleDeg": 90.0, "endAngleDeg": 180.0},
    ]


def _harness_doc_rich():
    return [
        # three small boxes (12 lines)
        *[c for (x0, y0) in [(0.0, 0.0), (50.0, 0.0), (0.0, 60.0)]
          for c in [_line([x0, y0], [x0 + 40, y0]),
                    _line([x0 + 40, y0], [x0 + 40, y0 + 50]),
                    _line([x0 + 40, y0 + 50], [x0, y0 + 50]),
                    _line([x0, y0 + 50], [x0, y0])]],
        # far collinear continuations along shared axes
        _line([300.0, 0.0], [380.0, 0.0]),
        _line([420.0, 0.0], [500.0, 0.0]),
        _line([0.0, 200.0], [0.0, 280.0]),
        _line([100.0, 220.0], [100.0, 360.0]),
        # long crossing pair (perpendicular)
        _line([-50.0, 120.0], [250.0, 120.2]),
        _line([100.0, 40.0], [100.4, 180.0]),
        # tangency / concentric cluster
        _line([-40.0, 10.0], [40.0, 10.0]),
        _circle(0, 0, 10),
        _circle(0, 0, 24),
        # mirrored cluster about a dashdot centerline symmetric source
        dict(_line([150.0, -60.0], [150.0, 220.0]), dash="dashdot"),
        _circle(110, 80, 8),
        _circle(190, 80, 8),
        {"type": "arc", "cx": 110.0, "cy": 150.0, "r": 6.0,
         "startAngleDeg": 0.0, "endAngleDeg": 90.0},
        {"type": "arc", "cx": 190.0, "cy": 150.0, "r": 6.0,
         "startAngleDeg": 90.0, "endAngleDeg": 180.0},
        # local perpendicular pair
        _line([300.0, 100.0], [320.0, 100.0]),
        _line([310.0, 60.0], [310.0, 220.0]),
    ]


def test_r4fix_byte_equal_reference_vs_pruned_on_three_harness_docs():
    from traceforge.processing import constraints as C
    docs = [("mixed", _harness_doc_mixed()),
            ("symmetric", _harness_doc_symmetric()),
            ("rich", _harness_doc_rich())]
    for name, doc in docs:
        graph = gg.build_geometry_graph(doc)
        p = C._params()
        reference = C._sort_suggestions(
            C._dedupe(C._bruteforce_extract_hypotheses(graph, p)))
        pruned = C._sort_suggestions(
            C._extract_hypotheses_pruned(graph, p))
        assert json.dumps(reference, sort_keys=True) == \
            json.dumps(pruned, sort_keys=True), f"{name}: suggestions differ"
        # derived conflict payloads must match too
        assert json.dumps(C.find_conflicts(reference), sort_keys=True) == \
            json.dumps(C.find_conflicts(pruned), sort_keys=True), name
        # routing guard: these docs are under the 60-entity cutover, so the
        # public pipeline must serve the reference path output verbatim
        routed = C._sort_suggestions(extract_hypotheses(graph))
        assert json.dumps(routed, sort_keys=True) == \
            json.dumps(reference, sort_keys=True), f"{name}: routing differs"


def test_r4fix_pruned_path_never_invents_hypotheses_beyond_reference():
    # mid-size clustered doc: pruned pair sets must stay a SUBSET of the
    # reference pairs, so no hypothesis can appear that the reference
    # implementation would not also emit.
    import random as _random
    from traceforge.processing import constraints as C
    rng = _random.Random(1234)
    cands = []
    for k in range(30):
        x0 = (k % 5) * 90 + rng.uniform(-2, 2)
        y0 = (k // 5) * 70 + rng.uniform(-2, 2)
        cands += [
            _line([x0, y0], [x0 + 80, y0 + rng.uniform(-1.5, 1.5)]),
            _line([x0 + 80, y0],
                  [x0 + 80 + rng.uniform(-1.5, 1.5), y0 + 60]),
            _line([x0 + 80, y0 + 60], [x0, y0 + 60 + rng.uniform(-1.5, 1.5)]),
            _line([x0, y0 + 60], [x0 + rng.uniform(-1.5, 1.5), y0]),
        ]
    graph = gg.build_geometry_graph(cands)
    key = lambda h: json.dumps(h, sort_keys=True)  # noqa: E731
    reference = {key(h) for h in C._bruteforce_extract_hypotheses(graph, C._params())}
    for h in C._extract_hypotheses_pruned(graph, C._params()):
        assert key(h) in reference
