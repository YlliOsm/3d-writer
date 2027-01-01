"""TraceForge coordinate systems (single source of truth per ARCHITECTURE.md).

The five coordinate systems and this module's contract:

1. **PDF page coords** — points (1 pt = 1/72 in), origin *top-left* (PyMuPDF).
2. **Source raster px** — pixels as rendered/imported at a page-specific dpi,
   origin *top-left*. ``page_dx`` = px-per-pt = dpi/72.
3. **Rectified px** — pixels after perspective/exposure correction. The stored
   ``source_page.rectification.matrix3x3`` maps *rectified-px → source-px*,
   so source→rectified is its inverse.
4. **Drawing coords** — millimeters, origin **bottom-left, +X right, +Y up**
   (CAD-like). Per ADR: ``y_mm = (imgH - y_px) * scale``.
5. **Machine coords** — millimeters on the machine bed, per machine profile
   (origin bottom-left|top-left, optional axis flips).

Every conversion is a named pure function with unit tests; no layer may
hand-roll transforms. Vectorized helpers take/return ``Nx2`` float ndarrays;
scalar helpers take/return ``(x, y)`` tuples of floats.

Calibration basis: uniform scale (``vector``) or separate H/V scales
(``anisotropic``, SPEC §7). ``scale_x``/``scale_y`` are mm-per-rectified-px.
"""
from __future__ import annotations

from typing import Any, Sequence

import numpy as np

__all__ = [
    "page_dx",
    "pdf_pt_to_source_px",
    "source_px_to_pdf_pt",
    "apply_homography",
    "invert_homography",
    "source_px_to_rectified_px",
    "rectified_px_to_source_px",
    "rectified_px_to_drawing_mm",
    "drawing_mm_to_rectified_px",
    "drawing_mm_to_machine",
]

# --------------------------------------------------------------------------
# 1 <-> 2: PDF page points  <->  source raster px
# Both origins are top-left, so the mapping is a pure scale (page_dx).
# --------------------------------------------------------------------------

def page_dx(dpi: float) -> float:
    """px-per-pt factor for a raster rendered at ``dpi`` (dpi/72)."""
    if not dpi or float(dpi) <= 0:
        raise ValueError(f"dpi must be > 0, got {dpi!r}")
    return float(dpi) / 72.0

def pdf_pt_to_source_px(x_pt: float, y_pt: float, page_dx: float) -> tuple[float, float]:
    """PDF page points (origin top-left) -> source raster pixels at ``page_dx``."""
    return (float(x_pt) * page_dx, float(y_pt) * page_dx)

def source_px_to_pdf_pt(x_px: float, y_px: float, page_dx: float) -> tuple[float, float]:
    """Source raster pixels -> PDF page points (origin top-left)."""
    if not page_dx or float(page_dx) <= 0:
        raise ValueError(f"page_dx must be > 0, got {page_dx!r}")
    return (float(x_px) / page_dx, float(y_px) / page_dx)


def pt_to_px(pt: float, dpi: float) -> float:
    """PDF points -> pixels at ``dpi`` (dpi/72 px per pt)."""
    return float(pt) * page_dx(dpi)


def px_to_pt(px: float, dpi: float) -> float:
    """Pixels at ``dpi`` -> PDF points."""
    return float(px) / page_dx(dpi)

# --------------------------------------------------------------------------
# generic homography helpers
# --------------------------------------------------------------------------

def apply_homography(H: np.ndarray | Sequence[Sequence[float]], pts: np.ndarray | Sequence[Sequence[float]]) -> np.ndarray:
    """Apply the 3x3 homography matrix ``H`` to points.

    Docstring/API contract: mapping direction is caller-defined; for the stored
    rectification matrix the convention is **rectified-px -> source-px**.
    """
    H = np.asarray(H, dtype=float)
    pts = np.asarray(pts, dtype=float)
    if H.shape != (3, 3):
        raise ValueError("H must be 3x3")
    if pts.size == 0:
        return pts.reshape((-1, 2)) if pts.ndim == 2 else pts.ravel()
    if pts.ndim == 1 and pts.size == 2:
        pts = pts.reshape((1, 2))
    if pts.ndim != 2 or pts.shape[1] != 2:
        raise ValueError("points must be Nx2")
    src = np.hstack([pts.astype(float), np.ones((len(pts), 1))])
    proj = src @ H.T
    w = proj[:, 2:3]
    return proj[:, :2] / w  # divide by z (homogeneous); w>0 for sane inputs

