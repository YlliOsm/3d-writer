"""S2 Page detection & orientation (DOC: fields / conventions).

Public API
----------
``detect_page_boundary(image) -> PageBoundary``
``estimate_orientation(image) -> OrientationEstimate``
``deskew(image, angle_deg, ...) -> np.ndarray``
``deskew_page(image, ...) -> (np.ndarray, OrientationEstimate)``

``PageBoundary`` fields
======================  =====================================================
``quad``                ``np.float32 (4,2)`` source-px corners in the order
                        TL, TR, BR, BL (y-down image coords).
``certainty``           ``"high" | "medium" | "low"``.
``method``              one of ``"contour"``, ``"norm_contour"`` (the
                        binding-shadow fallback), ``"profile"`` (four-corner
                        estimate), ``"full_frame"`` (last resort).
``warnings``            human-readable notes (e.g. why certainty is low).
======================  =====================================================

``OrientationEstimate`` fields
======================  =====================================================
``angle_deg``           Dominant stroke/layout axis of the *content* within
                        (-45, +45] degrees (image y-down coords).
``strength``            0..1 relative mass of that orientation bin (0 =
                        isotropic content, ~1 = uniformly oriented).
``angle_confidence``    ``"high" | "low"``: high when the peak bin carries
                        clearly more mass than the runner-up.
======================  =====================================================

Robustness strategy (SPEC S2: simple boundary + "...uncertain boundaries
flagged"):

1. ``contour`` — Otsu threshold + largest-contour quad: works for a lit
   page photographed on a dark support.
2. ``norm_contour`` — **binding-shadow fallback**: the left-edge dark
   strip flattens the Otsu contrast and merges page with background, so
   we illumination-normalize (divide by a large-sigma bright-channel
   background estimate), which lifts the shadowed page area toward page
   brightness, then retry the contour path.
3. ``profile`` — four-corner estimate: row/column brightness profiles
   locate the page edges as brightness drop-offs; axis-aligned quad,
   ``certainty="low"`` by construction (it is a flagged fallback, it
   cannot see perspective rotation).
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

import cv2

__all__ = [
    "PageBoundary",
    "OrientationEstimate",
    "detect_page_boundary",
    "estimate_orientation",
    "deskew",
    "deskew_page",
    "order_quad",
]


@dataclass
class PageBoundary:
    quad: np.ndarray            # (4,2) float32 TL,TR,BR,BL in source px
    certainty: str              # 'high' | 'medium' | 'low'
    method: str                 # 'contour' | 'norm_contour' | 'profile' | 'full_frame'
    warnings: list[str] = field(default_factory=list)


@dataclass
class OrientationEstimate:
    angle_deg: float            # dominant layout axis, (-45, 45]
    strength: float             # 0..1 mass concentration of the peak bin
    angle_confidence: str       # 'high' | 'low'


# ------------------------------------------------------------------ helpers


def _gray(image: np.ndarray) -> np.ndarray:
    if image.ndim == 3:
        return cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    return image


def order_quad(quad: np.ndarray) -> np.ndarray:
    """Order 4 (or more) points into TL,TR,BR,BL (y-down) float32 array.

    Ambiguity-free for convex quads: TL minimizes x+y, BR maximizes x+y,
    TR maximizes x−y, BL minimizes x−y.
    """
    pts = np.asarray(quad, dtype=np.float64).reshape(-1, 2)
    if pts.shape[0] != 4:
        raise ValueError(f"order_quad expects exactly 4 points, got {pts.shape[0]}")
    s = pts[:, 0] + pts[:, 1]
    d = pts[:, 0] - pts[:, 1]
    tl = pts[np.argmin(s)]
    br = pts[np.argmax(s)]
    tr = pts[np.argmax(d)]
    bl = pts[np.argmin(d)]
    # Guard against s/d picking the same point twice (degenerate input):
    if len({tuple(tl), tuple(tr), tuple(br), tuple(bl)}) != 4:
        # Fall back to rotating sort (lowest-y first, then left-to-right
        # among the two lowest). Robust enough for flagged-low output.
        idx = np.lexsort((pts[:, 0], pts[:, 1]))
        tl, tr, br, bl = pts[idx[0]], pts[idx[1]], pts[idx[3]], pts[idx[2]]
    return np.array([tl, tr, br, bl], dtype=np.float32)


def _quad_area(q: np.ndarray) -> float:
    x, y = q[:, 0], q[:, 1]
    return 0.5 * abs(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def _norm_illumination(gray: np.ndarray) -> np.ndarray:
    """Divide by a large-sigma background estimate -> shadow-normalized.

    Raises the binding shadow (dark gradient across the left edge) to
    page-white without changing real ink marks (they are local and stay
    dark after normalization).
    """
    g = gray.astype(np.float32)
    h, w = g.shape
    sigma = max(w, h) / 20.0
    ksize = int(sigma * 3) | 1
    ksize = max(ksize, 31)
    bright_bg = cv2.dilate(g, np.ones((5, 5), np.uint8), iterations=2)
    bright_bg = cv2.GaussianBlur(bright_bg, (ksize, ksize), sigma)
    bright_bg = np.maximum(bright_bg, 1.0)
    norm = g / bright_bg * 255.0
    norm[norm > 255] = 255
    return norm.astype(np.uint8)


def _quad_from_mask(mask: np.ndarray, min_area_frac: float = 0.20) -> "np.ndarray | None":
    """Largest-contour quad, or None if nothing page-like exists.

    A quad must cover a page-plausible fraction of the frame: at least
    ``min_area_frac`` and at most 0.985 (a mask covering the whole frame
    means there is no separable background — page detection failed)."""
    kernel = np.ones((7, 7), np.uint8)
    closed = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    img_area = mask.shape[0] * mask.shape[1]
    best = max(contours, key=cv2.contourArea)
    area = cv2.contourArea(best)
    if area < min_area_frac * img_area or area > 0.985 * img_area:
        return None
    peri = cv2.arcLength(best, True)
    for eps_frac in (0.02, 0.05, 0.08):
        approx = cv2.approxPolyDP(best, eps_frac * peri, True)
        if len(approx) == 4:
            quad = order_quad(approx.reshape(4, 2))
            if _quad_area(quad) > 0.5 * area and cv2.isContourConvex(approx.reshape(4, 2)):
                return quad
    # Rectangular approximation of a page seen near frontally:
    rect = cv2.minAreaRect(best)          # ((cx,cy),(w,h),rot)
    quad = cv2.boxPoints(rect)            # 4 distinct corners
    quad = order_quad(quad)
    if _quad_area(quad) > 0.5 * area:
        return quad
    return None


def _profile_quad(gray: np.ndarray) -> np.ndarray:
    """Fallback: axis-aligned page bounds from brightness profiles."""
    h, w = gray.shape
    smooth = cv2.GaussianBlur(gray, (31, 31), 0)
    col = np.median(smooth, axis=0)
    row = np.median(smooth, axis=1)
    mid = (float(np.median(col)) + float(np.median(row))) / 2.0
    lo = 0.55 * mid   # a 'page-with-content' column keeps enough bright rows

    def first_run(profile, threshold, from_start):
        idx = range(len(profile)) if from_start else range(len(profile) - 1, -1, -1)
        for i in idx:
            if profile[i] > threshold:
                return i
        return None

    left = first_run(col, lo, True)
    right = first_run(col, lo, False)
    top = first_run(row, lo, True)
    bottom = first_run(row, lo, False)
    if left is None or right is None or top is None or bottom is None:
        left, right, top, bottom = 0, w - 1, 0, h - 1
    return np.array([
        [left, top],
        [right, top],
        [right, bottom],
        [left, bottom],
    ], dtype=np.float32)


def detect_page_boundary(image: np.ndarray) -> PageBoundary:
    """Detect the content page boundary; falls back and flags uncertainty."""
    gray = _gray(np.asarray(image))
    h, w = gray.shape
    img_area = h * w
    warnings: list[str] = []

    # --- attempt 1: plain Otsu + contours
    blurred = cv2.GaussianBlur(gray, (5, 5), 2)
    _, otsu = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    quad = _quad_from_mask(otsu)
    if quad is not None:
        return PageBoundary(quad=quad, certainty="high", method="contour", warnings=[])

    # --- attempt 2: illumination-normalized (binding-shadow robust)
    warnings.append("primary contour failed; using illumination-normalized fallback")
    quad = _quad_from_mask(_norm_illumination(blurred), min_area_frac=0.15)
    if quad is not None:
        warnings.append(
            "low-contrast/shadowed page border: iou-verify against manual corners recommended"
        )
        return PageBoundary(quad=quad, certainty="medium", method="norm_contour", warnings=warnings)

    # --- attempt 3: brightness-profile four-corner estimate
    quad = _profile_quad(gray)
    if _quad_area(quad) > 0.25 * img_area:
        warnings.append(
            "contour methods failed (likely heavy shadow/binding); returning "
            "brightness-profile estimate — MANUAL CORNER ADJUSTMENT advised"
        )
        return PageBoundary(quad=quad, certainty="low", method="profile", warnings=warnings)

    # --- last resort: full frame, flagged
    quad = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]], dtype=np.float32)
    warnings.append("no page found; full-frame boundary returned with low certainty")
    return PageBoundary(quad=quad, certainty="low", method="full_frame", warnings=warnings)


# ----------------------------------------------------------------- orientation


def estimate_orientation(image: np.ndarray) -> OrientationEstimate:
    """Estimate the dominant stroke/layout axis via a run-length edge histogram.

    Uses probabilistic Hough segments on a Canny edge map; segment angles
    are reduced modulo 90° into (-45, +45], weighted by segment length
    (a page's linework is dominated by the two layout axes).
    """
    gray = _gray(np.asarray(image))
    edges = cv2.Canny(gray, 50, 150, apertureSize=3)
    lines = cv2.HoughLinesP(edges, 1, np.pi / 360, threshold=60,
                            minLineLength=30, maxLineGap=8)
    if lines is None or len(lines) == 0:
        return OrientationEstimate(angle_deg=0.0, strength=0.0, angle_confidence="low")

    angles = []
    weights = []
    for x1, y1, x2, y2 in lines[:, 0]:
        dx, dy = float(x2 - x1), float(y2 - y1)
        L = float(np.hypot(dx, dy))
        if L < 1.0:
            continue
        # segment direction reduced modulo 90° into (-45, 45]
        ang = np.degrees(np.arctan2(dy, dx)) % 90.0
        if ang > 45.0:
            ang -= 90.0
        angles.append(ang)
        weights.append(L)
    if not angles:
        return OrientationEstimate(angle_deg=0.0, strength=0.0, angle_confidence="low")

    ang = np.asarray(angles, dtype=np.float64)
    wgt = np.asarray(weights, dtype=np.float64)
    hist, bin_edges = np.histogram(ang, bins=90, range=(-45.0, 45.0), weights=wgt)
    if hist.sum() <= 0:
        return OrientationEstimate(angle_deg=0.0, strength=0.0, angle_confidence="low")
    top = int(np.argmax(hist))
    peak = (bin_edges[top] + bin_edges[top + 1]) / 2.0
    strength = float(hist[top] / (hist.sum() + 1e-9))
    order = np.sort(hist)[::-1]
    runner = float(order[1]) if order.size > 1 else 0.0
    # high when the peak clearly dominates the runner-up
    conf = "high" if strength >= 0.30 and hist[top] >= 1.5 * max(runner, 1e-9) else "low"
    return OrientationEstimate(
        angle_deg=float(np.clip(peak, -45.0, 45.0)),
        strength=strength,
        angle_confidence=conf,
    )


def deskew(image: np.ndarray,
           angle_deg: float,
           fill: "tuple[int, ...] | int | None" = None) -> np.ndarray:
    """Rotate the image by ``-angle_deg`` so that content lines become axis-aligned.

    ``angle_deg`` is what :func:`estimate_orientation` returned for this
    image: the dominant content-line angle in image (y-down) coords
    (e.g. a visually CCW-rotated page reports a negative angle).  The
    deskew applies that rotation so content lines become axis-aligned.
    ``fill`` is the background border colour when corners rotate in;
    default = median colour of the current border band.
    """
    img = np.asarray(image)
    h, w = img.shape[:2]
    if fill is None:
        band = np.concatenate([
            img[:10].reshape(-1, img.shape[-1]) if img.ndim == 3 else img[:10].ravel()[:, None],
            img[-10:].reshape(-1, img.shape[-1]) if img.ndim == 3 else img[-10:].ravel()[:, None],
        ], axis=0)
        med = np.median(band, axis=0).astype(int)
        fill = tuple(int(v) for v in med)
    m = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), float(angle_deg), 1.0)
    cosv, sinv = abs(m[0, 0]), abs(m[0, 1])
    nw = int(h * sinv + w * cosv)
    nh = int(h * cosv + w * sinv)
    m[0, 2] += nw / 2.0 - w / 2.0
    m[1, 2] += nh / 2.0 - h / 2.0
    fill_t = tuple(fill) if isinstance(fill, (tuple, list)) else (int(fill),) * (3 if img.ndim == 3 else 1)
    return cv2.warpAffine(img, m, (nw, nh), flags=cv2.INTER_LINEAR,
                          borderMode=cv2.BORDER_CONSTANT,
                          borderValue=fill_t)


def deskew_page(image: np.ndarray, min_strength: float = 0.0,
                clobber: bool = False) -> tuple[np.ndarray, OrientationEstimate]:
    """Detect orientation and return a deskewed copy (NO-OP if weak/confidence low)."""
    est = estimate_orientation(image)
    if est.angle_confidence != "high" or abs(est.angle_deg) < 0.05 or est.strength < min_strength:
        return np.asarray(image).copy(), est
    return deskew(image, est.angle_deg), est
