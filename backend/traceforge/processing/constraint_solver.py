"""TraceForge scoped 2D parametric constraint solver (SPEC §4, ADR-001, lane B5).

ADR-001: SolveSpace is GPL-3 and FreeCAD Sketcher is not embeddable, so a
deterministic, small, own solver is implemented behind this module (replaceable
adapter — callers only use :func:`run`).

Scope
-----
A *scoped* solver: numeric least-squares over the parameter vectors of plain
entity dicts.  It is NOT a general symbolic CAD kernel: no symbolic reduction,
no automatic equation-graph analysis.  If GPL constraints ever change, only
this file changes.

Entity parameterization
-----------------------
Entities are plain dicts passed as ``{entity_id: spec}`` where ``spec`` carries
a ``type`` plus numeric parameters:

* ``line``   : ``x1, y1, x2, y2`` (4 params)
* ``circle`` : ``cx, cy, r`` (3 params)
* ``arc``    : ``cx, cy, r, startAngleDeg, endAngleDeg`` (5 params) — the arc
  sweep is represented by the *kept* angles in the entity parameters; whether
  the visual sweep is cw/ccw is metadata on the entity (``direction``) and does
  not change the numeric parameterization.  Angles are degrees, x = cx +
  r·cos(θ), y = cy + r·sin(θ).  Choosing angles instead of endpoint points
  keeps arc endpoints reasonable only as long as no constraint optimizes the
  angles directly (tangency/coincidence does move them implicitly).
* ``point``  : ``x, y`` (2 params)

A spec may set ``locked: True``: the entity then acts as **fixed parameters**
(driving constraints reference its values but the solver never moves it).
Locked entity values must come back bit-exact — asserted in tests.

Constraints (SPEC §4 minimum set)
---------------------------------
Plain dicts ``{"id", "type", "entityIds": [...], "parameter": {...}, ...}``.
Endpoints are selected with the optional ``parameter`` keys ``"endA"`` /
``"endB"`` (1 = first endpoint / start, 2 = second endpoint / end) and ``"which"``:
0 = center (arc/circle), 1 = first endpoint (default), 2 = second endpoint.
Defaults: coincident → endA=2, endB=1 (chain continuity); fixed-point → which=1;
h/v-distance for two entities → endA/endB default 1/1; everything else is
computed from standard parameters.

Supported types (with residual definitions):
coincident (Δp, 2 residuals), horizontal/vertical (line endpoint Δy/Δx),
parallel (normalized cross of direction vectors), perpendicular (dot),
tangent-line-arc (|signed dist(center, line)| − r), tangent-arc-arc
(|d(c1,c2)| − (r1+r2) externally, or − |r1−r2| with ``{"internal": true}``;
the internal form is non-smooth at r1==r2 — documented, default external),
concentric (Δcenter, 2 residuals), equal-length (Δlen), equal-radius (Δr),
fixed-length (len − v), radius (r − v), diameter (r − v/2), h-distance /
v-distance (Δx/Δy between two endpoints − v; if one line entity only, x2−x1 /
y2−y1 − v), point-distance (|pA−pB| − v), angle (degrees between two line
directions, normalized to (−180, 180]; or arc sweep if a single arc is
referenced), fixed-point (p − (v.x, v.y), 2 residuals).

Solver states: ``underconstrained`` / ``fully-constrained`` /
``inconsistent`` / ``failed``.  Numerics: squared-residual Gauss–Newton least
squares (numeric central-difference Jacobian) with backtracking line search.
**When inconsistent the solver NEVER silently settles**: it reports the status
plus the largest-residual constraint ids, and locked dimensions are never
altered (locked params stay bit-exact).  Underconstrained runs report the
remaining DOF count.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

__all__ = [
    "SOLVER_TOLERANCE",
    "run",
    "residual_for_constraints",
]

SOLVER_TOLERANCE = 1e-6  # mm-scale absolute residual tolerance on the RMS

_PARAM_KEYS: dict[str, list[str]] = {
    "line": ["x1", "y1", "x2", "y2"],
    "circle": ["cx", "cy", "r"],
    "arc": ["cx", "cy", "r", "startAngleDeg", "endAngleDeg"],
    "point": ["x", "y"],
}


class SolverMSError(Exception):
    """Raised when the caller passes malformed entities/constraints."""


# --------------------------------------------------------------- helpers ----
def _entity_params(spec: dict) -> list[tuple[str, float]]:
    t = spec.get("type")
    if t not in _PARAM_KEYS:
        raise SolverMSError(f"entity type {t!r} not supported by scoped solver")
    return [(k, float(spec[k])) for k in _PARAM_KEYS[t]]


def _is_locked(spec: dict) -> bool:
    return bool(spec.get("locked", False))


def _pack(specs: dict[str, dict], var_order: list[tuple[str, str]]) -> np.ndarray:
    return np.array([float(specs[eid][k]) for eid, k in var_order], float)


def _unpack(x: np.ndarray, var_order, specs: dict[str, dict]) -> dict[str, dict[str, float]]:
    """Per-entity numeric param dict for all entities (incl. locked values)."""
    x = np.asarray(x, float)
    index = {i: (eid, k) for i, (eid, k) in enumerate(var_order)}
    out: dict[str, dict[str, float]] = {}
    for eid, spec in specs.items():
        keys = _PARAM_KEYS[spec["type"]]
        vals = {k: float(spec[k]) for k in keys}
        if not _is_locked(spec):
            for i, (veid, vk) in index.items():
                if veid == eid:
                    vals[vk] = float(x[i])
        out[eid] = vals
    return out


def _point(params: dict[str, float], etype: str, end: int) -> tuple[float, float]:
    """Geometry point selection. end 0 = center (arc/circle), 1 = first
    endpoint (start), 2 = second endpoint (end)."""
    if etype in ("line",):
        if end == 1:
            return params["x1"], params["y1"]
        return params["x2"], params["y2"]
    if etype in ("arc", "circle", "ellipse"):
        if end == 0:
            return params["cx"], params["cy"]
        ang = math.radians(params["startAngleDeg"]) if end == 1 else math.radians(params["endAngleDeg"])
        return params["cx"] + params["r"] * math.cos(ang), params["cy"] + params["r"] * math.sin(ang)
    if etype == "point":
        return params["x"], params["y"]
    raise SolverMSError(f"endpoint selection not supported for {etype!r}")


def _dir_vector(params: dict[str, float]) -> tuple[float, float]:
    return params["x2"] - params["x1"], params["y2"] - params["y1"]


def _end_selection(param: dict | None, entity_specs: list[dict], ids: list[str], default: tuple[int, int]) -> tuple[int, int]:
    p = dict(param or {})
    a = int(p.get("endA", default[0]))
    b = int(p.get("endB", default[1]))
    return a, b


# ------------------------------------------------- residual construction ----
def _residuals_for_constraint(ctype: str, specs: list[dict], ids: list[str], param: dict | None,
                              params_by_eid: dict[str, dict[str, float]]) -> np.ndarray:
    p = dict(param or {})
    params = [params_by_eid[e] for e in ids]
    types = [s["type"] for s in specs]

    def pt(i: int, end: int):
        return _point(params[i], types[i], end)

    if ctype == "coincident":
        a, b = _end_selection(param, specs, ids, (2, 1))
        pa, pb = pt(0, a), pt(1, b)
        return np.array([pa[0] - pb[0], pa[1] - pb[1]])
    if ctype == "horizontal":
        return np.array([params[0]["y1"] - params[0]["y2"]])
    if ctype == "vertical":
        return np.array([params[0]["x1"] - params[0]["x2"]])
    if ctype == "parallel":
        ax, ay = _dir_vector(params[0]); bx, by = _dir_vector(params[1])
        la = math.hypot(ax, ay); lb = math.hypot(bx, by)
        if la < 1e-12 or lb < 1e-12: return np.array([1.0])
        return np.array([(ax * by - ay * bx) / (0.5 * (la + lb))])
    if ctype == "perpendicular":
        ax, ay = _dir_vector(params[0]); bx, by = _dir_vector(params[1])
        return np.array([ax * bx + ay * by])
    if ctype == "tangent-line-arc":
        if types[1] == "circle":
            # full circle: distance from center to line equals r (either side)
            ax, ay = _dir_vector(params[0])
            la = math.hypot(ax, ay)
            if la < 1e-12: return np.array([1.0])
            cx, cy = pt(1, 0)
            px, py = pt(0, 1)
            signed = ((cy - py) * ax - (cx - px) * ay) / la
            return np.array([signed - params[1]["r"]])
        # tangent at an arc endpoint (parameter "end": 1 start / 2 end, default 1):
        #   r1 = endpoint lies on the line  (signed perpendicular distance)
        #   r2 = line direction parallel to the tangent direction
        end = int(p.get("end", 1))
        ax, ay = _dir_vector(params[0])
        la = math.hypot(ax, ay)
        if la < 1e-12: return np.array([1.0, 1.0])
        px, py = pt(0, 1)
        ex, ey = pt(1, end)
        r1 = ((ey - py) * ax - (ex - px) * ay) / la
        th = math.radians(params[1]["startAngleDeg" if end == 1 else "endAngleDeg"])
        # tangent dir (-sin, cos); parallel <=> cross(line, tangent) == 0
        r2 = ax * math.cos(th) - ay * (-math.sin(th))
        return np.array([r1, r2])
    if ctype == "tangent-arc-arc":
        x1, y1 = pt(0, 0); x2, y2 = pt(1, 0)
        d = math.hypot(x2 - x1, y2 - y1)
        if p.get("internal"):
            return np.array([d - abs(params[0]["r"] - params[1]["r"])])
        return np.array([d - (params[0]["r"] + params[1]["r"])])
    if ctype == "concentric":
        c1 = pt(0, 0); c2 = pt(1, 0)
        return np.array([c1[0] - c2[0], c1[1] - c2[1]])
    if ctype == "equal-length":
        def _len(q):
            dx, dy = _dir_vector(q)
            return math.hypot(dx, dy)
        return np.array([_len(params[0]) - _len(params[1])])
    if ctype == "equal-radius":
        return np.array([params[0]["r"] - params[1]["r"]])
    if ctype == "fixed-length":
        dx, dy = _dir_vector(params[0])
        return np.array([math.hypot(dx, dy) - float(p["length"])])
    if ctype == "radius":
        return np.array([params[0]["r"] - float(p["radius"])])
    if ctype == "diameter":
        return np.array([params[0]["r"] - float(p["diameter"]) / 2.0])
    if ctype in ("h-distance", "v-distance"):
        if len(ids) == 1:
            if ctype == "h-distance":
                return np.array([(params[0]["x2"] - params[0]["x1"]) - float(p["value"])])
            return np.array([(params[0]["y2"] - params[0]["y1"]) - float(p["value"])])
        a, b = _end_selection(param, specs, ids, (1, 1))
        pa, pb = pt(0, a), pt(1, b)
        if ctype == "h-distance":
            return np.array([(pb[0] - pa[0]) - float(p["value"])])
        return np.array([(pb[1] - pa[1]) - float(p["value"])])
    if ctype == "point-distance":
        a, b = _end_selection(param, specs, ids, (1, 1))
        pa, pb = pt(0, a), pt(1, b)
        return np.array([math.hypot(pb[0] - pa[0], pb[1] - pa[1]) - float(p["value"])])
    if ctype == "angle":
        if len(ids) == 1 and types[0] == "arc":  # sweep of a single arc
            sweep = params[0]["endAngleDeg"] - params[0]["startAngleDeg"]
            return np.array([sweep - float(p["degrees"])])
        def _ang(q):
            dx, dy = _dir_vector(q)
            return math.degrees(math.atan2(dy, dx))
        d = (_ang(params[1]) - _ang(params[0]) + 180.0) % 360.0 - 180.0
        return np.array([d - float(p["degrees"])])
    if ctype == "fixed-point":
        which = int(p.get("which", 1))
        pa = pt(0, which)
        return np.array([pa[0] - float(p["x"]), pa[1] - float(p["y"])])
    raise SolverMSError(f"constraint type {ctype!r} not supported")


# ----------------------------------------------------------------- solve ----
def run(entities: dict[str, dict], constraints: list[dict], *,
        tolerance: float = SOLVER_TOLERANCE, max_iterations: int = 200) -> dict:
    """Solve the parametric system. See module docstring for the contract.

    Returns ``{status, perConstraintResiduals, iterations, unconstrainedDof,
    adjustedEntities}``.
    """
    specs = dict(entities)
    for eid, s in specs.items():
        if s.get("type") not in _PARAM_KEYS:
            raise SolverMSError(f"unknown entity type for {eid!r}: {s.get('type')!r}")

    var_order = [(eid, k) for eid, s in specs.items() if not _is_locked(s)
                 for k, _ in _entity_params(s)]

    driving = [c for c in constraints if c.get("enabled", True) and c.get("status", "driving") == "driving"]
    report_only = [c for c in constraints if c not in driving]

    def params_from(x: np.ndarray) -> dict[str, dict[str, float]]:
        out = {}
        lookup = {i: (eid, k) for i, (eid, k) in enumerate(var_order)}
        for eid, s in specs.items():
            keys = _PARAM_KEYS[s["type"]]
            vals = {k: float(s[k]) for k in keys}
            if not _is_locked(s):
                for i, (veid, vk) in lookup.items():
                    if veid == eid:
                        vals[vk] = float(x[i])
            # keep locked values bit-exact: taken straight from the input spec
            out[eid] = vals
        return out

    def residual_vec(x: np.ndarray, all_constraints: list[dict] | None = None) -> np.ndarray:
        prms = params_from(x)
        cons = driving if all_constraints is None else all_constraints
        chunks = []
        for c in cons:
            ids = list(c.get("entityIds", []))
            spcs = [specs[e] for e in ids]
            chunks.append(_residuals_for_constraint(c["type"], spcs, ids, c.get("parameter"), prms))
        return np.concatenate(chunks) if chunks else np.zeros(0)

    try:
        x = _pack(specs, var_order)
        if not np.all(np.isfinite(x)):
            raise SolverMSError("non-finite entity parameters")
        r = residual_vec(x)
        m = r.size
        v = x.size
        status = None
        iterations = 0
        for iterations in range(1, max_iterations + 1):
            jac = _numeric_jacobian(x, residual_vec)
            try:
                step, *_ = np.linalg.lstsq(jac.astype(float), -r.astype(float), rcond=None)
            except np.linalg.LinAlgError:
                status = "failed"
                break
            if not np.all(np.isfinite(step)):
                status = "failed"
                break
            # backtracking line search on rms
            rm0 = float(np.sqrt(np.mean(r * r))) if r.size else 0.0
            t = 1.0
            for _ls in range(40):
                xn = x + t * step
                rn = residual_vec(xn)
                if rn.size == 0 or np.all(np.isfinite(rn)):
                    rmn = float(np.sqrt(np.mean(rn * rn))) if rn.size else 0.0
                    if rmn < rm0 or rmn < tolerance:
                        break
                t *= 0.5
            else:
                break  # cannot improve along this direction
            x, r = xn, rn
            rm = float(np.sqrt(np.mean(r * r))) if r.size else 0.0
            if rm < tolerance:
                break
            if float(np.linalg.norm(step)) < 1e-12:
                break
        rm = float(np.sqrt(np.mean(r * r))) if r.size else 0.0

        all_params = params_from(x)
        per: dict[str, float] = {}
        rr = residual_vec(x, driving)
        for c in driving:
            n = _residual_count(c, specs)
            per[c["id"]] = float(np.linalg.norm(rr[:n])) if n else 0.0
            rr = rr[n:]
        for c in report_only:  # reference/disabled: reported, not solved
            try:
                rv = _residuals_for_constraint(c["type"], [specs[e] for e in c["entityIds"]],
                                               list(c["entityIds"]), c.get("parameter"), all_params)
                per[c["id"]] = float(np.linalg.norm(rv))
            except Exception:
                per[c["id"]] = float("nan")

        jac = _numeric_jacobian(x, residual_vec) if var_order else np.zeros((m, 0))
        rank = int(np.linalg.matrix_rank(jac)) if jac.size else 0
        dof = v - rank
        if status == "failed":
            pass
        elif rm > tolerance:
            # irreducible conflict: NEVER silently settle (ADR-001)
            status = "inconsistent"
        elif dof > 0 or m < v:
            status = "underconstrained"
            dof = max(dof, v - m)  # at least the structural shortfall
        else:
            status = "fully-constrained"

        return {
            "status": status,
            "perConstraintResiduals": per,
            "iterations": int(iterations),
            "unconstrainedDof": int(dof),
            "adjustedEntities": {eid: {**specs[eid], **all_params[eid]} for eid in specs},
        }
    except SolverMSError:
        raise
    except Exception as exc:  # numerical failure -> 'failed', never silent settle
        return {
            "status": "failed",
            "perConstraintResiduals": {},
            "iterations": 0,
            "unconstrainedDof": 0,
            "adjustedEntities": dict(entities),
            "error": str(exc),
        }


def _residual_count(c: dict, specs: dict[str, dict]) -> int:
    try:
        prms = {e: {k: float(specs[e][k]) for k in _PARAM_KEYS[specs[e]["type"]]} for e in c["entityIds"]}
        return int(_residuals_for_constraint(c["type"], [specs[e] for e in c["entityIds"]],
                                             list(c["entityIds"]), c.get("parameter"), prms).size)
    except Exception:
        return 0


def _numeric_jacobian(x: np.ndarray, f) -> np.ndarray:
    n = x.size
    r0 = f(x)
    m = r0.size
    jac = np.zeros((m, n))
    for i in range(n):
        h = 1e-7 * max(1.0, abs(x[i]))
        xp, xm = x.copy(), x.copy()
        xp[i] += h
        xm[i] -= h
        jac[:, i] = (f(xp) - f(xm)) / (2 * h)
    return jac


def residual_for_constraints(entities: dict[str, dict], constraints: list[dict]) -> dict[str, float]:
    """Convenience: per-constraint residual norms at the *given* parameters."""
    params = {eid: {k: float(s[k]) for k in _PARAM_KEYS[s["type"]]} for eid, s in entities.items()}
    out = {}
    for c in constraints:
        ids = list(c.get("entityIds", []))
        rv = _residuals_for_constraint(c["type"], [entities[e] for e in ids], ids, c.get("parameter"), params)
        out[c["id"]] = float(np.linalg.norm(rv))
    return out
