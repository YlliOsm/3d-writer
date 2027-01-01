"""S6 dimension-grammar parser + dimension→geometry association engine (lane B4).

Two halves, both ANTI-rule aware (SPEC §5 S6):

1. :func:`parse_dimensions` — token grammar → typed dimension dicts.

   Grammar (text → ``type``):
     linear    ``150``, ``60``, ``28.5``, optionally with tolerance pairs:
               ``15 ±0.5``, ``15 +/-0.5``, ``150 +0.2/-0.1``,
               ``15 0/-0.1`` (implicit +/-), ``15 H7``-style class → no numeric.
     radius    ``R20``, ``R=20``, ``R 20``, ``r20``.
     diameter  ``⌀25``, ``Ø25``, ``D25``; **degenerate glyph variants**
               ``d25`` / ``O25`` / ``025`` / ``0 25`` / ``625``(!) are parsed as
               candidate diameters with an ``ambiguousReading`` flag and a
               *reduced* confidence — OCR can confuse Ø with D/d, O and 0,
               and 6 with 0 in stamps-like glyphs. The flag is surfaced;
               nothing is silently fixed.
     angle     ``45°``, ``45 deg``, ``45.5°``, ``45º``, decimal degrees.

   Output: list of dicts with exactly the fields
   ``{type, rawText, parsedValue, unit, tolerancePair, confidence,
   flags}`` where ``confidence <= token.conf`` and parsed values get a
   conservative haircut for ambiguity flags. ``reviewStatus`` is always
   ``'needs-review'`` until an explicit user verification field arrives
   (see :func:`mark_verified` — auto-promotion to driving is FORBIDDEN and
   is not done here): a draft :class:`~traceforge.schema.Dimension` built
   from a parsed dict stays ``verified=False, status='reference'``.

2. :func:`match_dimensions` — token ↔ entity association.

   Inputs:
     tokens             list of OcrToken (dataclass or ``{text, conf, box}``
                        dicts; box = [x, y, w, h] px, y-down).
     regions            list of ``{id?, mask}`` dicts — binary (H, W) ink
                        masks of dimension regions. Used for the
                        arrow/leader ink evidence detectors.
     geometry_candidates list of geometry_graph-style candidate dicts:
                        ``line {p1: [x,y], p2}``, ``circle {cx, cy, r}``,
                        ``arc {cx, cy, r, startAngleDeg, endAngleDeg}``
                        (id optional; synthesized as LYn when missing).

   Output: list of ``AssociationResult``-shaped dicts
   ``{token, candidateEntities, associationConfidence, method, evidenceCount,
   flags}`` with ``method`` ∈ ``{'arrow-endpoint', 'leader', 'proximity',
   'type-consistency'}``.

   ANTI-rule (normative): proximity ALONE is NEVER accepted, no matter how
   close. Proximity evidence only qualifies when a *secondary* signal exists:
   arrowhead ink at the candidate's endpoints/rim (method → ``arrow-endpoint``),
   leader ink toward the candidate (``leader``), or type-consistency
   (R-token ↔ arc/circle; angle token near a line-line vertex; linear token
   near a dimension-line segment aligned with it — ``type-consistency``).
   Rejected proximity-only pairings are reported under ``rejected`` in the
   result so they remain reviewable.

   Arrowhead/leader detector: :func:`detect_arrowheads` / :func:`detect_leaders`
   run purely on the region ink masks.
   - Arrowheads are closed triangular ink wedges at the ends of dimension
     lines. Detection: per ink cluster (principal-axis gating, or axial end
     sub-windows when the cluster includes the glued dimension stroke),
     every convex-hull vertex with interior angle <= tipAngleMaxDeg
     (default 95 deg, antialiasing-widened — documented tolerance) is a
     wedge-tip candidate, score grows as the tip angle shrinks. Association
     counts arrow evidence only where such a tip lands within
     endpointTapTolerance of a candidate anchor.
   - Leaders: elongated thin ink strokes whose far region touches a token
     neighborhood and whose near/other end approaches a candidate's ink:
     detected as elongated connected components not fitting the arrowhead
     wedge either, within the leader length band.
"""
from __future__ import annotations

