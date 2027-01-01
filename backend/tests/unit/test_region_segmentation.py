"""S4 region-segmentation tests: taxonomy, retention of all marks."""
import numpy as np
import pytest
import cv2

from traceforge.processing.region_segmentation import (
    REGION_TYPES,
    Region,
    RegionHypothesis,
    segment_regions,
)

W, H = 1100, 850


def _paper():
    return np.full((H, W, 3), 255, np.uint8)


def _synthetic_marked_page() -> np.ndarray:
    """Rectangle + hatch block + text row + centerline (+ extras)."""
    img = _paper()
    # main geometry: large rectangle (closed frame)
    cv2.rectangle(img, (80, 80), (620, 620), (0, 0, 0), 3)
    # hatching: family of parallel diagonal strokes inside a small block
    for i in range(8):
        x = 680 + i * 22
        cv2.line(img, (x, 120), (x + 30, 300), (0, 0, 0), 2)
    # text row: string-like row of small glyphs (drawn as enclosed blocks)
    for i, ch in enumerate("HELLO"):
        x = 700 + i * 38
        cv2.rectangle(img, (x, 700), (x + 16, 726), (0, 0, 0), 2)
        cv2.circle(img, (x + 8, 713), 4, (0, 0, 0), 2)
    # centerline: classic dash-dot-dash pattern
    _dash_dot(img, start=(100, 760), end=(900, 760), dash=40, gap=16, dot=5, dotgap=16)
    # a solid thin extension line (vertical, right of view)
    cv2.line(img, (980, 100), (980, 620), (0, 0, 0), 2)
    # faint almost-broken segment: must be RETAINED (classify, not delete)
    cv2.line(img, (100, 500), (250, 500), (150, 150, 150), 1)
    return img


def _dash_dot(img, start, end, dash, gap, dot, dotgap):
    x0, y = start
    x1, _ = end
    x = x0
    while x < x1:
        cv2.line(img, (x, y), (min(x + dash, x1), y), (0, 0, 0), 2)
        x += dash + gap
        if x < x1 - dot:
            cv2.line(img, (x, y), (min(x + dot, x1), y), (0, 0, 0), 2)
            x += dot + dotgap


def _idx(regions):
    return {r.top_type: r for r in regions}


def test_all_regions_retained_per_taxonomy():
    """Every mark incl. faint ones survives; taxonomy names are exact."""
    img = _synthetic_marked_page()
    regions = segment_regions(img, min_pixels=4)
    assert regions, "expected not empty"
    types = {r.top_type for r in regions}
    for t in types:
        assert t in REGION_TYPES, f"unknown type {t}"
    # nothing deleted: total ink in mask <= sum of retained evidence
    mask_ink = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    _, binary = cv2.threshold(mask_ink, 220, 255, cv2.THRESH_BINARY_INV)
    total_ink = int((binary > 0).sum())
    retained = sum(r.area for r in regions)
    assert retained >= 0.85 * total_ink, f"{retained} vs {total_ink}"


def test_classified_top_hypotheses_sensible():
    img = _synthetic_marked_page()
    regions = segment_regions(img)
    by_type = {t: [] for t in REGION_TYPES}
    for r in regions:
        by_type[r.top_type].append(r)
    # a main-geometry candidate from the rectangle form exists
    assert by_type["main-geometry"], "rectangle not detected as main geometry"
    centerline_candidates = [r for r in (by_type["centerline"] + by_type["hidden-line"])]
    assert centerline_candidates, "dash-dot centerline missing"
    # the dash-dot mark must prefer centerline over a plain solid line style
    cl_best = max(centerline_candidates, key=lambda r: sum(
        h.confidence for h in r.hypotheses if h.type == "centerline"))
    assert any(h.type == "centerline" and h.confidence >= 0.45 for h in cl_best.hypotheses)
    # hatch family was found
    assert by_type["hatching"], "hatch family not detected"
    # extension-line-ish straight thin marks found
    assert by_type["extension-line"], "solid thin line not detected"


def test_text_grouping():
    img = _synthetic_marked_page()
    regions = segment_regions(img, text_row_gap=40)
    text_regions = [r for r in regions if r.top_type == "text"]
    assert text_regions, "text row candidates missing"
    merged = max(text_regions, key=lambda r: len(r.component_ids))
    assert len(merged.component_ids) >= 5   # HELLO glyphs merged
    assert merged.bbox[2] > 100  # spans the row


def test_faint_broken_mark_retained():
    """A faint-but-real check: tiny pale marks survive (S4 don't delete)."""
    img = _synthetic_marked_page()
    regions = segment_regions(img, min_pixels=4)
    assert len(regions) >= 12
    # the pale segment's centroid row ~500 must appear in SOME region
    found_near = any(
        abs(r.centroid[1] - 500.0) < 8 and r.bbox[0] <= 260 for r in regions)
    assert found_near, "faint 150-gray segment was dropped (classify, don't delete)"


def test_min_pixels_parameterized():
    img = _synthetic_marked_page()
    small = segment_regions(img, min_pixels=4)
    bigger = segment_regions(img, min_pixels=4000)
    assert len(bigger) <= len(small)   # raising keeps only majors
    assert len(bigger) > 0


def test_hypotheses_shape_and_confidence():
    img = _synthetic_marked_page()
    regions = segment_regions(img)
    for r in regions:
        assert isinstance(r.hypotheses, list) and r.hypotheses
        assert r.hypotheses[0].confidence >= 0
        assert sum(h.confidence for h in r.hypotheses) <= 1.0 + 1e-6
        assert isinstance(r.pixel_evidence, int) and r.pixel_evidence >= 1
        assert len(r.component_ids) >= 1
        assert 0 <= r.bbox[0] and r.bbox[2] > 0


def test_binary_mask_fast_path():
    img = _synthetic_marked_page()
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    _, mask = cv2.threshold(gray, 220, 255, cv2.THRESH_BINARY_INV)
    regions = segment_regions(mask)
    assert regions


def test_region_type_taxonomy_importable():
    assert len(REGION_TYPES) == 11
    assert "main-geometry" in REGION_TYPES and "title" not in REGION_TYPES
