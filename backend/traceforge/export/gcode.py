"""G-code preparation + validation (Wave-2 scope: prepare + validate only).

The full toolpath generation engine arrives in Wave 3 with the 3d-writer
port; this module provides the preparation/validation layer that engine sits
on (ADR-006):

- :func:`prepare_paths(envelope, profile)` -> merged paths (entities joined
  at shared endpoints), drawDistanceMm, travelDistanceMm,
  outOfBoundsSegments, warnings.
- Nearest-neighbour ordering with open-path reversal when cheaper.
- :func:`emit_gcode` GRBL framing (``G21 G90`` ... ``M2``) + pen-up/down
  macro emission honoring the safeMode allowlist regex (ported in SPIRIT
  from 3d-writer ``src/core/plotter.ts`` SAFE_MACRO_LINE_PATTERN: strict,
  regex-checked macro lines). Violations raise :class:`UnsafeMacroError`
  (typed error) instead of silently submitting an unreviewed macro.
"""

from __future__ import annotations

import math
from typing import Any

from traceforge.coords import drawing_mm_to_machine
from traceforge.export import (
    ExportResult,
    UnsafeMacroError,
    polylines_for_entity,
    polyline_length,
)
from traceforge.schema import TextGeometry

# Ported from 3d-writer plotter.ts (strict safe-mode macro allowlist SPIRIT):
# comment lines and benign setup commands only. Spindle/pen-axis commands
# M3/M5 (GRBL pen vocabulary) are sanctioned; anything else (raw motion
# codes, unknown M-codes) is banned while safeMode is on.
SAFE_MACRO_LINE_PATTERN = r"^(?:;.*|M3\b.*|M5\b.*|M280\b.*|M300\b.*|G4\b.*)$"
import re
_SAFE_RE = re.compile(SAFE_MACRO_LINE_PATTERN, re.IGNORECASE)


_EPS = 1e-6


def _pt(p): return (round(p[0], 6), round(p[1], 6))


def merge_paths(paths: list[list[list[float]]], tol: float = 1e-6) -> list[list[list[float]]]:
    """Merge polylines that share endpoints into continuous chains (SPEC S10)."""
    items = [list(map(list, pl)) for pl in paths]
    out = []
    unused = list(range(len(items)))
    while unused:
        i = unused.pop(0)
        chain = [list(p) for p in items[i]]
        grew = True
        while grew:
            grew = False
            for idx in list(unused):
                cand = items[idx]
                c0, c1 = _pt(cand[0]), _pt(cand[-1])
                h0, h1 = _pt(chain[0]), _pt(chain[-1])
                if math.dist(h1, c0) < tol:
                    chain.extend(cand[1:]); took = True
                elif math.dist(h1, c1) < tol:
                    chain.extend(list(reversed(cand))[1:]); took = True
                elif math.dist(h0, c1) < tol:
                    chain = list(reversed(cand))[:-1] + chain; took = True
                elif math.dist(h0, c0) < tol:
                    chain = list(reversed(cand))[1:] + chain; took = True
                else:
                    continue
                unused.remove(idx)
                grew = True
        out.append(chain)
    return out


def order_paths(paths: list[list[list[float]]], start: list[float]) -> tuple[list[list[list[float]]], float]:
    """Nearest-neighbour ordering from ``start``; reverse open paths when cheaper.

    Returns (ordered paths, total pen-up travel distance between paths).
    """
    remaining = [list(pl) for pl in paths]
    pen = [float(start[0]), float(start[1])]
    ordered = []
    travel = 0.0
    while remaining:
        best_i, best_cost, best_flip = None, float("inf"), False
        for i, pl in enumerate(remaining):
            d0 = math.dist(pen, pl[0])
            d1 = math.dist(pen, pl[-1])
            cost = min(d0, d1)
            if cost < best_cost:
                best_i, best_cost, best_flip = i, cost, d1 < d0
        if best_i is None:  # pragma: no cover - remaining non-empty invariants
            break
        pl = remaining.pop(best_i)
        if best_flip:
            pl = list(reversed(pl))
        travel += best_cost
        ordered.append(pl)
        pen = [pl[-1][0], pl[-1][1]]
    return ordered, travel


def _to_machine_frame(pt, profile) -> tuple[float, float]:
    """Drawing mm (origin bottom-left, +Y up) -> machine coords (ADR-006).

    Single source of truth: ``coords.drawing_mm_to_machine`` (T5-F4 fix —
    the emission path previously wrote un-transformed drawing coordinates,
    so top-left origin profiles plotted mirrored).
    """
    return drawing_mm_to_machine(pt[0], pt[1], profile, profile.machine.bedHeight)


def _bounds_oob(x: float, y: float, m) -> bool:
    return not (m.margin <= x <= m.bedWidth - m.margin and m.margin <= y <= m.bedHeight - m.margin)


