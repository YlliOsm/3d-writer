"""S5 candidate geometry graph (lane B3).

Assembles already-detected primitive candidates (line / circle / arc
plain dicts, as returned by line_detection.detect_lines,
circle_fitting.detect_circles, arc_fitting.fit_arc) into an
observer-level dict graph. This module is strictly O1 ("real knowledge,
not interpretation"): it assigns stable ids, records endpoint-sharing
adjacency, and emits relation NOTES to confirm later (near-parallel,
near-tangent, near-concentric, near-tangent-at-endpoint). NO solver, no
OCR, no dimension association — the reconstruction/constraint lanes own
that.

Graph schema (documented contract)
----------------------------------
{
  "entities": [ {entity candidate dict (copied), "id": "L1|L2|C1|A1",
                 "evidencePixelCount": int, ...} ],
  "endpoints": {entity_id: [[x, y], ...]},   # line: p1,p2; arc: both
  "adjacency": {entity_id: [neighbour ids]}, # undirected, endpoint sharing
  "sharedEndpoints": [ {"point": [x, y], "entities": [ids]} ],
  "relations": [ {"type": "near-parallel" | "near-tangent" |
                  "near-concentric" | "near-tangent-at-endpoint",
                  "entities": [id, id], "detail": {...},
                  "note": "candidate relation — confirm at reconstruction/_
                  constraint stage"} ],
  "stats": {"counts": {"line": n, "circle": n, "arc": n}, "confidenceMin": ..}
}
"""
from __future__ import annotations

import math

import numpy as np

__all__ = ["build_geometry_graph", "detect_primitives_graph", "DEFAULT_PARAMS"]

DEFAULT_PARAMS = {
    "endpoint_tolerance": 3.0,
    "parallel_angle_tolerance_deg": 3.0,
    "tangency_distance_tolerance": 2.0,   # px from radius for a line
    "tangency_angle_tolerance_deg": 12.0,  # at shared endpoints
    "concentric_center_tolerance": 4.0,
    "contact_extension": 6.0,
}

_CONFIRM_NOTE = "candidate relation — confirm at reconstruction/constraint stage"


def _unit(v):
    n = float(np.hypot(v[0], v[1]))
    return (np.asarray(v, float) / n) if n > 1e-12 else np.array([1.0, 0.0])


def _angle_diff(a, b):
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _entity_endpoints(cand):
    t = cand.get("type")
    if t == "line":
        return [np.asarray(cand["p1"], float), np.asarray(cand["p2"], float)]
    if t == "arc":
        c = np.array([cand["cx"], cand["cy"]], float)
        r = float(cand["r"])
        em = []
        for th in (cand.get("startAngleDeg"), cand.get("endAngleDeg")):
            if th is None:
                continue
            rad = math.radians(float(th) % 360.0)
            em.append(c + r * np.array([math.cos(rad), math.sin(rad)]))
        return em
    return []


def _line_axis(cand):
    p1 = np.asarray(cand["p1"], float)
    p2 = np.asarray(cand["p2"], float)
    u = _unit(p2 - p1)
    return p1, u, float(np.hypot(*(p2 - p1)))


# ------------------------------------------- R-FIX-GRAPH perf constants ----
# Documents at or under this many graph entities run the pre-RFIX pairwise
# reference path verbatim (_build_geometry_graph_reference) so every graph
# for a document under the cutover stays byte-equal to the current
# implementation; larger documents take the indexed fast path
# (_build_geometry_graph_pruned), whose endpoint-sharing groups come from a
# tolerance-sized dict grid (keyed to DEFAULT_PARAMS["endpoint_tolerance"])
# and whose near-parallel candidate pairs come from canonical-orientation
# buckets instead of all L-choose-2 pairs. Candidate pairs still run the
# exact reference float math.
_FAST_PATH_MAX_ENTITIES = 60


