"""Synthetic ground-truth drawing helpers for Wave-1 primitive-detection tests.

All ground truth is drawn programmatically with OpenCV on a white (255)
background with ~2px (or 3px) black strokes, so every test can know the
exact analytical geometry it drew. Detection functions under test accept
plain ndarrays and return plain dicts (see each module's docstring).
"""
import math

import cv2
import numpy as np

BG = 255
INK = 0


def white_canvas(width=800, height=600):
    """Fresh white background image (uint8, shape (height, width))."""
    return np.full((height, width), BG, np.uint8)


def draw_solid_line(img, p1, p2, thickness=2):
    """Draw one exact solid segment; returns ground-truth endpoints [p1, p2]."""
    pa = (int(round(p1[0])), int(round(p1[1])))
    pb = (int(round(p2[0])), int(round(p2[1])))
    cv2.line(img, pa, pb, INK, thickness, cv2.LINE_8)
    return [list(map(float, p1)), list(map(float, p2))]


def draw_pattern_line(img, p1, p2, pattern, thickness=2):
    """Draw a styled line alternating ink/gap runs along p1->p2.

    pattern: list of alternating [run, gap, run, gap, ...] lengths in px,
    starting with an ink run at p1 (e.g. [15, 8] dashed, [18, 7, 3, 7]
    dash-dot, [3, 7] dotted). The final run is clipped at p2 exactly as a
    real dash pattern would end.

    Returns the ground-truth span of the actual ink
    (first ink start, last ink end) as [p1', p2'].
    """
    pa = np.asarray(p1, float)
    pb = np.asarray(p2, float)
    d = pb - pa
    dist = float(np.hypot(*d))
    u = d / max(dist, 1e-9)
    pos = 0.0
    on = True
    i = 0
    first = None
    last = None
    while pos < dist - 1e-9:
        seg = pattern[i % len(pattern)]
        i += 1
        a = pos
        b = min(pos + seg, dist)
        pos = b
        if on and b - a > 1e-6:
            qa = pa + u * a
            qb = pa + u * b
            cv2.line(img, (int(round(qa[0])), int(round(qa[1]))),
                     (int(round(qb[0])), int(round(qb[1]))), INK, thickness)
            if first is None:
                first = a
            last = b
        on = not on
    start = pa + u * (first if first is not None else 0.0)
    end = pa + u * (last if last is not None else dist)
    return [start.tolist(), end.tolist()]


def find_segment(segments, ep1, ep2, end_tol=3.0, angle_tol=1.0, style=None):
    """Return the detected segment matching ground-truth endpoints, else None.

    Matches on wrapped angle difference (<= angle_tol deg) and endpoints
    within end_tol px (either orientation). Optional styleClass equality.
    """
    e1 = np.asarray(ep1, float)
    e2 = np.asarray(ep2, float)
    expected_angle = math.degrees(math.atan2(e2[1] - e1[1], e2[0] - e1[0]))
    expected_len = float(np.hypot(*(e2 - e1)))
    for s in segments:
        length = float(s.get('length', 0.0))
        if length < 0.5 * max(6.0, min(20.0, expected_len)):
            continue  # fragment, not the segment under test
        delta = abs((s['angleDeg'] - expected_angle + 180.0) % 360.0 - 180.0)
        if delta > angle_tol:
            continue
        p1 = np.asarray(s['p1'], float)
        p2 = np.asarray(s['p2'], float)
        direct = (np.hypot(*(p1 - e1)) <= end_tol
                  and np.hypot(*(p2 - e2)) <= end_tol)
        swapped = (np.hypot(*(p1 - e2)) <= end_tol
                   and np.hypot(*(p2 - e1)) <= end_tol)
        if not (direct or swapped):
            continue
        if style is not None and s.get('styleClass') != style:
            continue
        return s
    return None


def ink_mask(img):
    """Boolean ink mask (True where dark stroke pixels are)."""
    return np.asarray(img) < 128


def ink_points(img, excluded_mask=None, region_mask=None):
    """Nx2 float array (x, y) of ink pixel coordinates.

    excluded_mask: True regions are removed (pixels consumed elsewhere).
    region_mask: True regions are kept only (suspected-arc region filter).
    """
    ink = ink_mask(img)
    if excluded_mask is not None:
        ink = ink & ~np.asarray(excluded_mask, bool)
    if region_mask is not None:
        ink = ink & np.asarray(region_mask, bool)
    ys, xs = np.nonzero(ink)
    return np.stack([xs, ys], axis=1).astype(float)


def circular_angle_diff(a, b):
    """Smallest absolute difference between two angles in degrees."""
    return abs((a - b + 180.0) % 360.0 - 180.0)
