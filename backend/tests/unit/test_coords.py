"""Unit tests for traceforge.coords (the five coordinate systems contract)."""
import numpy as np
import pytest

from traceforge import coords

IDENTITY = np.eye(3)


def test_pdf_pt_to_source_px_scale_factor():
    # 72 dpi => 1 px per pt; 150 dpi => 150/72 px per pt
    assert coords.pdf_pt_to_source_px(100, 200, page_dx=1.0) == (100.0, 200.0)
    x, y = coords.pdf_pt_to_source_px(100, 200, page_dx=150.0 / 72.0)
    assert x == pytest.approx(100 * 150 / 72)
    assert y == pytest.approx(200 * 150 / 72)


def test_pdf_pt_source_px_roundtrip():
    for page_dx in (1.0, 150 / 72, 300 / 72):
        px = coords.pdf_pt_to_source_px(59.5, 31.2, page_dx)
        assert coords.source_px_to_pdf_pt(*px, page_dx) == pytest.approx((59.5, 31.2))


def test_page_dx_helper():
    assert coords.page_dx(dpi=72) == pytest.approx(1.0)
    assert coords.page_dx(dpi=144) == pytest.approx(2.0)
    with pytest.raises(ValueError):
        coords.page_dx(dpi=0)


def test_homography_identity_is_noop():
    pts = np.array([[0.0, 0.0], [10.0, 25.5], [1e3, -4.0]])
    np.testing.assert_allclose(coords.apply_homography(IDENTITY, pts), pts)


def test_homography_translation_apply():
    # H maps rectified -> source with an offset (from a rectification matrix)
    H = np.array([[1, 0, 10.0], [0, 1, -3.0], [0, 0, 1.0]], dtype=float)
    assert coords.rectified_px_to_source_px(4, 5, H) == (14.0, 2.0)


def test_source_rectified_inverse_directions():
    H = np.array([[1, 0, 10.0], [0, 1, -3.0], [0, 0, 1.0]], dtype=float)
    assert coords.source_px_to_rectified_px(14, 2, H) == (4.0, 5.0)
    # homogeneous (perspective) H roundtrip
    H2 = np.array([[1.0, 0, 0], [0, 1.0, 0], [0, 0.0005, 1.0]])
    x, y = coords.source_px_to_rectified_px(10, 20, H2)
    assert coords.rectified_px_to_source_px(x, y, H2) == pytest.approx((10.0, 20.0))


def test_y_flip_edges_and_middle():
    img_h = 1000.0
    scale = 0.1  # mm per px
    assert coords.rectified_px_to_drawing_mm(0.0, 0.0, img_h_px=img_h, scale=scale)[1] == pytest.approx(img_h * scale)
    assert coords.rectified_px_to_drawing_mm(0.0, img_h, img_h_px=img_h, scale=scale)[1] == pytest.approx(0.0)
    assert coords.rectified_px_to_drawing_mm(250, 750, scale=scale, img_h_px=img_h)[1] == pytest.approx(25.0)


def test_drawing_mm_rectified_px_roundtrip():
    img_h = 800.0
    scale = 0.05
    for xpx, ypx in [(0, 0), (100, 799), (400, 400)]:
        xmm, ymm = coords.rectified_px_to_drawing_mm(xpx, ypx, scale=scale, img_h_px=img_h)
        assert coords.drawing_mm_to_rectified_px(xmm, ymm, scale=scale, img_h_px=img_h) == pytest.approx(
            (float(xpx), float(ypx))
        )


def test_anisotropic_scale():
    img_h = 1000.0
    x, y = coords.rectified_px_to_drawing_mm(200, 400, scale_x=0.25, scale_y=0.5, img_h_px=img_h)
    assert x == pytest.approx(50.0)
    assert y == pytest.approx(0.5 * 600.0)
    # higher X scale wins on x but not y
    x2, y2 = coords.rectified_px_to_drawing_mm(200, 400, scale_x=0.25, scale_y=0.25, img_h_px=img_h)
    assert y2 == pytest.approx(150.0)
    assert x2 == pytest.approx(x)


def test_machine_coords_origin_modes():
    profile_bl = {"origin": "bottom-left"}
    profile_tl = {"origin": "top-left"}
    page_h = 297.0
    assert coords.drawing_mm_to_machine(10, 47, profile_bl, page_h) == (10.0, 47.0)
    assert coords.drawing_mm_to_machine(10, 47, profile_tl, page_h) == (10.0, page_h - 47.0)
    assert coords.drawing_mm_to_machine(10, page_h, profile_tl, page_h) == (10.0, 0.0)


def test_machine_coords_flips():
    # ADR: per profile origin/axis flips. Support explicit flip_x/flip_y overrides too.
    profile_flip_x = {"origin": "bottom-left", "flipX": True}
    page_h = 200.0
    assert coords.drawing_mm_to_machine(15, 20, profile_flip_x, page_h) == (-15.0, 20.0)


def test_full_chain_pdf_to_drawing():
    """pdf_pt -> source_px -> rectified_px(identity) -> drawing_mm consistency."""
    dpi = 150.0
    page_dx = coords.page_dx(dpi)
    h_pt, h_px = 841.7, coords.pt_to_px(841.7, dpi)
    x_pt, y_pt = 12.0, 30.0
    sx, sy = coords.pdf_pt_to_source_px(x_pt, y_pt, page_dx)
    xmm, ymm = coords.rectified_px_to_drawing_mm(sx, sy, img_h_px=h_px, scale=25.4 / dpi)
    assert ymm == pytest.approx((h_px - sy) * 25.4 / dpi)
    # top edge of the page (y_pt=0) becomes the TOP of the drawing (max Y)
    sx0, _ = coords.pdf_pt_to_source_px(x_pt, 0.0, page_dx)
    _, ymm0 = coords.rectified_px_to_drawing_mm(sx0, 0.0, img_h_px=h_px, scale=25.4 / dpi)
    assert ymm0 == pytest.approx(h_px * 25.4 / dpi)
    _, ymm_b = coords.rectified_px_to_drawing_mm(sx0, h_px, img_h_px=h_px, scale=25.4 / dpi)
    assert ymm_b == pytest.approx(0.0)