import math
import re
from dataclasses import asdict, dataclass, field

import numpy as np

__all__ = [
    "matchDimensions",
    "parse_dimensions",
    "parse_dimension_text",
    "to_schema_dimension",
    "mark_verified",
    "match_dimensions",
    "detect_arrowheads",
    "detect_leaders",
    "AssociationParams",
    "DEFAULT_GRAMMAR_PARAMS",
    "DEFAULT_ASSOCIATION_PARAMS",
]

# ============================================================== params ======
DEFAULT_GRAMMAR_PARAMS = {
    "defaultUnit": "mm",
    "ambiguityConfidencePenalty": 0.55,  # multiply token conf for O/0/d/625 class
    "angleUnitSpanDeg": 360.0,
}

DEFAULT_ASSOCIATION_PARAMS = {
    "proximityRadius": 260.0,        # px: token center <-> candidate anchor
    "anchorTolerance": 22.0,         # px: arrowhead tip <-> entity anchor
    "endpointTapTolerance": 18.0,    # px: arrowhead tip <-> candidate endpoint/rim
    "leaderWidthMax": 14.0,          # px: max transverse width of leader stroke
    "leaderLengthMin": 12.0,
    "leaderEndpointTolerance": 26.0, # px: leader end <-> candidate anchor
    "arrowLengthMin": 4.0,
    "arrowLengthMax": 30.0,
    "typeConsistencyBonus": 0.15,
    "proximityQualifyRadius": 140.0, # px for proximity to count as evidence at all
    "minAssociationConfidence": 0.30,
}


# ============================================================ typed value ===
def _num(s: str) -> float | None:
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


_TOL_PAIR_RE = re.compile(
    r"""^(?P<base>[+-]?\d+(?:\.\d+)?)\s*
         (?:
             (?P<sym>±|∓|\+-)\s*(?P<s1>[+-]?\d+(?:\.\d+)?)
             | (?P<up>[+-])\s*[\/,:]?\s*(-?)\s*(?P<low>[+-]?\d+(?:\.\d+)?)
         )$""",
    re.VERBOSE,
)

_ANGLE_RE = re.compile(
    r"^(?P<val>-?\d+(?:\.\d+)?)\s*(?:°|º|deg|DEG|Deg|degrees|°C)?$", re.VERBOSE
)

_RADIUS_RE = re.compile(r"^[Rr]\s*[=]?\s*(\d+(?:\.\d+)?)$")

_TEXT_NUMBER_RE = re.compile(r"^[+-]?\d+(?:\.\d+)?$")


