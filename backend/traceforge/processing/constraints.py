"""Constraint hypotheses + promotion ladder (LANE R4-CONSTRAINTS).

Lives strictly over the EXISTING geometry graph output
(:mod:`traceforge.processing.geometry_graph`  -  its build_geometry_graph
schema (entities / endpoints / adjacency / sharedEndpoints / relations)
is the input contract of every function below; see the graph module's
docstring for the exact node/relation payloads). This module is io-free
and deterministic: same graph + same user evidence -> byte-identical
result document. NO solver, NO persistence, NO mutation of geometry.

Normative excerpt (SPEC sec. 2.2, verbatim):
    2. **Separate observation from interpretation:** (1) source evidence  - 
    pixels/edges/source coords; (2) candidate geometry; (3) design intent  - 
    dimensions/relationships/parameters; (4) output geometry. Scanned line =
    evidence, not proof. Radius label = hypothesis until verified;
    user-confirmed dimension may become driving constraint.

and the paired SPEC sec. 5/S8 priority ladder (verbatim):
    1 explicit user dims/constraints -> 2 user-approved relationships ->
    3 verified annotations -> 4 high-confidence inferred -> 5 unconstrained
    image-fit. Never promote uncertain OCR or pixel fit to design intent
    without showing the user.

Consequence enforced here (red line): **suggestion level is the ceiling**
for any hypothesis derived from geometric evidence alone. Nothing in this
module ever produces a driving/hard constraint unless the caller explicitly
supplies user evidence of kind ``user-approval`` for that exact hypothesis
(:func:`promote_from_user_evidence`). A user dimension merely *associated*
with the same entities does NOT approve a relationship between them and is
therefore promotion-blocked.

Hypothesis taxonomy (ladder rank  -  the rung the hypothesis sits on)
-------------------------------------------------------------------
coincident(0)   -  endpoints shared within endpoint_tolerance (from
                 sharedEndpoints; confidence tapers with the group spread).
tangent(1)      -  line-circle / circle-circle / arc pair /
                 tangent-at-endpoint, from the graph's near-tangent and
                 near-tangent-at-endpoint relation notes.
concentric(1)   -  same-center / different-radius, from near-concentric.
collinear(2)    -  same axis within collinear_separation_tolerance
                 (angle-bin path; separated axes fall to parallel instead).
perpendicular(2) / parallel(2)  -  angle bins over line direction deltas
                 (plus the graph's near-parallel relation notes).
symmetric(3)    -  mirrored about an existing centerline entity (dashdot
                 stroke or center layer); the only "centerline"-sourced
                 hypothesis type.

Each hypothesis is a plain dict with EXACTLY the keys::

    {"type": str, "entityIds": [sorted unique ids],
     "confidence": float (0.5..1.0, rounded 3dp),
     "source": "graph-relation" | "centerline"}

Confidence taper: ``1 - slack / (2 * tolerance)`` clamped to [0.5, 1.0]
slack = evidence deviation from the ideal relation. Deterministic output
ordering: suggestions sorted by (-confidence, ladder rank, entityIds,
source, type); perEntity lists follow the same order.

Conflicts: two hypotheses with the SAME trajectory (same frozenset of
entityIds), the SAME ladder rank and equal confidence that claim DIFFERENT
types are recorded BOTH  -  each entry additionally carries ``"conflict":
True``  -  and nothing is silently resolved or dropped.

Tolerances are in the coordinate space of the supplied graph entities
(defaults tune the existing geometry_graph px defaults). For native
drawing-unit (mm) documents pass :func:`unit_tolerances("mm")` overrides;
see that helper for the documented mm tuning.
"""
from __future__ import annotations

import math
from typing import Any

__all__ = [
    "LADDER_RANK",
    "HYPOTHESIS_TOLERANCES",
    "mm_tolerances",
    "ladder_rank",
    "extract_hypotheses",
    "find_conflicts",
    "promote_from_user_evidence",
    "constraint_hypotheses",
    "candidates_from_native_entities",
    "rekey_result_native_ids",
    "unit_tolerances",
    "CONSTRAINT_ENTITY_LIMIT",
]

# ladder ranks: rung in the SPEC promotion ladder the hypothesis type maps
# to (0 = strongest geometric support, higher = review-first)
LADDER_RANK = {
    "coincident": 0,
    "tangent": 1,
    "concentric": 1,
    "collinear": 2,
    "perpendicular": 2,
    "parallel": 2,
    "symmetric": 3,
}

# tolerance profile in the graph entities' coordinate space. Angle
# tolerances are degrees; everything else is a length in that space.
HYPOTHESIS_TOLERANCES = {
    "endpoint_tolerance": 3.0,          # shared endpoint glue (graph px default)
    "parallel_angle_tolerance_deg": 3.0,
    "perpendicular_angle_tolerance_deg": 3.0,
    "collinear_separation_tolerance": 1.6,  # match geometry_graph's axis cap
    "tangency_distance_tolerance": 2.0,  # graph px default
    "tangency_angle_tolerance_deg": 12.0,
    "concentric_center_tolerance": 4.0,
    "symmetric_tolerance": 3.0,
}

