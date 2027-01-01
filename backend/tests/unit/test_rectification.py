"""Rectification tests (S2): homography contract, quality, NO-OP warp."""
import numpy as np
import pytest
import cv2

from traceforge.processing.rectification import (
    RectificationError,
    RectifiedPage,
    apply_matrix,
    correct_paper_warp,
    invert_matrix,
    rectify,
)
from synth_helpers import draw_grid, perspective_displace


def _grid_page(w=800, h=600, step=100):
    img = np.full((h, w), 255, np.uint8)
    draw_grid(img, (50, 50), (w - 51, h - 51), step)
    return img


def _grid_crossings(img, start=(50, 50), step=100, n=8, m=6):
    """Known grid line positions (rectified ground truth)."""
    x0, y0 = start
    return [(x0 + step * i, y0 + step * j) for i in range(n) for j in range(m)]


def test_rectify_perspectived_grid_recovers_intent():
    """Perspective-distorted page → rectify → grid intent recovers.

    Threshold rationale: with EXACT corner correspondence the mapping is
    a true homography — sampling gives sub-pixel precision; observed error
    is dominated by cv2 nearest-neighbour line rasterization (~0.5px) and
    corner rounding.  A 2px threshold is generous and stops silent slides.
    """
    img = _grid_page()
    quad = np.array([[80, 60], [723, 105], [760, 555], [58, 540]], dtype=np.float32)
    warped = perspective_displace(cv2.cvtColor(img, cv2.COLOR_GRAY2BGR), quad)

    result = rectify(warped, quad, out_size=(img.shape[1], img.shape[0]))
    assert isinstance(result, RectifiedPage)
    assert result.matrix.shape == (3, 3)
    assert result.residual_px < 1.0  # mathematically exact mapping
    # grid intent: known crossings reproject onto ink pixels
    rectified_gray = cv2.cvtColor(result.rectified, cv2.COLOR_BGR2GRAY)
    dev = []
    for (gx, gy) in _grid_crossings(img):
        if 1 <= gx < rectified_gray.shape[1] - 1 and 1 <= gy < rectified_gray.shape[0] - 1:
            window = rectified_gray[gy - 5:gy + 6, gx - 5:gx + 6]
            # paper is 255; a grid crossing is valid when the neighborhood
            # contains a clearly darker stroke (interpolation lightens it)
            dev.append(int(window.min()) <= 200)
    ink_found = sum(dev) / max(len(dev), 1)
    assert ink_found > 0.85, f"only {ink_found:.0%} grid crossings found in ink"
    # nearest-crossing deviation must be below the justified threshold
    max_dev = _max_grid_deviation(rectified_gray, img)
    assert max_dev < 2.0, f"max grid deviation {max_dev}px exceeds 2px threshold"


def _max_grid_deviation(rect_gray, ref_img):
    """Largest observed displacement of a grid crossing (nearest ink <= radius 4)."""
    from synth_helpers import draw_grid
    dev = []
    for (gx, gy) in _grid_crossings(ref_img):
        best = None
        for r in range(5):
            box = rect_gray[max(0, gy - r):gy + r + 1, max(0, gx - r):gx + r + 1]
            if box.min() <= 200:
                ys, xs = np.where(box <= 200)
                d = np.hypot(ys - r, xs - r).min()
                best = d
                break
        if best is not None:
            dev.append(best)
    return max(dev) if dev else 99.0


def test_matrix_maps_rectified_to_source():
    """ARCHITECTURE contract: matrix is rectified-px -> source-px."""
    img = _grid_page()
    quad = np.array([[80, 60], [723, 105], [760, 555], [58, 540]], dtype=np.float32)
    warped = perspective_displace(cv2.cvtColor(img, cv2.COLOR_GRAY2BGR), quad)
    res = rectify(warped, quad)  # default out_size derived from the quad
    w, h = res.out_size
    dst = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]], dtype=np.float64)
    mapped = apply_matrix(res.matrix, dst)
    assert np.allclose(mapped, res.quad, atol=0.5)
    inv = invert_matrix(res.matrix)
    back = apply_matrix(inv, mapped)
    assert np.allclose(back, dst, atol=0.5)


def test_manual_corners_accepted():
    """SPEC S2: rectify works with MANUAL four corners too."""
    img = _grid_page()
    manual = np.array([[40.0, 40.0], [759.0, 40.0], [759.0, 559.0], [40.0, 559.0]])
    res = rectify(img, manual)
    assert res.rectified.shape[1] == res.out_size[0]
    assert res.residual_px < 1.0


def test_bad_quad_rejected():
    img = _grid_page()
    with pytest.raises(RectificationError):
        rectify(img, np.array([[0, 0], [10, 0], [0, 10], [0, 0]], dtype=np.float32))
    with pytest.raises(RectificationError):
        rectify(img, np.full((4, 2), np.nan, np.float32))


def test_noop_paper_warp_documented():
    """v1 performs NO elastic warp correction (SPEC S2 simplest-adequate)."""
    img = _grid_page()
    warped_src_rgb = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    out, warnings = correct_paper_warp(warped_src_rgb)
    assert out is warped_src_rgb                      # identity — untouched
    assert warnings and "NO-OP" in warnings[0]
    doc = correct_paper_warp.__doc__ or ""
    assert "NO-OP" in doc and "simplest" in doc