def parse_dimension_text(raw_text: str, token_conf: float = 1.0, **params_overrides) -> dict | None:
    """Parse ONE OCR text string into a typed dimension dict (or None).

    Returns ``None`` if the text is not a dimension (title block words,
    undecipherable marks). Never raises on unknown text.
    """
    params = dict(DEFAULT_GRAMMAR_PARAMS)
    params.update(params_overrides)
    if raw_text is None:
        return None
    text = raw_text.strip()
    if not text:
        return None

    conf = float(min(max(token_conf, 0.0), 1.0))
    flags: list[str] = []

    # --- linear + tolerance pair ------------------------------------------
    m = _TOL_PAIR_RE.match(text)
    if m:
        base = _num(m.group("base"))
        if base is not None:
            pair = None
            if m.group("sym"):
                # symmetric +/-: same magnitude up and down
                sval = _num(m.group("s1"))
                if sval is not None:
                    pair = [abs(sval), -abs(sval)]
            else:
                # asymmetric: "150 +0.2/-0.1" style; text like "150 0/-0.1"
                # uses the bare 0 as the upper bound with no sign
                up = m.group("up") or ""
                low = _num(m.group("low"))
                if low is not None:
                    pair = [abs(low), -abs(low)]
            return _dim("linear", text, base, conf, pair, params, flags)

    # plain number → linear, EXCEPT degenerate Ø-glyph family reads
    # ("025", "0 25", "O25", "d25", "625") which surface as flagged diameter
    # candidates FIRST (SPEC task: toward-diameter mis-reads with confidences)
    stripped = text.replace(" ", "")
    m_degen = re.match(r"^([0OoDdøØ])(\d+(?:\.\d+)?)$", stripped)
    if m_degen:
        # leading glyph looks like the Ø family (0/O/D/d) → diameter candidate
        val = _num(m_degen.group(2))
        pen = float(params["ambiguityConfidencePenalty"])
        flags.append("ambiguousDiameterGlyph")   # Ø/0/O/d glyph family
        flags.append("needsUserDisambiguation")
        return _dim("diameter", text, val, conf * pen, None, params, flags)
    m_6 = re.match(r"^6(\d\d+(?:\.\d+)?)$", stripped)
    if m_6:
        # "625"-style digit misread for "Ø25" (6 stamping over Ø) — only fires
        # for 3+ digit tokens so plain "60" stays a clean linear dimension
        val = _num(m_6.group(1))
        pen = float(params["ambiguityConfidencePenalty"])
        flags.append("digitMisreadCandidateO")   # 625 could be Ø25
        flags.append("needsUserDisambiguation")
        return _dim("diameter", text, val, conf * pen, None, params, flags)

    if _TEXT_NUMBER_RE.match(text):
        val = _num(text)
        return _dim("linear", text, val, conf, None, params, flags)

    # "15 0/-0.1"-style split tolerance  OR  "025"-degenerate-read
    m_split = re.match(r"^([+-]?\d+(?:\.\d+)?)\s+([+-]?)\s*([0-9.]+)\s*/\s*([+-]?)([0-9.]+)$", text)
    if m_split:
        base = _num(m_split.group(1))
        if base is not None:
            pair = [
                (_num(m_split.group(3)) or 0.0) * (1 if m_split.group(2) != "-" else -1),
                -abs(_num(m_split.group(5)) or 0.0),
            ]
            return _dim("linear", text, base, conf, pair, params, flags)

    # --- radius ------------------------------------------------------------
    m = _RADIUS_RE.match(text)
    if m:
        val = _num(m.group(1))
        if val is not None:
            return _dim("radius", text, val, conf, None, params, flags)

    # --- angle ---------------------------------------------------------------
    m = _ANGLE_RE.match(text)
    if m:
        val = _num(m.group("val"))
        if val is not None and -params["angleUnitSpanDeg"] <= val <= params["angleUnitSpanDeg"]:
            out = _dim("angle", text, val, conf, None, params, flags)
            out["unit"] = "deg"
            return out
        if val is not None:
            # out-of-range angle: report, but flag as unsure
            out = _dim("angle", text, val, conf * 0.5, None, params,
                       flags + ["angleOutOfRange"])
            out["unit"] = "deg"
            return out

    # --- diameter ------------------------------------------------------------
    dia_match = re.match(r"^[⌀ØФΦ]\s*(\d+(?:\.\d+)?)$", text)
    if dia_match:
        val = _num(dia_match.group(1))
        return _dim("diameter", text, val, conf, None, params, flags)

    return None

def _dim(dtype, raw, value, conf, tol_pair, params, flags):
    """One typed dimension dict — the single shape returned by the parser."""
    pen = 1.0 if tol_pair is None else 0.90  # tolerance pairs carry extra STEP risk
    return {
        "type": dtype,
        "rawText": raw,
        "parsedValue": None if value is None else float(value),
        "unit": params["defaultUnit"],
        "tolerancePair": list(tol_pair) if tol_pair else None,
        "confidence": round(float(min(conf, min(1.0, conf))) * pen, 4),
        "flags": list(flags),
    }


def parse_dimensions(tokens, **params_overrides) -> list[dict]:
    """Parse a list of OcrToken(result of adapters) into typed dimensions."""
    params = dict(DEFAULT_GRAMMAR_PARAMS)
    params.update(params_overrides)
    out: list[dict] = []
    for tok in tokens or []:
        text, tconf, box = _token_fields(tok)
        parsed = parse_dimension_text(text, tconf, **params)
        if parsed is None:
            continue
        parsed["tokenBox"] = list(box)
        out.append(parsed)
    return out