# native drawing units need their own length tuning (the graph defaults are
# tuned for source-pixel coordinates; a drawing-document copy is usually mm).
# Deliberately conservative: scan precision at these magnitudes is sub-mm.
MM_TOLERANCE_OVERRIDES = {
    "endpoint_tolerance": 1.0,
    "collinear_separation_tolerance": 0.4,
    "tangency_distance_tolerance": 0.5,
    "concentric_center_tolerance": 1.5,
    "symmetric_tolerance": 1.0,
}

# ------------------------------------------------ R4-FIX perf constants ----
# Documents at or under this many graph entities run the pre-R4FIX pairwise
# reference path verbatim (_bruteforce_extract_hypotheses), so every
# response for a document under 60 entities stays byte-equal to the current
# implementation; larger documents take the spatially pruned fast path
# (_extract_hypotheses_pruned), whose qualifying-pair candidate sets are
# spatial neighborhoods instead of all N lines.
_FAST_PATH_MAX_ENTITIES = 60
# angle-bin spatial seeds: each line is compared against at least this many
# nearest lines by center distance (grown-ring search on a center grid).
# Collinear candidates far along the axis come from the orientation x
# axis-offset bucket pass instead, so long-range collinear continuations
# are still found.
_ANGLE_BIN_NEIGHBORS = 40
# route-side entity budget: over this many line/circle/arc entities the
# constraints endpoint answers 422 typed {"code": "too-many-entities"}
# instead of computing on a hanging document.
CONSTRAINT_ENTITY_LIMIT = 20000


def unit_tolerances(units: str | None) -> dict:
    """Tolerance overrides for a document coordinate unit string.

    ``mm`` (drawing-unit documents) gets :data:`MM_TOLERANCE_OVERRIDES`;
    anything else (px / unknown) runs on the geometry_graph px defaults.
    """
    base = dict(HYPOTHESIS_TOLERANCES)
    if (units or "").strip().lower() in ("mm", "millimeter", "millimetre"):
        base.update(MM_TOLERANCE_OVERRIDES)
    return base


mm_tolerances = unit_tolerances  # explicit alias for the mm path


# ------------------------------------------------------------------ taper ---
def _clip_conf(x: float) -> float:
    return round(min(1.0, max(0.5, x)), 3)


def _conf_from_slack(slack: float, tol: float) -> float:
    tol = max(tol, 1e-12)
    return _clip_conf(1.0 - max(slack, 0.0) / (2.0 * tol))


# ---------------------------------------------------------------- helpers ---
def _params(**overrides) -> dict:
    p = dict(HYPOTHESIS_TOLERANCES)
    p.update({k: float(v) for k, v in overrides.items() if v is not None})
    return p


def _hyp(htype: str, entity_ids, confidence: float, source: str) -> dict:
    return {
        "type": htype,
        "entityIds": sorted(set(entity_ids)),
        "confidence": _clip_conf(float(confidence)),
        "source": source,
    }


def _dedupe(hypotheses: list[dict]) -> list[dict]:
    """Merge same-trajectory same-type duplicates, keeping best confidence."""
    best: dict[tuple[str, tuple[str, ...]], tuple[list[str], float, str]] = {}
    for h in hypotheses:
        key = (h["type"], tuple(h["entityIds"]))
        cur = best.get(key)
        if cur is None or h["confidence"] > cur[1]:
            best[key] = (h["entityIds"], h["confidence"], h["source"])
    return [
        {"type": t, "entityIds": list(ids), "confidence": conf, "source": src}
        for (t, _), (ids, conf, src) in sorted(best.items(),
                                              key=lambda kv: (-kv[1][1], kv[0]))
    ]


def _sort_key(h: dict):
    return (-h["confidence"], LADDER_RANK.get(h["type"], 9),
            tuple(h["entityIds"]), h["source"], h["type"])


def _sort_suggestions(hyp: list[dict]) -> list[dict]:
    return sorted(hyp, key=_sort_key)


def _line_axis(ent: dict):
    p1 = [float(ent["p1"][0]), float(ent["p1"][1])]
    p2 = [float(ent["p2"][0]), float(ent["p2"][1])]
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    n = (dx * dx + dy * dy) ** 0.5
    if n <= 1e-12:
        return p1, (1.0, 0.0)
    return p1, (dx / n, dy / n)


def _angle_between_lines(e1: dict, e2: dict) -> float:
    """Raw direction delta in [0, 180] degrees (orientation-independent)."""
    _p1, u1 = _line_axis(e1)
    _p2, u2 = _line_axis(e2)
    dot = max(-1.0, min(1.0, u1[0] * u2[0] + u1[1] * u2[1]))
    import math

    return math.degrees(math.acos(dot))