def build_geometry_graph(candidates, **overrides):
    """Build the observer geometry graph from candidate dicts.

    LANE-R-FIX-GRAPH: documents at or under :data:`_FAST_PATH_MAX_ENTITIES`
    (60) graph entities are served by the untouched pairwise reference
    path; byte-equal to the pre-RFIX behavior for any document under 60
    entities. Larger documents take the indexed fast path
    (:func:`_build_geometry_graph_pruned`): endpoint sharing via a dict
    grid keyed to the endpoint tolerance instead of the O(P^2) scan, and
    near-parallel pairs via canonicalized-direction orientation buckets
    instead of the O(L^2) scan (belt +/-2 ring probes). Every candidate
    pair still runs the exact reference float math, so the pruned
    relation payload set is byte-equal to the reference walk's too --
    asserted by the json.dumps harness in the unit tests.
    """
    params = dict(DEFAULT_PARAMS)
    params.update(overrides)
    if not isinstance(candidates, (list, tuple)):
        raise TypeError("candidates must be a list of candidate dicts")
    kept = sum(1 for cand in candidates
               if cand.get("type") in ("line", "circle", "arc"))
    if kept <= _FAST_PATH_MAX_ENTITIES:
        return _build_geometry_graph_reference(candidates, params)
    return _build_geometry_graph_pruned(candidates, params)