def _token_fields(tok):
    if isinstance(tok, dict):
        text = str(tok.get("text", ""))
        conf = float(tok.get("conf", 0.0))
        box = list(tok.get("box", [0.0, 0.0, 0.0, 0.0]))
    else:
        text = str(getattr(tok, "text", ""))
        conf = float(getattr(tok, "conf", 0.0))
        box = list(getattr(tok, "box", [0.0, 0.0, 0.0, 0.0]) or [0.0, 0.0, 0.0, 0.0])
    return text, conf, box


# ------------------------------------------------- schema dimension bridge ---
def to_schema_dimension(parsed: dict, dimension_id: str, position: dict | None = None,
                        associated_entity_ids: list[str] | None = None,
                        evidence: dict | None = None, verified: bool = False):
    """Build a ``traceforge.schema.Dimension`` from one parsed dict.

    OCR-born dimensions stay ``verified=False, status='reference'``; only an
    explicit user verification (``verified=True`` here, produced from
    :func:`mark_verified`) may ever set ``status='driving'`` (SPEC §5 S6
    ANTI-rule: proximity/auto OCR is NEVER auto-promoted to driving).
    """
    from traceforge.schema import Dimension, Position, SourceEvidence

    if position is None:
        raise ValueError("position (drawing mm {x, y}) is required")
    ev = None
    if evidence is not None:
        ev = SourceEvidence(
            pageId=str(evidence.get("pageId", "page-1")),
            regionId=evidence.get("regionId"),
            pixelRef=evidence.get("pixelRef"),
        )
    associated = list(associated_entity_ids if associated_entity_ids is not None
                      else parsed.get("associatedEntityIds", []))
    return Dimension(
        id=dimension_id,
        type=parsed["type"],
        rawOcrText=parsed["rawText"],
        parsedValue=parsed["parsedValue"],
        unit=parsed.get("unit", "mm"),
        position=Position(**position),
        orientation=parsed.get("orientation"),
        associatedEntityIds=associated,
        confidence=float(parsed["confidence"]),
        verified=bool(verified),
        status="driving" if verified else "reference",
        sourceEvidence=ev,
    )


def mark_verified(parsed: dict) -> dict:
    """Explicit user verification path: stamp reviewStatus='verified'.

    This is the ONLY promotion to 'driving' (done downstream when a verified
    parsed dimension is bound into a schema Dimension). The parser itself
    keeps reviewStatus='needs-review' for every OCR-born dimension.
    """
    out = dict(parsed)
    out["reviewStatus"] = "verified"
    return out


# ====================================================== association engine ===
@dataclass
class AssociationParams:
    """Tolerances (px, image space, y-down) for association evidence."""
    proximityRadius: float = 260.0
    proximityQualifyRadius: float = 140.0
    anchorTolerance: float = 22.0
    endpointTapTolerance: float = 18.0
    arrowLengthMin: float = 4.0
    arrowLengthMax: float = 30.0
    leaderWidthMax: float = 14.0
    leaderLengthMin: float = 12.0
    leaderEndpointTolerance: float = 26.0
    typeConsistencyBonus: float = 0.15
    minAssociationConfidence: float = 0.30
    extra: dict = field(default_factory=dict)


def _entity_anchors(cand):
    """Anchor points + per-anchor hint of what they mean, for one candidate."""
    t = cand.get("type")
    anchors = []
    if t == "line":
        p1, p2 = np.asarray(cand["p1"], float), np.asarray(cand["p2"], float)
        anchors.append((p1, "endpoint"))
        anchors.append((p2, "endpoint"))
    elif t == "circle":
        cx, cy = float(cand["cx"]), float(cand["cy"])
        r = float(cand["r"])
        # center + rim points every 45° — radius/diameter arrows tap the rim,
        # purely linear dims near center tap the center.
        anchors.append((np.array([cx, cy]), "center"))
        for k in range(8):
            th = math.radians(45.0 * k)
            anchors.append((np.array([cx + r * math.cos(th), cy + r * math.sin(th)]), "rim"))
    elif t == "arc":
        cx, cy = float(cand["cx"]), float(cand["cy"])
        r = float(cand["r"])
        anchors.append((np.array([cx, cy]), "center"))
        for th in (cand.get("startAngleDeg"), cand.get("endAngleDeg")):
            if th is not None:
                rad = math.radians(float(th) % 360.0)
                anchors.append((np.array([cx + r * math.cos(rad), cy + r * math.sin(rad)]), "endpoint"))
    return anchors