def _axis_separation(e1: dict, e2: dict) -> float:
    """Perpendicular distance of line 2's axis from line 1's axis."""
    pa, ua = _line_axis(e1)
    pb, _ub = _line_axis(e2)
    vx, vy = pb[0] - pa[0], pb[1] - pa[1]
    return abs(vx * ua[1] - vy * ua[0])


def _is_centerline(ent: dict) -> bool:
    if ent.get("isCenterline"):
        return True
    dash = str(ent.get("dash", "")).lower().replace("_", "-")
    if dash in ("dashdot", "dash-dot", "dash dot"):
        return True
    layer = str(ent.get("layerId", "") or "").lower()
    return layer == "center" or layer.startswith("l-center")


# --------------------------------------------------- R4-FIX spatial prune ---
# The pairwise extractors (_angle_bin_hypotheses, _symmetric_hypotheses) ran
# over ALL N-choose-2 entity pairs, which is superlinear on real document
# sizes (1370 lines -> ~940k pair tests, minutes). The pruned paths below
# compare each entity only against spatial neighborhood candidates:
#
# - angle bins: a center grid with grown-ring search selects the nearest
#   _ANGLE_BIN_NEIGHBORS lines by center distance (perpendicular/parallel/
#   nearby collinear checks), plus an orientation x axis-offset bucket pass
#   that also catches collinear lines far along the same axis.
# - symmetric: per centerline axis, entities are bucketed by the mirror
#   coordinates of their first anchor ((t, d) -> mirrored probe at (t, -d)
#   with tolerance-sized cells), so only mirror-distance-equal candidates
#   per axis are compared.
#
# Every pruned candidate pair is evaluated by the EXACT same float math as
# the reference pairwise loop, and only hyps the reference would also emit
# can appear (no new hypotheses are ever invented). Documents at or under
# FAST_PATH cutover route to the untouched reference path, so responses for
# any document under 60 entities stay byte-equal to the current
# implementation (asserted by the comparison harness in the test suite).

def _angle_bin_pair_hyps(pa, ua, pb, ub, ids, p) -> list[dict]:
    """Angle-bin hypotheses for ONE line pair, using precomputed axes.

    The float ops mirror _angle_between_lines + _axis_separation exactly
    (same expressions, same operand order), so results are identical to the
    reference pairwise loop; the reference's if/elif scaffold is kept.
    """
    dot = max(-1.0, min(1.0, ua[0] * ub[0] + ua[1] * ub[1]))
    delta = math.degrees(math.acos(dot))
    sep = abs((pb[0] - pa[0]) * ua[1] - (pb[1] - pa[1]) * ua[0])
    out = []
    if delta <= p["parallel_angle_tolerance_deg"]:
        if sep <= p["collinear_separation_tolerance"]:
            out.append(_hyp("collinear", ids,  # angle-only taper
                            _conf_from_slack(delta,
                                p["parallel_angle_tolerance_deg"]),
                            "graph-relation"))
        # separated axes are handled by the graph's near-parallel
        # relation notes (see _parallel_relations)
    elif abs(delta - 90.0) <= p["perpendicular_angle_tolerance_deg"]:
        out.append(_hyp("perpendicular", ids,
                        _conf_from_slack(
                            abs(delta - 90.0),
                            p["perpendicular_angle_tolerance_deg"]),
                        "graph-relation"))
    return out


def _spatial_pairs(lines: list[dict], want: int) -> set[tuple[int, int]]:
    """Spatial-local candidate pairs via a center grid ring search.

    Each line expands chebyshev rings around its center cell until at least
    ``want`` line centers are gathered (or the grid is exhausted); pairs are
    emitted with i < j in stable index order. Deterministic: fixed ring
    iteration order, insertion-ordered cell lists.
    """
    centers = []
    for e in lines:
        p1x, p1y = float(e["p1"][0]), float(e["p1"][1])
        p2x, p2y = float(e["p2"][0]), float(e["p2"][1])
        centers.append(((p1x + p2x) / 2.0, (p1y + p2y) / 2.0))
    n = len(centers)
    if n < 2:
        return set()
    xs = [c[0] for c in centers]
    ys = [c[1] for c in centers]
    area = (max(xs) - min(xs) + 1.0) * (max(ys) - min(ys) + 1.0)
    cs = max(1.0, math.sqrt(area / n))
    cells: dict[tuple[int, int], list[int]] = {}
    for i, (cx, cy) in enumerate(centers):
        cells.setdefault((int(math.floor(cx / cs)), int(math.floor(cy / cs))),
                         []).append(i)
    pairs: set[tuple[int, int]] = set()
    for i, (cx, cy) in enumerate(centers):
        ci, cj = int(math.floor(cx / cs)), int(math.floor(cy / cs))
        picked = 0
        r = 0
        while True:
            for dx in range(-r, r + 1):
                for dy in range(-r, r + 1):
                    if max(abs(dx), abs(dy)) != r:
                        continue  # chebyshev ring, inner rings done
                    for j in cells.get((ci + dx, cj + dy), ()):
                        if j == i:
                            continue
                        picked += 1
                        if j > i:
                            pairs.add((i, j))
            if picked >= want or r > len(cells):
                break
            r += 1
    return pairs