def _build_geometry_graph_reference(candidates, params):
    """Pre-RFIX pairwise reference build, kept verbatim for byte-equality.

    The original O(P^2) endpoint-sharing walk plus the O(L^2) near-parallel
    scan, unchanged; used as-is for documents at or under the FAST_PATH
    cutover and by the comparison harness, which asserts json.dumps
    equality against the indexed fast path.
    """
    counters = {"line": 0, "circle": 0, "arc": 0}
    entities = []
    endpoints = {}
    for cand in candidates:
        t = cand.get("type")
        if t not in counters:
            continue
        counters[t] += 1
        prefix = {"line": "L", "circle": "C", "arc": "A"}[t]
        eid = f"{prefix}{counters[t]}"
        ent = dict(cand)
        ent["id"] = eid
        ev = ent.get("evidencePoints")
        if ev is not None and not isinstance(ev, list):
            ent["evidencePoints"] = None
        ent["evidencePixelCount"] = (len(ev) if isinstance(ev, list)
                                     else cand.get("memberCount", 0))
        entities.append(ent)
        endpoints[eid] = _entity_endpoints(cand)

    # endpoint sharing -> adjacency clusters
    shared = []
    pt_list = []
    for eid in endpoints:
        for p in endpoints[eid]:
            pt_list.append((p, eid))
    neighbours = {e["id"]: set() for e in entities}
    used = [False] * len(pt_list)
    for i in range(len(pt_list)):
        if used[i]:
            continue
        pi, ei = pt_list[i]
        group = [i]
        used[i] = True
        for j in range(i + 1, len(pt_list)):
            if used[j]:
                continue
            pj, ej = pt_list[j]
            if ej == ei:
                continue
            if float(np.hypot(*(pj - pi))) <= float(params["endpoint_tolerance"]):
                group.append(j)
                used[j] = True
        if len(group) >= 2:
            ids = list({pt_list[k][1] for k in group})
            mean = np.mean([pt_list[k][0] for k in group], axis=0)
            shared.append({"point": [round(float(mean[0]), 2),
                                     round(float(mean[1]), 2)],
                           "entities": ids})
            for a in ids:
                for b in ids:
                    if a != b:
                        neighbours[a].add(b)
    adjacency = {e["id"]: sorted(neighbours[e["id"]]) for e in entities}

    relations = []
    ent_by_id = {e["id"]: e for e in entities}

    # near-parallel (lines): aligned direction but separated centrelines
    lines = [e["id"] for e in entities if e["type"] == "line"]
    for ii in range(len(lines)):
        for jj in range(ii + 1, len(lines)):
            ea, eb = ent_by_id[lines[ii]], ent_by_id[lines[jj]]
            p1a, ua, la = _line_axis(ea)
            p1b, ub, lb = _line_axis(eb)
            delta = _angle_diff(float(np.degrees(np.arctan2(ua[1], ua[0]))),
                                float(np.degrees(np.arctan2(ub[1], ub[0]))))
            if delta > float(params["parallel_angle_tolerance_deg"]):
                continue
            pa = np.asarray(ea["p1"], float)
            pb = np.asarray(eb["p1"], float)
            nrm = np.array([-ua[1], ua[0]])
            sep = float(abs((pb - pa) @ nrm))
            if sep <= 1.6:  # collinear same line, not near-parallel pair
                continue
            if sep > max(la, lb):
                continue
            relations.append({
                "type": "near-parallel", "entities": [lines[ii], lines[jj]],
                "angleDeltaDeg": round(delta, 2),
                "separationPx": round(sep, 2),
                "detail": {"angleDeltaDeg": round(delta, 2),
                           "separationPx": round(sep, 2)},
                "note": _CONFIRM_NOTE,
            })

    # near-tangent: line against circle/arc supporting circle
    curved = [e["id"] for e in entities if e["type"] in ("circle", "arc")]
    for lid in lines:
        le = ent_by_id[lid]
        p1, u, length = _line_axis(le)
        for cid in curved:
            ce = ent_by_id[cid]
            c = np.array([ce["cx"], ce["cy"]], float)
            r = float(ce["r"])
            nrm = np.array([-u[1], u[0]])
            d = float((c - p1) @ nrm)
            along = float((c - p1) @ u)
            if abs(abs(d) - r) > float(params["tangency_distance_tolerance"]):
                continue
            if not (-float(params["contact_extension"]) <= along
                    <= length + float(params["contact_extension"])):
                continue
            relations.append({
                "type": "near-tangent", "entities": [lid, cid],
                "detail": {"distancePx": round(abs(d), 2),
                           "radiusPx": round(r, 2)},
                "note": _CONFIRM_NOTE,
            })

    # arc-arc / arc-circle / circle-circle tangency + concentric
    for ii in range(len(curved)):
        for jj in range(ii + 1, len(curved)):
            ca, cb = ent_by_id[curved[ii]], ent_by_id[curved[jj]]
            dra = np.array([ca["cx"], ca["cy"]], float)
            drb = np.array([cb["cx"], cb["cy"]], float)
            dist_c = float(np.hypot(*(dra - drb)))
            ra, rb = float(ca["r"]), float(cb["r"])
            if dist_c <= float(params["concentric_center_tolerance"]) \
                    and abs(ra - rb) > max(3.0, 0.03 * max(ra, rb)):
                relations.append({
                    "type": "near-concentric",
                    "entities": [curved[ii], curved[jj]],
                    "detail": {"centerDeltaPx": round(dist_c, 2),
                               "radiiPx": [round(ra, 2), round(rb, 2)]},
                    "note": _CONFIRM_NOTE,
                })
                continue
            for target in (ra + rb, abs(ra - rb)):
                if abs(dist_c - target) <= float(params["tangency_distance_tolerance"]):
                    relations.append({
                        "type": "near-tangent",
                        "entities": [curved[ii], curved[jj]],
                        "detail": {"centerDistancePx": round(dist_c, 2),
                                   "radiiPx": [round(ra, 2), round(rb, 2)]},
                        "note": _CONFIRM_NOTE,
                    })
                    break

    # near-tangent-at-endpoint: shared endpoint where a line meets an
    # arc/circle and the line direction matches the tangent there
    for sh in shared:
        if set(sh["entities"]) not in ({lid, cid}
                                       for lid in lines for cid in curved):
            continue
        pair = list(sh["entities"])
        # T4-F3 fix: pick the line by the pair member's actual type — this
        # hardcoded lid="L1" crashed with KeyError 'cx' whenever the line's
        # stable id was not literally "L1" (any line-arc shared endpoint
        # where the line was L2, L3, ...).
        lid = pair[0] if ent_by_id[pair[0]]["type"] == "line" else pair[1]
        cid = pair[1] if lid == pair[0] else pair[0]
        le, ce = ent_by_id[lid], ent_by_id[cid]
        p1, u, _ = _line_axis(le)
        c = np.array([ce["cx"], ce["cy"]], float)
        p = np.asarray(sh["point"], float)
        radv = _unit(p - c)
        tv = np.array([-radv[1], radv[0]])  # increasing-angle tangent
        uv = u if u @ tv >= 0 else -u
        delta = float(np.degrees(np.arccos(np.clip(abs(np.dot(tv, uv)), -1.0, 1.0))))
        if delta <= float(params["tangency_angle_tolerance_deg"]):
            relations.append({
                "type": "near-tangent-at-endpoint", "entities": [lid, cid],
                "detail": {"angleDeltaDeg": round(delta, 2)},
                "point": sh["point"], "note": _CONFIRM_NOTE,
            })

    confs = [e.get("confidence") for e in entities if e.get("confidence") is not None]
    graph = {
        "entities": entities,
        "endpoints": {eid: [[round(float(p[0]), 2), round(float(p[1]), 2)]
                            for p in plist] for eid, plist in endpoints.items()},
        "adjacency": adjacency,
        "sharedEndpoints": shared,
        "relations": relations,
        "stats": {
            "counts": counters,
            "confidenceMin": round(min(confs), 3) if confs else None,
            "relationCount": len(relations),
            "observabilityNote": "observations only; relations are notes for "
                                 "later confirmation, no downstream "
                                 "interpretation performed here",
        },
    }
    return graph


