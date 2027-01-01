"""DXF exporter via ezdxf (SPEC §8).

- R2013; units preserved from the document (mm default, mapping via
  INSUNITS). Layers created per schema ``layers[]``.
- Entities: LINE, CIRCLE, ARC, LWPOLYLINE, SPLINE, TEXT/MTEXT.
- Arc direction contract: our document arcs are (startAngleDeg ->
  endAngleDeg, direction cw|ccw) with angles measured CCW from +X. ezdxf's
  ``add_arc`` sweeps from start_angle to end_angle CCW in degrees. Therefore
  a *ccw* arc maps directly; a *cw* arc is reversed to (endAngleDeg ->
  startAngleDeg) so the visual arc is identical — explicitly tested.
- Dimension annotations become TEXT/MTEXT (visible annotation geometry);
  DXF intentionally does NOT carry parametric constraints (SPEC 8) — this is
  documented here and in the export report.
- Pure: native document + options -> (dxf bytes, report).
"""

from __future__ import annotations

import io
import math
from typing import Any

from traceforge.export import (
    ExportResult,
    document_sha256,
    filter_exportable,
    geometry_bbox,
    polyline_for_ellipse,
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

UNITS_TO_INSUNITS = {
    "mm": 4, "cm": 5, "m": 6, "in": 1, "ft": 2,
}


def _ez(arc) -> tuple[float, float]:
    """Map our arc (start,end,direction) onto ezdxf CCW start/end degrees."""
    start = float(arc.startAngleDeg) % 360.0
    end = float(arc.endAngleDeg) % 360.0
    if arc.direction == "cw":
        # Our cw arc from start->end covers the complementary circle; the
        # same point set traversed CCW starts at `end` and ends at `start`.
        return end, start
    return start, end


def render_dxf(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    options = options or {}
    doc = envelope.document
    import ezdxf

    dxf = ezdxf.new(dxfversion="R2013", setup=False)
    dxf.header["$INSUNITS"] = UNITS_TO_INSUNITS.get(doc.units, 4)
    msp = dxf.modelspace()

    warnings: list[str] = []
    layers_map = {}
    for ly in doc.layers:
        layers_map[ly.id] = ly.name
        dxf.layers.add(ly.name)
        dxf.layers.get(ly.name).dxf.color = 7

    entities = filter_exportable(list(doc.entities), layers_map)
    counts: dict[str, int] = {}
    text_items: list[tuple[float, float, str, float]] = []

    def bump(kind: str) -> None:
        counts[kind] = counts.get(kind, 0) + 1

    for e in entities:
        g = e.geometry
        layer_name = layers_map.get(e.layerId, "0")
        if isinstance(g, LineGeometry):
            msp.add_line((g.x1, g.y1), (g.x2, g.y2), dxfattribs={"layer": layer_name})
            bump("LINE")
        elif isinstance(g, PolylineGeometry):
            pts = [(p[0], p[1]) for p in g.points]
            msp.add_lwpolyline(pts, dxfattribs={"layer": layer_name})
            bump("LWPOLYLINE")
        elif isinstance(g, CircleGeometry):
            msp.add_circle((g.cx, g.cy), g.r, dxfattribs={"layer": layer_name})
            bump("CIRCLE")
        elif isinstance(g, ArcGeometry):
            start_deg, end_deg = _ez(g)
            if abs(math.radians(end_deg - start_deg)) < 1e-9:
                quantized_start = 0.0001  # avoid degenerate arc (ezdxf needs open span)
                end_deg = start_deg + 360.0 - quantized_start
            msp.add_arc(
                (g.cx, g.cy), g.r, start_deg, end_deg,
                dxfattribs={"layer": layer_name},
            )
            bump("ARC")
        elif isinstance(g, EllipseGeometry):
            rot = math.radians(g.rotationDeg)
            major_axis = (g.rx * math.cos(rot), g.rx * math.sin(rot), 0.0)
            ratio = g.ry / g.rx
            msp.add_ellipse(
                (g.cx, g.cy), major_axis=major_axis, ratio=ratio,
                dxfattribs={"layer": layer_name},
            )
            bump("ELLIPSE")
        elif isinstance(g, SplineGeometry):
            fit_points = [(p[0], p[1]) for p in g.points]
            if g.closed:
                fit_points = fit_points + [fit_points[0]]
            try:
                msp.add_spline(fit_points, degree=min(int(g.degree), 3), dxfattribs={"layer": layer_name})
                bump("SPLINE")
            except (ValueError, ezdxf.DXFError):
                pts = polyline_for_spline(g)
                msp.add_lwpolyline([(p[0], p[1]) for p in pts], dxfattribs={"layer": layer_name})
                warnings.append(f"spline {e.id}: degree {g.degree} unsupported, exported as LWPOLYLINE")
                bump("SPLINE_AS_LWPOLYLINE")
        elif isinstance(g, TextGeometry):
            msp.add_text(
                g.text,
                dxfattribs={"layer": layer_name, "height": g.heightMm, "rotation": g.rotationDeg},
            ).set_placement((g.x, g.y))
            bump("TEXT")
        elif e.type == "point":
            warnings.append(f"point entity {e.id} skipped: no DXF mapping in this wave")
        else:
            warnings.append(f"entity {e.id} skipped: unsupported DXF geometry")

    # --- annotations: dimension text as TEXT ---------------------------------
    for dim in doc.dimensions:
        label = dim.rawOcrText or ("" if dim.parsedValue is None else f"{dim.parsedValue} {dim.unit}")
        msp.add_text(
            label,
            dxfattribs={"layer": "0" if not doc.layers else doc.layers[0].name, "height": 2.5},
        ).set_placement((dim.position.x, dim.position.y))
        text_items.append((dim.position.x, dim.position.y, label, 2.5))
    counts["DIM_TEXT"] = len(text_items)

    stream = io.StringIO()
    dxf.write(stream)
    data = stream.getvalue().encode("utf-8")

    report = {
        "schemaVersion": 1,
        "documentSha256": document_sha256(envelope),
        "dxfVersion": "R2013",
        "units": doc.units,
        "entityCounts": counts,
        "totalEntities": sum(counts.values()),
        "layerCount": len(doc.layers),
        "constraintsPreserved": False,
        "warnings": warnings,
    }
    return ExportResult(data=data, mime="application/dxf", suffix=".dxf", report=report)


def export(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    return render_dxf(envelope, options)
