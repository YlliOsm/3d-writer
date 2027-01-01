"""S5 candidate geometry graph tests (lane B3).

Pure assembly of already-detected candidates into an observer graph:
entity ids, endpoint-sharing adjacency, and relation notes
(near-parallel / near-tangent / near-concentric) to confirm later.
No solver, no OCR, no dimension association.
"""
import json

from traceforge.processing import geometry_graph as gg


def _line(p1, p2, angle=None, **kw):
    import math
    a = angle if angle is not None else math.degrees(
        math.atan2(p2[1] - p1[1], p2[0] - p1[0]))
    base = {
        'type': 'line', 'p1': list(p1), 'p2': list(p2),
        'styleClass': 'solid', 'angleDeg': a, 'confidence': 0.9, 'residualRms': 0.2,
    }
    base.update(kw)
    return base


def _circle(cx, cy, r, **kw):
    base = {'type': 'circle', 'cx': cx, 'cy': cy, 'r': r,
            'confidence': 0.9, 'residualRms': 0.2, 'coverageDeg': 360.0}
    base.update(kw)
    return base


def _arc(cx, cy, r, start, end, sweep, **kw):
    base = {'type': 'arc', 'cx': cx, 'cy': cy, 'r': r,
            'startAngleDeg': start, 'endAngleDeg': end, 'sweepDeg': sweep,
            'coverageDeg': sweep, 'direction': 'cw', 'sweepKind': 'longer',
            'confidence': 0.9, 'residualRms': 0.2, 'isFullCircle': False,
            'tangentCandidates': []}
    base.update(kw)
    return base


def test_graph_entities_ids_stats_and_no_solver():
    cands = [
        _line([0, 0], [100, 2]),
        _circle(10, 10, 50),
        _arc(0, 100, 100, 80, 100, 20),
        _line([5, 90], [105, 90]),
    ]
    g = gg.build_geometry_graph(cands)
    assert set(g) >= {'entities', 'adjacency', 'sharedEndpoints', 'relations', 'stats'}
    ids = [e['id'] for e in g['entities']]
    assert 'L1' in ids and 'L2' in ids and 'C1' in ids and 'A1' in ids
    assert g['stats']['counts'] == {'line': 2, 'circle': 1, 'arc': 1}
    # observer only: nothing pretends to have solved anything
    assert 'solve' not in json.dumps(g).lower()


def test_endpoint_sharing_adjacency_symmetric():
    arc = _arc(0, 100, 100, 0, 20, 20)          # endpoint at (100,100) (angle 0) & angle 20 endpoint
    line = _line([100, 100], [220, 4])           # starts exactly at arc endpoint
    g = gg.build_geometry_graph([arc, line])
    ents = {e['id']: e for e in g['entities']}
    arc_id = 'A1'
    line_id = 'L1'
    assert arc_id in g['adjacency'] and line_id in g['adjacency'][arc_id]
    assert arc_id in g['adjacency'][line_id]
    shared = g['sharedEndpoints']
    assert any(abs(sh['point'][0] - 100) <= 3.5 and abs(sh['point'][1] - 100) <= 3.5
               and set(sh['entities']) == {arc_id, line_id} for sh in shared), shared


def test_near_parallel_relation():
    a = _line([0, 0], [100, 2])
    b = _line([0, 90], [100, 92])
    g = gg.build_geometry_graph([a, b])
    rels = g['relations']
    assert any(r['type'] == 'near-parallel' and set(r['entities']) == {'L1', 'L2'}
               for r in rels), rels
    para = [r for r in rels if r['type'] == 'near-parallel'][0]
    assert para['angleDeltaDeg'] <= 4.0
    assert 'note' in para


def test_near_tangent_line_to_circle():
    circ = _circle(200, 200, 60)
    # horizontal line tangent at top of circle (distance = radius)
    tang = _line([100, 140], [300, 140])
    g = gg.build_geometry_graph([circ, tang])
    assert any(r['type'] == 'near-tangent' for r in g['relations']), g['relations']