def _canonical_axis(ua) -> tuple[float, float]:
    """Direction-fixed axis unit vector (angle in (-90, 90]) for offset signs.

    Identical axes drawn in opposite directions canonicalize to the same
    vector, so the signed offset below is a pure axis property.
    """
    r = math.degrees(math.atan2(ua[1], ua[0]))
    if r > 90.0 or r <= -90.0:
        return (-ua[0], -ua[1])
    return (ua[0], ua[1])


def _axis_offset_pairs(lines: list[dict], axes, p) -> set[tuple[int, int]]:
    """Collinear candidates far along the axis: (orientation, offset) buckets.

    Buckets each line by canonical axis orientation (ring binned at the
    parallel tolerance) and signed axis offset from a fixed origin (binned
    at the collinear separation tolerance); every bucket-neighbor pair is a
    candidate. Two collinear-qualifying lines share orientation within the
    parallel tolerance and axis offset within the separation tolerance, so
    this bucket family is a superset of the reference collinear pair set.
    """
    par = p["parallel_angle_tolerance_deg"]
    sep_tol = p["collinear_separation_tolerance"]
    ox = min(float(e["p1"][0]) for e in lines)
    oy = min(float(e["p1"][1]) for e in lines)
    nbins = max(1, int(math.ceil(180.0 / par)))
    buckets: dict[tuple[int, int], list[int]] = {}
    for i, (pa, ua) in enumerate(axes):
        theta = math.degrees(math.atan2(ua[1], ua[0])) % 180.0
        ucx, ucy = _canonical_axis(ua)
        off = ucx * (pa[1] - oy) - ucy * (pa[0] - ox)
        buckets.setdefault(
            (int(math.floor(theta / par)), int(math.floor(off / sep_tol))),
            []).append(i)
    pairs: set[tuple[int, int]] = set()
    for i, (pa, ua) in enumerate(axes):
        theta = math.degrees(math.atan2(ua[1], ua[0])) % 180.0
        ucx, ucy = _canonical_axis(ua)
        off = ucx * (pa[1] - oy) - ucy * (pa[0] - ox)
        tb = int(math.floor(theta / par))
        ob = int(math.floor(off / sep_tol))
        for dt in (-1, 0, 1):
            tbin = (tb + dt) % nbins
            for db in (-1, 0, 1):
                for j in buckets.get((tbin, ob + db), ()):
                    if j > i:
                        pairs.add((i, j))
    return pairs


def _angle_bin_hypotheses_pruned(graph: dict, p: dict) -> list[dict]:
    """collinear / parallel / perpendicular over spatial neighborhood pairs.

    Same per-pair math and same output set rules as the reference
    _angle_bin_hypotheses, restricted to candidate pairs from the center-grid
    ring search plus the orientation x offset bucket pass; candidates are a
    superset of every qualifiable pair whose partners are spatially local or
    share a (near-)axis. Graph near-parallel relation notes are unchanged.
    """
    out: list[dict] = _parallel_relations(graph, p)
    lines = [e for e in graph.get("entities", []) if e.get("type") == "line"]
    if len(lines) > 1:
        axes = [_line_axis(e) for e in lines]
        ids = [e["id"] for e in lines]
        pairs = _spatial_pairs(lines, _ANGLE_BIN_NEIGHBORS)
        pairs |= _axis_offset_pairs(lines, axes, p)
        for i, j in sorted(pairs):
            pa, ua = axes[i]
            pb, ub = axes[j]
            out.extend(_angle_bin_pair_hyps(
                pa, ua, pb, ub, [ids[i], ids[j]], p))
    return _dedupe(out)


def _symmetric_pair_slack(ea: dict, eb: dict, ap1, au, tol: float):
    """Reference symmetric-pair evidence for one candidate pair.

    Verbatim mirror-evidence block of _symmetric_hypotheses: None when the
    pair is incomparable (type mismatch / incomparable anchors), else the
    evidence slack (max mirror-point distance, + radius delta for round
    types). Shared by the reference and pruned symmetric paths so both run
    identical math.
    """
    if ea.get("type") != eb.get("type"):
        return None
    aa, ab = _anchors(ea), _anchors(eb)
    if len(aa) != len(ab) or not aa:
        return None
    slack = 0.0
    if ea.get("type") in ("circle", "arc"):
        slack = abs(float(ea["r"]) - float(eb["r"]))
    for pta, ptb in zip(aa, ab):
        m = _mirror_point(pta, ap1, au)
        d = ((m[0] - ptb[0]) ** 2 + (m[1] - ptb[1]) ** 2) ** 0.5
        slack = max(slack, d)
    return slack