def invert_homography(H: np.ndarray | Sequence[Sequence[float]]) -> np.ndarray:
    """Closed-form 3x3 inverse."""
    H = np.asarray(H, dtype=float)
    if H.shape != (3, 3):
        raise ValueError("H must be 3x3")
    return np.linalg.inv(H)

# 1->2 convenience
def _scalar2(arr: np.ndarray) -> tuple[float, float]:
    return (float(arr[0, 0]), float(arr[0, 1]))

def rectified_px_to_source_px(x_rgb: float, y_rgb: float, H: np.ndarray | Sequence[Sequence[float]]) -> tuple[float, float]:
    """Rectified pixels -> source pixels via the stored rectified->source matrix ``H``."""
    return _scalar2(apply_homography(H, np.asarray([[x_rgb, y_rgb]], dtype=float)))

def source_px_to_rectified_px(x_s_px: float, y_s_px: float, H: np.ndarray | Sequence[Sequence[float]]) -> tuple[float, float]:
    """Source pixels -> rectified pixels (applies the inverse of ``H``)."""
    return _scalar2(apply_homography(invert_homography(H), np.asarray([[x_s_px, y_s_px]], dtype=float)))

# --------------------------------------------------------------------------
# 3 <-> 4: rectified px <-> drawing mm (CAD-like, y up)
# --------------------------------------------------------------------------
def rectified_px_to_drawing_mm(
    x_px: float,
    y_px: float,
    img_h_px: float,
    scale: float = 1.0,
    scale_x: float | None = None,
    scale_y: float | None = None,
) -> tuple[float, float]:
    """Rectified pixels -> drawing mm.

    Drawing origin is bottom-left (+X right, +Y up): ``y = (imgH - y_px)*sy``.
    ``scale`` is uniform mm/px (SPEC §7 ``vector`` basis); or supply separate
    ``scale_x``/``scale_y`` for the anisotropic case. ``scale_x``/``scale_y``
    override ``scale`` when provided.
    """
    sx = float(scale if scale_x is None else scale_x)
    sy = float(scale if scale_y is None else scale_y)
    return (float(x_px) * sx, (float(img_h_px) - float(y_px)) * sy)

def drawing_mm_to_rectified_px(
    x_mm: float,
    y_mm: float,
    img_h_px: float,
    scale: float = 1.0,
    scale_x: float | None = None,
    scale_y: float | None = None,
) -> tuple[float, float]:
    """Drawing mm (origin bottom-left, +Y up) -> rectified pixels."""
    sx = float(scale if scale_x is None else scale_x)
    sy = float(scale if scale_y is None else scale_y)
    return (float(x_mm) / sx, float(img_h_px) - float(y_mm) / sy)

# --------------------------------------------------------------------------
# 4 <-> 5: drawing mm <-> machine coords (per profile origin/axis)
# --------------------------------------------------------------------------
def drawing_mm_to_machine(
    x_mm: float,
    y_mm: float,
    profile: dict[str, Any] | object,
    page_or_bed_height_mm: float,
) -> tuple[float, float]:
    """Drawing mm -> machine coords per the machine profile.

    ``profile`` is a machine-profile mapping, an object exposing ``.machine``
    (dict or object with ``origin``/``flipX``/``flipY`` — e.g. the pydantic
    ``MachineProfile``), or a mapping with those keys directly. Drawings use a
    bottom-left origin; bottom-left machine beds map 1:1. A top-left machine
    origin flips Y about ``page_or_bed_height_mm``. Identity applies when
    nothing is set.
    """
    origin = flip_x = flip_y = None
    if isinstance(profile, dict):
        prof = profile
    else:
        m = getattr(profile, "machine", None)
        if isinstance(m, dict):
            prof = m
        elif m is not None:  # pydantic Machine / MachineProfile object chain
            prof = {
                "origin": getattr(m, "origin", "bottom-left"),
                "flipX": getattr(m, "flipX", False),
                "flipY": getattr(m, "flipY", False),
            }
        else:
            prof = {}
    origin = prof.get("origin", "bottom-left")
    flip_x = bool(prof.get("flipX", False))
    flip_y = bool(prof.get("flipY", False))
    if origin == "bottom-left":
        x, y = x_mm, y_mm
    elif origin == "top-left":
        x, y = x_mm, float(page_or_bed_height_mm) - y_mm
    else:
        raise ValueError(f"unknown machine origin mode {origin!r}; expected 'bottom-left'|'top-left'")
    if flip_x:
        x = -x
    if flip_y:
        y = -y
    return (float(x), float(y))
