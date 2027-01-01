"""S5 ground-truth tests: RANSAC circle fitting (lane B3).

Targets: circle r=120 center (400,300) recovered within 2%; concentric pair
r=120/60 stays distinct; a 270 deg arc is never promoted to a full circle.
"""
from pathlib import Path

import cv2
import numpy as np
import pytest

from traceforge.processing import arc_fitting as af
from traceforge.processing import circle_fitting as cf
from primitives_fixtures import circular_angle_diff, ink_points, white_canvas


def _draw_circle(img, cx, cy, r, thickness=2):
    cv2.circle(img, (int(cx), int(cy)), int(r), 0, thickness, cv2.LINE_8)


def _assert_full_circle(cand, cx, cy, r, radius_pct=0.02, center_tol=2.0):
    assert abs(cand['cx'] - cx) <= center_tol, cand
    assert abs(cand['cy'] - cy) <= center_tol, cand
    assert abs(cand['r'] - r) <= radius_pct * r, cand
    assert cand['isFullCircle'] is True, cand
    assert cand['coverageDeg'] >= 300.0, cand
    assert cand['confidence'] > 0.55, cand
    assert cand['residualRms'] <= 1.5, cand
    assert cand['memberCount'] >= 50, cand


def test_circle_r120_recovered_within_2_percent():
    img = white_canvas()
    _draw_circle(img, 400, 300, 120, 2)
    cands = cf.detect_circles(img)
    assert len(cands) == 1, [(c['cx'], c['cy'], c['r']) for c in cands]
    _assert_full_circle(cands[0], 400, 300, 120)
    # evidence kept as pixel refs
    assert len(cands[0]['evidencePoints']) > 0


def test_circle_3px_stroke_recovered():
    img = white_canvas()
    _draw_circle(img, 300, 300, 150, 3)
    cands = cf.detect_circles(img)
    assert len(cands) == 1, [(c['cx'], c['cy'], c['r']) for c in cands]
    _assert_full_circle(cands[0], 300, 300, 150)


def test_concentric_pair_kept_distinct():
    img = white_canvas()
    _draw_circle(img, 400, 300, 120, 2)
    _draw_circle(img, 400, 300, 60, 2)
    cands = cf.detect_circles(img)
    radii = sorted(c['r'] for c in cands)
    assert len(radii) >= 2, [(c['cx'], c['cy'], c['r']) for c in cands]
    assert any(abs(r - 120) <= 0.02 * 120 for r in radii), radii
    assert any(abs(r - 60) <= 0.02 * 60 for r in radii), radii
    # concentric grouping: same center, radii kept distinct (no merge to one)
    assert all(abs(c['cx'] - 400) <= 2.0 and abs(c['cy'] - 300) <= 2.0 for c in cands)
    assert all(abs(radii[i + 1] - radii[i]) > 10.0 for i in range(len(radii) - 1))


def test_270deg_arc_not_promoted_to_full_circle():
    img = white_canvas()
    cv2.ellipse(img, (400, 300), (100, 100), 0, 0, 270, 0, 2)
    cands = cf.detect_circles(img)
    assert not any(c['coverageDeg'] >= 300.0 for c in cands), \
        [(c['cx'], c['cy'], c['r'], c['coverageDeg']) for c in cands]
    # the same evidence is recovered as an ARC by arc_fitting
    arc = af.fit_arc(points=ink_points(img))
    assert arc['isFullCircle'] is False
    assert 265.0 <= arc['sweepDeg'] <= 275.0, arc
    boundary = {arc['startAngleDeg'] % 360.0, arc['endAngleDeg'] % 360.0}
    for ang in (0.0, 270.0):
        assert min(circular_angle_diff(b, ang) for b in boundary) <= 5.0, (boundary, ang)
    assert arc['direction'] == 'cw'  # increasing-angle sweep (y-down image coords)
    assert arc['sweepKind'] == 'longer'
    assert abs(arc['cx'] - 400) <= 3.0 and abs(arc['cy'] - 300) <= 3.0
    assert abs(arc['r'] - 100) <= 0.02 * 100


# ------------------------------------------------- regression: FX-B 15 ------
# T4-F2: the hardcoded 8000-point analysis pool starved full pages — on a
# page-scale scan the per-ring inlier count was divided by the stride and
# never reached the 30%-of-circumference bar, so detect_circles returned 0
# circles. Mask-driven (tiled) pooling must find a large circle on a full
# page, and a page-scale run on skripta1 page1 top-half must recover the
# concentric ring groups.
_PAGE1 = Path(__file__).parent.parent / "fixtures" / "skripta1" / "page1_rectified_reference.png"


def test_full_page_synthetic_large_circle_found():
    img = white_canvas(2400, 1600)
    _draw_circle(img, 1200, 800, 500, 3)  # one large circle spanning the page
    cands = cf.detect_circles(img)
    assert cands, "large full-page circle was not found (pool starvation regression?)"
    best = max(cands, key=lambda c: c["r"])
    _assert_full_circle(best, 1200, 800, 500, radius_pct=0.02, center_tol=5.0)


def test_page1_top_half_finds_concentric_groups():
    import cv2

    if not _PAGE1.is_file():
        pytest.skip(f"reference scan fixture not distributed in this repo: {_PAGE1.name}")
    img = cv2.imread(str(_PAGE1), cv2.IMREAD_GRAYSCALE)
    assert img is not None, f"fixture missing: {_PAGE1}"
    top_half = img[: img.shape[0] // 2, :]
    cands = cf.detect_circles(top_half)
    full = [c for c in cands if c.get("isFullCircle")]
    assert len(full) >= 3, [(c["cx"], c["cy"], c["r"]) for c in full]
    # group by center (within 15px): page1 top half carries >= 2 concentric
    # groups (same center, distinct radii)
    groups: list[list[dict]] = []
    for c in sorted(full, key=lambda c: (c["cy"], c["cx"])):
        for g in groups:
            if abs(g[0]["cx"] - c["cx"]) <= 15 and abs(g[0]["cy"] - c["cy"]) <= 15:
                g.append(c)
                break
        else:
            groups.append([c])
    multi = [g for g in groups if len(g) >= 2]
    assert len(multi) >= 2, [
        [(round(c["cx"]), round(c["cy"]), round(c["r"])) for c in g] for g in groups
    ]