# ----------------------------------------------- R-FIX-GRAPH indexed paths ---
# The reference walk above is superlinear on real document sizes: the
# endpoint-sharing pass is O(P^2) over all endpoints and the near-parallel
# pass is O(L^2) over all lines (~940k pair tests at 1370 lines; 9-12 s on
# the real KitProof doc). The fast path below replaces both scans with
# tolerance-keyed indexes while keeping the output discipline of the
# constraints lane (commit 43d4bbe):
#
# - endpoint sharing: points are bucketed into a dict grid whose cells are
#   the endpoint tolerance itself; a pair within the tolerance is
#   necessarily in the same or an adjacent cell, so the signature's own
#   and 8 neighbor cells form a candidate superset. Membership runs the
#   exact reference expressions (np.hypot against the seed, ascending
#   index order, immediate used-marking), so groups/means/adjacency come
#   out identical, not merely close.
# - near-parallel: lines are bucketed by canonicalized direction (angle
#   modulo 180, so axes drawn in opposite directions share a bucket) at a
#   bin width >= the parallel angle tolerance; wrap-aware +/-2 ring probes
#   make the candidate set a provable superset of every pair the
#   reference walk can accept. Each candidate pair then runs the EXACT
#   reference float math (same expressions, same operand order), so the
#   emitted relation set and order match the reference walk verbatim.
#
# Route discipline is the constraints lane's: documents <= 60 entities
# always take the untouched reference path; the harness tests compare both
# paths on synthetic docs and assert json.dumps / subset equality.

