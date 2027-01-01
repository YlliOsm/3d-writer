"""S5 ground-truth tests: HoughLinesP line detection (lane B3).

Targets (docs/ACCURACY-TARGETS-primitives.md):
- solid segment grid incl. one long exact line: endpoints within 3px,
  angle within 1 deg (2px and 3px stroke widths)
- dashed / dash-dot / dotted / solid style classification
- collinear fragments 10px apart MERGE; 2px-offset parallel pair does NOT
"""
import time
from pathlib import Path

import cv2
import numpy as np
import pytest

from traceforge.processing import line_detection as ld
from primitives_fixtures import (
    draw_pattern_line,
    draw_solid_line,
    find_segment,
    white_canvas,
)

# (p1, p2) of a small solid "grid": long exact reference line included
EXPECTED_GRID = [
    ((100, 100), (700, 100)),   # long exact horizontal reference
    ((150, 50), (150, 520)),    # vertical
    ((220, 500), (620, 140)),   # diagonal
    ((400, 250), (750, 250)),   # short horizontal
    ((500, 60), (500, 560)),    # long vertical
]


def _solid_grid(thickness):
    img = white_canvas()
    drawn = [draw_solid_line(img, p1, p2, thickness) for p1, p2 in EXPECTED_GRID]
    segs = ld.detect_lines(img)
    assert len(segs) == len(drawn), [(s['p1'], s['p2'], s['styleClass']) for s in segs]
    for ep1, ep2 in drawn:
        match = find_segment(segs, ep1, ep2, end_tol=3.0, angle_tol=1.0, style='solid')
        assert match is not None, f"missing {ep1}->{ep2}; got {[(s['p1'], s['p2']) for s in segs]}"
    assert all(s['styleClass'] == 'solid' for s in segs)
    # long exact line: endpoints within 3px of ground truth, angle within 1 deg
    e1, e2 = drawn[0]
    ref = find_segment(segs, e1, e2, end_tol=3.0, angle_tol=1.0)
    assert abs(ref['p1'][0] - e1[0]) <= 3 and abs(ref['p1'][1] - e1[1]) <= 3
    assert abs(ref['p2'][0] - e2[0]) <= 3 and abs(ref['p2'][1] - e2[1]) <= 3
    assert abs(ref['angleDeg']) <= 1.0
    return segs


def test_solid_grid_2px_stroke_endpoints_within_3px():
    _solid_grid(2)


def test_solid_grid_3px_stroke_endpoints_within_3px():
    _solid_grid(3)


def test_dash_patterns_correctly_classified():
    img = white_canvas()
    dashed = draw_pattern_line(img, (100, 150), (500, 150), [15, 8])
    dashdot = draw_pattern_line(img, (600, 100), (600, 450), [18, 7, 3, 7])
    dotted = draw_pattern_line(img, (100, 540), (400, 540), [3, 7])
    solid = draw_solid_line(img, (700, 80), (700, 300))
    segs = ld.detect_lines(img)
    d = find_segment(segs, dashed[0], dashed[1], end_tol=6.0, angle_tol=1.5, style='dashed')
    assert d is not None, f"dashed line not found as dashed: {[(s['p1'], s['p2'], s['styleClass']) for s in segs]}"
    dd = find_segment(segs, dashdot[0], dashdot[1], end_tol=6.0, angle_tol=1.5, style='dash-dot')
    assert dd is not None, f"dash-dot line not found as dash-dot: {[(s['p1'], s['p2'], s['styleClass']) for s in segs]}"
    dot = find_segment(segs, dotted[0], dotted[1], end_tol=6.0, angle_tol=1.5, style='dot')
    assert dot is not None, f"dotted line not found as dot: {[(s['p1'], s['p2'], s['styleClass']) for s in segs]}"
    so = find_segment(segs, solid[0], solid[1], end_tol=3.0, angle_tol=1.0, style='solid')
    assert so is not None


def test_collinear_fragments_10px_gap_merge():
    img = white_canvas()
    draw_solid_line(img, (100, 100), (200, 100))
    draw_solid_line(img, (210, 100), (300, 100))
    segs = ld.detect_lines(img)
    assert len(segs) == 1, [(s['p1'], s['p2'], s['styleClass']) for s in segs]
    s = segs[0]
    assert abs(s['p1'][0] - 100) <= 2.5 and abs(s['p1'][1] - 100) <= 3
    assert abs(s['p2'][0] - 300) <= 2.5 and abs(s['p2'][1] - 100) <= 3
    assert s['evidenceCount'] >= 2 and len(s['mergedFrom']) >= 2
    assert s['styleClass'] == 'solid'