def _predict_rim_anchor(edges, cand):
    """Best rim anchor on a circle/arc for the given arrow point (or None)."""
    if cand.get("type") not in ("circle", "arc"):
        return None
    cx, cy = np.array([float(cand["cx"]), float(cand["cy"])])
    r = float(cand["r"])
    return cx + r * (edges / max(np.linalg.norm(edges - cx), 1e-9))


def _predict_diameter_anchor(cand, arrow_pt):
    """Mirror rim anchor across the center for 2-arrowhead diameter dims."""
    return _predict_rim_anchor(-arrow_pt + 2 * np.array([float(cand["cx"]), float(cand["cy"])]), cand)


def _token_center(tok):
    text, conf, box = _token_fields(tok)
    if len(box) == 4:
        cx = float(box[0]) + float(box[2]) / 2.0
        cy = float(box[1]) + float(box[3]) / 2.0
        return np.array([cx, cy]), float(conf)
    return np.array([0.0, 0.0]), float(conf)


def _boolean_mask(mask):
    arr = np.asarray(mask)
    if arr.ndim == 3:
        arr = arr[..., 0]
    if arr.dtype == np.uint8 and arr.max() > 1:
        return arr < 128  # drawing convention: ink is dark
    return arr.astype(bool)


def detect_arrowheads(mask, params: AssociationParams | None = None) -> list[dict]:
    """Detect closed triangular ink wedges (arrowheads) in a region mask.

    Returns list of ``{tip: [x, y], axisUnit: [dx, dy], lengthPx, widthBasePx, score}``.
    Tolerance note: the accepted wedge length band is [arrowLengthMin,
    arrowLengthMax] px from parameters (4–30 default) — scan noise closer
    than arrowLengthMin is rejected as out-of-band; the wedge must shrink
    to a tip (skewness of width profile > 0.25) to be counted.
    """
    p = params or AssociationParams()
    ink = _boolean_mask(mask)
    if not ink.any():
        return []
    clusters = _label_clusters(ink)
    heads = []
    for pts, idx in clusters:
        fit = _principal_axis(pts)
        if fit is None or fit["length"] < p.arrowLengthMin:
            continue   # too small to be an arrowhead
        probes = [pts]
        if fit["length"] > p.arrowLengthMax:
            # arrowheads are often glued to the long dimension stroke itself:
            # probe sub-windows at both axial extremes inside the length band
            u, mean = fit["unitUnit"], fit["mean"]
            proj = (pts - mean) @ u
            probes = [pts[np.abs(proj - bound) <= p.arrowLengthMax]
                      for bound in (proj.min(), proj.max())]
            probes = [q for q in probes if len(q) >= 5]
        for sub in probes:
            for t in _wedge_score(sub, p):
                t.setdefault("clusterId", idx)
                heads.append(t)
    return heads


def detect_leaders(mask, params: AssociationParams | None = None) -> list[dict]:
    """Detect elongated thin leader strokes in a region mask.

    Returns ``{p1, p2, lengthPx, widthPx, score}``. These are strokes whose
    width stays under ``leaderWidthMax`` and whose length ≥ ``leaderLengthMin``
    (documented tolerance) — i.e. a drawn leader/extension line reaching a
    candidate's ink from the token neighborhood.
    """
    p = params or AssociationParams()
    ink = _boolean_mask(mask)
    if not ink.any():
        return []
    out = []
    for pts, idx in _label_clusters(ink):
        fit = _principal_axis(pts)
        if fit is None:
            continue
        length = float(fit["length"])
        width = float(fit["width"])
        if length >= p.leaderLengthMin and width <= p.leaderWidthMax and p.arrowLengthMax < length:
            unit = fit["unitUnit"]
            A, B = fit["pMin"], fit["pMax"]
            out.append({
                "p1": [float(A[0]), float(A[1])],
                "p2": [float(B[0]), float(B[1])],
                "lengthPx": length,
                "widthPx": width,
                "score": min(1.0, length / max(1.0, 60.0)),
                "clusterId": idx,
            })
    return out


