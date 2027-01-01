"""Template factories returning NATIVE-schema entities (LANE RT-BACK).

Every factory here produces entity objects exactly in the shapes
``traceforge.schema`` defines (LineGeometry / TextGeometry consumed the same
way ``compile.py`` and the exporters consume them). All coordinates are
drawing millimeters, origin bottom-left, +Y up. Nothing here commits to a
project: endpoints hand the entity dicts back for the client to place via
the optimistic document PUT.
"""
from __future__ import annotations

from typing import Any

from .schema import Entity, LineGeometry, Provenance, TextGeometry

# ---------------------------------------------------------------- constants --
# FROZEN CONTRACT layer ids: other lanes and tests reference these strings.
LAYER_FRAME = "l-frame"
LAYER_TITLEBLOCK = "l-titleblock"
LAYER_ANNOTATION = "l-annotation"

# ISO 216 A-series trimmed sizes, portrait (w x h, mm). ``sheet_sizes()``
# exposes the landscape flavor as the swapped pair under ``-landscape`` keys.
SHEET_SIZES: dict[str, dict[str, float]] = {
    "A0": {"w": 841.0, "h": 1189.0},
    "A1": {"w": 594.0, "h": 841.0},
    "A2": {"w": 420.0, "h": 594.0},
    "A3": {"w": 297.0, "h": 420.0},
    "A4": {"w": 210.0, "h": 297.0},
    "A5": {"w": 148.0, "h": 210.0},
}

FRAMES = ("iso-5457-basic",)
TITLE_BLOCKS = ("iso-7200-compact", "generic-3row")

FRAME_DEFAULT_MARGIN_MM = 10.0
TITLE_BLOCK_W = 170.0
TITLE_BLOCK_ROW_H = 21.3

# table preset descriptors advertised by GET /templates (frozen contract:
# name, rows, cols keys exactly as written).
TABLE_PRESETS: list[dict[str, Any]] = [
    {"name": "rows_x_cols", "rows": 4, "cols": 8},
]

# sanity caps so a pathological render request cannot blow the worker up
TABLE_MAX_ROWS = 2000
TABLE_MAX_COLS = 500
TABLE_MAX_CELLS = 50000


class UnknownTemplate(ValueError):
    """Unknown template kind or name -> HTTP 404 at the API edge."""


class InvalidTemplateParams(ValueError):
    """Invalid template params -> HTTP 422 at the API edge."""


# ------------------------------------------------------------------ helpers --
def _sheet_entry(name: str, w: float, h: float) -> dict[str, Any]:
    return {"a": name, "w": w, "h": h}


def sheet_sizes() -> dict[str, dict[str, float]]:
    """ISO 216 A-series presets: portrait keys plus ``-landscape`` swapped pair.

    Constant dict; landscape entries are the exact portrait (w, h) swap.
    """
    out: dict[str, dict[str, float]] = {}
    base = SHEET_SIZES
    for name in base:  # insertion order A0..A5
        out[name] = dict(base[name])
    for name in base:
        native = base[name]
        out[f"{name}-landscape"] = {"w": native["h"], "h": native["w"]}
    return out


def sheet_sizes_descriptor() -> list[dict[str, Any]]:
    """sheetSizes entries for GET /templates: A0..A5 both orientations."""
    entries: list[dict[str, Any]] = []
    for name in SHEET_SIZES:
        native = SHEET_SIZES[name]
        entries.append(_sheet_entry(name, native["w"], native["h"]))
    for name in SHEET_SIZES:
        native = SHEET_SIZES[name]
        entries.append(_sheet_entry(f"{name}-landscape", native["h"], native["w"]))
    return entries


def _entity(
    entity_id: str,
    geometry: LineGeometry | TextGeometry,
    layer_id: str,
) -> Entity:
    return Entity(
        id=entity_id,
        type=geometry.type,
        geometry=geometry,
        layerId=layer_id,
        provenance=Provenance(origin="manual"),
    )