def _endpoint_sharing_indexed(entities, endpoints, params):
    """Endpoint-sharing groups via a tolerance-sized dict grid.

    Reproduces the reference greedy walk exactly: points are visited in
    the same entity order, each unused point seeds a group of all later
    unused foreign points within ``endpoint_tolerance`` (candidates from
    the 3x3 neighborhood of tolerance-sized cells -- a provable superset
    of tolerance-distance pairs), and inclusion tests duplicate the
    reference expressions, so the groups and the adjacency sets are
    byte-equal to the O(P^2) walk's.
    """
    tol = float(params["endpoint_tolerance"])
    cell = tol if tol > 0.0 else 1e-12
    pt_list = []
    for eid in endpoints:
        for p in endpoints[eid]:
            pt_list.append((p, eid))
    n = len(pt_list)
    used = [False] * n
    cells: dict[tuple[int, int], list[int]] = {}
    for k, (p, _eid) in enumerate(pt_list):
        cells.setdefault(
            (int(math.floor(float(p[0]) / cell)),
             int(math.floor(float(p[1]) / cell))), []).append(k)
    neighbours = {e["id"]: set() for e in entities}
    shared = []
    for i in range(n):
        if used[i]:
            continue
        pi, ei = pt_list[i]
        group = [i]
        used[i] = True
        ci = (int(math.floor(float(pi[0]) / cell)),
              int(math.floor(float(pi[1]) / cell)))
        cand = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                cand.extend(cells.get((ci[0] + dx, ci[1] + dy), ()))
        for j in sorted(cand):
            if j <= i or used[j]:
                continue
            pj, ej = pt_list[j]
            if ej == ei:
                continue
            if float(np.hypot(*(pj - pi))) <= tol:
                group.append(j)
                used[j] = True
        if len(group) >= 2:
            ids = list({pt_list[k][1] for k in group})
            mean = np.mean([pt_list[k][0] for k in group], axis=0)
            shared.append({"point": [round(float(mean[0]), 2),
                                     round(float(mean[1]), 2)],
                           "entities": ids})
            for a in ids:
                for b in ids:
                    if a != b:
                        neighbours[a].add(b)
    return shared, neighbours


def _parallel_candidate_pairs(axes, par):
    """Candidate index pairs (i < j) for the near-parallel scan.

    Buckets each line by its canonicalized direction -- angle modulo 180
    at bin width ``w >= par`` (``nbins = floor(180 / par)``) -- so any pair
    the reference walk accepts (angle delta <= par) shares a bucket within
    the wrap-aware +-2 ring probes (the belt: floating-point boundary
    rounding cannot push an accepted pair outside two bin steps, and the
    modulo wrap at 0/180 is covered). Ordered candidates: sorted (i, j),
    the reference walk's own iteration order.
    """
    nbins = max(1, int(math.floor(180.0 / par)))
    w = 180.0 / nbins
    n = len(axes)
    thetas = []
    for _p1, u, _l in axes:
        thetas.append(math.degrees(math.atan2(u[1], u[0])) % 180.0)
    buckets: dict[int, list[int]] = {}
    for i, theta in enumerate(thetas):
        buckets.setdefault(int(math.floor(theta / w)) % nbins, []).append(i)
    pairs = set()
    for i, theta in enumerate(thetas):
        tb = int(math.floor(theta / w)) % nbins
        for dt in (-2, -1, 0, 1, 2):
            for j in buckets.get((tb + dt) % nbins, ()):
                if j > i:
                    pairs.add((i, j))
    return sorted(pairs)


def _parallel_pairs_fallback(ent_by_id, lines, params, relations):
    """Reference pairwise near-parallel walk (degenerate-tolerance belt).

    Used verbatim when ``parallel_angle_tolerance_deg`` is <= 0 (the
    bucket proof needs a positive tolerance); same expressions and order
    as the reference path's own scan.
    """
    for ii in range(len(lines)):
        for jj in range(ii + 1, len(lines)):
            ea, eb = ent_by_id[lines[ii]], ent_by_id[lines[jj]]
            p1a, ua, la = _line_axis(ea)
            p1b, ub, lb = _line_axis(eb)
            delta = _angle_diff(float(np.degrees(np.arctan2(ua[1], ua[0]))),
                                float(np.degrees(np.arctan2(ub[1], ub[0]))))
            if delta > float(params["parallel_angle_tolerance_deg"]):
                continue
            pa = np.asarray(ea["p1"], float)
            pb = np.asarray(eb["p1"], float)
            nrm = np.array([-ua[1], ua[0]])
            sep = float(abs((pb - pa) @ nrm))
            if sep <= 1.6:  # collinear same line, not near-parallel pair
                continue
            if sep > max(la, lb):
                continue
            relations.append({
                "type": "near-parallel", "entities": [lines[ii], lines[jj]],
                "angleDeltaDeg": round(delta, 2),
                "separationPx": round(sep, 2),
                "detail": {"angleDeltaDeg": round(delta, 2),
                           "separationPx": round(sep, 2)},
                "note": _CONFIRM_NOTE,
            })


