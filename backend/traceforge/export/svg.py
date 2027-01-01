"""SVG exporter (SPEC §8): geometry-only or full-drawing mode.

- viewBox/width/height come from the document pageDims (mm user units).
- Analytic primitives: line -> <line>, circle -> <circle>, arc -> path with
  arc commands (``A``), ellipse -> <ellipse>, spline -> path (Catmull-Rom
  Bézier polyline), polyline -> <polyline>. Never dense raster-style traces.
- Layer groups ``<g id="layer-name">``; per-layer stroke width/color config.
- ``annotations`` mode adds dimension labels + text entities.
- Metadata comment carries schemaVersion + native document sha256 so the SVG
  stays clearly an EXPORT of a native doc (SPEC 8), never an edit source.

Outline convention: the SVG y-axis grows downward while drawing mm coordinates
grow upward, so y is flipped per element: ``y' = pageH - y``; arc sweep flags
and ellipse rotation angles are adjusted accordingly.
"""

from __future__ import annotations

import html
import math
import re
from typing import Any

from traceforge.export import (
    ExportResult,
    document_sha256,
    filter_exportable,
    page_size_mm,
    polylines_for_entity,
    polyline_length,
    dash_to_svg,
    polyline_for_spline,
)
from traceforge.schema import (
    ArcGeometry,
    CircleGeometry,
    EllipseGeometry,
    LineGeometry,
    PolylineGeometry,
    SplineGeometry,
    TextGeometry,
)


def _fmt(v: float) -> str:
    s = f"{v:.4f}".rstrip("0").rstrip(".")
    return s if s else "0"


# T2-F9 fix: layerStyles.color is a client-controlled export option that is
# interpolated into a stroke="..." attribute — allow CSS #hex + rgb()/rgba()
# only and escape the rest, so it can never inject attributes/markup.
_SAFE_COLOR_RE = re.compile(
    r"^#[0-9a-fA-F]{3,8}$"
    r"|^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\)$"
)


def safe_color(value: Any, default: str = "#000000") -> str:
    """Validate a CSS color for attribute interpolation (#hex / rgb() only)."""
    s = str(value).strip()
    if _SAFE_COLOR_RE.match(s):
        return html.escape(s, quote=True)
    return default


def _y_flip(page_h: float, y: float) -> float:
    return page_h - y


def _arc_path(g: ArcGeometry, page_h: float) -> str:
    """Arc as SVG 'A' path, direction/sweep flags re-derived after the y flip."""
    a0 = math.radians(g.startAngleDeg)
    a1 = math.radians(g.endAngleDeg)
    sweep_dir = 1.0 if g.direction == "ccw" else -1.0
    sweep_rad = (a1 - a0) * sweep_dir
    if sweep_rad <= 1e-12:
        sweep_rad += 2 * math.pi
    large = 1 if sweep_rad > math.pi else 0
    sx, sy = g.cx + g.r * math.cos(a0), g.cy + g.r * math.sin(a0)
    ex, ey = g.cx + g.r * math.cos(a1), g.cy + g.r * math.sin(a1)
    fx0, fy0 = _y_flip(page_h, sx), _y_flip(page_h, sy)
    fx1, fy1 = _y_flip(page_h, ex), _y_flip(page_h, ey)
    # After the y flip the visual sweep direction reverses: ccw -> sweep=0.
    sweep_flag = 0 if g.direction == "ccw" else 1
    return (
        f"M {_fmt(fx0)} {_fmt(fy0)} "
        f"A {_fmt(g.r)} {_fmt(g.r)} 0 {large} {sweep_flag} {_fmt(fx1)} {_fmt(fy1)}"
    )


def _spline_path(g: SplineGeometry, page_h: float) -> str:
    pts = polyline_for_spline(g)
    return "M " + " L ".join(f"{_fmt(x)} {_fmt(_y_flip(page_h, y))}" for x, y in pts)