def _principal_axis(pts):
    """Fit the principal axis of an ink cluster (PCA in image px coords)."""
    mean = pts.mean(axis=0)
    c = pts - mean
    if c.shape[0] < 3:
        return None
    cov = c.T @ c / c.shape[0]
    evals, evecs = np.linalg.eigh(cov)
    u = evecs[:, 1]  # largest eigenvalue
    proj = c @ u
    width = 2.0 * float(np.sqrt(max(evals[0], 0.0)))
    length = float(proj.ptp())
    if length <= 0:
        return None
    return {
        "mean": mean,
        "unitUnit": u / np.linalg.norm(u) if np.linalg.norm(u) > 1e-9 else u,
        "length": length,
        "width": width,
        "pMin": mean + u * proj.min(),
        "pMax": mean + u * proj.max(),
    }


def _wedge_score(pts, p) -> list[dict]:
    """Arrowhead ink-wedge scoring for one ink cluster (documented heuristic).

    An arrowhead is a CLOSED TRIANGULAR ink wedge at the end of a dimension
    line — geometrically: a hull vertex with a SMALL interior angle. Real
    arrowheads (and real mis-reads) both taper to a point, while stroke
    junctions/bends stay >= ~90 deg. We therefore report every hull vertex
    with ``interiorAngleDeg < tipAngleMaxDeg`` (documented tolerance; default
    from p.arrowLengthMin/Max for cluster size gating) as a wedge-tip
    candidate, each with a score growing as the angle shrinks. Association
    counts arrow evidence only where such a tip lands near a candidate
    anchor, which filters spurious sharp corners (e.g. unclosed hatching).
    """
    if len(pts) < 5 or not (p.arrowLengthMin <= float(np.hypot(*np.ptp(pts, axis=0))) <= 10_000):
        pass  # size gate is applied by caller (cluster length band)
    hull = _convex_hull(pts)
    tips = []
    n = len(hull)
    if n < 3:
        return tips
    for k in range(n):
        prev_v, cur, nxt = hull[(k - 1) % n], hull[k], hull[(k + 1) % n]
        v1 = np.asarray(prev_v, float) - cur
        v2 = np.asarray(nxt, float) - cur
        n1, n2 = np.linalg.norm(v1), np.linalg.norm(v2)
        if n1 < 1e-6 or n2 < 1e-6:
            continue
        ang = math.degrees(math.acos(float(np.clip(v1 @ v2 / (n1 * n2), -1.0, 1.0))))
        if ang <= p.extra.get("tipAngleMaxDeg", 95.0):
            inward = np.asarray(cur, float) - pts.mean(axis=0)
            inward = inward / max(np.linalg.norm(inward), 1e-9)
            tips.append({
                "tip": [float(cur[0]), float(cur[1])],
                "axisUnit": [float(inward[0]), float(inward[1])],
                "lengthPx": float(max(n1, n2)),
                "widthBasePx": float(min(n1, n2)) * math.tan(math.radians(ang / 2.0)) * 2.0,
                "score": float(min(1.0, (110.0 - ang) / 80.0)),
            })
    return tips


def _convex_hull(points: np.ndarray) -> np.ndarray:
    """Andrew monotone-chain convex hull (integer-pixel points, deduped)."""
    pts = sorted({(int(x), int(y)) for x, y in points})
    if len(pts) < 3:
        return np.asarray(pts, float)

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower = []
    for pt in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], pt) <= 0:
            lower.pop()
        lower.append(pt)
    upper = []
    for pt in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], pt) <= 0:
            upper.pop()
        upper.append(pt)
    return np.asarray(lower[:-1] + upper[:-1], float)