def _normalize_margin(margin: Any) -> float:
    """Accept None / float / {all: float} margin spec -> inset mm."""
    if margin is None:
        return FRAME_DEFAULT_MARGIN_MM
    if isinstance(margin, bool):
        raise InvalidTemplateParams("margin must be a number or {all: number}")
    if isinstance(margin, dict):
        if set(margin) != {"all"}:
            raise InvalidTemplateParams(
                "margin spec supports only {all: <mm>} (got keys "
                f"{sorted(margin)})"
            )
        inset = margin["all"]
    elif isinstance(margin, (int, float)):
        inset = margin
    else:
        raise InvalidTemplateParams("margin must be a number or {all: number}")
    try:
        inset = float(inset)
    except (TypeError, ValueError) as exc:
        raise InvalidTemplateParams(f"margin inset not a number: {inset!r}") from exc
    if not (inset > 0.0):
        raise InvalidTemplateParams(f"margin inset must be positive mm (got {inset})")
    return inset


def _positive(value: Any, what: str, maximum: float | None = None) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InvalidTemplateParams(f"{what} must be a number (got {value!r})")
    v = float(value)
    if v <= 0.0:
        raise InvalidTemplateParams(f"{what} must be positive (got {v})")
    if maximum is not None and v > maximum:
        raise InvalidTemplateParams(f"{what} exceeds {maximum:g} mm: {v:g}")
    return v


def _origin(origin: Any) -> tuple[float, float]:
    if origin is None:
        origin = (0.0, 0.0)
    if isinstance(origin, (list, tuple)) and len(origin) == 2:
        ox, oy = origin
        try:
            return float(ox), float(oy)
        except (TypeError, ValueError) as exc:
            raise InvalidTemplateParams(f"origin not numeric: {origin!r}") from exc
    raise InvalidTemplateParams(f"origin must be [x, y] mm (got {origin!r})")


def _hline(entity_id: str, x1: float, y: float, x2: float, layer_id: str) -> Entity:
    g = LineGeometry(type="line", x1=x1, y1=y, x2=x2, y2=y)
    return _entity(entity_id, g, layer_id)


def _vline(entity_id: str, x: float, y1: float, y2: float, layer_id: str) -> Entity:
    g = LineGeometry(type="line", x1=x, y1=y1, x2=x, y2=y2)
    return _entity(entity_id, g, layer_id)


# ----------------------------------------------------------------- factories --
def render_frame(
    name: str,
    w: float,
    h: float,
    margin: Any = None,
) -> list[Entity]:
    """Drawing frame preset: outer trimmed rect + inner frame inset by margin.

    ``iso-5457-basic``: outer rect at (0,0)-(w,h), inner rect inset by
    10 mm on all sides (variant margin spec ``{all: mm}`` overrides).
    """
    if name != "iso-5457-basic":
        raise UnknownTemplate(f"unknown frame template {name!r}")
    width = _positive(w, "pageW", maximum=5000.0)
    height = _positive(h, "pageH", maximum=5000.0)
    inset = _normalize_margin(margin)
    if 2.0 * inset >= min(width, height):
        raise InvalidTemplateParams(
            f"margin inset {inset:g} mm leaves no frame area on a "
            f"{width:g}x{height:g} mm sheet"
        )
    out: list[Entity] = []
    # outer trimmed-size rect (0,0)-(w,h)
    out.append(_hline("tpl-frame-outer-bottom", 0.0, 0.0, width, LAYER_FRAME))
    out.append(_hline("tpl-frame-outer-top", 0.0, height, width, LAYER_FRAME))
    out.append(_vline("tpl-frame-outer-left", 0.0, 0.0, height, LAYER_FRAME))
    out.append(_vline("tpl-frame-outer-right", width, 0.0, height, LAYER_FRAME))
    # inner frame rect inset by the margin on all sides
    ix, iy = inset, inset
    jx, jy = width - inset, height - inset
    out.append(_hline("tpl-frame-inner-bottom", ix, iy, jx, LAYER_FRAME))
    out.append(_hline("tpl-frame-inner-top", ix, jy, jx, LAYER_FRAME))
    out.append(_vline("tpl-frame-inner-left", ix, iy, jy, LAYER_FRAME))
    out.append(_vline("tpl-frame-inner-right", jx, iy, jy, LAYER_FRAME))
    return out


def _cell_text(
    entity_id: str,
    text: str,
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    spot: float = 4.0,
    pad: float = 6.0,
) -> Entity:
    """Placeholder text anchored inside one title-block cell."""
    tx = max(x0 + spot, x0)
    ty = max(min(y0 + TITLE_BLOCK_ROW_H / 2.0, y1) - pad, y0 + 1.0)
    g = TextGeometry(type="text", x=tx, y=ty, text=text, heightMm=3.5)
    return _entity(entity_id, g, LAYER_TITLEBLOCK)