def test_parallel_pair_2px_offset_not_merged():
    img = white_canvas()
    draw_solid_line(img, (100, 220), (300, 220))
    draw_solid_line(img, (310, 222), (520, 222))
    segs = ld.detect_lines(img)
    assert len(segs) == 2, [(s['p1'], s['p2'], s['styleClass']) for s in segs]
    a = find_segment(segs, (100, 220), (300, 220), end_tol=2.0, angle_tol=1.0)
    b = find_segment(segs, (310, 222), (520, 222), end_tol=2.0, angle_tol=1.0)
    assert a is not None, [(s['p1'], s['p2']) for s in segs]
    assert b is not None
    assert a is not b
    # never merge nearby non-collinear lines: no segment spans both strokes
    for s in segs:
        ys = (s['p1'][1], s['p2'][1])
        assert abs(ys[0] - 220) <= 2.0 and abs(ys[1] - 220) <= 2.0, s


# ------------------------------------------------- regression: FX-B 14 ------
# T4-F1: detect_lines O(n^2) clustering (Python double loop) never terminated
# on full worksheet pages. The vectorized cluster stage must keep a full
# skripta1 page under a 10s budget while still recovering the exercise lines
# in the top region.
_FIXTURE = Path(__file__).parent.parent / "fixtures" / "skripta1" / "page1_rectified_reference.png"


def test_full_page_detect_lines_under_10s_and_finds_top_region_lines():
    import cv2
    import time

    if not _FIXTURE.is_file():
        pytest.skip(f"reference scan fixture not distributed in this repo: {_FIXTURE.name}")
    img = cv2.imread(str(_FIXTURE), cv2.IMREAD_GRAYSCALE)
    assert img is not None, f"fixture missing: {_FIXTURE}"
    h, w = img.shape
    t0 = time.perf_counter()
    lines = ld.detect_lines(img)
    elapsed = time.perf_counter() - t0
    assert elapsed < 10.0, f"detect_lines full page took {elapsed:.2f}s (O(n^2) regression?)"
    assert len(lines) > 0
    # the top 35% of the page holds the main exercise lines: long horizontal
    # strokes must be present there
    top = [l for l in lines if (l["p1"][1] + l["p2"][1]) / 2.0 < h * 0.35]
    long_top = [l for l in top if l["length"] >= 300]
    assert len(long_top) >= 5, f"only {len(long_top)} long lines in top region"
    # the main exercise lines are long AND (near-)horizontal
    horizontals = [l for l in long_top if abs(l["angleDeg"]) <= 10.0]
    assert len(horizontals) >= 5, (
        f"exercise lines not found in top region: {[round(l['angleDeg']) for l in long_top]}"
    )


# ---------------------------------------------------------------------------
# R1-perf regression: dense single-component path
#
# The R1-perf lane fixed the superlinear per-candidate/component pixel work
# in detect_lines (region-scoped full-page runs were killed after ~25 min on
# Skripta page 2 because one huge ink component dominated). These tests pin
# the dense-component behaviour: large connected ink blobs made of many
# intersecting long lines must still finish fast, return exactly the drawn
# lines (no ghost extensions through junctions), and keep the merge
# invariants (no merge across parallel lines, dash styles preserved).
# ---------------------------------------------------------------------------
import time


def _one_component(img):
    """Assert the drawn ink forms exactly one large connected component."""
    mask = ld.ink_mask(img)
    num, _labels, stats, _cent = cv2.connectedComponentsWithStats(
        mask.astype(np.uint8), connectivity=8)
    return num - 1, stats


def _seg_on_line(seg, p1, p2, band=3.0, end_slack=8.0):
    """True if seg lies along the (p1, p2) line without ghost extension."""
    s = np.asarray(seg["p1"], float), np.asarray(seg["p2"], float)
    l = np.asarray([p2[0] - p1[0], p2[1] - p1[1]], float)
    length = float(np.hypot(l[0], l[1]) + 1e-9)
    u = l / length
    n = np.array([-u[1], u[0]])
    base = np.asarray([p1[0], p1[1]], float)
    for pt in s:
        d = pt - base
        perp = abs(float(d @ n))
        proj = float(d @ u)
        if perp > band or proj < -end_slack or proj > length + end_slack:
            return False
    return True


def _covered_by(segs, p1, p2, end_tol=6.0):
    """Return segs lying on the (p1,p2) line whose span reaches both ends."""
    on = [s for s in segs if _seg_on_line(s, p1, p2)]
    lo = np.asarray(p1, float)
    l = np.asarray(p2, float) - lo
    length = float(np.hypot(l[0], l[1]) + 1e-9)
    u = l / length
    proj1s = []
    proj2s = []
    for s in on:
        q1, q2 = np.asarray(s["p1"], float), np.asarray(s["p2"], float)
        proj1s.extend([float((q1 - lo) @ u), float((q2 - lo) @ u)])
        proj1s_s = proj1s
        proj2s = proj1s  # same list; both ends checked below
    near_start = any(abs(p) <= end_tol for p in proj1s)
    near_end = any(abs(p - length) <= end_tol for p in proj1s)
    return on, (near_start and near_end)


