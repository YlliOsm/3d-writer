"""Unit conversion helpers: mm, inch, typographic points, and px at a given DPI.

All functions are pure float↔float, no file or state. The canonical length in
the native document is millimeters (drawing coordinates, SPEC §6/§7).
"""
from __future__ import annotations

MM_PER_INCH = 25.4
PT_PER_INCH = 72.0
MM_PER_PT = MM_PER_INCH / PT_PER_INCH  # ≈ 0.3527 778


def _require_positive_dpi(dpi: float) -> float:
    if not dpi or dpi <= 0:
        raise ValueError(f"dpi must be > 0, got {dpi!r}")
    return float(dpi)


# --- mm <-> inch ------------------------------------------------------------
def mm_to_inch(mm: float) -> float:
    return mm / MM_PER_INCH


def inch_to_mm(inch: float) -> float:
    return inch * MM_PER_INCH


# --- mm <-> pt ----------------------------------------------------------------
def mm_to_pt(mm: float) -> float:
    """Millimeters to points (1 pt = 1/72 in)."""
    return mm / MM_PER_PT if mm else 0.0


def pt_to_mm(pt: float) -> float:
    """Points to millimeters."""
    return pt * MM_PER_PT


# --- inch <-> pt ---------------------------------------------------------------
def inch_to_pt(inch: float) -> float:
    return inch * PT_PER_INCH


def pt_to_inch(pt: float) -> float:
    return pt / PT_PER_INCH


# --- px @ dpi -------------------------------------------------------------
def mm_to_px(mm: float, dpi: float) -> float:
    """Millimeters to pixels when the raster was rendered at ``dpi`` dots/inch."""
    _require_positive_dpi(dpi)
    return mm / MM_PER_INCH * dpi


def px_to_mm(px: float, dpi: float) -> float:
    """Pixels (at ``dpi``) to millimeters."""
    _require_positive_dpi(dpi)
    return px * MM_PER_INCH / dpi


def pt_to_px(pt: float, dpi: float) -> float:
    """pdf points to rendered pixels at ``dpi`` (1 pt = dpi/72 px)."""
    _require_positive_dpi(dpi)
    return pt * dpi / PT_PER_INCH


def px_to_pt(px: float, dpi: float) -> float:
    """Rendered pixels back to pdf points at ``dpi``."""
    _require_positive_dpi(dpi)
    return px * PT_PER_INCH / dpi