def _parallel_pairs_indexed(ent_by_id, lines, params, relations):
    """Near-parallel relations over orientation-bucket candidate pairs.

    Per-line values (axis, angle, normal, anchor, length) are precomputed
    once; they are the identical floats the reference walk recomputes per
    pair (_line_axis and the angle/normal expressions are deterministic),
    and each candidate pair runs the exact reference block, so relation
    payloads and (ii, jj)-lexicographic order are byte-equal to it.
    """
    axes = [_line_axis(ent_by_id[lid]) for lid in lines]
    angles = [float(np.degrees(np.arctan2(u[1], u[0]))) for _p1, u, _l in axes]
    pa = [np.asarray(ent_by_id[lid]["p1"], float) for lid in lines]
    nrm = [np.array([-u[1], u[0]]) for _p1, u, _l in axes]
    lens = [l for _p1, _u, l in axes]
    for ii, jj in _parallel_candidate_pairs(axes,
                                            float(params[
                                                "parallel_angle_tolerance_deg"])):
        delta = _angle_diff(float(angles[ii]), float(angles[jj]))
        if delta > float(params["parallel_angle_tolerance_deg"]):
            continue
        sep = float(abs((pa[jj] - pa[ii]) @ nrm[ii]))
        if sep <= 1.6:  # collinear same line, not near-parallel pair
            continue
        if sep > max(lens[ii], lens[jj]):
            continue
        relations.append({
            "type": "near-parallel", "entities": [lines[ii], lines[jj]],
            "angleDeltaDeg": round(delta, 2),
            "separationPx": round(sep, 2),
            "detail": {"angleDeltaDeg": round(delta, 2),
                       "separationPx": round(sep, 2)},
            "note": _CONFIRM_NOTE,
        })


