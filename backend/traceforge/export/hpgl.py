"""HP-GL/HP-GL/2 exporter (SPEC §8): minimal plotter command stream.

- Coordinates converted drawing-mm -> plotter units (``unitsPerMm``, default
  40 = classic HP-GL 1/40 mm grid) via absolute plot commands ``PA``.
- Pen up/down honored strictly: ``PU;`` before travel, ``PD;`` before draw.
- Circles/arcs/splines flattened to chorded polylines; chord tolerance is
  configurable (mm) — never denser than the source fidelity.
- Dialect is explicit configuration (``dialect: 'hp-gl' | 'hp-gl/2'``); a
  dialect comment header line is emitted (``;`` comment forms) and the
  HP-GL/2 flavour additionally emits ``IN;SP1;``-style initialisation per
  device convention.
- Pure: native document + options -> (hpgl str, report). Text entities are
  skipped with a warning (no font plotting in the minimal dialect).
"""

from __future__ import annotations

from typing import Any

from traceforge.export import (
    ExportResult,
    DEFAULT_CHORD_TOLERANCE_MM,
    document_sha256,
    filter_exportable,
    polylines_for_entity,
    polyline_for_ellipse,
    polyline_for_spline,
    polyline_length,
)
from traceforge.schema import (
    CircleGeometry,
    TextGeometry,
)


def _fmt(v: float) -> str:
    return str(int(round(v)))


def render_hpgl(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    options = options or {}
    doc = envelope.document
    units_per_mm = float(options.get("unitsPerMm", 40.0))
    chord_tol = float(options.get("chordToleranceMm", DEFAULT_CHORD_TOLERANCE_MM))
    dialect = str(options.get("dialect", "hp-gl/2")).lower()
    pen = int(options.get("pen", 1))

    layers_by_id = {ly.id: ly for ly in doc.layers}
    entities = filter_exportable(list(doc.entities), layers_by_id)
    warnings: list[str] = []

    paths: list[list[list[float]]] = []
    for e in entities:
        if isinstance(e.geometry, TextGeometry):
            warnings.append(f"text entity {e.id} skipped: HP-GL minimal dialect has no font plotting")
            continue
        paths.extend(polylines_for_entity(e, tol=chord_tol))

    def to_unit(x: float, y: float) -> str:
        return f"{_fmt(x * units_per_mm)},{_fmt(y * units_per_mm)}"

    lines: list[str] = []
    lines.append("; TraceForge HP-GL export")
    lines.append(f"; dialect={dialect} unitsPerMm={_fmt(units_per_mm)} chordToleranceMm={chord_tol:g}")
    lines.append(f"; document-sha256={document_sha256(envelope)} units={doc.units}")
    if dialect in ("hp-gl/2", "hpgl2", "hp-gl-2"):
        lines.append("IN;")  # HP-GL/2 initialise
    lines.append(f"SP{pen};")  # select pen
    lines.append("PA0,0;")  # absolute plotting from origin
    lines.append("PU;")

    unit_count = 0
    for pl in paths:
        lines.append(f"PU{to_unit(pl[0][0], pl[0][1])};")
        lines.append("PD;")
        for x, y in pl[1:]:
            lines.append(f"PA{to_unit(x, y)};")
        lines.append("PU;")
        unit_count += 1
        if len(lines) > 100_000:
            warnings.append("HP-GL output truncated at 100 000 commands (obscenely complex document)")
            break
    lines.append("SP0;")
    data = "\n".join(lines) + "\n"

    total_mm = sum(polyline_length(pl) for pl in paths)
    report = {
        "schemaVersion": 1,
        "documentSha256": document_sha256(envelope),
        "dialect": dialect,
        "unitsPerMm": units_per_mm,
        "chordToleranceMm": chord_tol,
        "pathCount": unit_count,
        "entityCount": len(entities),
        "drawDistanceMm": total_mm,
        "warnings": warnings,
    }
    return ExportResult(data=data, mime="application/vnd.hp-hpgl", suffix=".plt", report=report)


def export(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    return render_hpgl(envelope, options)