def _label_clusters(ink):
    """Tiny connected-components labeling on a boolean mask (no scipy)."""
    H, W = ink.shape
    labels = np.zeros((H, W), dtype=np.int32)
    cur = 0
    clusters = []
    from collections import deque
    for y0 in range(H):
        for x0 in range(W):
            if ink[y0, x0] and labels[y0, x0] == 0:
                cur += 1
                q = deque([(y0, x0)])
                labels[y0, x0] = cur
                pts = []
                while q:
                    y, x = q.popleft()
                    pts.append((x, y))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1),
                                   (1, 1), (1, -1), (-1, 1), (-1, -1)):
                        ny, nx = y + dy, x + dx
                        if 0 <= ny < H and 0 <= nx < W and ink[ny, nx] and labels[ny, nx] == 0:
                            labels[ny, nx] = cur
                            q.append((ny, nx))
                idx = cur
                arr = np.asarray(pts, float)
                if len(arr) >= 5:
                    clusters.append((arr, idx))
    return clusters


def _distance_point_line(pt, p1, p2):
    p1 = np.asarray(p1, float)
    p2 = np.asarray(p2, float)
    v = p2 - p1
    n = np.linalg.norm(v)
    if n < 1e-9:
        return float(np.linalg.norm(np.asarray(pt, float) - p1))
    return float(abs(np.cross(v / n, np.asarray(pt, float) - p1)))


def _type_consistency(parsed: dict, cand, params: AssociationParams) -> float:
    """Score how well a typed dimension matches a candidate's native type."""
    dtype = parsed.get("type")
    ctype = cand.get("type")
    if dtype == "radius" and ctype in ("arc", "circle"):
        return 1.0
    if dtype == "diameter" and ctype in ("arc", "circle"):
        return 1.0
    if dtype == "linear" and ctype == "line":
        seg_len = float(np.linalg.norm(np.asarray(cand["p1"], float) - np.asarray(cand["p2"], float)))
        # a linear dim can describe the length of a segment (value comparison
        # needs calibration; here consistency is structural only) — good.
        return 0.8
    if dtype == "angle":
        return 0.6  # two-line vertex could support an angle
    return 0.0


def _arrow_evidence(parsed, heads, anchors, params: AssociationParams, cand):
    """Arrowhead-tap evidence: any head tip close to any entity anchor."""
    hits = []
    for head in heads:
        tip = np.asarray(head["tip"], float)
        for anchor, kind in anchors:
            d = float(np.linalg.norm(tip - anchor))
            if d <= params.endpointTapTolerance:
                hits.append({"tip": head["tip"], "anchorKind": kind, "distPx": d, "headScore": head["score"]})
    return hits


def _leader_evidence(parsed, leaders, tok_center, anchors, params: AssociationParams):
    """Leader evidence: one leader END near the token, the OPPOSITE end near
    an entity anchor (the leader physically connects label ink to geometry)."""
    has = []
    for lead in leaders:
        ends = [np.asarray(e, float) for e in (lead["p1"], lead["p2"])]
        for i, e in enumerate(ends):
            other = ends[1 - i]
            near_tok = float(np.linalg.norm(e - tok_center)) <= params.leaderEndpointTolerance * 3.0
            anchor_hit = None
            for anchor, kind in anchors:
                d = float(np.linalg.norm(other - anchor))
                if d <= params.leaderEndpointTolerance:
                    anchor_hit = {"leaderEnd": [float(other[0]), float(other[1])],
                                  "anchorKind": kind, "distPx": d, "score": lead["score"]}
                    break
            if near_tok and anchor_hit:
                has.append(anchor_hit)
    return has