def render_title_block(
    name: str,
    origin: tuple[float, float] | list[float],
) -> list[Entity]:
    """Bottom-right title block hacked to the sheet frame corner.

    ``origin`` is the bottom-right corner of the drawing frame (usually
    ``(pageW, pageH)``). Block: 170 mm wide, 3 rows of ~21.3 mm, so it spans
    ``[ox-170, ox] x [oy-63.9, oy]``. Presets differ in the internal cell
    limits; ALL produce the fields TITLE / SCALE / DRAWN / DATE / SHEET as
    real (editable) text entities on ``l-titleblock``.
    """
    if name not in TITLE_BLOCKS:
        raise UnknownTemplate(f"unknown title block template {name!r}")
    ox, oy = _origin(origin)
    if ox < TITLE_BLOCK_W or oy < 3.0 * TITLE_BLOCK_ROW_H:
        raise InvalidTemplateParams(
            f"origin {ox:g},{oy:g} does not fit a {TITLE_BLOCK_W:g}x"
            f"{3 * TITLE_BLOCK_ROW_H:g} mm title block"
        )
    x0, y0 = ox - TITLE_BLOCK_W, oy - 3.0 * TITLE_BLOCK_ROW_H
    rh = TITLE_BLOCK_ROW_H

    out: list[Entity] = []
    iy1 = y0 + rh          # first divider (bottom row limit)
    iy2 = y0 + 2.0 * rh    # second divider (middle row limit)

    out.append(_vline("tpl-titleblock-left", x0, y0, oy, LAYER_TITLEBLOCK))
    out.append(_hline("tpl-titleblock-divider-1", x0, iy1, ox, LAYER_TITLEBLOCK))
    out.append(_hline("tpl-titleblock-divider-2", x0, iy2, ox, LAYER_TITLEBLOCK))
    out.append(_hline("tpl-titleblock-top", x0, oy, ox, LAYER_TITLEBLOCK))

    def text(entity_id: str, label: str, x0c: float, y0c: float, x1c: float, y1c: float) -> None:
        out.append(_cell_text(entity_id, label, x0c, y0c, x1c, y1c))

    top_y0, top_y1 = y0 + 2.0 * rh, oy
    text("tpl-titleblock-text-title", "TITLE", x0, top_y0, ox, top_y1)
    if name == "iso-7200-compact":
        # middle row: SCALE | DRAWN | DATE ; bottom row: SHEET spans full width
        c1 = x0 + TITLE_BLOCK_W / 3.0
        c2 = x0 + 2.0 * TITLE_BLOCK_W / 3.0
        out.append(_vline("tpl-titleblock-v-mid-a", c1, iy1, iy2, LAYER_TITLEBLOCK))
        out.append(_vline("tpl-titleblock-v-mid-b", c2, iy1, iy2, LAYER_TITLEBLOCK))
        text("tpl-titleblock-text-scale", "SCALE", x0, y0 + rh, c1, iy2)
        text("tpl-titleblock-text-drawn", "DRAWN", c1, y0 + rh, c2, iy2)
        text("tpl-titleblock-text-date", "DATE", c2, y0 + rh, ox, iy2)
        text("tpl-titleblock-text-sheet", "SHEET", x0, y0, ox, iy1)
    else:  # generic-3row
        # middle row: SCALE | DRAWN ; bottom row: SHEET | DATE
        c = x0 + TITLE_BLOCK_W / 2.0
        out.append(_vline("tpl-titleblock-v-mid-a", c, iy1, iy2, LAYER_TITLEBLOCK))
        text("tpl-titleblock-text-scale", "SCALE", x0, y0 + rh, c, iy2)
        text("tpl-titleblock-text-drawn", "DRAWN", c, y0 + rh, ox, iy2)
        out.append(_vline("tpl-titleblock-v-bot-a", c, y0, iy1, LAYER_TITLEBLOCK))
        text("tpl-titleblock-text-sheet", "SHEET", x0, y0, c, iy1)
        text("tpl-titleblock-text-date", "DATE", c, y0, ox, iy1)
    return out


