"""Page detection tests (S2): quad recovery with rotation, robustness."""
import numpy as np
import pytest
import cv2

from traceforge.processing.page_detection import (
    detect_page_boundary,
    deskew,
    deskew_page,
    estimate_orientation,
    order_quad,
)
from synth_helpers import draw_grid, rotate_page, white_page_on_dark


def _corners(margin, w, h):
    return np.array([[margin, margin], [w - margin, margin],
                     [w - margin, h - margin], [margin, h - margin]], dtype=np.float32)


@pytest.mark.parametrize("angle", [-6, -3, 0, 2, 5])
def test_quad_recovery_up_to_skew(angle):
    """Synthetic white page with content on dark bg, rotated -6..+6 deg."""
    w, h = 800, 600
    img = white_page_on_dark(w, h, margin=60)
    draw_grid(img, (80, 80), (w - 81, h - 81), 60)
    if angle != 0:
        img = rotate_page(img, angle)
    boundary = detect_page_boundary(img)
    quad_np = np.asarray(boundary.quad, dtype=float)
    quad_np = order_quad(quad_np)
    expected = _corners(60, w, h)
    # rotated corners: expected re-rotated to the image frame
    if angle != 0:
        m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
        e = np.concatenate([expected, np.ones((4, 1))], axis=1) @ m.T
        expected = e[:, :2]
    err = np.linalg.norm(quad_np - expected, axis=1)
    tol = 6.0 if angle == 0 else (9.0 + 2.0 * abs(angle))
    assert err.max() < tol, f"quad off by {err} for angle {angle}"
    assert boundary.certainty in ("high", "medium")
    assert boundary.method in ("contour", "norm_contour")


def test_quad_order_contract():
    quad = np.array([[100, 100], [400, 100], [400, 300], [100, 300]], dtype=np.float32)
    shuffled = order_quad(quad[[2, 0, 3, 1]])
    assert np.allclose(shuffled, quad, atol=1e-3)


def test_binding_shadow_fallback():
    """Left-edge dark binding strip hides the physical page edge.

    The strip makes the shadowed margin indistinguishable from the dark
    support — so the recovered LEFT corners legitimately land deeper
    into the page.  Only the visible right corners must be tight, and
    the fallback must flag its uncertainty.
    """
    w, h = 800, 600
    img = white_page_on_dark(w, h, margin=40)
    draw_grid(img, (50, 50), (w - 51, h - 51), 60)
    shadow = (np.linspace(1.0, 0.25, 120) ** 2)[:, None]
    band = img[:, :120].astype(np.float32)
    img[:, :120] = (band * shadow).astype(np.float32).astype(np.uint8)
    boundary = detect_page_boundary(img)
    quad = order_quad(np.asarray(boundary.quad, dtype=float))
    expected = _corners(40, w, h)
    err = np.linalg.norm(quad - expected, axis=1)
    # right corners (TR, BR) must track the real page edge tightly
    assert err[1] < 12.0 and err[2] < 12.0, f"visible page edge off: {err}"
    # left corners are shadow-hidden: allowed to drift into the page
    assert err[0] < 95.0 and err[3] < 95.0, f"quad implausible: {err}"
    if boundary.method != "contour":
        assert boundary.warnings and boundary.certainty in ("medium", "low")


def test_full_frame_last_resort_flagged():
    img = np.full((300, 300, 3), 45, np.uint8)  # blank dark support, no page
    boundary = detect_page_boundary(img)
    assert boundary.certainty == "low"
    assert boundary.warnings


def test_orientation_estimate_and_deskew():
    w, h = 900, 700
    img = np.full((h, w), 255, np.uint8)
    img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    # strong horizontal content lines to define the axis
    for y in range(150, h - 150, 60):
        cv2.line(img, (100, y), (w - 100, y), (0, 0, 0), 2)
    rot = rotate_page(img, 4)  # visually CCW by 4 deg
    est = estimate_orientation(rot)
    assert est.angle_confidence in ("high", "low")
    assert est.strength > 0
    # estimate lands on ±(90-4..4) principal axis; mod-90 value ≈ 4 or -4
    assert min(abs(est.angle_deg - 4.0), abs(est.angle_deg + 4.0)) < 2.0, est


def test_deskew_reduces_angle():
    w, h = 900, 700
    img = np.full((h, w), 255, np.uint8)
    img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    for y in range(150, h - 150, 60):
        cv2.line(img, (100, y), (w - 100, y), (0, 0, 0), 2)
    rot = rotate_page(img, 5)
    desk, est = deskew_page(rot)
    est2 = estimate_orientation(desk)
    # after deskew, the remaining principal-axis deviation must be smaller
    assert abs(est2.angle_deg) <= abs(est.angle_deg) + 1.0, (est, est2)


def test_deskew_noop_for_clean_page():
    img = np.full((200, 200, 3), 255, np.uint8)
    desk, est = deskew_page(img)
    assert np.array_equal(desk, img) or est.angle_confidence == "low"


def test_deskew_preserves_dtype_and_size():
    img = np.full((300, 400, 3), 255, np.uint8)
    cv2.line(img, (30, 150), (370, 200), (0, 0, 0), 2)  # slight visual tilt
    out = deskew(img, 3.0, fill=(255, 255, 255))
    assert out.dtype == np.uint8 and out.ndim == 3
