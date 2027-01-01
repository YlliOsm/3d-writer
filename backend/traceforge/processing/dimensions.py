"""Typed dimension records from raw OCR tokens + reviewed candidate geometry
(LANE R2-DIMS; phase R2, RESTRATEGY row R2).

The hand-off stage between the S6 OCR stage and the R3 scale-consensus
engine: it converts the convert pipeline's RAW ocr tokens plus the compiled
C-id'd geometry candidates into TYPED dimension evidence rows.  It produces
EVIDENCE ONLY: no px->mm conversion, no scale decision, no promotion to
driving status ever happens here (SPEC 1 "never invent unreadable
dimensions"; scale interpretation is R3/R4's decision engine).

Public contract (pure functions, no numpy needed, never imports paddle)::

    parse_dim_text(text) -> {"parsing": "plain"|"fraction"|"deduced-number",
                             "magnitude": float|None,
                             "unitHint": "mm"|None,
                             "kind": "diameter"|"radius"|None} | None
    build_dimension_records(tokens, candidates) -> (records, unparsed)

Token grammar (fail-open to None; unknown text never becomes a record):
  plain    "150", "60", "10.5", bare number
  mm-suff  "150mm" -> magnitude 150, explicit unit "mm"
  fraction "1:2"   -> parsing "fraction", value None (scale callout evidence)
  diameter "48" with the diameter symbol (U+00D8/U+2300/U+2205/U+03A6)
  radius   "R20" / "R=20"

Unit rule (brief item 1): a bare number carries unit "mm" ONLY when the
sheet carries an explicit "mm" somewhere in the token set (ISO 129 note,
e.g. "ALL DIMENSIONS IN mm", "150mm"); otherwise unit is None (JSON null)
and the magnitude stays the bare number.  "150mm" itself carries "mm"
explicitly regardless of the note.

Record schema (FROZEN, consumed verbatim by the R3 consensus lane)::

    {"id": "D0000", "text": str, "conf": float, "box": [x1, y1, x2, y2],
     "value": {"magnitude": float, "unit": "mm"|None}|None,
     "parsing": "plain"|"fraction"|"deduced-number",
     "associations": [{"entityId": "C####"|None, "measuredPx": float|None,
                       "kind": "extension"|"span"|"diameter"|"radius"}],
     "evidence": {"tokenOverlap": float|None, "axisCoincidence": float|None}}

Association rule (brief item 2): each parsed token is matched against the
candidate pool made of LINE candidates plus (for diameter/radius-parsed
tokens) CIRCLE candidates, under a ranking that prefers direction alignment
and length over the raw axis proximity that produced the R2 regression
(deployed job 4: nearest-by-axis matches landed on 5-37 px arrowhead-class
decoys instead of real dimension lines):

  LINE channel (plain/extension texts):
    eligibility: the segment's inflated bbox overlaps the token box, or its
    axis passes within ASSOC_AXIS_TOL_PX of the token box center, AND the
    center-to-segment distance stays within ASSOC_SEARCH_RADIUS_PX (per-
    record search-radius cap - far-away decoys can never win).
    min-plausible gate: the pool is tested in two passes - first only
    segments of at least ASSOC_MIN_PLAUSIBLE_PX; sub-minimum segments are
    considered in pass 2 ONLY when pass 1 is empty (subset-with-alternatives
    may never lose to an arrowhead).
    score (applied within a pass): ALIGN_W * directionAlignment with the
    token's text orientation (direction-alignment first) then OVERLAP_W * bbox
    overlap / AXIS_W * axis coincidence, then LENGTH_W * soft length
    (len / (len + ASSOC_LENGTH_REF_PX)) - long segments edge out near-tie
    short ones.
  CIRCLE channel (diameter/radius texts only): the ring whose containment
  window (search radius of the hub or the rim) contains the token center,
  smallest matching radius wins a ring family; measuredPx = diameter (2r)
  for "diameter", radius (r) for "radius". Arcs are never ring candidates.

Kinds: bbox-overlap + axis both trigger -> "span"; overlap only ->
"extension". Diameter/radius parses keep their text-implied kind regardless
of match structure. ``measuredPx`` is the matched segment length in px.
A token with no candidate match is a valid record with
``associations: [{"entityId": None}]`` - the honest unassociated state; the
circle channel reports evidence Nones (no line-axis evidence covers a ring).

Box conventions (documented, nothing guessed): the ocr session stores
``box`` verbatim from the OcrToken contract, i.e. ``[x, y, w, h]``
(stub_adapter and paddle_adapter both emit min-corner + size; the R2 brief's
frozen-state note describes the ocr box as corners, the actual adapter
contract is xywh - this module must NOT change the ocr session, so it
consumes xywh and EMITS record boxes normalized to the frozen record-schema
corner form [x1, y1, x2, y2]).

Orchestration: convert.py's ``run_dimension_stage(tokens, candidates) ->``
``summary`` times this builder and caps ``records`` at 200 by descending
conf; stub-host runs get a stub-note session + graded warning there.  Any
unparseable token ("abc"-class noise) is EXCLUDED from records but COUNTED
in the ``unparsed`` session field; it is never guessed into dimensions.
"""
from __future__ import annotations