def render_table(
    rows: int,
    cols: int,
    row_h: float,
    col_w: float,
    origin: tuple[float, float] | list[float] | None = None,
    headers: list[str] | None = None,
) -> list[Entity]:
    """Grid of lines + one real (empty) text entity per cell on l-annotation.

    ``origin`` (bottom-left of the grid, default (0,0)). ``headers`` fills
    the top row cells (row index 0 is the top row); all other cells carry
    empty text so the editor can type into them.
    """
    if isinstance(rows, bool) or not isinstance(rows, int) or rows < 1:
        raise InvalidTemplateParams(f"rows must be a positive int (got {rows!r})")
    if isinstance(cols, bool) or not isinstance(cols, int) or cols < 1:
        raise InvalidTemplateParams(f"cols must be a positive int (got {cols!r})")
    if rows > TABLE_MAX_ROWS or cols > TABLE_MAX_COLS or rows * cols > TABLE_MAX_CELLS:
        raise InvalidTemplateParams(
            f"table too large: {rows}x{cols} exceeds "
            f"{TABLE_MAX_ROWS}x{TABLE_MAX_COLS} / {TABLE_MAX_CELLS} cells"
        )
    row_h = _positive(row_h, "rowH")
    col_w = _positive(col_w, "colW")
    ox, oy = _origin(origin)
    if headers is not None:
        if not isinstance(headers, list) or len(headers) != cols or not all(
            isinstance(h, str) for h in headers
        ):
            raise InvalidTemplateParams(
                f"headers must be a list of {cols} strings (got {headers!r})"
            )
    width = cols * col_w
    height = rows * row_h
    if ox + width > 5000.0 or oy + height > 5000.0:
        raise InvalidTemplateParams(
            f"table at origin {ox:g},{oy:g} extends past the 5000 mm skin"
        )

    out: list[Entity] = []
    c = 0
    for i in range(rows + 1):  # rows+1 horizontal rules
        y = oy + i * row_h
        out.append(_hline(f"tpl-table-line-{c:03d}", ox, y, ox + width, LAYER_ANNOTATION))
        c += 1
    for j in range(cols + 1):  # cols+1 vertical rules
        x = ox + j * col_w
        out.append(_vline(f"tpl-table-line-{c:03d}", x, oy, oy + height, LAYER_ANNOTATION))
        c += 1

    header_text = headers if headers is not None else ["" for _ in range(cols)]
    for r in range(rows):
        top = r == 0  # row 0 is the TOP row of the grid
        y0c = oy + (rows - 1 - r) * row_h
        yc = y0c + row_h / 2.0
        for k in range(cols):
            x0c = ox + k * col_w
            body: str = ""
            if top and k < len(header_text):
                body = header_text[k]
            g = TextGeometry(type="text", x=x0c + col_w * 0.5, y=yc, text=body, heightMm=3.5)
            out.append(_entity(f"tpl-table-text-r{r}c{k}", g, LAYER_ANNOTATION))
    return out


def render(kind: str, name: str, params: dict[str, Any]) -> list[Entity]:
    """Dispatch for the render endpoint (kind -> factory). Errors here map to
    UnknownTemplate -> HTTP 404 / InvalidTemplateParams -> HTTP 422."""
    p = params or {}
    if kind == "frame":
        page_w = p.get("pageW") if isinstance(p.get("pageW"), (int, float)) else None
        page_h = p.get("pageH") if isinstance(p.get("pageH"), (int, float)) else None
        if page_w is None or page_h is None:
            raise InvalidTemplateParams("frame render needs numeric pageW and pageH")
        return render_frame(name, float(page_w), float(page_h), p.get("margin"))
    if kind == "titleblock":
        origin = p.get("origin")
        if origin is None:
            raise InvalidTemplateParams(
                "titleblock render needs params.origin = [x, y] (the sheet "
                "frame bottom-right corner)"
            )
        return render_title_block(name, origin)
    if kind == "table":
        preset = next((q for q in TABLE_PRESETS if q["name"] == name), None)
        if preset is None:
            raise UnknownTemplate(f"unknown table preset {name!r}")
        return render_table(
            int(p.get("rows", preset["rows"])),
            int(p.get("cols", preset["cols"])),
            p.get("rowH", 10.0),
            p.get("colW", 30.0),
            p.get("origin"),
            p.get("headers"),
        )
    raise UnknownTemplate(f"unknown template kind {kind!r}")


def templates_descriptor() -> dict[str, Any]:
    """GET /templates body (FROZEN CONTRACT)."""
    return {
        "sheetSizes": sheet_sizes_descriptor(),
        "frames": list(FRAMES),
        "titleBlocks": list(TITLE_BLOCKS),
        "tablePresets": [dict(p) for p in TABLE_PRESETS],
    }
