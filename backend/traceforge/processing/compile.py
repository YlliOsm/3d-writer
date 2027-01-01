"""S5 candidates -> native-schema entities compiler (LANE R1-compile).

The glue RESTRATEGY G5 was missing: takes the ad-hoc dicts emitted by
``line_detection.detect_lines``, ``circle_fitting.detect_circles`` and
``arc_fitting.detect_arcs`` and turns them into stable-ID'd entity dicts
accepted by ``traceforge.schema`` (extra=forbid), so conversion results can
land in the native document with provenance, review status and ISO layers.

Public contract (consumed verbatim by Wave-C lanes)::

    compile_candidates(candidates: dict[str, list], *, source_page_id: str,
                       scale: ScaleInfo | None = None) -> CompileResult

- ``candidates`` keys: ``lines`` / ``circles`` / ``arcs`` (values = lists of
  ad-hoc candidate dicts); unknown keys are ignored; missing keys = empty;
  malformed candidates are dropped with a warning.
- ``ScaleInfo(pxPerMm: float | None = None, verified: bool = False,
  uncertaintyPct: float | None = None)``.
- ``CompileResult``: ``entities`` (schema-Entity dicts), ``layers`` (the full
  ISO-conformant 8-layer set as schema-``Layer`` dicts), ``warnings``,
  ``provenance`` (per-entity rich payload map), ``units`` ("px" | "mm").

Documented assumptions / known schema friction (also in the lane report):

1. **Schema v1 cannot express everything the compile contract promises.**
   ``Entity`` is ``extra="forbid"`` and has no per-entity ``units`` key, no
   ``evidencePoints`` list, no ``detectorStage``/``residualRms``/``coverageDeg``
   slots. Therefore:
   - the rich payload (``{sourcePageId, evidencePoints, method, detectorStage,
     confidence, residualRms/coverageDeg where present, styleClass, units,
     requiresCalibration}``) is exposed on ``CompileResult.provenance`` keyed
     by entity id;
   - the schema-visible subset is mapped into the entity dicts:
     ``sourceEvidence.pixelRef`` = first evidence point (source px),
     ``provenance.origin = "detect"``, ``confidence`` passthrough -- OMITTED
     when the candidate carries none (schema v1 loads the model default 0.0;
     "no confidence" and 0.0 are indistinguishable in schema v1),
     ``reviewStatus = "pending"`` (design decision: pending NEVER becomes
     driving; user approval is the only promotion -- SPEC 2.2);
   - ``CompileResult.units`` carries the units for every entity (one compile
     shares one unit); per-entity units would require a schema v2 field.
2. **Uniform scale only.** ``ScaleInfo`` is a single isotropic ``pxPerMm``;
   anisotropy (separate H/V scales, SPEC S7) is not representable here and is
   Wave-C's problem -- the "mean of references" language refers to the scale
   engine (R3) computing that mean upstream.
3. **Axes pass through unchanged.** Detection runs in image coordinates
   (y down); no y-flip is applied here. The image-px -> drawing-mm orientation
   transform stays with the rectification/coords stage.
4. **Evidence stays in source pixels.** ``evidencePoints`` and
   ``sourceEvidence.pixelRef`` are NEVER scaled -- they are the immutable
   source-px links (SPEC 1). Only geometry coords are transformed.
5. **Mm geometry is rounded to 3 decimals.** A surviving radius whose scaled,
   rounded value would hit 0.0 is clamped up to 0.001 so it stays valid
   (``ArcGeometry``/``CircleGeometry`` require r > 0).
6. **Page diagonal is unknown here.** The oversized-radius filter
   (> 0.9 x page diagonal) cannot know the page size (no page dims in the
   contract), so it uses 0.9 x the observed content diagonal (max extent of
   candidate centres/endpoints/evidence pts). A legitimately huge radius on a
   page where no other candidate extends further would be mis-filtered;
   documented proxy for R1.
7. **Id namespace.** Ids are ``C<zero-padded hex counter>`` per compile pass
   (same input order => same ids). Uniqueness across the whole *document* is
   the orchestrator's job (schema validates document-level uniqueness).
"""
from __future__ import annotations

from dataclasses import dataclass
from math import hypot
from typing import Any

_MM_ROUND = 3
_MIN_RADIUS_PX = 2.0
_MIN_LINE_LENGTH_PX = 2.0
PAGE_DIAGONAL_FRACTION = 0.9
LOW_CONFIDENCE_THRESHOLD = 0.5
_MM_RADIUS_FLOOR = 0.001

_STYLE_TO_LAYER = {
    "solid": "visible",
    "dashed": "hidden",
    "dash-dot": "center",
    "dot": "construction",
}
_STYLE_TO_DASH = {
    "solid": "solid",
    "dashed": "dash",
    "dash-dot": "dashdot",
    "dot": "dot",
}

