"""TraceForge exporter package (Wave-2 lane B6).

Common pieces used by every exporter (SVG / vector PDF / DXF / HPGL / G-code
preparation). All exporters are PURE functions: they consume the native
document envelope (schema.py) plus an options dict and return an
:class:`ExportResult` (``data`` bytes/str + ``report`` dict). No app/store
imports — exporters must never touch the live editor state.

Layer-selection contract (SPEC §6/§8): an entity is exported when its layer
exists and ``layer.exportable`` is True and (``layer.visible`` or the option
``includeInvisible`` is set) — construction entities crop out by default.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass, field
from typing import Any

from traceforge.schema import (
    ArcGeometry,
    CircleGeometry,
    EllipseGeometry,
    Entity,
    LineGeometry,
    PolylineGeometry,
    SplineGeometry,
)

DEFAULT_CHORD_TOLERANCE_MM = 0.1


class UnsupportedEntity(ValueError):
    """Raised/exposed when geometry cannot be represented in a target format."""


class UnsafeMacroError(ValueError):
    """Typed error: a machine macro violates the safeMode allowlist (ADR-006)."""


@dataclass
class ExportResult:
    """Uniform exporter output."""

    data: bytes | str
    mime: str
    suffix: str
    report: dict[str, Any] = field(default_factory=dict)


# ------------------------------------------------------------------ helpers --
def document_sha256(envelope: Any) -> str:
    """Stable content hash of the native document (marks export provenance)."""
    if hasattr(envelope, "model_dump_json"):
        canonical = envelope.model_dump_json(exclude_none=True)
    elif isinstance(envelope, dict):
        canonical = json.dumps(envelope, sort_keys=True, default=str)
    else:
        canonical = repr(envelope)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def filter_exportable(entities: list[Entity], layers_by_id: dict[str, Any]) -> list[Entity]:
    """Entities whose layer is exportable (entities with a missing layer crop)."""
    kept = []
    for e in entities:
        layer = layers_by_id.get(e.layerId)
        if layer is None:
            continue
        if not getattr(layer, "exportable", True):
            continue
        if e.construction and getattr(layer, "kind", "") == "construction":
            continue
        kept.append(e)
    return kept


def fallback_page_dims_m(envelope: Any) -> tuple[float, float]:
    """A4 landscape default when the document carries no pageDims."""
    return 297.0, 210.0


def page_size_mm(envelope: Any) -> tuple[float, float]:
    dims = envelope.document.project.pageDims if hasattr(envelope, "document") else envelope.get("project", {}).get("pageDims", [])
    if dims:
        via = dims[0]
        return float(via["w"] if isinstance(via, dict) else via.w), float(via["h"] if isinstance(via, dict) else via.h)
    return fallback_page_dims_m(envelope)


# ------------------------------------------------- geometry -> polyline paths ---
def _chord_count(r: float, sweep_rad: float, tol: float) -> int:
    r = max(r, 1e-9)
    tol = max(tol, 1e-9)
    sagitta = r - math.sqrt(max(r * r - 0.25 * tol * tol, 0.0))
    seg_len = 2.0 * math.sqrt(max(2.0 * r * sagitta - sagitta * sagitta, 0.0))
    n = int(math.ceil(abs(sweep_rad) * r / max(seg_len, 1e-9)))
    return max(3, min(n, 4096))


def polyline_for_arc(
    cx: float, cy: float, r: float,
    start_deg: float, end_deg: float, direction: str,
    tol: float = DEFAULT_CHORD_TOLERANCE_MM,
) -> list[list[float]]:
    """Chorded points along an arc honoring the document cw/ccw convention."""
    import itertools

    start_rad = math.radians(start_deg)
    end_rad = math.radians(end_deg)
    sign = 1.0 if direction == "ccw" else -1.0
    sweep = (end_rad - start_rad) * sign
    if sweep <= 1e-12:
        sweep += 2.0 * math.pi * sign
        sweep = abs(sweep)
    n = _chord_count(r, sweep, tol)
    pts = []
    for i in range(n + 1):
        a = start_rad + sign * sweep * i / n
        pts.append([cx + r * math.cos(a), cy + r * math.sin(a)])
    return pts


def polyline_for_ellipse(g: EllipseGeometry, tol: float = DEFAULT_CHORD_TOLERANCE_MM) -> list[list[float]]:
    rot = math.radians(g.rotationDeg)
    cos_r, sin_r = math.cos(rot), math.sin(rot)
    n = _chord_count(max(g.rx, g.ry), 2.0 * math.pi, tol * 2)
    pts = []
    for i in range(n):
        t = 2.0 * math.pi * i / n
        ex, ey = g.rx * math.cos(t), g.ry * math.sin(t)
        pts.append([g.cx + ex * cos_r - ey * sin_r, g.cy + ex * sin_r + ey * cos_r])
    pts.append([pts[0][0], pts[0][1]])
    return pts


def polyline_for_spline(g: SplineGeometry, per_segment: int = 12) -> list[list[float]]:
    """Catmull-Rom / Hermite sampling through fit points (degree ≤ 3)."""
    pts = [[float(p[0]), float(p[1])] for p in g.points]
    if len(pts) < 3:
        return pts
    def get_pt(i: int) -> list[float]:
        if g.closed:
            i %= len(pts)
        else:
            i = max(0, min(len(pts) - 1, i))
        return pts[i]
    def _tangent(i: int) -> list[float]:
        a, b = get_pt(i - 1), get_pt(i + 1)
        return [(b[0] - a[0]) / 2.0, (b[1] - a[1]) / 2.0]
    out = []
    seg_count = len(pts) if g.closed else len(pts) - 1
    step = 1.0 / per_segment
    for i in range(seg_count):
        p0, p1 = get_pt(i), get_pt(i + 1)
        m0, m1 = _tangent(i), _tangent(i + 1)
        steps = per_segment + 1 if i == seg_count - 1 else per_segment
        for s in range(steps):
            t = s * step
            t2, t3 = t * t, t * t * t
            x = (2*t3 - 3*t2 + 1) * p0[0] + (t3 - 2*t2 + t) * m0[0] + (-2*t3 + 3*t2) * p1[0] + (t3 - t2) * m1[0]
            y = (2*t3 - 3*t2 + 1) * p0[1] + (t3 - 2*t2 + t) * m0[1] + (-2*t3 + 3*t2) * p1[1] + (t3 - t2) * m1[1]
            out.append([x, y])
    if g.closed:
        out.append([out[0][0], out[0][1]])
    return out


def polylines_for_entity(e: Entity, tol: float = DEFAULT_CHORD_TOLERANCE_MM) -> list[list[list[float]]]:
    """Entity -> list of open polylines (mm, drawing coords, y-up)."""
    g = e.geometry
    if isinstance(g, LineGeometry):
        return [[[g.x1, g.y1], [g.x2, g.y2]]]
    if isinstance(g, PolylineGeometry):
        return [[list(p) for p in g.points]]
    if isinstance(g, CircleGeometry):
        return [polyline_for_arc(g.cx, g.cy, g.r, 0.0, 360.0, "ccw", tol)]
    if isinstance(g, ArcGeometry):
        return [polyline_for_arc(g.cx, g.cy, g.r, g.startAngleDeg, g.endAngleDeg, g.direction, tol)]
    if isinstance(g, EllipseGeometry):
        return [polyline_for_ellipse(g, tol)]
    if isinstance(g, SplineGeometry):
        pl = polyline_for_spline(g)
        return [pl] if pl else []
    return []  # point/text handled natively by consumers


def polyline_length(points: list[list[float]]) -> float:
    total = 0.0
    for a, b in zip(points, points[1:]):
        total += math.hypot(b[0] - a[0], b[1] - a[1])
    return total


def geometry_bbox(paths: list[list[list[float]]]) -> tuple[float, float, float, float] | None:
    xs = [p[0] for pl in paths for p in pl]
    ys = [p[1] for pl in paths for p in pl]
    if not xs:
        return None
    return min(xs), min(ys), max(xs), max(ys)


def dash_to_svg(dash: str) -> str | None:
    """Schema stroke.dash -> SVG stroke-dasharray (mm user units)."""
    return {"solid": None, "dash": "4 2", "dashdot": "8 2 2 2", "dot": "1 2"}.get(dash)


DASH_TO_PDF: dict[str, list[float] | None] = {
    "solid": None, "dash": [4, 2], "dashdot": [8, 2, 2, 2], "dot": [1, 2],
}


def dash_to_pdf(dash: str) -> list[float] | None:
    return DASH_TO_PDF.get(dash)


def scope_report(entities: list, layers: list) -> dict[str, int]:
    return {"entityCount": len(entities), "layerCount": len(layers)}