def test_near_concentric_circles():
    a = _circle(400, 300, 120)
    b = _circle(401, 300, 60)
    g = gg.build_geometry_graph([a, b])
    conc = [r for r in g['relations'] if r['type'] == 'near-concentric']
    assert len(conc) == 1, g['relations']
    assert set(conc[0]['entities']) == {'C1', 'C2'}


def test_endpoint_tangent_relation_arc_line():
    import numpy as np
    r = 100.0
    cx, cy = 0.0, 100.0
    arc = _arc(cx, cy, r, 0, 20, 20)
    rad = np.radians(0.0)
    px, py = cx + r * np.cos(rad), cy + r * np.sin(rad)
    tvx, tvy = -np.sin(rad), np.cos(rad)
    line = _line([px, py], [px + 50 * tvx, py + 50 * tvy])  # exactly tangent at arc endpoint
    g = gg.build_geometry_graph([arc, line])
    rels = g['relations']
    assert any(rel['type'] == 'near-tangent-at-endpoint' for rel in rels), rels


# ------------------------------------------------- regression: FX-B 13 ------
# T4-F3: the near-tangent-at-endpoint lookup hardcoded lid="L1" — a line whose
# assigned id is L2+ (any second line) that shares an endpoint with an arc
# crashed with KeyError 'cx' (the line itself was fed into the curved-entity
# branch). The line must be picked by the pair member's actual type.
def test_line_arc_shared_endpoint_with_line_id_not_L1():
    arc = _arc(0, 100, 100, 0, 20, 20)               # gets id A1; endpoint (100,100)
    filler = _line([500, 500], [650, 505])            # gets id L1 (irrelevant line)
    tangent = _line([100, 100], [100, 200])           # gets id L2 — tangent at (100,100)
    g = gg.build_geometry_graph([arc, filler, tangent])
    ents = {e['id']: e for e in g['entities']}
    assert set(ents) == {'A1', 'L1', 'L2'}
    rels = g['relations']
    hit = [r for r in rels if r['type'] == 'near-tangent-at-endpoint']
    assert hit, rels
    assert any(set(r['entities']) == {'L2', 'A1'} for r in hit), hit


# ------------------------------------------- LANE-R-FIX-GRAPH byte-equal harness ---
# The indexed fast path must not change results for documents under the
# 60-entity cutover: build_geometry_graph routes those verbatim to the
# internal _build_geometry_graph_reference path. The harness below runs BOTH
# paths on each synthetic doc and asserts json.dumps equality of the whole
# graph payload (entities, endpoints, adjacency, sharedEndpoints, relations).
def _harness_doc_mixed():
    return [
        _line([0, 0], [100, 2]),
        _circle(10, 10, 50),
        _arc(0, 100, 100, 80, 100, 20),
        _line([5, 90], [105, 90]),                    # near-parallel to L1
        _line([100, 100], [220, 4]),                   # shares arc endpoint
        _line([130, 0], [230, 0]),                     # collinear continuation
        _line([0, 300], [60, 300]),                    # parallel, wide separation
        _circle(400, 300, 120),
        _circle(401, 300, 60),                          # near-concentric pair
        _arc(700, 100, 40, 10, 130, 120),
        _line([740, 100], [740, 200]),                  # meets arc endpoint zone
    ]


def _harness_doc_tangent_cluster():
    return [
        _line([-40, 10], [40, 10]),                    # tangent to both circles
        _circle(0, 0, 10),
        _circle(0, 0, 24),
        _circle(80, 80, 30),
        _line([80, 50], [110, 50]),                    # touches C3 top
        _arc(0, 100, 100, 0, 20, 20),                  # shares endpoint (100,100)
        _line([100, 100], [100, 200]),                 # tangent at arc endpoint
        _line([100, 100], [180, 150]),                 # second line at same point
        _arc(-100, -100, 20, 45, 135, 90),
        _line([-100 + 20, -100], [-100 + 20, -40]),    # near arc start point
    ]