def _symmetric_hypotheses_pruned(graph: dict, p: dict) -> list[dict]:
    """Symmetric hypotheses over per-axis mirror-coordinate buckets.

    For each centerline axis, every non-centerline entity is bucketed by the
    axis coordinates (t, d) of its first anchor with symmetric_tolerance-
    sized cells. A qualifying pair satisfies |t_a - t_b| <= tol and
    |d_a + d_b| <= tol on every anchor (the mirror flips only the
    perpendicular coordinate), so probing bucket (tbin, -dbin) +/- 1 recovers
    the full qualifying pair set; each pair is then evaluated by the exact
    shared reference evidence block. """
    ents = graph.get("entities", [])
    tol = p["symmetric_tolerance"]
    tol = max(tol, 1e-12)
    axes = []
    for e in ents:
        if e.get("type") == "line" and _is_centerline(e):
            axes.append(e)
    if not axes:
        return []
    out = []
    for axis in axes:
        ap1, au = _line_axis(axis)
        others = [e for e in ents if e is not axis and not _is_centerline(e)]
        if len(others) < 2:
            continue
        buckets: dict[tuple[int, int], list[int]] = {}
        keys = []
        for e in others:
            aa = _anchors(e)
            if not aa:
                keys.append(None)
                continue
            vx = aa[0][0] - ap1[0]
            vy = aa[0][1] - ap1[1]
            t = vx * au[0] + vy * au[1]
            d = au[0] * vy - au[1] * vx
            keys.append((int(math.floor(t / tol)), int(math.floor(d / tol)), d))
            buckets.setdefault(keys[-1][:2], []).append(len(keys) - 1)
        for ka, ea in enumerate(others):
            k = keys[ka]
            if k is None:
                continue
            tbin, _dbin, d = k
            pdb = int(math.floor(-d / tol))
            for dtb in (-1, 0, 1):
                for ddb in (-1, 0, 1):
                    for kb in buckets.get((tbin + dtb, pdb + ddb), ()):
                        if kb <= ka:
                            continue
                        eb = others[kb]
                        if keys[kb] is None:
                            continue
                        slack = _symmetric_pair_slack(ea, eb, ap1, au, tol)
                        if slack is not None and slack <= tol:
                            out.append(_hyp("symmetric",
                                            [axis["id"], ea["id"], eb["id"]],
                                            _conf_from_slack(slack, tol),
                                            "centerline"))
    return _dedupe(out)


# ---------------------------------------------------------------- extracts ---
def _coincident_from_shared(graph: dict, p: dict) -> list[dict]:
    endpoints: dict[str, list] = graph.get("endpoints") or {}
    tol = p["endpoint_tolerance"]
    out = []
    for sh in sorted((s for s in (graph.get("sharedEndpoints") or [])),
                     key=lambda s: (s["point"][0], s["point"][1],
                                    tuple(sorted(s["entities"])))):
        members = sorted(set(sh["entities"]))
        if len(members) < 2:
            continue
        sx, sy = float(sh["point"][0]), float(sh["point"][1])
        spread = 0.0
        for eid in members:
            for pt in endpoints.get(eid, ()):
                d = ((float(pt[0]) - sx) ** 2 + (float(pt[1]) - sy) ** 2) ** 0.5
                spread = max(spread, d)
        out.append(_hyp("coincident", members,
                        _conf_from_slack(spread, tol), "graph-relation"))
    return out


def _tangent_hypotheses(graph: dict, p: dict) -> list[dict]:
    ents = {e["id"]: e for e in graph.get("entities", [])}
    out = []
    for rel in graph.get("relations", []):
        rtype = rel.get("type")
        if rtype == "near-tangent":
            ents_rel = [e for e in rel.get("entities", []) if e in ents]
            if len(ents_rel) != 2:
                continue
            a, b = ents_rel
            ea, eb = ents[a], ents[b]
            detail = dict(rel.get("detail") or {})
            if detail.get("distancePx") is not None and detail.get("radiusPx") is not None:
                slack = abs(abs(float(detail["distancePx"]))
                            - float(detail["radiusPx"]))
            elif detail.get("centerDistancePx") is not None and detail.get("radiiPx") is not None:
                d = float(detail["centerDistancePx"])
                ra, rb = float(detail["radiiPx"][0]), float(detail["radiiPx"][1])
                slack = min(abs(d - (ra + rb)), abs(d - abs(ra - rb)))
            else:
                # recompute from entity geometry (line-circle only)
                if ea.get("type") != "line" or eb.get("type") not in ("circle", "arc"):
                    continue
                _pa, ua = _line_axis(ea)
                c = [float(eb["cx"]), float(eb["cy"])]
                r = float(eb["r"])
                slack = abs(abs((c[0] - _pa[0]) * ua[1]
                                - (c[1] - _pa[1]) * ua[0]) - r)
            out.append(_hyp("tangent", [a, b],
                            _conf_from_slack(slack,
                                             p["tangency_distance_tolerance"]),
                            "graph-relation"))
        elif rtype == "near-tangent-at-endpoint":
            slack = abs(float((rel.get("detail") or {}).get("angleDeltaDeg", 0.0)))
            out.append(_hyp("tangent", list(rel.get("entities", [])),
                            _conf_from_slack(slack,
                                             p["tangency_angle_tolerance_deg"]),
                            "graph-relation"))
    # duplicate tangent notes for the same pair (e.g. tangent note AND a
    # tangent-at-endpoint note on the same line/arc trajectory) merge
    return _dedupe(out)