# ISO-conformant layer vocabulary (RESTRATEGY shift 5, SPEC 7), fixed order.
ISO_LAYERS: tuple[dict[str, Any], ...] = (
    {"id": "visible", "name": "Visible outlines", "kind": "main"},
    {"id": "hidden", "name": "Hidden edges", "kind": "hidden"},
    {"id": "center", "name": "Centerlines", "kind": "centerline"},
    {"id": "dimension", "name": "Dimensions", "kind": "annotation"},
    {"id": "hatch", "name": "Hatching", "kind": "hatch"},
    {"id": "text", "name": "Text", "kind": "annotation"},
    {"id": "title-block", "name": "Title block", "kind": "titleblock"},
    {"id": "construction", "name": "Construction", "kind": "construction",
     "visible": False, "exportable": False},
)


# ------------------------------------------------------------------ types ---
class ScaleInfo:
    """Pixels-per-mm scale for this page (SPEC S7).

    Attributes:
        pxPerMm: scale factor; ``None`` keeps output coords in source pixels.
        verified: ``True`` only after a user confirmed one scale reference
            (RESTRATEGY shift 3; never inferred from image DPI).
        uncertaintyPct: reported scale uncertainty in percent, optional.

    Raises:
        ValueError: on a non-positive ``pxPerMm`` or negative ``uncertaintyPct``.
    """

    __slots__ = ("pxPerMm", "verified", "uncertaintyPct")

    def __init__(self, pxPerMm: float | None = None, *, verified: bool = False,
                 uncertaintyPct: float | None = None) -> None:
        if pxPerMm is not None and (not _is_number(pxPerMm) or float(pxPerMm) <= 0):
            raise ValueError("pxPerMm must be a positive number or None")
        if uncertaintyPct is not None and (
                not _is_number(uncertaintyPct) or float(uncertaintyPct) < 0):
            raise ValueError("uncertaintyPct must be a non-negative number or None")
        self.pxPerMm: float | None = None if pxPerMm is None else float(pxPerMm)
        self.verified: bool = bool(verified)
        self.uncertaintyPct: float | None = (
            None if uncertaintyPct is None else float(uncertaintyPct))

    def __eq__(self, other: object) -> bool:
        return isinstance(other, ScaleInfo) and (
            self.pxPerMm == other.pxPerMm and self.verified == other.verified
            and self.uncertaintyPct == other.uncertaintyPct)

    def __repr__(self) -> str:
        return ("ScaleInfo(pxPerMm={}, verified={}, uncertaintyPct={})"
                .format(self.pxPerMm, self.verified, self.uncertaintyPct))


@dataclass
class CompileResult:
    """Native-schema compile output (one page, one S5 pass)."""

    entities: list[dict[str, Any]]          # schema-Entity-valid dicts
    layers: list[dict[str, Any]]            # schema-Layer-valid dicts (ISO set)
    warnings: list[str]                     # one message per condition
    provenance: dict[str, dict[str, Any]]   # entity id -> rich provenance payload
    units: str                              # "px" | "mm" shared by all entities


# ----------------------------------------------------------------- helpers --
def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _as_list(value: Any, key: str) -> list:
    """Coerce an accepted candidates value into a list (None -> empty)."""
    if value is None or value == []:
        return []
    if isinstance(value, list):
        return value
    raise TypeError("candidates[{!r}] must be a list (got {!r})"
                    .format(key, type(value).__name__))


def _first_pair(value: Any) -> list[float] | None:
    if isinstance(value, (list, tuple)) and len(value) == 2 and all(
            _is_number(v) for v in value):
        return [float(value[0]), float(value[1])]
    return None


def _unit_scale(value: float, per_mm: float | None) -> float:
    """Scale one px coordinate to mm (or leave source px untouched)."""
    if per_mm is None:
        return float(value)
    return round(float(value) * per_mm, _MM_ROUND)


def _line_length_px(cand: dict[str, Any]) -> float | None:
    p1 = _first_pair(cand.get("p1"))
    p2 = _first_pair(cand.get("p2"))
    if p1 is None or p2 is None:
        return None
    return hypot(p2[0] - p1[0], p2[1] - p1[1])


def _content_diagonal_px(cands: list[dict[str, Any]]) -> float | None:
    """Max extent of observed candidate geometry (module assumption 6)."""
    xs: list[float] = []
    ys: list[float] = []
    for cand in cands:
        if not isinstance(cand, dict):
            continue
        for pair in (cand.get("p1"), cand.get("p2")):
            pt = _first_pair(pair)
            if pt is not None:
                xs.append(pt[0])
                ys.append(pt[1])
        if _is_number(cand.get("cx")):
            xs.append(float(cand["cx"]))
        if _is_number(cand.get("cy")):
            ys.append(float(cand["cy"]))
        for pt in (cand.get("evidencePoints") or []):
            pair = _first_pair(pt)
            if pair is not None:
                xs.append(pair[0])
                ys.append(pair[1])
    if not xs or not ys:
        return None
    return hypot(max(xs), max(ys))