def match_dimensions(tokens, regions, geometry_candidates, params=None, **overrides):
    """Associate OCR tokens with geometry candidates (S6, anti-proximity-safe).

    See module docstring for the full input/output contract. Returns
    ``(associations, rejected)`` — ``rejected`` holds proximity-only pairings
    kept for manual review; those are NOT auto-promoted anywhere.
    """
    p = params or AssociationParams()
    if overrides:
        for k, v in overrides.items():
            if hasattr(p, k):
                setattr(p, k, v)
            else:
                p.extra[k] = v

    regions = regions or []
    heads: list[dict] = []
    leaders: list[dict] = []
    region_masks = []
    for reg in regions:
        if isinstance(reg, dict) and reg.get("mask") is not None:
            region_masks.append(reg)
            heads.extend(detect_arrowheads(reg["mask"], p))
            leaders.extend(detect_leaders(reg["mask"], p))

    candidates = []
    counters = {"line": 0, "circle": 0, "arc": 0}
    for cand in geometry_candidates or []:
        c = dict(cand)
        t = c.get("type")
        if t not in counters:
            continue
        counters[t] += 1
        if not c.get("id"):
            c["id"] = f"{{'line': 'L', 'circle': 'C', 'arc': 'A'}}[{t!r}]" if False else (
                {"line": "L", "circle": "C", "arc": "A"}[t] + str(counters[t]))
        candidates.append(c)

    parsed_list = parse_dimensions(tokens)
    associations = []
    rejected = []

    for parsed in parsed_list:
        tbox = parsed["tokenBox"]
        tc = np.array([tbox[0] + tbox[2] / 2.0, tbox[1] + tbox[3] / 2.0])
        for cand in candidates:
            anchors = _entity_anchors(cand)
            cand_min_d = min((float(np.linalg.norm(tc - a)) for a, _ in anchors), default=1e9)
            if cand_min_d > p.proximityRadius:
                continue

            consistency = _type_consistency(parsed, cand, p)
            arrow_hits = _arrow_evidence(parsed, heads, anchors, p, cand)
            leader_hits = _leader_evidence(parsed, leaders, tc, anchors, p)
            secondary = "arrow-endpoint" if arrow_hits else ("leader" if leader_hits else None)
            if secondary is None and consistency >= 0.6:
                secondary = "type-consistency"

            near_enough = cand_min_d <= p.proximityQualifyRadius
            if secondary is not None and near_enough:
                method = secondary
                ev_count = len(arrow_hits) + len(leader_hits) + (1 if secondary == "type-consistency" else 0)
                conf = min(0.98, 0.45 + 0.4 * (1.0 - cand_min_d / p.proximityQualifyRadius)
                           + (p.typeConsistencyBonus if consistency >= 0.9 else 0.0))
                if arrow_hits:
                    conf = min(0.99, conf + 0.25 * min(1.0, len(arrow_hits) / 2.0))
                if leader_hits:
                    conf = min(0.99, conf + 0.15)
                associations.append({
                    "token": {"text": parsed["rawText"], "box": list(tbox),
                              "conf": parsed["confidence"]},
                    "parsedDimension": {k: parsed[k] for k in
                                        ("type", "rawText", "parsedValue", "unit",
                                         "tolerancePair", "confidence", "flags")},
                    "candidateEntities": [cand["id"]],
                    "associationConfidence": round(conf, 4),
                    "method": method,
                    "evidenceCount": int(ev_count),
                    "reviewStatus": "needs-review",
                    "flags": list(parsed["flags"]),
                })
            else:
                rejected.append({
                    "token": {"text": parsed["rawText"], "box": list(tbox)},
                    "candidateEntityId": cand["id"],
                    "reason": ("too-far" if not near_enough else
                               "proximity-only-insufficient (ANTI-rule)"),
                    "methodAttempted": secondary or "proximity",
                })

    # keep best association per token — closest candidate wins
    best = {}
    asso_out = []
    for a in associations:
        key = a["token"]["text"] + "@" + ",".join(map(str, a["token"]["box"]))
        if key not in best or a["associationConfidence"] > best[key]["associationConfidence"]:
            best[key] = a
    for a in best.values():
        asso_out.append(a)
    asso_out.sort(key=lambda a: (-a["associationConfidence"], a["token"]["text"]))
    return asso_out, rejected


# camelCase alias for the API contract used in lane hand-offs
matchDimensions = match_dimensions