def _concentric_hypotheses(graph: dict, p: dict) -> list[dict]:
    out = []
    for rel in graph.get("relations", []):
        if rel.get("type") != "near-concentric":
            continue
        detail = dict(rel.get("detail") or {})
        slack = float(detail.get("centerDeltaPx", 0.0) or 0.0)
        out.append(_hyp("concentric", list(rel.get("entities", [])),
                        _conf_from_slack(slack,
                                         p["concentric_center_tolerance"]),
                        "graph-relation"))
    return out


def _angle_bin_hypotheses(graph: dict, p: dict) -> list[dict]:
    """collinear / parallel / perpendicular via line angle bins."""
    lines = [e for e in graph.get("entities", []) if e.get("type") == "line"]
    out: list[dict] = _parallel_relations(graph, p)
    for i in range(len(lines)):
        for j in range(i + 1, len(lines)):
            ea, eb = lines[i], lines[j]
            ids = [ea["id"], eb["id"]]
            delta = _angle_between_lines(ea, eb)
            sep = _axis_separation(ea, eb)
            if delta <= p["parallel_angle_tolerance_deg"]:
                if sep <= p["collinear_separation_tolerance"]:
                    out.append(_hyp("collinear", ids,  # angle-only taper
                                    _conf_from_slack(delta,
                                        p["parallel_angle_tolerance_deg"]),
                                    "graph-relation"))
                # separated axes are handled by the graph's near-parallel
                # relation notes (see _parallel_relations)
            elif abs(delta - 90.0) <= p["perpendicular_angle_tolerance_deg"]:
                out.append(_hyp("perpendicular", ids,
                                _conf_from_slack(
                                    abs(delta - 90.0),
                                    p["perpendicular_angle_tolerance_deg"]),
                                "graph-relation"))
    return _dedupe(out)


def _parallel_relations(graph: dict, p: dict) -> list[dict]:
    """parallel hypotheses sourced from the graph's near-parallel notes."""
    out = []
    for rel in graph.get("relations", []):
        if rel.get("type") != "near-parallel":
            continue
        detail = dict(rel.get("detail") or {})
        delta = detail.get("angleDeltaDeg")
        if delta is None:
            continue
        out.append(_hyp("parallel", list(rel.get("entities", [])),
                        _conf_from_slack(abs(float(delta)),
                                         p["parallel_angle_tolerance_deg"]),
                        "graph-relation"))
    return out


def _mirror_point(pt, p1, u) -> list[float]:
    """Mirror pt across the infinite axis line (p1, u)."""
    vx, vy = pt[0] - p1[0], pt[1] - p1[1]
    proj = vx * u[0] + vy * u[1]
    rx = 2.0 * proj * u[0] - vx
    ry = 2.0 * proj * u[1] - vy
    return [p1[0] + rx, p1[1] + ry]


def _anchors(ent: dict) -> list[list[float]]:
    t = ent.get("type")
    if t == "line":
        return [[float(ent["p1"][0]), float(ent["p1"][1])],
                [float(ent["p2"][0]), float(ent["p2"][1])]]
    if t in ("circle", "arc"):
        return [[float(ent["cx"]), float(ent["cy"])]]
    return []


def _symmetric_hypotheses(graph: dict, p: dict) -> list[dict]:
    ents = graph.get("entities", [])
    tol = p["symmetric_tolerance"]
    axes = []
    for e in ents:
        if e.get("type") == "line" and _is_centerline(e):
            axes.append(e)
    out = []
    for axis in axes:
        ap1, au = _line_axis(axis)
        others = [e for e in ents if e is not axis and not _is_centerline(e)]
        for i in range(len(others)):
            for j in range(i + 1, len(others)):
                ea, eb = others[i], others[j]
                slack = _symmetric_pair_slack(ea, eb, ap1, au, tol)
                if slack is None or slack > tol:
                    continue
                out.append(_hyp("symmetric", [axis["id"], ea["id"], eb["id"]],
                                _conf_from_slack(slack, tol),
                                "centerline"))
    return _dedupe(out)


# ------------------------------------------------------------ public access ---
def _bruteforce_extract_hypotheses(graph: dict, p: dict) -> list[dict]:
    """Pre-R4FIX pairwise reference path, kept for the byte-equality harness.

    Runs the original all-N-choose-2 extractors verbatim; used as-is for
    documents at or under the FAST_PATH cutover and by the comparison test
    harness, which asserts json.dumps equality against the pruned fast path.
    """
    collected: list[dict] = []
    collected.extend(_coincident_from_shared(graph, p))
    collected.extend(_tangent_hypotheses(graph, p))
    collected.extend(_concentric_hypotheses(graph, p))
    collected.extend(_angle_bin_hypotheses(graph, p))
    collected.extend(_symmetric_hypotheses(graph, p))
    return collected