def _entity_svg(e, page_h: float) -> str | None:
    g = e.geometry
    dash = {"solid": "", "dash": ' stroke-dasharray="4 2"',
            "dashdot": ' stroke-dasharray="8 2 2 2"', "dot": ' stroke-dasharray="1 2"'}[e.stroke.dash]
    if isinstance(g, LineGeometry):
        return (
            f'<line x1="{_fmt(g.x1)}" y1="{_fmt(_y_flip(page_h, g.y1))}" '
            f'x2="{_fmt(g.x2)}" y2="{_fmt(_y_flip(page_h, g.y2))}"{dash}/>'
        )
    if isinstance(g, PolylineGeometry):
        pts = " ".join(f"{_fmt(p[0])},{_fmt(_y_flip(page_h, p[1]))}" for p in g.points)
        return f'<polyline points="{pts}"{dash}/>'
    if isinstance(g, CircleGeometry):
        return (
            f'<circle cx="{_fmt(g.cx)}" cy="{_fmt(_y_flip(page_h, g.cy))}" r="{_fmt(g.r)}"{dash}/>'
        )
    if isinstance(g, ArcGeometry):
        d = _arc_path(g, page_h)
        return f'<path d="{d}" fill="none"{dash}/>'
    if isinstance(g, EllipseGeometry):
        cy_f = _y_flip(page_h, g.cy)
        rot = -g.rotationDeg if g.rotationDeg else 0.0
        rot_attr = f' transform="rotate({_fmt(rot)} {_fmt(g.cx)} {_fmt(cy_f)})"' if rot else ""
        return f'<ellipse cx="{_fmt(g.cx)}" cy="{_fmt(cy_f)}" rx="{_fmt(g.rx)}" ry="{_fmt(g.ry)}"{rot_attr}{dash}/>'
    if isinstance(g, SplineGeometry):
        return f'<path d="{_spline_path(g, page_h)}" fill="none"{dash}/>'
    if isinstance(g, TextGeometry):
        return (
            f'<text x="{_fmt(g.x)}" y="{_fmt(_y_flip(page_h, g.y))}" '
            f'font-size="{_fmt(g.heightMm)}" font-family="sans-serif">{html.escape(g.text)}</text>'
        )
    return None


def render_svg(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    """Render SVG for the native document.

    Options:
      mode: "geometry" (default; visible/exportable geometry only) or
            "full" (also draws annotations: dimension labels + text entities).
      annotations: bool — force include annotation layer content (default False).
      layerStyles: {layerId: {width: mm, color: css}} overrides.
      pageDims: [w, h] override (mm).
    """
    options = options or {}
    doc = envelope.document
    pw, ph = options.get("pageDims") or page_size_mm(envelope)
    mode = options.get("mode", "geometry")
    with_annotations = mode == "full" and bool(options.get("annotations", True))
    layer_styles = options.get("layerStyles", {}) or {}

    layers_by_id = {ly.id: ly for ly in doc.layers}
    entities = filter_exportable(list(doc.entities), layers_by_id)
    by_layer: dict[str, list] = {}
    for e in entities:
        by_layer.setdefault(e.layerId or "", []).append(e)

    warnings: list[str] = []
    parts = []
    group_order = [ly.id for ly in doc.layers if ly.exportable]
    group_order += [lid for lid in by_layer if lid not in group_order and lid]
    for lid in group_order:
        layer = layers_by_id.get(lid)
        name = getattr(layer, "name", lid or "unassigned")
        style = layer_styles.get(lid, {})
        width = float(style.get("width", 0.7))
        color = safe_color(style.get("color", "#000000"))
        rid = html.escape(lid)
        parts.append(
            f'<g id="layer-{html.escape(name)}" data-traceforge-layer="{rid}" '
            f'stroke="{color}" stroke-width="{_fmt(width)}" fill="none">'
        )
        for e in by_layer.get(lid, []):
            if isinstance(e.geometry, TextGeometry):
                if not with_annotations:
                    continue
            svg_el = _entity_svg(e, ph)
            if svg_el:
                parts.append(svg_el)
                e_attrs = ""
            else:
                warnings.append(f"entity {e.id} skipped: unsupported for SVG")
        parts.append("</g>")

    if with_annotations:
        parts.append('<g id="annotations" stroke="#808080" stroke-width="0.25" fill="none">')
        for dim in doc.dimensions:
            label = dim.rawOcrText or ("" if dim.parsedValue is None else f"{dim.parsedValue} {dim.unit}")
            x, y = dim.position.x, _y_flip(ph, dim.position.y)
            parts.append(
                f'<text x="{_fmt(x)}" y="{_fmt(y)}" font-size="2.5" stroke="none" '
                f'fill="#000000">{html.escape(label)}</text>'
            )
        parts.append("</g>")

    sha = document_sha256(envelope)
    body = "\n".join(parts)
    meta = (
        "<!--\n"
        "  TraceForge SVG export (an export artifact, not a source document)\n"
        f"  schemaVersion={doc.schemaVersion if hasattr(doc, 'schemaVersion') else 1} "
        f"document-sha256={sha} units={doc.units} mode={mode}\n"
        "-->\n"
    )
    svg = (
        f'<?xml version="1.0" encoding="UTF-8"?>\n{meta}'
        f'<svg xmlns="http://www.w3.org/2000/svg" version="1.1" '
        f'width="{_fmt(pw)}mm" height="{_fmt(ph)}mm" viewBox="0 0 {_fmt(pw)} {_fmt(ph)}">\n'
        f"{body}\n</svg>\n"
    )
    total_len = sum(polyline_length(pl) for e in entities for pl in polylines_for_entity(e))
    report = {
        "schemaVersion": 1,
        "documentSha256": sha,
        "mode": mode,
        "entityCount": len([e for e in entities]),
        "layerCount": len(group_order),
        "drawDistanceMm": total_len,
        "warnings": warnings,
    }
    return ExportResult(data=svg, mime="image/svg+xml", suffix=".svg", report=report)


def export(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    return render_svg(envelope, options)