def _harness_doc_box_grid():
    return [
        # two small boxes with jittered corners (endpoint-sharing corners)
        *[c for (x0, y0) in [(0.0, 0.0), (55.0, 12.0)]
          for c in [_line([x0, y0], [x0 + 40, y0 + 0.8]),
                    _line([x0 + 40, y0 + 0.8], [x0 + 40.6, y0 + 50]),
                    _line([x0 + 40.6, y0 + 50], [x0 + 0.4, y0 + 49.4]),
                    _line([x0, y0], [x0 + 0.4, y0 + 49.4])]],
        # far collinear continuations on shared axes
        _line([300.0, 0.0], [380.0, 0.0]),
        _line([420.0, 0.0], [500.0, 0.0]),
        _line([0.0, 200.0], [0.0, 280.0]),
        _line([100.0, 220.0], [100.0, 360.0]),
        # crossing (perpendicular, not near-parallel) pair
        _line([-50.0, 120.0], [250.0, 120.2]),
        _line([100.0, 40.0], [100.4, 180.0]),
        # non-axis-angled cluster with near-parallel partners
        _line([400.0, 0.0], [430.0, 500.0]),
        _line([460.0, 0.0], [490.0, 500.0]),
    ]


def test_rfix_graph_byte_equal_reference_vs_pruned_on_three_harness_docs():
    docs = [("mixed", _harness_doc_mixed()),
            ("tangent_cluster", _harness_doc_tangent_cluster()),
            ("box_grid", _harness_doc_box_grid())]
    for name, doc in docs:
        ref = gg._build_geometry_graph_reference(doc, dict(gg.DEFAULT_PARAMS))
        fast = gg._build_geometry_graph_pruned(doc, dict(gg.DEFAULT_PARAMS))
        assert json.dumps(ref, sort_keys=True) == \
            json.dumps(fast, sort_keys=True), f"{name}: graphs differ"
        # routing guard: these docs are under the 60-entity cutover, so the
        # public build must serve the reference path output verbatim
        routed = gg.build_geometry_graph(doc)
        assert json.dumps(routed, sort_keys=True) == \
            json.dumps(ref, sort_keys=True), f"{name}: routing differs"


def test_rfix_graph_pruned_relations_subset_of_reference_120_line_doc():
    import random as _random
    rng = _random.Random(77)
    lines = []
    for k in range(30):                     # 30 jittered boxes = 120 lines
        x0 = (k % 5) * 90 + rng.uniform(-3, 3)
        y0 = (k // 5) * 70 + rng.uniform(-3, 3)
        lines += [
            _line([x0, y0], [x0 + 80, y0 + rng.uniform(-1.5, 1.5)]),
            _line([x0 + 80, y0],
                  [x0 + 80 + rng.uniform(-1.5, 1.5), y0 + 60]),
            _line([x0 + 80, y0 + 60], [x0, y0 + 60 + rng.uniform(-1.5, 1.5)]),
            _line([x0, y0], [x0 + rng.uniform(-1.5, 1.5), y0]),
        ]
    cands = lines + [_circle(1000, 1000, 40), _circle(1000, 1000, 90),
                     _arc(1200, 1000, 30, 20, 140, 120)]
    ref = gg._build_geometry_graph_reference(cands, dict(gg.DEFAULT_PARAMS))
    fast = gg._build_geometry_graph_pruned(cands, dict(gg.DEFAULT_PARAMS))
    key = lambda r: json.dumps(r, sort_keys=True)  # noqa: E731
    ref_set = {key(r) for r in ref["relations"]}
    fast_set = {key(r) for r in fast["relations"]}
    # pruning discipline: the fast path may never invent a relation the
    # reference walk would not also emit
    assert fast_set <= ref_set
    # and here the pruned candidate sets are provable supersets, so the
    # emitted multiset and order match exactly
    assert json.dumps(ref["relations"], sort_keys=True) == \
        json.dumps(fast["relations"], sort_keys=True)
    # whole graph stays byte-equal too (endpoints/adjacency included)
    assert json.dumps(ref, sort_keys=True) == json.dumps(fast, sort_keys=True)
