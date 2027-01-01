"""Integration: full S1→S4 chain over the real skripta1 photographed scan.

Assertions: no exceptions anywhere, sane output shapes/types, and the
whole chain stays under the 20s CPU performance target at ~200 dpi.
The Skripta1 sheet is a challenge fixture — content-level accuracy is
NOT asserted here (SPEC §1: verified reference measurements must be
established first); only structural sanity of every stage output.
"""
import time
from pathlib import Path

import numpy as np
import pytest
import cv2

from traceforge.processing.ingestion import load_source
from traceforge.processing.page_detection import (
    detect_page_boundary,
    estimate_orientation,
    deskew_page,
)
from traceforge.processing.rectification import RectifiedPage, rectify
from traceforge.processing import preprocessing as pp
from traceforge.processing.region_segmentation import REGION_TYPES, segment_regions

FIXTURE = "backend/tests/fixtures/skripta1/page1_rectified_reference.png"
PERF_LIMIT_S = 20.0


def _require_fixture(path: str) -> None:
    """Reference scan pages are not distributed with this public repo."""
    if not Path(path).is_file():
        pytest.skip(f"reference scan fixture not distributed in this repo: {Path(path).name}")


def test_full_chain_skripta1_page1():
    _require_fixture(FIXTURE)
    src = load_source(FIXTURE, dpi=200)
    assert src.format == "png"
    assert src.pixels.dtype == np.uint8 and src.pixels.ndim == 3

    boundary = detect_page_boundary(src.pixels)
    assert boundary.certainty in ("high", "medium", "low")
    q = np.asarray(boundary.quad)
    assert q.shape == (4, 2)
    assert np.isfinite(q).all()

    est = estimate_orientation(src.pixels)
    assert isinstance(est.angle_deg, float) and -45.0 <= est.angle_deg <= 45.0
    deskewed, est2 = deskew_page(src.pixels)
    assert deskewed.dtype == np.uint8

    page = rectify(src.pixels, boundary.quad)  # detected corners (auto path)
    assert isinstance(page, RectifiedPage)
    assert 0.0 <= page.residual_px <= 10.0
    assert page.rectified.dtype == np.uint8
    assert page.rectified.shape[:2] == (page.out_size[1], page.out_size[0])

    chain = [
        ("to_grayscale", None),
        ("correct_illumination", {"sigma_frac": 0.02}),
        ("denoise", {"method": "bilateral", "strength": 6}),
        ("binarize", {"method": "sauvola", "window": 31, "k": 0.34}),
        ("morph_cleanup", {"op": "open", "ksize": 3, "shape": "rect"}),
    ]
    final, previews = pp.run_chain(page.rectified, chain)
    assert final.dtype == np.uint8
    assert len(previews) == len(chain)
    ink_frac = float((final > 0).mean())
    assert 0.005 < ink_frac < 0.90, f"suspicious ink fraction {ink_frac}"

    regions = segment_regions(final, min_pixels=6)
    assert regions
    for r in regions:
        assert r.top_type in REGION_TYPES
        assert len(r.component_ids) >= 1
        assert r.pixel_evidence >= 1
    types = {r.top_type for r in regions}
    assert types - {"unknown"}, "targeted - only unknowns would be suspicious"


def test_full_chain_skripta1_page2_and_3_smoke():
    for name in ("page2_rectified_reference.png", "page3_rectified_reference.png"):
        _require_fixture(f"backend/tests/fixtures/skripta1/{name}")
        src = load_source(f"backend/tests/fixtures/skripta1/{name}", dpi=200)
        boundary = detect_page_boundary(src.pixels)
        page = rectify(src.pixels, boundary.quad)
        final, previews = pp.run_chain(page.rectified, [
            ("to_grayscale", None),
            ("correct_illumination", {"sigma_frac": 0.02}),
            ("binarize", {"method": "adaptive_gaussian", "block": 71, "c": 12}),
        ])
        regions = segment_regions(final, min_pixels=6)
        assert regions and previews


def test_performance_full_chain_under_20s():
    _require_fixture(FIXTURE)
    start = time.perf_counter()
    src = load_source(FIXTURE, dpi=200)
    boundary = detect_page_boundary(src.pixels)
    page = rectify(src.pixels, boundary.quad)
    final, previews = pp.run_chain(page.rectified, [
        ("to_grayscale", None),
        ("correct_illumination", {"sigma_frac": 0.02}),
        ("denoise", {"method": "bilateral", "strength": 6}),
        ("binarize", {"method": "sauvola", "window": 31, "k": 0.34}),
        ("morph_cleanup", {"op": "open", "ksize": 3}),
    ])
    regions = segment_regions(final, min_pixels=6)
    elapsed = time.perf_counter() - start
    h, w = final.shape[:2]
    assert (w, h) == (page.out_size[0], page.out_size[1])
    assert len(regions) > 0
    assert elapsed < PERF_LIMIT_S, f"full chain took {elapsed:.1f}s (> {PERF_LIMIT_S}s)"