import re
from math import hypot
from typing import Any

__all__ = [
    "MAX_DIMENSION_RECORDS",
    "ASSOC_AXIS_TOL_PX",
    "ASSOC_BBOX_INFLATE_PX",
    "ASSOC_SEARCH_RADIUS_PX",
    "ASSOC_MIN_PLAUSIBLE_PX",
    "ASSOC_LENGTH_REF_PX",
    "RECORD_ASSOCIATION_KINDS",
    "parse_dim_text",
    "build_dimension_records",
]

MAX_DIMENSION_RECORDS = 200  # session["records"] cap (brief item 5)

ASSOC_AXIS_TOL_PX = 24.0     # segment axis "passes near" the token center
ASSOC_BBOX_INFLATE_PX = 2.0  # stroke allowance on the segment bbox
# Per-record association search radius (LANE R2-FIX): a candidate whose
# center-to-segment distance exceeds this window can never win the
# association, whatever it scores.  At the deployed 200 dpi A4 scale
# (~7.9 px/mm) 150 px is a ~19 mm reach around the token - large enough to
# catch a real dimension line standing just off-axis, small enough that
# geometry from elsewhere on the sheet never reaches the token.
ASSOC_SEARCH_RADIUS_PX = 150.0
# Minimal plausible segment (LANE R2-FIX): the deployed regression matched
# arrowhead-class strokes of 5-37 px; at ~7.9 px/mm even a 6 mm span has
# ~48 px.  Sub-minimum candidates only win when NO >= minimum candidate
# exists in the window (two-pass pool, honest tiny drawings stay matched).
ASSOC_MIN_PLAUSIBLE_PX = 48.0
# Soft length reference for the long-segment tie-break (LANE R2-FIX):
# length term = len / (len + this); at ~7.9 px/mm 64 px ~ 8 mm, so real
# dimension spans (10-200 mm) contribute 0.3-0.7 against ~0.01 for decoys.
ASSOC_LENGTH_REF_PX = 64.0
# Ranking weights (LANE R2-FIX).  Direction alignment outranks everything:
# ALIGN_W (2.0) exceeds the summed maxima of overlap + axis + length terms,
# so a perpendicular candidate can never outscore an aligned one on the
# other channels alone.  Sequence after the docstring's rule wording.
ASSOC_ALIGN_W = 2.0
ASSOC_OVERLAP_W = 0.5
ASSOC_AXIS_W = 0.5
ASSOC_LENGTH_W = 0.9
# Text-direction ambiguity band: token box wider/taller than ~15% is read
# as horizontal/vertical lettering; near-square boxes allow both (no
# rotation evidence either way).
ASSOC_ORIENTATION_BAND = 1.15

RECORD_ASSOCIATION_KINDS = ("extension", "span", "diameter", "radius")