# ---------------------------------------------------------- geometry maps ---
def _line_geometry(cand: dict[str, Any], per_mm: float | None) -> dict[str, Any] | None:
    p1 = _first_pair(cand.get("p1"))
    p2 = _first_pair(cand.get("p2"))
    if p1 is None or p2 is None:
        return None
    return {"type": "line",
            "x1": _unit_scale(p1[0], per_mm), "y1": _unit_scale(p1[1], per_mm),
            "x2": _unit_scale(p2[0], per_mm), "y2": _unit_scale(p2[1], per_mm)}


def _circle_geometry(cand: dict[str, Any], per_mm: float | None) -> dict[str, Any] | None:
    cx, cy, r = cand.get("cx"), cand.get("cy"), cand.get("r")
    if not (_is_number(cx) and _is_number(cy) and _is_number(r)) or r <= 0:
        return None
    r_out = _unit_scale(float(r), per_mm)
    if round(r_out, _MM_ROUND) <= 0.0:
        r_out = _MM_RADIUS_FLOOR  # mm rounding floor keeps schema r > 0 valid
    return {"type": "circle", "cx": _unit_scale(float(cx), per_mm),
            "cy": _unit_scale(float(cy), per_mm), "r": round(r_out, _MM_ROUND)}


def _arc_geometry(cand: dict[str, Any], per_mm: float | None) -> dict[str, Any] | None:
    cx, cy, r = cand.get("cx"), cand.get("cy"), cand.get("r")
    start, end = cand.get("startAngleDeg"), cand.get("endAngleDeg")
    if not (_is_number(cx) and _is_number(cy) and _is_number(r) and r > 0
            and _is_number(start) and _is_number(end)):
        return None
    r_out = _unit_scale(float(r), per_mm)
    if round(r_out, _MM_ROUND) <= 0.0:
        r_out = _MM_RADIUS_FLOOR
    direction = cand.get("direction")
    # detector image-y-down default: visually clockwise (arc_fitting directionNote)
    if direction not in ("cw", "ccw"):
        direction = "cw"
    return {"type": "arc", "cx": _unit_scale(float(cx), per_mm),
            "cy": _unit_scale(float(cy), per_mm), "r": round(r_out, _MM_ROUND),
            "startAngleDeg": round(float(start), _MM_ROUND),
            "endAngleDeg": round(float(end), _MM_ROUND),
            "direction": direction}


def _source_evidence(cand: dict[str, Any], source_page_id: str) -> dict[str, Any]:
    points = cand.get("evidencePoints") or []
    pixel_ref = _first_pair(points[0]) if points else None
    return {"pageId": source_page_id, "pixelRef": pixel_ref}


def _rich_provenance(cand: dict[str, Any], stage: str, source_page_id: str,
                     units: str, confidence: float | None) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "sourcePageId": source_page_id,
        "evidencePoints": cand.get("evidencePoints") or [],
        "method": "auto-detection",
        "detectorStage": stage,
        "confidence": confidence,
        "units": units,
        "requiresCalibration": units == "px",
    }
    for key in ("residualRms", "coverageDeg"):
        value = cand.get(key)
        if _is_number(value):
            payload[key] = float(value)
    if cand.get("styleClass") is not None:
        payload["styleClass"] = cand["styleClass"]
    return payload


