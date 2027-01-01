"""TraceForge scale calibration (SPEC §5 stage S7, lane B5).

MANDATORY before any dimensioned physical output (SPEC: "Never infer physical
size from image DPI alone" — :class:`ScaleFromDpiForbidden` is raised if
anyone tries; see :func:`scale_from_dpi`).

Methods (all consuming verified pixel↔mm reference measurements):
* two points + known value — :func:`two_point_calibration`
* a user-confirmed dimension entity with px endpoints —
  :func:`reference_from_dimension`
* multiple measurements with uniform scale + optional anisotropic (sx, sy)
  split — :func:`estimate_scale` (per-reference residuals, overall RMS,
  anisotropy ratio with warning beyond threshold)

References that disagree beyond tolerance raise
:class:`CalibrationConflictError` — **no silent success** (SPEC §10
calibration verification: "beyond-tolerance disagreement = no silent
success").

Output shape follows ``traceforge.schema.Calibration``: keys ``scaleUnits``,
``basis`` (``vector`` | ``anisotropic``), ``scaleMmPerPx`` / ``scaleX`` /
``scaleY``, ``references``, ``residualsMm``.  Use
:func:`as_schema_calibration` to obtain the validated Pydantic object.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np

__all__ = [
    "CalibrationConflictError",
    "ScaleFromDpiForbidden",
    "CalibrationResult",
    "estimate_scale",
    "two_point_calibration",
    "reference_from_dimension",
    "as_schema_calibration",
]


class CalibrationConflictError(ValueError):
    """References disagree beyond tolerance — calibration MUST NOT proceed."""


class ScaleFromDpiForbidden(ValueError):
    """Raised by scale_from_dpi: DPI-only inference is forbidden by SPEC §7."""


# ---------------------------------------------------------------- references
def _as_reference(ref: Any) -> dict:
    if hasattr(ref, "model_dump"):
        ref = ref.model_dump()
    a = [list(map(float, p)) for p in ref["endpointsApx"]]
    b = [list(map(float, p)) for p in (ref.get("endpointsBpx") or a)]
    if len(a) != 2 or len(b) != 2:
        raise ValueError("reference endpoints must be exactly two points each")
    declared = float(ref["declaredValueMm"])
    if declared <= 0:
        raise ValueError("declaredValueMm must be > 0")
    return {"A": a, "B": b, "declared": declared, "id": str(ref.get("id", "ref"))}


def _raw_refs(references) -> list[dict]:
    out = []
    for r in references:
        rd = r.model_dump() if hasattr(r, "model_dump") else dict(r)
        out.append({
            "endpointsApx": rd["endpointsApx"],
            "endpointsBpx": rd.get("endpointsBpx") or rd["endpointsApx"],
            "declaredValueMm": rd["declaredValueMm"],
            "id": rd.get("id", "ref"),
        })
    return out


@dataclass
class CalibrationResult:
    """Calibration estimate + full uncertainty report (SPEC §2/§3, S7)."""

    # schema-Calibration-shaped payload (validated by as_schema_calibration)
    calibration: dict
    perReferenceResidualsMm: list[float]
    residualRmsMm: float
    anisotropyRatio: float | None       # sx / sy when split, else None
    anisotropyWarning: str | None
    impliedScalesMmPerPx: list[float]
    warnings: list[str] = field(default_factory=list)


def _fit_uniform(dx: np.ndarray, dy: np.ndarray, length_mm: np.ndarray, *, with_intercept: bool):
    """Least squares L ≈ s·|dpx| (+ optional affine intercept c)."""
    dist = np.hypot(dx, dy)
    if with_intercept:
        A = np.column_stack([dist, np.ones(dist.size)])
        coef, *_ = np.linalg.lstsq(A, length_mm, rcond=None)
        s, intercept = float(coef[0]), float(coef[1])
        if s <= 0:
            raise CalibrationConflictError(
                f"uniform fit produced non-positive scale {s:g} mm/px (degenerate references)")
        def residual_fn(lengths):
            return A @ coef - lengths
        return s, intercept, residual_fn
    s = float(np.dot(dist, length_mm) / np.dot(dist, dist))
    if s <= 0:
        raise CalibrationConflictError(
            f"uniform fit produced non-positive scale {s:g} mm/px (degenerate references)")
    def residual_fn(lengths):
        return s * np.hypot(dx, dy) - lengths
    return s, 0.0, residual_fn


def _fit_anisotropic(dx: np.ndarray, dy: np.ndarray, length_mm: np.ndarray,
                     s0: float, max_iterations: int = 100) -> tuple[float, float]:
    """L ≈ sqrt((sx·dx)² + (sy·dy)²) — Gauss–Newton on (sx, sy)."""
    sx = sy = float(s0)
    for _ in range(max_iterations):
        f = np.hypot(sx * dx, sy *dy)
        r = f - length_mm
        denom = np.where(f > 1e-12, f, 1e-12)
        J = np.column_stack([dx * dx * sx / denom, dy * dy * sy / denom])
        step, *_ = np.linalg.lstsq(J, -r, rcond=None)
        sx, sy = sx + float(step[0]), sy + float(step[1])
        if float(np.linalg.norm(step)) < 1e-12:
            break
    return abs(sx), abs(sy)


def _orientation_diverse(dx: np.ndarray, dy: np.ndarray) -> bool:
    """True when some pair of spans points in visibly different directions —
    the condition under which an anisotropic split is actually observable."""
    n = np.hypot(dx, dy)
    ok = n > 1e-9
    if ok.sum() < 2:
        return False
    ux = np.where(ok, dx / np.where(n > 1e-9, n, 1.0), 0.0)
    uy = np.where(ok, dy / np.where(n > 1e-9, n, 1.0), 0.0)
    dots = ux[:, None] * ux[None, :] + uy[:, None] * uy[None, :]
    dots -= np.eye(dots.shape[0])
    return bool(np.abs(dots).min() < 0.9)


# ------------------------------------------------------------------- main ---
def estimate_scale(references, *,
                   scale_units: str = "mm",
                   conflict_tolerance: float = 0.01,
                   residual_tolerance_mm: float = 0.01,
                   anisotropy_tolerance: float = 2e-3,
                   allow_anisotropic: bool = True,
                   allow_intercept: bool = False) -> CalibrationResult:
    """Estimate the px→mm scale from verified references (SPEC §5 S7).

    ``conflict_tolerance``: maximum *relative* spread (max/min) of the
    single-reference implied scales before :class:`CalibrationConflictError`;
    post-fit residuals above ``residual_tolerance_mm`` raise it too —
    references must agree, they are never silently averaged out.

    An anisotropic split (separate H/V scales) is only returned when it is
    *observable* (references span different directions); otherwise the pre-fit
    implied-scale agreement check applies.
    """
    refs = [_as_reference(r) for r in references]
    if not refs:
        raise ValueError("at least one verified reference pair is required")

    dx = np.array([r["A"][1][0] - r["A"][0][0] for r in refs])
    dy = np.array([r["A"][1][1] - r["A"][0][1] for r in refs])
    length_mm = np.array([r["declared"] for r in refs])
    if not np.all(np.isfinite(dx)) or not np.all(np.isfinite(dy)):
        raise ValueError("reference endpoints must be finite numbers")

    implied = [r["declared"] / max(
        math.hypot(np.asarray(r["B"][1])[0] - np.asarray(r["B"][0])[0],
                   np.asarray(r["B"][1])[1] - np.asarray(r["B"][0])[1]),
        math.hypot(np.asarray(r["A"][1])[0] - np.asarray(r["A"][0])[0],
                   np.asarray(r["A"][1])[1] - np.asarray(r["A"][0])[1]),
        1e-12) for r in refs]

    aniso_observable = allow_anisotropic and len(refs) >= 2 and _orientation_diverse(dx, dy)
    if not aniso_observable and len(implied) > 1:
        # uniform-basis agreement check (spread-based)
        spread = max(implied) / min(implied)
        if spread > 1.0 + conflict_tolerance:
            raise CalibrationConflictError(
                "reference implied scales disagree beyond tolerance "
                f"(max/min = {spread:.6f} > {1 + conflict_tolerance:.6f}): "
                + ", ".join(f"{r['id']}: {sc:.6g} mm/px" for r, sc in zip(refs, implied)))

    s, intercept, _ = _fit_uniform(dx, dy, length_mm, with_intercept=allow_intercept)

    basis = "vector"
    sx: float | None = None
    sy: float | None = None
    ratio: float | None = None
    aniso_warning: str | None = None
    if aniso_observable:
        sx_f, sy_f = _fit_anisotropic(dx, dy, length_mm, s)
        ratio = sx_f / sy_f
        if abs(ratio - 1.0) > max(anisotropy_tolerance, 4 * anisotropy_tolerance):
            basis = "anisotropic"
            sx, sy = sx_f, sy_f
            aniso_warning = (f"anisotropy detected: sx/sy = {ratio:.6f} beyond tolerance "
                             f"{anisotropy_tolerance:g} — separate H/V scales returned")

    if basis == "anisotropic":
        predicted = np.hypot(sx * dx, sy * dy)
    else:
        predicted = s * np.hypot(dx, dy)
    residuals = predicted - length_mm

    warnings: list[str] = []
    if intercept:
        warnings.append(f"affine intercept {intercept:.4g} mm absorbed (allow_intercept=True)")
    if aniso_warning:
        warnings.append(aniso_warning)

    worst = float(np.max(np.abs(residuals)))
    if worst > residual_tolerance_mm:
        raise CalibrationConflictError(
            "references disagree beyond tolerance after fit: worst residual "
            f"{worst:.6g} mm > {residual_tolerance_mm:g} mm: "
            + ", ".join(f"{r['id']}: {res:.6g} mm" for r, res in zip(refs, residuals)))

    rms = float(np.sqrt(np.mean(residuals ** 2))) if residuals.size else 0.0
    cal = {
        "scaleUnits": scale_units,
        "basis": basis,
        "scaleMmPerPx": None if basis == "anisotropic" else s,
        "scaleX": sx,
        "scaleY": sy,
        "references": [
            {"endpointsApx": raw["endpointsApx"], "endpointsBpx": raw["endpointsBpx"],
             "declaredValueMm": raw["declaredValueMm"], "residualMm": float(abs(res)),
             "status": "verified"}
            for raw, res in zip(_raw_refs(references), residuals.tolist())
        ],
        "residualsMm": [float(abs(x)) for x in residuals],
    }
    return CalibrationResult(
        calibration=cal,
        perReferenceResidualsMm=[float(x) for x in residuals],
        residualRmsMm=rms,
        anisotropyRatio=ratio,
        anisotropyWarning=aniso_warning,
        impliedScalesMmPerPx=implied,
        warnings=warnings,
    )


def two_point_calibration(p1_px: tuple[float, float], p2_px: tuple[float, float],
                          value_mm: float, **kwargs) -> CalibrationResult:
    """Method (a): two measured pixel points + the known distance between them."""
    return estimate_scale(
        [{"id": "two-point", "endpointsApx": [list(p1_px), list(p2_px)],
          "declaredValueMm": value_mm}], **kwargs)


def reference_from_dimension(dimension, entities_by_id: dict | None = None,
                             endpoints_px: list[list[float]] | None = None) -> dict:
    """Method (b): build a calibration reference from a user-confirmed dimension.

    ``dimension`` is a schema-``Dimension``-shaped dict (or Pydantic model);
    the px endpoints of the measured span come either from ``endpoints_px``
    (arrowhead positions on the source raster) or from a single associated
    **line** entity in ``entities_by_id`` whose geometry is stored in px
    (source-frame measurement lines).  Raises ``ValueError`` when the span
    cannot be resolved — never guesses.
    """
    if hasattr(dimension, "model_dump"):
        dimension = dimension.model_dump()
    value = dimension.get("parsedValue")
    if value is None:
        raise ValueError("dimension has no parsedValue — confirm/verify it before calibration")
    if endpoints_px is None:
        assoc = list(dimension.get("associatedEntityIds") or [])
        if entities_by_id is None or len(assoc) != 1:
            raise ValueError("cannot resolve dimension endpoints: pass endpoints_px "
                             "or exactly one associated px-frame line entity")
        ent = entities_by_id[assoc[0]]
        ent = ent.model_dump() if hasattr(ent, "model_dump") else dict(ent)
        geom = ent["geometry"]
        if hasattr(geom, "model_dump"):
            geom = geom.model_dump()
        if geom.get("type") != "line":
            raise ValueError(f"associated entity {assoc[0]!r} is not a line")
        endpoints_px = [[float(geom["x1"]), float(geom["y1"])],
                        [float(geom["x2"]), float(geom["y2"])]]
    if len(endpoints_px) != 2:
        raise ValueError("endpoints_px must contain exactly two points")
    return {"id": str(dimension.get("id", "dim-ref")),
            "endpointsApx": [list(map(float, p)) for p in endpoints_px],
            "declaredValueMm": float(value)}


def scale_from_dpi(dpi: float | None = None) -> CalibrationResult:
    """FORBIDDEN (SPEC §7): physical size must never be inferred from DPI alone
    (scanned/photographed page scale is not uniform).  Always raises."""
    raise ScaleFromDpiForbidden(
        "scale-from-DPI-only is forbidden by SPEC §7: scan/photo scale is not "
        "uniform; calibrate from verified reference measurements instead")


def as_schema_calibration(result: CalibrationResult):
    """Validate the result payload against the schema ``Calibration`` model.

    Deferred import on purpose: this is the B1 composition seam — the pure
    calibration core above never imports the document schema.
    """
    from traceforge.schema import Calibration, CalibrationReference
    c = result.calibration
    refs = [
        CalibrationReference(
            endpointsApx=r["endpointsApx"],
            endpointsBpx=r.get("endpointsBpx") or r["endpointsApx"],
            declaredValueMm=r["declaredValueMm"],
            residualMm=r.get("residualMm"),
            status=r.get("status", "verified"),
        )
        for r in c.get("references", [])
    ]
    return Calibration(
        scaleUnits=c.get("scaleUnits", "mm"),
        basis=c["basis"],
        scaleMmPerPx=c.get("scaleMmPerPx"),
        scaleX=c.get("scaleX"),
        scaleY=c.get("scaleY"),
        references=refs,
        residualsMm=c.get("residualsMm", []),
    )