_MM_RE = re.compile(r"^([+-]?\d+(?:\.\d+)?)\s*(mm|millimet(?:er|re)s?)$", re.IGNORECASE)
_PLAIN_RE = re.compile(r"^[+-]?\d+(?:\.\d+)?$")
_FRACTION_RE = re.compile(r"^([+-]?\d+(?:\.\d+)?)\s*:\s*([+-]?\d+(?:\.\d+)?)$")
_RADIUS_RE = re.compile(r"^[Rr]\s*[=:]?\s*([+-]?\d+(?:\.\d+)?)$")
_DIA_SYMBOLS = "\u00d8\u2300\u2205\u03a6"  # diameter glyph family (ASCII source)
_DIAMETER_RE = re.compile(
    "[" + "".join("\\u%04x" % ord(c) for c in _DIA_SYMBOLS) + r"]\s*([+-]?\d+(?:\.\d+)?)$"
)


# ----------------------------------------------------------------- parsing ---
def parse_dim_text(text: Any) -> dict[str, Any] | None:
    """Parse ONE ocr token text into the typed summary (None = not a dim).

    Never raises on arbitrary text.  The magnitude is a float; a fraction
    callout ("1:2") carries magnitude None and is never interpreted.
    """
    if not isinstance(text, str):
        return None
    s = text.strip()
    if not s:
        return None

    m = _FRACTION_RE.match(s)
    if m:
        # scale/ration callout evidence: parsing "fraction", value None
        return {"parsing": "fraction", "magnitude": None, "unitHint": None, "kind": None}

    m = _DIAMETER_RE.match(s)
    if m:
        return _parsed("deduced-number", _num(m.group(1)), None, "diameter")

    m = _RADIUS_RE.match(s)
    if m:
        return _parsed("deduced-number", _num(m.group(1)), None, "radius")

    m = _MM_RE.match(s)
    if m:
        # explicit unit on the number itself ("150mm"): mm regardless of note
        return _parsed("plain", _num(m.group(1)), "mm", None)

    if _PLAIN_RE.match(s):
        return _parsed("plain", _num(s), None, None)

    return None


def _parsed(parsing: str, magnitude: float | None,
            unit_hint: str | None, kind: str | None) -> dict[str, Any]:
    return {"parsing": parsing,
            "magnitude": magnitude,
            "unitHint": unit_hint,
            "kind": kind}


def _num(raw: str | None) -> float | None:
    if raw is None:
        return None
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


# ------------------------------------------------------------- association ---
def _token_corner_box(raw_box: Any) -> list[float]:
    """Normalize the ocr-session token box (xywh) into corner [x1, y1, x2, y2].

    See the module docstring: the token producers emit ``[x, y, w, h]`` per
    the OcrToken contract; the record schema wants corners.  Degenerate /
    malformed boxes return a zero box (token still becomes a record if its
    text parses; it simply carries no position evidence).
    """
    try:
        if raw_box is None or len(raw_box) != 4:
            raise ValueError
        x, y, w, h = (float(v) for v in raw_box)
    except (TypeError, ValueError):
        return [0.0, 0.0, 0.0, 0.0]
    return [round(x, 3), round(y, 3), round(x + max(w, 0.0), 3), round(y + max(h, 0.0), 3)]


def _candidate_lines(candidates: Any) -> list[tuple[str | None, list[float]]]:
    """Extract (entityId, [x1, y1, x2, y2]) LINE candidates in fixed order.

    Accepts the compiled-entity shape (``{"id", "type", "geometry": {x1...,y2}}``,
    the pipeline's primary input - IDs are the compile C#### ids) and the raw
    detector-candidate shape (``{"p1": [x, y], "p2": [x, y]}``, idless -> None).
    """
    out: list[tuple[str | None, list[float]]] = []
    for cand in candidates or []:
        if not isinstance(cand, dict):
            continue
        cid = cand.get("id")
        geom_or_none = cand.get("geometry")
        geom_if_dict = geom_or_none if isinstance(geom_or_none, dict) else None
        cand_type = cand.get("type") or (geom_if_dict or {}).get("type")
        if cand_type != "line":
            continue
        geom = cand.get("geometry") if isinstance(cand.get("geometry"), dict) else cand
        try:
            x1, y1 = float(geom["x1"]), float(geom["y1"])
            x2, y2 = float(geom["x2"]), float(geom["y2"])
        except (KeyError, TypeError, ValueError):
            continue
        if not all(v == v and abs(v) != float("inf") for v in (x1, y1, x2, y2)):
            continue
        out.append((cid if isinstance(cid, str) else None, [x1, y1, x2, y2]))
    return out


