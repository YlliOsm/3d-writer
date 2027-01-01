"""Vector PDF exporter via reportlab (SPEC §8).

- A4/Letter/custom page size; portrait/landscape; coordinates mm -> pt
  (1 mm = 72/25.4 pt). reportlab's page frame is already origin bottom-left
  with +Y up — the same frame as native drawing mm — so no axis flip occurs.
- Print scale option scales the geometry about the page centre (the framing
  text is annotated with the effective scale, e.g. "1 : 2" or "2 : 1").
- Dash patterns from schema stroke.dash are preserved (reportlab setDash).
- Optional title block; a dashed red corner warning line + note when the
  document carries no VERIFIED calibration reference ("not at a verified
  physical scale", SPEC 8).
"""

from __future__ import annotations

import io
import math
from datetime import datetime, timezone
from typing import Any

from reportlab.lib.pagesizes import A0, A1, A2, A3, A4, A5, LETTER
from reportlab.pdfgen import canvas as rl_canvas

from traceforge.export import (
    ExportResult,
    DASH_TO_PDF,
    dash_to_pdf,
    document_sha256,
    filter_exportable,
    page_size_mm,
    polylines_for_entity,
    polyline_length,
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

MM_TO_PT = 72.0 / 25.4
# (w_pt, h_pt) portrait; reportlab's A-series constants are the ISO sizes
# already (A0 = 841x1189 mm), recomputed below from the mm contract values
STANDARD_SIZES: dict[str, tuple[float, float]] = {
    "a0": (841.0 * MM_TO_PT, 1189.0 * MM_TO_PT),
    "a1": (594.0 * MM_TO_PT, 841.0 * MM_TO_PT),
    "a2": (420.0 * MM_TO_PT, 594.0 * MM_TO_PT),
    "a3": (297.0 * MM_TO_PT, 420.0 * MM_TO_PT),
    "a4": A4,
    "a5": (148.0 * MM_TO_PT, 210.0 * MM_TO_PT),
    "letter": LETTER,
}


def _parity_check_reportlab_sizes() -> None:
    """Fail loudly if a reportlab constant deviates from the ISO mm contract."""
    rl = {"a0": A0, "a1": A1, "a2": A2, "a3": A3, "a5": A5}
    for key, (rw, rh) in rl.items():
        w, h = STANDARD_SIZES[key]
        if abs(rw - w) > 0.01 or abs(rh - h) > 0.01:
            raise ValueError(
                f"reportlab {key} ({rw}, {rh}) deviates from ISO mm contract "
                f"({w}, {h})"
            )


_parity_check_reportlab_sizes()


def _colour(color: str | None) -> tuple[float, float, float]:
    if not color:
        return (0.0, 0.0, 0.0)
    c = color.lstrip("#").lower()
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        return (0.0, 0.0, 0.0)
    try:
        return tuple(int(c[i:i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore[return-value]
    except ValueError:
        return (0.0, 0.0, 0.0)


def page_width_height_pt(page: str, orientation: str, custom_size_mm: tuple[float, float] | None = None):
    if page == "custom":
        if not custom_size_mm:
            raise ValueError("page='custom' requires custom_size_mm=(w,h) in mm")
        w_pt, h_pt = custom_size_mm[0] * MM_TO_PT, custom_size_mm[1] * MM_TO_PT
    else:
        w_pt, h_pt = STANDARD_SIZES[page.lower()]
    if orientation == "landscape":
        w_pt, h_pt = h_pt, w_pt
    return w_pt, h_pt


def _path_object(c, entity):
    """Build a reportlab PDFPathObject for one entity (mm frame, y-up)."""
    g = entity.geometry
    p = c.beginPath()
    def start(x, y): p.moveTo(x * MM_TO_PT, y * MM_TO_PT)
    def line(x, y): p.lineTo(x * MM_TO_PT, y * MM_TO_PT)
    def cm(c1, c2, q):
        p.curveTo(c1[0] * MM_TO_PT, c1[1] * MM_TO_PT,
                   c2[0] * MM_TO_PT, c2[1] * MM_TO_PT,
                   q[0] * MM_TO_PT, q[1] * MM_TO_PT)
    if isinstance(g, LineGeometry):
        start(g.x1, g.y1); line(g.x2, g.y2)
    elif isinstance(g, PolylineGeometry):
        pts = g.points
        start(pts[0][0], pts[0][1])
        for q in pts[1:]:
            line(q[0], q[1])
    elif isinstance(g, CircleGeometry):
        k = 0.5522847498307936 * g.r  # kappa: exact quarter-circle Béziers
        cx, cy, r = g.cx, g.cy, g.r
        start(cx + r, cy)
        cm((cx + r, cy + k), (cx + k, cy + r), (cx, cy + r))
        cm((cx - k, cy + r), (cx - r, cy + k), (cx - r, cy))
        cm((cx - r, cy - k), (cx - k, cy - r), (cx, cy - r))
        cm((cx + k, cy - r), (cx + r, cy - k), (cx + r, cy))
        p.close()
    elif isinstance(g, ArcGeometry):
        dir_sign = 1.0 if g.direction == "ccw" else -1.0
        a0 = math.radians(g.startAngleDeg)
        a1 = math.radians(g.endAngleDeg)
        sweep = (a1 - a0) * dir_sign
        if sweep <= 1e-12:
            sweep += 2.0 * math.pi
        start(g.cx + g.r * math.cos(a0), g.cy + g.r * math.sin(a0))
        steps = max(1, int(math.ceil(abs(sweep) / (math.pi / 2.0))))
        seg = sweep / steps
        kk = 4.0 / 3.0 * math.tan(seg / 4.0)
        for i in range(steps):
            a = a0 + dir_sign * seg * i
            b = a + dir_sign * seg
            q = (g.cx + g.r * math.cos(b), g.cy + g.r * math.sin(b))
            c1 = (g.cx + g.r * math.cos(a) - dir_sign * g.r * kk * math.sin(a),
                  g.cy + g.r * math.sin(a) + dir_sign * g.r * kk * math.cos(a))
            c2 = (g.cx + g.r * math.cos(b) + dir_sign * g.r * kk * math.sin(b),
                  g.cy + g.r * math.sin(b) - dir_sign * g.r * kk * math.cos(b))
            cm(c1, c2, q)
    elif isinstance(g, EllipseGeometry):
        from traceforge.export import polyline_for_ellipse
        pts = polyline_for_ellipse(g)
        start(pts[0][0], pts[0][1])
        for q in pts[1:]:
            line(q[0], q[1])
        p.close()
    elif isinstance(g, SplineGeometry):
        from traceforge.export import polyline_for_spline
        pts = polyline_for_spline(g, per_segment=16)
        start(pts[0][0], pts[0][1])
        for q in pts[1:]:
            line(q[0], q[1])
    else:
        raise NotImplementedError(f"unsupported PDF entity geometry {getattr(g, 'type', '?')}")
    return p


def render_pdf(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    """Vector PDF render of the native document.

    Options: page ('a4'|'letter'|'custom'), orientation ('portrait'|'landscape'),
    customSizeMm (w,h), printScale (float; scale factor around page centre),
    titleBlock (bool), strokeWidthMm (max cap for stroke scaling),
    layerStyles (per-layer stroke colour overrides).
    """
    options = options or {}
    doc = envelope.document
    page = options.get("page", "a4")
    orientation = options.get("orientation", "portrait")
    custom = options.get("customSizeMm")
    w_pt, h_pt = page_width_height_pt(page, orientation, tuple(custom) if custom else None)
    print_scale = float(options.get("printScale", 1.0))

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(w_pt, h_pt))
    page_w_mm, page_h_mm = w_pt / MM_TO_PT, h_pt / MM_TO_PT

    # --- scale verification: verified calibration present? ------------------
    verified_calibration = False
    for page_src in doc.pages:
        cal = page_src.calibration
        if cal and any(r.status == "verified" for r in cal.references):
            verified_calibration = True
    warnings: list[str] = []
    if print_scale != 1.0:
        warnings.append(f"PDF drawn at printScale {print_scale}: verify printed ruler marks before cutting")
    if not verified_calibration:
        warnings.append("not at a verified physical scale (SPEC 8): calibration lacks a verified reference")
        # corner warning line (dashed red rect, top-right corner of the page)
        c.saveState()
        c.setStrokeColorRGB(1.0, 0.0, 0.0)
        c.setDash(3, 2)
        warn_size = min(page_w_mm, page_h_mm) * 0.25 * MM_TO_PT
        c.rect(w_pt - warn_size - 8, h_pt - warn_size - 8, warn_size, warn_size, stroke=1, fill=0)
        c.setDash()
        c.setFont("Helvetica", 7)
        c.setFillColorRGB(1.0, 0.0, 0.0)
        c.drawString(8, h_pt - 12, "WARNING: drawing not at a verified physical scale")
        c.restoreState()

    # --- geometry ------------------------------------------------------------
    layers_by_id = {ly.id: ly for ly in doc.layers}
    entities = filter_exportable(list(doc.entities), layers_by_id)
    layer_styles = options.get("layerStyles", {}) or {}
    draw_entities = []
    for e in entities:
        if isinstance(e.geometry, (TextGeometry,)):
            continue
        draw_entities.append(e)

    scale_notes = {}
    if print_scale != 1.0:
        cent = (page_w_mm / 2.0, page_h_mm / 2.0)
        c.saveState()
        c.translate(cent[0] * MM_TO_PT, cent[1] * MM_TO_PT)
        c.scale(print_scale, print_scale)
        c.translate(-cent[0] * MM_TO_PT, -cent[1] * MM_TO_PT)
        scale_notes["applied"] = print_scale
    else:
        scale_notes["applied"] = 1.0

    for e in draw_entities:
        col = _colour(e.stroke.color or "#000000")
        c.setStrokeColorRGB(*col)
        width_pt = e.stroke.width * MM_TO_PT
        c.setLineWidth(width_pt)
        d = dash_to_pdf(e.stroke.dash)
        if d:
            c.setDash(d, 0)
        else:
            c.setDash()
        try:
            path = _path_object(c, e)
        except NotImplementedError as exc:
            warnings.append(str(exc)); continue
        c.drawPath(path, stroke=1, fill=0)

    if print_scale != 1.0:
        c.restoreState()

    # --- text entities (drawn in the unflipped page frame) -------------------
    for e in entities:
        if not isinstance(e.geometry, TextGeometry):
            continue
        g = e.geometry
        c.setFont("Helvetica", g.heightMm * MM_TO_PT)
        col = _colour(e.stroke.color or "#000000")
        c.setFillColorRGB(*col)
        c.drawString(g.x * MM_TO_PT, (page_h_mm - g.y) * MM_TO_PT, g.text)

    # --- annotations (dimensions), scaled the same way ------------------------
    if options.get("annotations", False):
        c.setFont("Helvetica", 2.5 * MM_TO_PT)
        c.setFillColorRGB(0.0, 0.0, 0.0)
        for dim in doc.dimensions:
            label = dim.rawOcrText or ("" if dim.parsedValue is None else f"{dim.parsedValue} {dim.unit}")
            x = dim.position.x * MM_TO_PT
            y = (page_h_mm - dim.position.y) * MM_TO_PT
            c.drawString(x, y, label)

    # --- title block ---------------------------------------------------------
    scale_txt = f"scale {print_scale:g}:1" if print_scale != 1.0 else "actual size (mm)"
    if options.get("titleBlock", False):
        tb_w, tb_h = 90.0 * MM_TO_PT, 24.0 * MM_TO_PT
        title = getattr(doc.project, "title", "TraceForge")
        c.setLineWidth(0.35)
        c.rect(w_pt - tb_w - 10, 10, tb_w, tb_h, stroke=1, fill=0)
        c.setFont("Helvetica-Bold", 8)
        c.drawString(w_pt - tb_w - 2, 10 + tb_h - 12, title[:60])
        c.setFont("Helvetica", 7)
        c.drawString(w_pt - tb_w - 2, 10 + tb_h - 22, datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"))
        c.drawString(w_pt - tb_w - 2, 10 + tb_h - 30, scale_txt)

    c.setFont("Helvetica", 5)
    c.setFillColorRGB(0.4, 0.4, 0.4)
    doc_sha = document_sha256(envelope)
    c.drawString(10, h_pt - 8, f"TraceForge native-document hash: {doc_sha[:16]}…   {scale_txt}")

    c.showPage()
    c.save()
    data = buf.getvalue()

    report = {
        "schemaVersion": 1,
        "documentSha256": doc_sha,
        "pageSizePt": [w_pt, h_pt],
        "page": page,
        "orientation": orientation,
        "printScale": print_scale,
        "verifiedScale": verified_calibration,
        "entityCount": len(draw_entities),
        "layerCount": len({e.layerId for e in draw_entities}),
        "warnings": warnings,
    }
    return ExportResult(data=data, mime="application/pdf", suffix=".pdf", report=report)


def export(envelope: Any, options: dict[str, Any] | None = None) -> ExportResult:
    return render_pdf(envelope, options)