def _extract_hypotheses_pruned(graph: dict, p: dict) -> list[dict]:
    """Spatially pruned fast path for large documents.

    Same extractor lineup, but the pairwise angle-bin and symmetric passes
    compare only spatial-neighborhood candidates (center-grid ring search +
    orientation x axis-offset buckets; per-axis mirror-coordinate buckets) --
    every candidate pair still runs the exact reference float math, and only
    pairs the reference would qualify can emit hypotheses (the pruned pair
    sets are ordered so no new hypotheses appear).
    """
    collected: list[dict] = []
    collected.extend(_coincident_from_shared(graph, p))
    collected.extend(_tangent_hypotheses(graph, p))
    collected.extend(_concentric_hypotheses(graph, p))
    collected.extend(_angle_bin_hypotheses_pruned(graph, p))
    collected.extend(_symmetric_hypotheses_pruned(graph, p))
    return collected


def extract_hypotheses(graph: dict, **overrides) -> list[dict]:
    """All suggestions (ceiling: suggestion level) from a geometry graph.

    Deterministic, sorted, deduplicated. Any ``geometry_graph``-
    compatible graph dict is accepted (relations payloads are the contract;
    hypotheses computed from entity geometry need entities with the
    geometry_graph entity fields: line p1/p2, circle/arc cx/cy/r).

    LANE-R4-FIX: documents at or under :data:`_FAST_PATH_MAX_ENTITIES`
    (60) graph entities run the untouched pairwise reference path;
    byte-equal to the pre-R4FIX behavior for any document under 60
    entities. Larger documents take the spatially pruned fast path
    (:func:`_extract_hypotheses_pruned`).
    """
    p = _params(**overrides)
    ents = graph.get("entities") or []
    if len(ents) <= _FAST_PATH_MAX_ENTITIES:
        collected = _bruteforce_extract_hypotheses(graph, p)
    else:
        collected = _extract_hypotheses_pruned(graph, p)
    return _dedupe(collected)


def find_conflicts(hypotheses: list[dict]) -> list[dict]:
    """Equal-rank same-trajectory different-type hypotheses -> conflicts.

    Returns a flat list: both implicated entries, each a copy of its
    hypothesis with ``"conflict": True`` added, in deterministic order.
    Nothing silently resolved: both sides stay everywhere they were.

    LANE-R4-FIX: hypothesis counts on real document sizes reach the
    hundreds of thousands, so the all-pairs scan is grouped by
    (trajectory, ladder rank) first; the pairwise comparison itself is
    unchanged, and since every conflict criterion is pairwise within a
    group, the marked set is identical to the original scan's.
    """
    groups: dict[tuple[frozenset, int], list[int]] = {}
    for i, h in enumerate(hypotheses):
        key = (frozenset(h["entityIds"]), LADDER_RANK.get(h["type"], 9))
        groups.setdefault(key, []).append(i)
    out: dict[int, dict] = {}
    for idxs in groups.values():
        if len(idxs) < 2:
            continue
        for a in range(len(idxs)):
            i = idxs[a]
            hi = hypotheses[i]
            for b in range(a + 1, len(idxs)):
                j = idxs[b]
                hj = hypotheses[j]
                if hi["type"] == hj["type"]:
                    continue
                if abs(float(hi["confidence"]) - float(hj["confidence"])) > 1e-9:
                    continue  # unequal evidence is not a conflict
                if i not in out:
                    c = dict(hi)
                    c["conflict"] = True
                    out[i] = c
                if j not in out:
                    c = dict(hj)
                    c["conflict"] = True
                    out[j] = c
    return [out[i] for i in sorted(out)]


def promote_from_user_evidence(hypotheses: list[dict],
                               user_evidence: list | None) -> list[dict]:
    """Promotions  -  ONLY from explicit user-approval evidence.

    Red line: the only promotion channel is an evidence record of kind
    ``user-approval`` naming the exact hypothesis (type + entity trajectory
    match). Dimension/OCR/geometry evidence of any kind never promotes.
    """
    out = []
    seen: set[tuple[str, tuple, tuple]] = set()
    for ev in sorted((e for e in (user_evidence or []) if isinstance(e, dict)),
                     key=lambda e: json_key(e)):
        if ev.get("kind") != "user-approval":
            continue  # e.g. user-dimension: dimension on the same entities
                      # is NOT approval of a relationship between them
        want_ids = {str(x) for x in (ev.get("entityIds") or [])}
        want_type = ev.get("type")
        for h in hypotheses:
            if h["type"] != want_type:
                continue
            if set(h["entityIds"]) != want_ids:
                continue
            key = (h["type"], tuple(h["entityIds"]), json_key(ev))
            if key in seen:
                continue
            seen.add(key)
            prom = dict(h)
            prom["promotedBy"] = "user-approval"
            out.append(prom)
    return out