def _segment_measures(
    seg: list[float], corners: list[float]
) -> tuple[float, float, float, float]:
    """(segmentLengthPx, scoredOverlapRatio, scoredAxisCoincidence,
    centerToSegmentDistancePx) for a candidate segment vs a token corner
    box.  The distance is the per-record search-radius cap gauge."""
    x1, y1, x2, y2 = seg
    length = hypot(x2 - x1, y2 - y1)
    cx = (corners[0] + corners[2]) / 2.0
    cy = (corners[1] + corners[3]) / 2.0

    # bbox overlap (inflated by the stroke allowance), ratio to token area
    pad = ASSOC_BBOX_INFLATE_PX
    ix1 = max(corners[0], min(x1, x2) - pad)
    iy1 = max(corners[1], min(y1, y2) - pad)
    ix2 = min(corners[2], max(x1, x2) + pad)
    iy2 = min(corners[3], max(y1, y2) + pad)
    overlap = 0.0
    if ix2 > ix1 and iy2 > iy1:
        token_area = max((corners[2] - corners[0]) * (corners[3] - corners[1]), 1e-9)
        overlap = max(0.0, min(1.0, ((ix2 - ix1) * (iy2 - iy1)) / token_area))

    # point-to-SEGMENT distance from the token box center (covers the
    # endpoint neighborhoods, projection clamped)
    vx, vy = x2 - x1, y2 - y1
    seg_len2 = vx * vx + vy * vy
    if seg_len2 <= 1e-12:
        dist = hypot(cx - x1, cy - y1)
    else:
        t = max(0.0, min(1.0, ((cx - x1) * vx + (cy - y1) * vy) / seg_len2))
        dist = hypot(cx - (x1 + t * vx), cy - (y1 + t * vy))
    axis = max(0.0, 1.0 - dist / ASSOC_AXIS_TOL_PX) if dist <= ASSOC_AXIS_TOL_PX else 0.0

    return length, overlap, axis, dist


def _token_orientation(corners: list[float]) -> str | None:
    """Text run direction of the token box: "horizontal", "vertical", or
    None for near-square boxes (no rotation evidence either way)."""
    w = max(0.0, corners[2] - corners[0])
    h = max(0.0, corners[3] - corners[1])
    if w + h <= 1e-9:
        return None  # degenerate box: no direction evidence at all
    if w > h * ASSOC_ORIENTATION_BAND:
        return "horizontal"
    if h > w * ASSOC_ORIENTATION_BAND:
        return "vertical"
    return None


def _direction_alignment(seg: list[float], orientation: str | None) -> float:
    """|cos| between the segment direction and the token's text run
    direction (1.0 aligned, ~0 perpendicular; near-square tokens accept
    both orientations via their max).  The "direction-alignment first"
    term of the R2-FIX ranking."""
    dx, dy = seg[2] - seg[0], seg[3] - seg[1]
    length = hypot(dx, dy)
    if length <= 1e-9:
        return 0.0
    ux, uy = dx / length, dy / length
    if orientation == "horizontal":
        return abs(ux)
    if orientation == "vertical":
        return abs(uy)
    return max(abs(ux), abs(uy))


def _candidate_circles(candidates: Any) -> list[tuple[str | None, float, float, float]]:
    """Compiled CIRCLE candidates as (entityId, cx, cy, r) in fixed order.

    Accepts the compiled-entity shape ({"id", "type": "circle",
    "geometry": {cx, cy, r}}, the pipeline's primary input through
    compile_candidates) and any dict carrying cx/cy/r directly.  Arcs are
    deliberately excluded - the ring channel matches full circles only.
    """
    out: list[tuple[str | None, float, float, float]] = []
    for cand in candidates or []:
        if not isinstance(cand, dict):
            continue
        cid = cand.get("id")
        geom = cand.get("geometry") if isinstance(cand.get("geometry"), dict) else cand
        cand_type = cand.get("type") or (geom if isinstance(geom, dict) else {}).get("type")
        if cand_type != "circle":
            continue
        try:
            cx, cy, r = float(geom["cx"]), float(geom["cy"]), float(geom["r"])
        except (KeyError, TypeError, ValueError):
            continue
        if not all(v == v and abs(v) != float("inf") for v in (cx, cy, r)) or r <= 0.0:
            continue
        out.append((cid if isinstance(cid, str) else None, cx, cy, r))
    return out