def _build_geometry_graph_pruned(candidates, params):
    """Indexed fast build for large documents (R-FIX-GRAPH).

    Same assembly and relation passes as
    :func:`_build_geometry_graph_reference`, with the two superlinear
    scans replaced: endpoint sharing via the tolerance dict grid
    (:func:`_endpoint_sharing_indexed`) and near-parallel via
    canonicalized-direction orientation buckets
    (:func:`_parallel_pairs_indexed`). The near-tangent, near-concentric
    and near-tangent-at-endpoint passes keep the reference loop bodies
    (the endpoint pass only swaps the O(L*C) set-comprehension membership
    test for the equivalent type test; both mean "exactly one line and
    one circle/arc in the group", from the same ent_by_id lookups). Every
    changed pass still runs the exact reference float math per candidate,
    so relation sets and orders match the reference walk's.
    """
    counters = {"line": 0, "circle": 0, "arc": 0}
    entities = []
    endpoints = {}
    for cand in candidates:
        t = cand.get("type")
        if t not in counters:
            continue
        counters[t] += 1
        prefix = {"line": "L", "circle": "C", "arc": "A"}[t]
        eid = f"{prefix}{counters[t]}"
        ent = dict(cand)
        ent["id"] = eid
        ev = ent.get("evidencePoints")
        if ev is not None and not isinstance(ev, list):
            ent["evidencePoints"] = None
        ent["evidencePixelCount"] = (len(ev) if isinstance(ev, list)
                                     else cand.get("memberCount", 0))
        entities.append(ent)
        endpoints[eid] = _entity_endpoints(cand)

    # endpoint sharing -> adjacency clusters (indexed; byte-equal groups)
    shared, neighbours = _endpoint_sharing_indexed(entities, endpoints, params)
    adjacency = {e["id"]: sorted(neighbours[e["id"]]) for e in entities}

    relations = []
    ent_by_id = {e["id"]: e for e in entities}

    # near-parallel (lines): orientation-bucket candidates, exact math
    lines = [e["id"] for e in entities if e["type"] == "line"]
    if len(lines) > 1:
        if float(params["parallel_angle_tolerance_deg"]) > 0.0:
            _parallel_pairs_indexed(ent_by_id, lines, params, relations)
        else:
            _parallel_pairs_fallback(ent_by_id, lines, params, relations)

    # near-tangent: line against circle/arc supporting circle
    curved = [e["id"] for e in entities if e["type"] in ("circle", "arc")]
    for lid in lines:
        le = ent_by_id[lid]
        p1, u, length = _line_axis(le)
        for cid in curved:
            ce = ent_by_id[cid]
            c = np.array([ce["cx"], ce["cy"]], float)
            r = float(ce["r"])
            nrm = np.array([-u[1], u[0]])
            d = float((c - p1) @ nrm)
            along = float((c - p1) @ u)
            if abs(abs(d) - r) > float(params["tangency_distance_tolerance"]):
                continue
            if not (-float(params["contact_extension"]) <= along
                    <= length + float(params["contact_extension"])):
                continue
            relations.append({
                "type": "near-tangent", "entities": [lid, cid],
                "detail": {"distancePx": round(abs(d), 2),
                           "radiusPx": round(r, 2)},
                "note": _CONFIRM_NOTE,
            })

    # arc-arc / arc-circle / circle-circle tangency + concentric
    for ii in range(len(curved)):
        for jj in range(ii + 1, len(curved)):
            ca, cb = ent_by_id[curved[ii]], ent_by_id[curved[jj]]
            dra = np.array([ca["cx"], ca["cy"]], float)
            drb = np.array([cb["cx"], cb["cy"]], float)
            dist_c = float(np.hypot(*(dra - drb)))
            ra, rb = float(ca["r"]), float(cb["r"])
            if dist_c <= float(params["concentric_center_tolerance"]) \
                    and abs(ra - rb) > max(3.0, 0.03 * max(ra, rb)):
                relations.append({
                    "type": "near-concentric",
                    "entities": [curved[ii], curved[jj]],
                    "detail": {"centerDeltaPx": round(dist_c, 2),
                               "radiiPx": [round(ra, 2), round(rb, 2)]},
                    "note": _CONFIRM_NOTE,
                })
                continue
            for target in (ra + rb, abs(ra - rb)):
                if abs(dist_c - target) <= float(params["tangency_distance_tolerance"]):
                    relations.append({
                        "type": "near-tangent",
                        "entities": [curved[ii], curved[jj]],
                        "detail": {"centerDistancePx": round(dist_c, 2),
                                   "radiiPx": [round(ra, 2), round(rb, 2)]},
                        "note": _CONFIRM_NOTE,
                    })
                    break

    # near-tangent-at-endpoint: shared endpoint where a line meets an
    # arc/circle and the line direction matches the tangent there.
    # Membership via type test (equivalent to the reference scan over
    # every {line, curved} id set: shared groups qualify exactly when they
    # hold one line id and one circle/arc id).
    line_ids = set(lines)
    curved_ids = set(curved)
    for sh in shared:
        sh_ents = sh["entities"]
        if len(sh_ents) != 2:
            continue
        a, b = sh_ents
        if not ((a in line_ids and b in curved_ids)
                or (b in line_ids and a in curved_ids)):
            continue
        # T4-F3 fix: pick the line by the pair member's actual type -- this
        # hardcoded lid="L1" crashed with KeyError 'cx' whenever the line's
        # stable id was not literally "L1" (any line-arc shared endpoint
        # where the line was L2, L3, ...).
        lid = a if ent_by_id[a]["type"] == "line" else b
        cid = b if lid == a else a
        le, ce = ent_by_id[lid], ent_by_id[cid]
        p1, u, _ = _line_axis(le)
        c = np.array([ce["cx"], ce["cy"]], float)
        p = np.asarray(sh["point"], float)
        radv = _unit(p - c)
        tv = np.array([-radv[1], radv[0]])  # increasing-angle tangent
        uv = u if u @ tv >= 0 else -u
        delta = float(np.degrees(np.arccos(np.clip(abs(np.dot(tv, uv)), -1.0, 1.0))))
        if delta <= float(params["tangency_angle_tolerance_deg"]):
            relations.append({
                "type": "near-tangent-at-endpoint", "entities": [lid, cid],
                "detail": {"angleDeltaDeg": round(delta, 2)},
                "point": sh["point"], "note": _CONFIRM_NOTE,
            })

    confs = [e.get("confidence") for e in entities if e.get("confidence") is not None]
    graph = {
        "entities": entities,
        "endpoints": {eid: [[round(float(p[0]), 2), round(float(p[1]), 2)]
                            for p in plist] for eid, plist in endpoints.items()},
        "adjacency": adjacency,
        "sharedEndpoints": shared,
        "relations": relations,
        "stats": {
            "counts": counters,
            "confidenceMin": round(min(confs), 3) if confs else None,
            "relationCount": len(relations),
            "observabilityNote": "observations only; relations are notes for "
                                 "later confirmation, no downstream "
                                 "interpretation performed here",
        },
    }
    return graph


