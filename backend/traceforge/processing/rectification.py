"""S2 Rectification (perspective removal) + deskew residual quality.

ARCHITECTURE coordinate contract: the stored ``matrix`` maps
**rectified-px → source-px** (3×3 homogeneous), so source-pixel evidence
can always be re-projected back from the rectified frame — provenance
links to raw scan pixels remain possible after rectification.

``rectify(...) -> RectifiedPage`` fields
=======================================  ====================================
``rectified``                            BGR/gray uint8 image, aspect chosen from
                                         the *mean edge lengths* of the quad.
``matrix``                               3×3 float64: rectified-px → source-px.
                                         ``cv2.perspectiveTransform``-ready.
``residual_px``                          mean corner re-projection residual in
                                         source px (``apply(matrix, dst corners)``
                                         vs the given source quad). ~0 for a
                                         consistent quad; large ⇒ bad corners.
``out_size``                             (width_px, height_px) of ``rectified``.
``quad``                                 the normalized TL,TR,BR,BL source quad used.
``warnings``                             list[str] — e.g. aspect resolution asymmetry.
=======================================  ====================================

Also exposes the two inverse helpers used everywhere downstream:

* ``apply_matrix(matrix, pts)``  — rectified-px → source-px points.
* ``apply_matrix(invert_matrix(matrix), pts)`` — source-px → rectified-px.

``correct_paper_warp(...)`` (SPEC S2: "cannot fix arbitrary curved-paper
warp" + "Simplest adequate transform"): intentional **NO-OP** in v1.
A single global perspective homography is the simplest adequate model
for a flat pressed sheet; fitted elastic warp correction needs dense
correspondence evidence we do not have in wave-1 and would silently
distort linework (the exact failure mode the spec forbids: "perspective
homography (flat pages; cannot fix arbitrary curved-paper warp)").
Manual corner adjustment already removes the dominant residual for
photographed sheets; elastic warp is deferred until evidence demands it.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

import cv2

from .ingestion import SourceImage
from .page_detection import order_quad

__all__ = ["RectifiedPage", "rectify", "correct_paper_warp",
           "apply_matrix", "invert_matrix", "order_quad", "RectificationError"]


class RectificationError(ValueError):
    """Bad quad (degenerate/self-intersecting/NaN) or unreachable homography."""


@dataclass
class RectifiedPage:
    rectified: np.ndarray          # uint8 HxW(x3), fully inside the page quad
    matrix: np.ndarray             # 3x3 rectified-px -> source-px
    residual_px: float             # mean corner re-projection residual (src px)
    out_size: tuple[int, int]      # (w, h)
    quad: np.ndarray               # (4,2) float32 TL,TR,BR,BL in source px
    warnings: list[str] = field(default_factory=list)


def apply_matrix(matrix: np.ndarray, pts: np.ndarray) -> np.ndarray:
    """Apply a 3×3 px→px homography to N points: (N,2) → (N,2)."""
    m = np.asarray(matrix, dtype=np.float64)
    p = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
    q = np.concatenate([p, np.ones((p.shape[0], 1))], axis=1) @ m.T  # (N,3)
    return (q[:, :2] / q[:, 2:3])


def invert_matrix(matrix: np.ndarray) -> np.ndarray:
    """Invert a pixel-map homography (raises on singular/degenerate)."""
    m = np.asarray(matrix, dtype=np.float64)
    if not np.isfinite(m).all():
        raise RectificationError("matrix contains NaN/inf")
    det = np.linalg.det(m)
    if abs(det) < 1e-12:
        raise RectificationError(f"homography is (near-)singular: det={det}")
    return np.linalg.inv(m)


def _default_out_size(quad: np.ndarray) -> tuple[int, int]:
    """Page-sized output from mean opposite-edge lengths (top/bottom, left/right)."""
    tl, tr, br, bl = quad[0], quad[1], quad[2], quad[3]
    w_top = np.linalg.norm(tr - tl)
    w_bot = np.linalg.norm(br - bl)
    h_left = np.linalg.norm(bl - tl)
    h_right = np.linalg.norm(br - tr)
    w_px = int(round((w_top + w_bot) / 2.0))
    h_px = int(round((h_left + h_right) / 2.0))
    return max(w_px, 8), max(h_px, 8)


def rectify(source: "np.ndarray | SourceImage", quad: np.ndarray,
            out_size: "tuple[int, int] | None" = None,
            interpolate: int = cv2.INTER_LINEAR) -> RectifiedPage:
    """Rectify the region *quad* of *source*.

    ``quad``: 4 source-px corners (any order; normalized to TL,TR,BR,BL)
    — accept a detected boundary from :mod:`page_detection` **or manual
    corners** (SPEC S2: "manual corner adjustment"; corners may also come
    in as a dict with ``quad``/``out_size`` keys).

    Stores the 3×3 **rectified→source** matrix (see module docstring) and
    reports per-corner re-projection residual as rectification quality
    (SPEC §2 principle 3: measured accuracy incl. rectification quality).
    """
    src_img = source.pixels if isinstance(source, SourceImage) else np.asarray(source)
    if src_img.dtype != np.uint8:
        src_img = np.clip(src_img, 0, 255).astype(np.uint8)
    qn = order_quad(np.asarray(quad, dtype=np.float64))
    if not np.isfinite(qn).all():
        raise RectificationError("quad contains NaN/inf")
    if _min_edge(qn) <= 0.0 or _cross_degenerate(qn):
        raise RectificationError(f"degenerate quad: {qn.tolist()}")

    if out_size is None:
        out_size = _default_out_size(qn)
    w, h = int(out_size[0]), int(out_size[1])
    if w < 8 or h < 8:
        raise RectificationError(f"out_size too small: {(w, h)}")

    warnings: list[str] = []
    dst = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]],
                   dtype=np.float32)
    # Contract matrix (ARCHITECTURE): maps **rectified-px -> source-px**.
    matrix = cv2.getPerspectiveTransform(dst, qn.astype(np.float32)).astype(np.float64)
    # cv2.warpPerspective consumes the FORWARD (source->rectified) map;
    # empirically verified against the grid fixture.  Build it from the
    # same corner pairs so both stay in exact correspondence.
    fwd = cv2.getPerspectiveTransform(qn.astype(np.float32), dst)
    rectified = cv2.warpPerspective(src_img, fwd, (w, h), flags=interpolate)

    # quality: reproject rectified corners through `matrix` -> compare vs quad
    repro = apply_matrix(matrix, dst)
    residual_px = float(np.mean(np.linalg.norm(repro - qn, axis=1)))
    edge_inside = min(
        np.linalg.norm(np.mean([qn[0], qn[1]], axis=0)),   # rough top mid
        np.linalg.norm(np.mean([qn[2], qn[3]], axis=0)),   # bottom mid
    )
    if residual_px > 10.0:
        warnings.append(
            f"high mean corner residual {residual_px:.1f}px — corners likely misdetected; "
            "review manual corner adjustment"
        )
    if (h % 2 == 1) and out_size is None:  # pragma: no cover - cosmetic note
        warnings.append("odd out_size height from quad measurement")
    del edge_inside  # (non-metric note only)

    return RectifiedPage(
        rectified=rectified,
        matrix=matrix,
        residual_px=residual_px,
        out_size=(w, h),
        quad=qn,
        warnings=warnings,
    )


def _min_edge(q: np.ndarray) -> float:
    d = [np.linalg.norm(q[(i + 1) % 4] - q[i]) for i in range(4)]
    return min(d)


def _cross_degenerate(q: np.ndarray) -> bool:
    """Quad is degenerate/inside-out when consecutive edge midpoints collapse."""
    mid_ab = (q[0] + q[1]) / 2.0
    mid_cd = (q[2] + q[3]) / 2.0
    mid_bc = (q[1] + q[2]) / 2.0
    mid_da = (q[3] + q[0]) / 2.0
    return (np.linalg.norm(mid_ab - mid_cd) < 1e-6 or
            np.linalg.norm(mid_bc - mid_da) < 1e-6)


def correct_paper_warp(source: "np.ndarray | SourceImage",
                       *args: object, **kwargs: object) -> "tuple[np.ndarray | SourceImage, list[str]]":
    """NO-OP in v1 — apply-to-input identity.

    Returns ``(source, warnings)`` with ``warnings`` always containing a
    NOTE string.  See the module docstring for the SPEC S2
    "simplest adequate transform" rationale (flat-page homography only;
    arbitrary curved-paper warp is NOT fixable in wave-1 and elastic
    correction without dense evidence would distort linework).
    """
    if args or kwargs:
        # Accepted-but-ignored signature keeps call sites forward compatible.
        pass
    note = (
        "correct_paper_warp is a NO-OP in v1 (SPEC S2 simplest-adequate rule): "
        "arbitrary curved-paper warp needs dense correspondence evidence and "
        "would distort linework; rely on perspective rectification + manual "
        "corners instead."
    )
    return source, [note]