def _best_circle_association(
    corners: list[float], candidates: Any, kind: str
) -> dict[str, Any]:
    """Ring association for diameter/radius-parsed tokens: the smallest
    circle whose containment window holds the token center wins (a ring
    family nests several concentric circles; the text belongs to the
    innermost one it sits inside).  Containment window: the token center
    is strictly inside the ring AND within ASSOC_SEARCH_RADIUS_PX of
    either the hub or the rim - center-placed lettering and rim-band
    lettering both match, geometry far outside the ring never does.
    measuredPx is the diameter (2r) for "diameter", the radius (r) for
    "radius".  Evidence stays honest-Nones: no line-axis evidence covers
    a ring.  Deterministic tie-break: oldest candidate order, then id."""
    cx_t = (corners[0] + corners[2]) / 2.0
    cy_t = (corners[1] + corners[3]) / 2.0
    best_rank: tuple[float, str, int] | None = None
    best_entry: dict[str, Any] = {"entityId": None, "measuredPx": None, "kind": None}
    for index, (cid, cx, cy, r) in enumerate(_candidate_circles(candidates)):
        dist = hypot(cx_t - cx, cy_t - cy)
        if not dist < r:
            continue  # the letter must sit inside the ring
        if min(dist, r - dist) > ASSOC_SEARCH_RADIUS_PX:
            continue  # outside the documented containment window
        measured = r if kind == "radius" else 2.0 * r
        entry = {"entityId": cid, "measuredPx": round(measured, 3), "kind": kind}
        tie = "" if cid is None else cid
        rank = (round(r, 6), tie, index)  # smallest containing ring wins
        if best_rank is None or rank < best_rank:
            best_rank = rank
            best_entry = entry
    return best_entry