# ----------------------------------------------------------------- compiler -
def compile_candidates(candidates: dict[str, list], *, source_page_id: str,
                       scale: ScaleInfo | None = None) -> CompileResult:
    """Compile raw S5 candidate dicts into native-schema entity dicts.

    Args:
        candidates: ``{"lines": [...], "circles": [...], "arcs": [...]}``;
            unknown keys tolerated and ignored, missing/None keys = empty,
            malformed candidates dropped with a warning.
        source_page_id: stable id of the source page (provenance payload).
        scale: ``ScaleInfo``; ``None`` or ``pxPerMm is None`` keeps coordinates
            in source pixels and flags every entity requiresCalibration.

    Returns:
        ``CompileResult`` -- module docstring documents friction/assumptions.
    """
    if not isinstance(candidates, dict):
        raise TypeError("candidates must be a dict keyed by 'lines'/'circles'/'arcs'")
    if scale is not None and not isinstance(scale, ScaleInfo):
        raise TypeError("scale must be a ScaleInfo instance or None")

    scale = scale or ScaleInfo()  # explicit None pxPerMm behaves like scale=None
    units = "mm" if scale.pxPerMm is not None else "px"
    per_mm = scale.pxPerMm

    merged: list[tuple[dict[str, Any] | object, str]] = [
        (c, "lines") for c in _as_list(candidates.get("lines"), "lines")]
    merged += [(c, "circles") for c in _as_list(candidates.get("circles"), "circles")]
    merged += [(c, "arcs") for c in _as_list(candidates.get("arcs"), "arcs")]
    diag = _content_diagonal_px([c for c, _ in merged if isinstance(c, dict)])

    warnings: list[str] = []
    if units == "px":
        warnings.append("missing-scale: scale calibration (S7) is absent; output coordinates "
                        "are SOURCE PIXELS and require calibration before dimensional output")
    elif not scale.verified:
        warnings.append("unverified-scale: pxPerMm={} is not user-verified; mm values are "
                        "provisional until one scale reference is confirmed".format(scale.pxPerMm))

    dropped: dict[str, int] = {"zero-length": 0, "tiny-radius": 0,
                               "oversized-radius": 0, "malformed": 0}
    entities: list[dict[str, Any]] = []
    provenance: dict[str, dict[str, Any]] = {}
    serial = 0
    low_conf = 0
    no_conf = 0

    for cand, stage in merged:
        if stage == "lines":
            style = cand.get("styleClass") if isinstance(cand, dict) else None
            length_px = _line_length_px(cand) if isinstance(cand, dict) else None
            if length_px is None:
                dropped["malformed"] += 1
                continue
            if length_px < _MIN_LINE_LENGTH_PX:
                dropped["zero-length"] += 1
                continue
            geometry = _line_geometry(cand, per_mm)
            style = style if style in _STYLE_TO_LAYER else "solid"
            layer = _STYLE_TO_LAYER[style]
            dash = _STYLE_TO_DASH[style]
        else:
            radius = cand.get("r") if isinstance(cand, dict) else None
            if not _is_number(radius) or radius <= 0:
                dropped["malformed"] += 1
                continue
            if radius < _MIN_RADIUS_PX:
                dropped["tiny-radius"] += 1
                continue
            if diag is not None and radius > PAGE_DIAGONAL_FRACTION * diag:
                dropped["oversized-radius"] += 1
                continue
            geometry = (_circle_geometry(cand, per_mm) if stage == "circles"
                        else _arc_geometry(cand, per_mm))
            if geometry is None:
                dropped["malformed"] += 1
                continue
            style = cand.get("styleClass")
            layer = "visible"
            dash = _STYLE_TO_DASH.get(style, "solid")

        eid = "C{:04x}".format(serial)
        serial += 1
        confidence = _clamp01(cand.get("confidence"))
        entity: dict[str, Any] = {
            "id": eid,
            "type": geometry["type"],
            "geometry": geometry,
            "layerId": layer,
            "stroke": {"dash": dash},
            "reviewStatus": "pending",  # never driving without user approval (SPEC 2.2)
            "sourceEvidence": _source_evidence(cand, source_page_id),
            "provenance": {"origin": "detect"},
            "constraints": [],
        }
        if layer == "construction":
            entity["construction"] = True
        if confidence is not None:
            entity["confidence"] = confidence
            if confidence < LOW_CONFIDENCE_THRESHOLD:
                low_conf += 1
        else:
            no_conf += 1
        entities.append(entity)
        provenance[eid] = _rich_provenance(cand, stage, source_page_id, units, confidence)

    for cls, label in (
            ("zero-length", "zero-length line candidate(s) (length < 2 px)"),
            ("tiny-radius", "tiny-radius candidate(s) (radius < 2 px)"),
            ("oversized-radius",
             "oversized-radius candidate(s) (radius > 0.9 x observed content diagonal)"),
            ("malformed", "malformed candidate(s) (missing required numeric fields)")):
        if dropped[cls]:
            warnings.append("filter: dropped {} {}".format(dropped[cls], label))
    if entities:
        warnings.append(
            "confidence: {} of {} emitted entities carry confidence < {} ({} entities have "
            "no reported confidence)".format(low_conf, len(entities),
                                             LOW_CONFIDENCE_THRESHOLD, no_conf))
    warnings.append("provenance: {} pending auto-detected entities emitted with "
                    "source-px evidence links".format(len(entities)))

    return CompileResult(entities=entities,
                         layers=[dict(layer) for layer in ISO_LAYERS],
                         warnings=warnings, provenance=provenance, units=units)


def _clamp01(value: Any) -> float | None:
    """Detector confidence, clamped into [0, 1]; None when unknown."""
    if _is_number(value):
        return float(min(1.0, max(0.0, value)))
    return None