def json_key(obj: Any) -> str:
    import json

    return json.dumps(obj, sort_keys=True, default=str)


def ladder_rank(hypothesis: dict) -> int:
    return int(LADDER_RANK.get(hypothesis["type"], 9))


def constraint_hypotheses(graph: dict, user_evidence: list | None = None,
                          **overrides) -> dict:
    """Deterministic full result document over any geometry_graph dict.

    Returns ``{"suggestions": [...], "promotions": [...], "conflicts":
    [...], "perEntity": {id: [hypothesis, ...]}}``. Suggestion level is the
    ceiling without user input; ``promotions`` is always ``[]`` unless
    ``user_evidence`` carries explicit ``user-approval`` records.
    """
    suggestions = _sort_suggestions(extract_hypotheses(graph, **overrides))
    promotions = promote_from_user_evidence(suggestions, user_evidence)
    conflicts = find_conflicts(suggestions)
    # LANE-R4-FIX: index build instead of per-entity list scans (O(S * E)
    # -> O(S * avg trajectory length)); list order and key order identical.
    suggestions_by_id: dict[str, list[int]] = {}
    for si, h in enumerate(suggestions):
        for eid in h["entityIds"]:
            suggestions_by_id.setdefault(eid, []).append(si)
    per: dict[str, list[dict]] = {
        eid: [suggestions[i] for i in suggestions_by_id[eid]]
        for eid in sorted(suggestions_by_id)
    }
    return {
        "suggestions": suggestions,
        "promotions": promotions,
        "conflicts": conflicts,
        "perEntity": per,
    }


# ------------------------------------------- native document entity bridge ---
def candidates_from_native_entities(entities: list[dict]) -> list[dict]:
    """Native document entity dicts (schema.py Entity shape) -> graph
    candidate dicts (line p1/p2 census, circle/arc cx/cy/r/angles).

    Plain dict-in/dict-out (no schema import). Supported geometry types:
    ``line``, ``circle``, ``arc``; other entity types are skipped so a
    text/polyline-only document reads as zero graph geometry. Centerline
    evidence (dashdot stroke or ``center`` layer) rides along as candidate
    keys for the symmetric hypothesis source.
    """
    out = []
    for e in entities:
        t = e.get("type")
        g = e.get("geometry") or {}
        dash = str(((e.get("stroke") or {}).get("dash")) or "").lower()
        layer = str(e.get("layerId") or "")
        center = dash in ("dashdot", "dash-dot", "dash dot") \
            or layer == "center" or layer.lower().startswith("l-center")
        if t == "line":
            cand = {"type": "line",
                    "p1": [float(g["x1"]), float(g["y1"])],
                    "p2": [float(g["x2"]), float(g["y2"])]}
        elif t == "circle":
            cand = {"type": "circle", "cx": float(g["cx"]), "cy": float(g["cy"]),
                    "r": float(g["r"])}
        elif t == "arc":
            cand = {"type": "arc", "cx": float(g["cx"]), "cy": float(g["cy"]),
                    "r": float(g["r"]),
                    "startAngleDeg": float(g["startAngleDeg"]),
                    "endAngleDeg": float(g["endAngleDeg"])}
        else:
            continue
        cand["dash"] = dash
        cand["isCenterline"] = center
        out.append(cand)
    return out


def rekey_result_native_ids(result: dict, id_map: dict[str, str]) -> dict:
    """Rewrite graph entity ids (L1/C1/A1...) to native document ids.

    ``id_map`` maps graph stable id -> native entity id. Missing entries
    keep their graph id. Pure copy; suggestions/conflicts/perEntity keys
    all remapped consistently, ordering bounds preserved.
    """
    def map_ids(ids: list[str]) -> list[str]:
        return sorted({id_map.get(i, i) for i in ids})

    suggestions = []
    for h in result["suggestions"]:
        h2 = dict(h)
        h2["entityIds"] = map_ids(h["entityIds"])
        suggestions.append(h2)
    conflicts = []
    for c in result["conflicts"]:
        c2 = dict(c)
        c2["entityIds"] = map_ids(c2["entityIds"])
        conflicts.append(c2)
    # LANE-R4-FIX: index build instead of per-entity list scans (same
    # output: keys sorted, per-entity lists in suggestion order).
    suggestions_by_id: dict[str, list[int]] = {}
    for si, h in enumerate(suggestions):
        for eid in h["entityIds"]:
            suggestions_by_id.setdefault(eid, []).append(si)
    per: dict[str, list[dict]] = {
        eid: [suggestions[i] for i in suggestions_by_id[eid]]
        for eid in sorted(suggestions_by_id)
    }
    promotions = []
    for pm in result.get("promotions", []):
        pm2 = dict(pm)
        pm2["entityIds"] = map_ids(pm2["entityIds"])
        promotions.append(pm2)
    return {
        "suggestions": suggestions,
        "promotions": promotions,
        "conflicts": conflicts,
        "perEntity": per,
    }