def _best_line_association(
    corners: list[float], candidates: Any
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Single best LINE association entry (rule 2, R2-FIX ranking):
    min-plausible two-pass pool inside the search-radius cap, then scored
    by direction-alignment first, proximity second, soft length third;
    deterministic tie-break by entity id then candidate order.  The honest
    unassociated fallback is {"entityId": None, "measuredPx": None,
    "kind": None}."""
    entry: dict[str, Any] = {"entityId": None, "measuredPx": None, "kind": None}
    evidence: dict[str, Any] = {"tokenOverlap": None, "axisCoincidence": None}
    orientation = _token_orientation(corners)
    pool: list[tuple[str | None, float, float, float, float, int]] = []
    for index, (eid, seg) in enumerate(_candidate_lines(candidates)):
        length, overlap, axis, dist = _segment_measures(seg, corners)
        if overlap <= 0.0 and axis <= 0.0:
            continue
        if dist > ASSOC_SEARCH_RADIUS_PX:
            continue  # search-radius cap (LANE R2-FIX): far decoys never win
        alignment = _direction_alignment(seg, orientation)
        pool.append((eid, length, overlap, axis, alignment, index))

    # Min-plausible two-pass pool (LANE R2-FIX): pass 1 keeps only segments
    # of at least ASSOC_MIN_PLAUSIBLE_PX; sub-minimum arrowhead-class
    # strokes are considered ONLY when pass 1 found nothing at all - a
    # subset-with-alternatives may never lose to a tiny decoy.
    best: tuple[float, str, int] | None = None
    for plausible_pool in (True, False):
        considered = pool
        if plausible_pool:
            considered = [item for item in pool if item[1] >= ASSOC_MIN_PLAUSIBLE_PX]
            if not considered:
                continue  # empty pass 1: try the whole pool in pass 2
        for eid, length, overlap, axis, alignment, index in considered:
            score = (
                ASSOC_ALIGN_W * alignment
                + ASSOC_OVERLAP_W * overlap
                + ASSOC_AXIS_W * axis
                + ASSOC_LENGTH_W * (length / (length + ASSOC_LENGTH_REF_PX))
            )
            kind = "span" if axis > 0.0 else "extension"
            tie = "" if eid is None else eid
            rank = (-score, tie, index)
            if best is None or rank < best:
                best = rank
                entry = {"entityId": eid,
                         "measuredPx": round(length, 3),
                         "kind": kind}
                evidence = {"tokenOverlap": round(overlap, 3) if overlap > 0.0 else None,
                            "axisCoincidence": round(axis, 3) if axis > 0.0 else None}
        break
    return entry, evidence


def _best_association(
    corners: list[float], candidates: Any, parsed_kind: str | None
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Association dispatcher: diameter/radius-parsed tokens first try the
    ring (circle) channel - a diameter label inside a ring family
    associates to the ring, never to a nearby short arc (pinned outcome
    class); every other match, and any diameter/radius token with no
    matching ring, goes to the ranked line channel."""
    if parsed_kind in ("diameter", "radius"):
        entry = _best_circle_association(corners, candidates, parsed_kind)
        if entry["entityId"] is not None:
            return entry, {"tokenOverlap": None, "axisCoincidence": None}
    return _best_line_association(corners, candidates)


# ------------------------------------------------------------------ builder --
def build_dimension_records(tokens: Any, candidates: Any) -> tuple[list[dict[str, Any]], int]:
    """Raw ocr tokens + candidate geometry -> (typed records, unparsed count).

    ``tokens``: the convert pipeline's raw ocr tokens (dicts ``{text, conf,
    box}`` as serialized into ``sessions["ocr"]["tokens"]``).  ``candidates``:
    compiled geometry entities (or raw detector candidate dicts).  Records
    are emitted in token order with sequential ``D%04d`` ids (deterministic;
    the caller decides cap + descending-conf order).  Tokens whose text does
    not parse are counted in ``unparsed`` and NEVER guessed into dimensions.
    """
    token_list = list(tokens or [])
    sheet_has_mm = any(
        isinstance(t, dict) and "mm" in str(t.get("text", "")).lower()
        for t in token_list
    ) or any(
        isinstance(t, str) and "mm" in t.lower() for t in token_list
    )
    records: list[dict[str, Any]] = []
    unparsed = 0
    for tok in token_list:
        if isinstance(tok, dict):
            text = tok.get("text")
            try:
                conf = float(min(1.0, max(0.0, float(tok.get("conf", 0.0)))))
            except (TypeError, ValueError):
                conf = 0.0
            corners = _token_corner_box(tok.get("box"))
        else:
            text = getattr(tok, "text", None)
            try:
                conf = float(min(1.0, max(0.0, float(getattr(tok, "conf", 0.0)))))
            except (TypeError, ValueError):
                conf = 0.0
            corners = _token_corner_box(getattr(tok, "box", None))
        parsed = parse_dim_text(text)
        if parsed is None:
            unparsed += 1  # noise/notes counted here, never turned into records
            continue
        entry, evidence = _best_association(corners, candidates, parsed["kind"])
        kind = parsed["kind"] or entry["kind"]
        if parsed["kind"] is not None:
            entry = dict(entry)
            entry["kind"] = parsed["kind"]  # text-implied kind wins (diameter/radius)
        magnitude = parsed["magnitude"]
        value: dict[str, Any] | None
        if magnitude is None:
            value = None  # fraction callout: evidence row, never a magnitude
        else:
            value = {"magnitude": round(float(magnitude), 3),
                     "unit": parsed["unitHint"] or ("mm" if sheet_has_mm else None)}
        record: dict[str, Any] = {
            "id": "D%04d" % len(records),
            "text": str(text),
            "conf": round(conf, 3),
            "box": corners,
            "value": value,
            "parsing": parsed["parsing"],
            "associations": [entry],
            "evidence": evidence,
        }
        records.append(record)
    return records, unparsed