def prepare_paths(envelope: Any, profile: Any, options: dict[str, Any] | None = None) -> dict[str, Any]:
    """Entity geometry -> validated, ordered paths report (all mm)."""
    options = options or {}
    doc = envelope.document
    m = profile.machine
    tol = float(options.get("chordToleranceMm", 0.1))
    exportable = {ly.id for ly in doc.layers if getattr(ly, "exportable", True)}
    include_invisible = bool(options.get("includeInvisible", True))
    visible = {ly.id for ly in doc.layers if getattr(ly, "visible", True) or include_invisible}

    raw: list[list[list[float]]] = []
    warnings: list[str] = []
    for e in doc.entities:
        if e.layerId and e.layerId not in exportable | visible:
            continue
        if isinstance(e.geometry, TextGeometry):
            warnings.append(f"text entity {e.id} skipped: no toolpath")
            continue
        if e.geometry.type == "point":
            raw.append([[e.geometry.x, e.geometry.y], [e.geometry.x, e.geometry.y]])
            warnings.append(f"point entity {e.id}: zero-length pen tap")
            continue
        raw.extend(polylines_for_entity(e, tol=tol))

    merged = merge_paths(raw)
    ordered, travel = order_paths(merged, options.get("startAt", [0.0, 0.0]))

    draw_total = 0.0
    out_of_bounds = []
    seen = set()
    for pl in ordered:
        draw_total += polyline_length(pl)
        for p in pl:
            mx, my = _to_machine_frame(p, profile)
            if _bounds_oob(mx, my, m):
                key = (round(mx, 3), round(my, 3))
                if key not in seen:
                    seen.add(key)
                    out_of_bounds.append({"at": [round(mx, 3), round(my, 3)]})
    if out_of_bounds:
        warnings.append(f"{len(out_of_bounds)} point(s) outside bed bounds minus margin {m.margin} mm")

    return {
        "paths": [
            {
                "points": [[round(p[0], 4), round(p[1], 4)] for p in pl],
                "closed": math.dist(pl[0], pl[-1]) < _EPS,
                "lengthMm": round(polyline_length(pl), 4),
            }
            for pl in ordered
        ],
        "drawDistanceMm": round(draw_total, 4),
        "travelDistanceMm": round(travel, 4),
        "outOfBoundsSegments": out_of_bounds,
        "warnings": warnings,
    }


def emit_gcode(envelope: Any, profile: Any, options: dict[str, Any] | None = None) -> ExportResult:
    """Frame prepared paths as GRBL G-code honoring machineProfile macros."""
    options = options or {}
    m = profile.machine
    safe_mode = bool(options.get("safeMode", m.safeMode))
    if safe_mode:
        for label, macro in (("pen-up", m.penUpCommand), ("pen-down", m.penDownCommand)):
            for line in str(macro).splitlines():
                stripped = line.strip()
                if stripped and not _SAFE_RE.match(stripped):
                    raise UnsafeMacroError(
                        f"machine profile '{profile.id}' {label} macro line violates the safety-mode allowlist: {stripped!r}"
                    )
    prep = prepare_paths(envelope, profile, options)
    gcode = [
        "G21 G90",
        f"; TraceForge export | machine={profile.id}",
        f"; drawDistanceMm={prep['drawDistanceMm']} travelDistanceMm={prep['travelDistanceMm']}",
    ]
    if m.autoHome:
        gcode.append("G28")
    pen_up = [l.strip() for l in str(m.penUpCommand).splitlines() if l.strip()]
    pen_down = [l.strip() for l in str(m.penDownCommand).splitlines() if l.strip()]
    for path in prep["paths"]:
        pts = path["points"]
        if len(pts) < 2:
            continue
        # T5-F4 fix: emit in MACHINE coordinates (per the profile origin),
        # not raw drawing mm — paths stay in drawing space in the report.
        machine_pts = [_to_machine_frame(p, profile) for p in pts]
        gcode.extend(pen_up)
        gcode.append(f"G0 Z{m.safeZ:.3f} F{m.travelRate:.3f}")
        gcode.append(f"G0 X{machine_pts[0][0]:.3f} Y{machine_pts[0][1]:.3f} F{m.travelRate:.3f}")
        gcode.extend(pen_down)
        gcode.append(f"G1 Z{m.drawZ:.3f} F{m.drawRate:.3f}")
        for p in machine_pts[1:]:
            gcode.append(f"G1 X{p[0]:.3f} Y{p[1]:.3f} F{m.drawRate:.3f}")
    gcode.extend(pen_up)
    gcode.append(f"G0 Z{m.safeZ:.3f} F{m.travelRate:.3f}")
    gcode.append("M2")
    data = "\n".join(gcode) + "\n"
    report = dict(prep)
    report.update({
        "schemaVersion": 1,
        "gcodeLineCount": len(gcode),
        "safeMode": safe_mode,
        "machineOrigin": m.origin,
    })
    return ExportResult(data=data, mime="text/plain", suffix=".gcode", report=report)


def export_gcode(envelope: Any, profile: Any, options: dict[str, Any] | None = None) -> ExportResult:
    return emit_gcode(envelope, profile, options)