def detect_primitives_graph(image, excluded_mask=None, **overrides):
    """Convenience: run the three B3 detectors and assemble the graph.

    Lines are detected first; their supporting ink is marked consumed
    (``excluded_mask``) so circles and arcs fit on the remaining evidence.
    """
    from traceforge.processing.arc_fitting import fit_arc
    from traceforge.processing.circle_fitting import detect_circles
    from traceforge.processing.line_detection import detect_lines, ink_mask

    candidates = []
    lines = detect_lines(image, excluded_mask=excluded_mask, **{
        k: v for k, v in overrides.items()
        if k in ("gap_tolerance", "collinear_tolerance", "angle_tolerance")})
    candidates.extend(lines)

    ink = ink_mask(image, excluded_mask=excluded_mask)
    consumed = np.zeros(ink.shape, bool)
    for seg in lines:
        pts = np.asarray(seg["evidencePoints"], float) if \
            seg.get("evidencePoints") else []
        for p in pts:
            ix = int(round(p[0]))
            iy = int(round(p[1]))
            if 0 <= iy < ink.shape[0] and 0 <= ix < ink.shape[1]:
                consumed[max(0, iy - 3):iy + 4, max(0, ix - 3):ix + 4] = True
    circles = detect_circles(image, excluded_mask=consumed, **{
        k: v for k, v in overrides.items() if k.startswith("radius")
        or k in ("inlier_tolerance", "coverage_min_for_full_circle")})
    candidates.extend(circles)

    # residual elongated components that are neither lines nor full circles:
    # try analytic arc fits per component
    ink_rest = ink & ~consumed
    if ink_rest.any():
        from cv2 import connectedComponentsWithStats
        num, labels, _stats, _cents = connectedComponentsWithStats(
            ink_rest.astype(np.uint8), 8)
        for lab in range(1, num):
            x, y, w2, h2, area = _stats[lab]
            if area < 20 or max(w2, h2) < 15:
                continue
            ys2, xs2 = np.nonzero(labels == lab)
            pts = np.stack([xs2, ys2], axis=1).astype(float)
            if len(pts) > 4000:
                pts = pts[:: max(1, len(pts) // 4000)]
            try:
                arc = fit_arc(points=pts)
            except Exception:
                continue
            if arc is None:
                continue
            if 30.0 <= arc["coverageDeg"] <= 345.0 and arc["residualRms"] <= 2.0:
                candidates.append(arc)
    return build_geometry_graph(candidates, **{
        k: v for k, v in overrides.items()
        if k in DEFAULT_PARAMS})