def test_dense_intersecting_grid_completes_under_30s_exact_lines():
    """Grid + diagonals (~800px): one dense ink blob, fast, no ghosts."""
    img = white_canvas(width=800, height=800)
    drawn = []
    # 4 horizontals + 4 verticals crossing every drawn stroke
    for i in range(4):
        y = 120 + i * 180
        drawn.append(draw_solid_line(img, (60, y), (740, y), thickness=3))
        x = 120 + i * 180
        drawn.append(draw_solid_line(img, (x, 60), (x, 740), thickness=3))
    # the two long diagonals pass through the crossing lattice
    drawn.append(draw_solid_line(img, (60, 60), (740, 740), thickness=3))
    drawn.append(draw_solid_line(img, (740, 60), (60, 740), thickness=3))

    n_comp, _stats = _one_component(img)
    assert n_comp == 1, f"expected one dense component, got {n_comp}"

    t0 = time.perf_counter()
    segs = ld.detect_lines(img)
    elapsed = time.perf_counter() - t0
    assert elapsed < 30.0, f"dense grid took {elapsed:.2f}s (superlinear regression?)"
    # every drawn stroke is recovered: its two drawn endpoints are each hit
    # (within 6px) by segments lying exactly on the line, allowing a split at
    # crossings (the detector splits an anti-diagonal at its junction with
    # the main diagonal — pre-existing behaviour, identical in the HEAD
    # code), while no segment may stick out beyond the drawn span (no ghost
    # extensions)
    assigned = []
    for ep1, ep2 in drawn:
        on, covers = _covered_by(segs, ep1, ep2, end_tol=6.0)
        assert covers, (
            f"{ep1}->{ep2} endpoints not recovered on-line; got "
            f"{[(s['p1'], s['p2']) for s in segs]}"
        )
        assigned.extend(on)
    # no segment may be something other than (part of) a drawn line: exactly
    # the drawn strokes, no ghost extensions through junctions
    assert sorted(id(s) for s in assigned) == sorted(id(s) for s in segs), (
        [(s["p1"], s["p2"], s["styleClass"]) for s in segs])
    assert all(s["styleClass"] == "solid" for s in segs)


def test_dense_wide_lattice_completes_under_30s():
    """~50-line lattice: heavier dense blob, still no runaway runtime."""
    img = white_canvas(width=900, height=900)
    drawn = []
    hs = [120 + i * 30 for i in range(24)]           # crowded horizontals
    vs = [100 + i * 30 for i in range(24)]           # crowded verticals
    for y in hs:
        drawn.append(draw_solid_line(img, (50, y), (850, y), thickness=2))
    for x in vs:
        drawn.append(draw_solid_line(img, (x, 50), (x, 850), thickness=2))
    drawn.append(draw_solid_line(img, (50, 50), (850, 850), thickness=2))
    drawn.append(draw_solid_line(img, (850, 50), (50, 850), thickness=2))

    t0 = time.perf_counter()
    segs = ld.detect_lines(img)
    elapsed = time.perf_counter() - t0
    assert elapsed < 30.0, f"dense lattice took {elapsed:.2f}s (superlinear regression?)"
    # every drawn stroke must be covered with its drawn endpoints intact
    for ep1, ep2 in drawn:
        _on, covers = _covered_by(segs, ep1, ep2, end_tol=6.0)
        assert covers, f"missing coverage of {ep1}->{ep2}"
    # and nothing else may exist except parts of drawn lines (no ghosts)
    assigned = []
    for ep1, ep2 in drawn:
        on, _covers = _covered_by(segs, ep1, ep2)
        assigned.extend(on)
    assert sorted(map(id, assigned)) == sorted(map(id, segs))


def test_parallel_lines_within_gap_tolerance_not_merged():
    """Two separate parallel strokes 4px apart (components verified apart):
    the perpendicular offset exceeds collinear_tolerance (1.6px), so the
    cross-component merge must refuse although the axial gap is well
    within gap_tolerance."""
    img = white_canvas()
    a = draw_solid_line(img, (100, 220), (400, 220), thickness=2)
    b = draw_solid_line(img, (100, 224), (400, 224), thickness=2)
    mask = ld.ink_mask(img)
    num, _labels, _stats, _cents = cv2.connectedComponentsWithStats(
        mask.astype(np.uint8), connectivity=8)
    assert num - 1 == 2, f"expected two separate strokes, got {num - 1} components"
    segs = ld.detect_lines(img)
    assert len(segs) == 2, [(s["p1"], s["p2"], s["styleClass"]) for s in segs]
    sa = find_segment(segs, a[0], a[1], end_tol=2.5, angle_tol=1.0)
    sb = find_segment(segs, b[0], b[1], end_tol=2.5, angle_tol=1.0)
    assert sa is not None and sb is not None, [
        (s["p1"], s["p2"], s["styleClass"]) for s in segs]
    for s, y_exp in ((sa, 220), (sb, 224)):
        assert abs(s["p1"][1] - y_exp) <= 3.0 and abs(s["p2"][1] - y_exp) <= 3.0, s
        assert abs(s["p1"][0] - 100) <= 3 and abs(s["p2"][0] - 400) <= 3
    assert sa["styleClass"] == "solid" and sb["styleClass"] == "solid"
