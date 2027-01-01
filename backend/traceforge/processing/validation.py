"""TraceForge drawing validation (SPEC §10, lane B5).

Pure functions over plain entity/constraint/dimension dicts (schema-shaped;
Pydantic ``Entity``/``Constraint``/``Dimension`` objects work directly —
anything with ``.model_dump()`` is normalized).  Returns a
:class:`ValidationReport` with severity-tiered issues:

* ``fatal``       — must fix before solving/export (invalid geometry params,
                    conflicting driving dimensions, unsupported export types)
* ``warnings``    — recoverable problems (duplicates, zero-length, broken
                    endpoint relations, overlap/self-intersection,
                    inconsistent tangency, duplicate dimensions, geometry
                    outside the page)
* ``advisory``    — quality notes (unexpected gaps, unconstrained entities)

Checks (SPEC §10): duplicates, zero-length segments, invalid radii / arc
params, broken endpoint relations, unexpected gaps between connected-config
entities, overlapping / self-intersecting paths (shapely, optional — the
check is skipped with an advisory note when shapely is unavailable),
conflicting driving dimensions, inconsistent tangency residuals,
unconstrained entities, duplicate dimensions, geometry outside page bounds,
unsupported export entity types.
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from typing import Any, Iterable

__all__ = ["Issue", "ValidationReport", "validate", "SUPPORTED_EXPORT_TYPES"]

SUPPORTED_EXPORT_TYPES = {"line", "arc", "circle", "polyline", "point", "text", "spline"}
_EPS = 1e-6          # coordinate coincidence tolerance (mm)
_GAP_TOL = 0.5       # "unexpected gap" proximity tolerance (mm)
_TAN_TOL = 1e-3      # geometric tangency residual tolerance (mm)


@dataclass(frozen=True)
class Issue:
    severity: str      # fatal | warn | advisory
    check: str
    entityId: str
    message: str


@dataclass
class ValidationReport:
    fatal: list[Issue] = field(default_factory=list)
    warnings: list[Issue] = field(default_factory=list)
    advisory: list[Issue] = field(default_factory=list)

    def add(self, issue: Issue) -> None:
        {"fatal": self.fatal, "warn": self.warnings, "advisory": self.advisory}[issue.severity].append(issue)

    @property
    def ok(self) -> bool:
        return not self.fatal

    def to_dicts(self) -> dict[str, list[dict]]:
        return {
            "fatal": [asdict(i) for i in self.fatal],
            "warnings": [asdict(i) for i in self.warnings],
            "advisory": [asdict(i) for i in self.advisory],
        }


# ------------------------------------------------------------- normalization
def _norm_entity(e: Any) -> dict:
    if hasattr(e, "model_dump"):
        e = e.model_dump()
    if not isinstance(e, dict):
        raise TypeError(f"entity must be a dict or Pydantic model, got {type(e)!r}")
    geom = e.get("geometry") or e
    if hasattr(geom, "model_dump"):
        geom = geom.model_dump()
    return {**e, "geometry": geom, "id": e.get("id", "")}


def _norm_constraint(c: Any) -> dict:
    return c.model_dump() if hasattr(c, "model_dump") else dict(c)


def _pts(geom: dict, *, sample_curves: bool = False) -> list[tuple[float, float]]:
    t = geom.get("type")
    if t == "line":
        return [(float(geom["x1"]), float(geom["y1"])), (float(geom["x2"]), float(geom["y2"]))]
    if t == "polyline" or t == "spline":
        return [(float(p[0]), float(p[1])) for p in geom["points"]]
    if t in ("circle",):
        if not sample_curves:
            return [(float(geom["cx"]), float(geom["cy"]))]
    if t in ("point",):
        return [(float(geom["x"]), float(geom["y"]))]
    if t == "text":
        return [(float(geom.get("x", 0.0)), float(geom.get("y", 0.0)))]
    if t == "arc" or (t == "circle" and sample_curves):
        cx, cy, r = float(geom["cx"]), float(geom["cy"]), float(geom["r"])
        if t == "circle":
            a0, a1 = 0.0, 360.0
        else:
            a0, a1 = float(geom.get("startAngleDeg", 0.0)), float(geom.get("endAngleDeg", 0.0))
        n = 36
        return [(cx + r * math.cos(math.radians(a0 + (a1 - a0) * i / n)),
                 cy + r * math.sin(math.radians(a0 + (a1 - a0) * i / n))) for i in range(n + 1)]
    if t == "ellipse":
        return [(float(geom["cx"]), float(geom["cy"]))]
    return []


def _key(v: float) -> float:
    return round(v, 6)


# ------------------------------------------------------------------ checks --
def _norm_page_dims(pageDims: Any) -> tuple[float, float] | None:
    """Accept every pageDims shape in the wild (T5-F1 fix).

    * ``{w, h}`` dict (legacy single-page shape),
    * ``[w, h]`` pair of numbers,
    * ``[{w, h}, ...]`` — the schema ``Project.pageDims`` list of Dims;
      the first page's dims are used for the bounds check (same rule as
      the exporters' ``page_size_mm``).
    """
    if pageDims is None:
        return None
    if isinstance(pageDims, dict):
        return (float(pageDims.get("w", 0)), float(pageDims.get("h", 0)))
    if isinstance(pageDims, (list, tuple)):
        if not pageDims:
            return None
        first = pageDims[0]
        if isinstance(first, dict):
            return (float(first.get("w", 0)), float(first.get("h", 0)))
        if len(pageDims) == 2 and all(isinstance(v, (int, float)) for v in pageDims):
            return (float(pageDims[0]), float(pageDims[1]))
        raise ValueError(
            f"pageDims must be a {{w, h}} dict, a [w, h] pair or a list of "
            f"{{w, h}} dicts, got {pageDims!r}"
        )
    raise ValueError(
        f"pageDims must be a {{w, h}} dict, a [w, h] pair or a list of "
        f"{{w, h}} dicts, got {pageDims!r}"
    )


def validate(entities: Iterable[Any], constraints: Iterable[Any] = (),
             dimensions: Iterable[Any] = (), pageDims: Any = None, *,
             gap_tolerance: float = _GAP_TOL, tangency_tolerance: float = _TAN_TOL) -> ValidationReport:
    """Run all SPEC §10 checks; pure — inputs are never mutated."""
    ents = {e.get("id", f"#unnamed{i}"): e for i, e in enumerate(_norm_entity(e) for e in entities)}
    cons = [_norm_constraint(c) for c in constraints]
    dims = [d.model_dump() if hasattr(d, "model_dump") else dict(d) for d in dimensions]
    rep = ValidationReport()

    # 1. duplicate entities (same type + identical geometry within tolerance)
    seen: dict[tuple, list[str]] = {}
    for eid, e in ents.items():
        g = dict(e["geometry"])
        vals = tuple(_key(float(v)) for k, v in sorted(g.items()) if isinstance(v, (int, float)))
        k = (g.get("type"), vals)
        seen.setdefault(k, []).append(eid)
    for group, ids in seen.items():
        if len(ids) > 1:
            for eid in ids:
                rep.add(Issue("warn", "duplicate-entities", eid,
                              f"duplicate entity geometry shared with {sorted(set(ids) - {eid})}"))

    # 2. zero-length segments
    for eid, e in ents.items():
        g = e["geometry"]
        if g.get("type") == "line":
            if math.hypot(g["x2"] - g["x1"], g["y2"] - g["y1"]) <= _EPS:
                rep.add(Issue("warn", "zero-length", eid, "zero-length line segment"))
        if g.get("type") in ("polyline", "spline") and len(g.get("points", [])) > 1:
            for i in range(len(g["points"]) - 1):
                (x1, y1), (x2, y2) = g["points"][i], g["points"][i + 1]
                if math.hypot(float(x2) - float(x1), float(y2) - float(y1)) <= _EPS:
                    rep.add(Issue("warn", "zero-length", eid, f"zero-length polyline segment at index {i}"))
                    break

    # 3. invalid radii / arc params
    for eid, e in ents.items():
        g = e["geometry"]
        if g.get("type") in ("circle", "arc", "ellipse"):
            for rk in ("r", "rx", "ry"):
                if rk in g and float(g[rk]) <= 0:
                    rep.add(Issue("fatal", "invalid-geometry", eid, f"non-positive {rk}"))
        if g.get("type") == "arc":
            if _key(float(g["startAngleDeg"])) == _key(float(g["endAngleDeg"])):
                rep.add(Issue("fatal", "invalid-geometry", eid, "arc startAngle == endAngle (degenerate arc)"))

    # 4. broken endpoint relations + 5. unexpected gaps
    coincident_pairs: set[frozenset[str]] = set()
    for c in cons:
        ids = list(c.get("entityIds", []))
        if c.get("type") == "coincident" and len(ids) == 2 and all(i in ents for i in ids):
            coincident_pairs.add(frozenset(ids))
            p = dict(c.get("parameter") or {})
            end_a = p.get("endA", 2)
            end_b = p.get("endB", 1)
            ga, gb = ents[ids[0]]["geometry"], ents[ids[1]]["geometry"]
            try:
                pa = _sel_point(ga, int(end_a))
                pb = _sel_point(gb, int(end_b))
            except (KeyError, ValueError):
                continue
            d = math.hypot(pa[0] - pb[0], pa[1] - pb[1])
            if d > _EPS:
                rep.add(Issue("warn", "broken-endpoint-relation", ids[0],
                              f"coincident pair {ids} endpoint coordinates differ by {d:.6g} mm"))
    # gaps: near-touching endpoints that are neither shared nor constrained
    ep_index: list[tuple[tuple[float, float], str]] = []
    for eid, e in ents.items():
        for p in _pts(e["geometry"]):
            ep_index.append((p, eid))
    reported: set[frozenset[str]] = coincident_pairs
    for i, (pa, ea) in enumerate(ep_index):
        for (pb, eb) in ep_index[i + 1:]:
            if ea == eb or frozenset((ea, eb)) in reported:
                continue
            d = math.hypot(pa[0] - pb[0], pa[1] - pb[1])
            if _EPS < d <= gap_tolerance:
                rep.add(Issue("advisory", "unexpected-gap", ea,
                              f"endpoints of {ea} and {eb} are {d:.4g} mm apart but share no coincidence"))
                reported.add(frozenset((ea, eb)))

    # 6. overlapping / self-intersecting paths (shapely optional)
    _check_intersections(ents, rep)

    # 7. conflicting driving dimensions
    groups: dict[tuple, set[float]] = {}
    for d in dims:
        vals = d.get("parsedValue")
        if vals is None or d.get("status", "reference") != "driving":
            continue
        k = (d.get("type"), frozenset(d.get("associatedEntityIds") or []))
        groups.setdefault(k, set()).add(float(vals))
    for k, values in groups.items():
        if len(values) > 1:
            for d in dims:
                dk = (d.get("type"), frozenset(d.get("associatedEntityIds") or []))
                if dk == k and d.get("parsedValue") is not None:
                    rep.add(Issue("fatal", "conflicting-driving-dimensions", str(d.get("id", "")),
                                  f"driving dimensions on entities {sorted(k[1])} disagree: values {sorted(values)}"))
        # also geometry disagreement is checked by the solver

    # 8. inconsistent tangency residuals (geometric, solver-independent)
    for c in cons:
        ct = c.get("type", "")
        if not ct.startswith("tangent"):
            continue
        ids = list(c.get("entityIds", []))
        resid = c.get("residual")
        if resid is not None and float(resid) > tangency_tolerance:
            rep.add(Issue("fatal", "inconsistent-tangency", str(ids[0] if ids else ""),
                          f"tangency {c.get('id')} residual {resid:.4g} exceeds tolerance"))
            continue
        gp = _tangency_residual(ents, c)
        if gp is not None and gp > tangency_tolerance:
            rep.add(Issue("fatal", "inconsistent-tangency", str(ids[0] if ids else ""),
                          f"tangency {c.get('id')} geometric residual {gp:.4g} mm exceeds tolerance"))

    # 9. unconstrained entities (no constraint references them, not locked)
    constrained: set[str] = set()
    for c in cons:
        constrained.update(c.get("entityIds") or [])
    for eid, e in ents.items():
        if eid not in constrained and not e.get("locked", False) and e.get("type") != "text":
            rep.add(Issue("advisory", "unconstrained-entity", eid, "entity has no constraints and is not locked"))

    # 10. duplicate dimensions
    dseen: dict[tuple, list[str]] = {}
    for d in dims:
        pv = d.get("parsedValue")
        k = (d.get("type"), _key(float(pv)) if pv is not None else None,
             frozenset(d.get("associatedEntityIds") or []))
        dseen.setdefault(k, []).append(str(d.get("id", "")))
    for ids in dseen.values():
        if len(ids) > 1:
            rep.add(Issue("warn", "duplicate-dimensions", ids[0],
                          f"dimension duplicates {ids[1:]} (same type/value/associations)"))

    # 11. geometry outside page bounds (origin bottom-left, +Y up)
    page = _norm_page_dims(pageDims)
    if page is not None:
        w, h = page
        for eid, e in ents.items():
            for (x, y) in _pts(e["geometry"], sample_curves=True):
                if not (-_EPS <= x <= w + _EPS and -_EPS <= y <= h + _EPS):
                    rep.add(Issue("warn", "outside-page-bounds", eid,
                                  f"geometry extends outside page ({w:g}x{h:g} mm) at ({x:.4g}, {y:.4g})"))
                    break

    # 12. unsupported export entity types
    for eid, e in ents.items():
        t = str(e["geometry"].get("type"))
        if t not in SUPPORTED_EXPORT_TYPES:
            rep.add(Issue("fatal", "unsupported-export-type", eid,
                          f"entity type {t!r} has no direct export representation"))

    return rep


# --------------------------------------------------------------------------- 
def _sel_point(geom: dict, end: int) -> tuple[float, float]:
    t = geom.get("type")
    if t == "line": return (float(geom["x1" if end == 1 else "x2"]), float(geom["y1" if end == 1 else "y2"]))
    if t == "arc":
        ang = math.radians(float(geom["startAngleDeg" if end == 1 else "endAngleDeg"]))
        return (float(geom["cx"]) + float(geom["r"]) * math.cos(ang),
                float(geom["cy"]) + float(geom["r"]) * math.sin(ang))
    if t == "point": return float(geom["x"]), float(geom["y"])
    raise ValueError(f"no endpoint selection for {t!r}")


def _tangency_residual(ents: dict[str, dict], c: dict) -> float | None:
    ids = list(c.get("entityIds", []))
    if len(ids) != 2 or any(i not in ents for i in ids):
        return None
    ga, gb = ents[ids[0]]["geometry"], ents[ids[1]]["geometry"]
    ta, tb = ga.get("type"), gb.get("type")
    if c["type"] == "tangent-line-arc":
        line, arc = (ga, gb) if ta == "line" else (gb, ga)
        if not (line.get("type") == "line" and arc.get("type") in ("arc", "circle")):
            return None
        ax, ay = float(line["x2"] - line["x1"]), float(line["y2"] - line["y1"])
        la = math.hypot(ax, ay)
        if la < _EPS: return None
        cx, cy = float(arc["cx"]), float(arc["cy"])
        dist = abs((cy - float(line["y1"])) * ax - (cx - float(line["x1"])) * ay) / la
        return abs(dist - float(arc["r"]))
    if c["type"] == "tangent-arc-arc" and ta in ("arc", "circle") and tb in ("arc", "circle"):
        d = math.hypot(float(ga["cx"]) - float(gb["cx"]), float(ga["cy"]) - float(gb["cy"]))
        internal = bool((c.get("parameter") or {}).get("internal"))
        target = abs(float(ga["r"]) - float(gb["r"])) if internal else float(ga["r"]) + float(gb["r"])
        return abs(d - target)
    return None


def _check_intersections(ents: dict[str, dict], rep: ValidationReport) -> None:
    try:
        import shapely.geometry as sgeom
    except ImportError:
        rep.add(Issue("advisory", "overlap-check-unavailable", "",
                      "shapely not installed — overlap/self-intersection check skipped"))
        return
    shapes: dict[str, Any] = {}
    for eid, e in ents.items():
        g = e["geometry"]
        t = g.get("type")
        try:
            if t in ("line", "polyline", "spline"):
                pts = _pts(g)
                if len(pts) >= 2:
                    shapes[eid] = sgeom.LineString(pts)
            elif t in ("circle", "arc"):
                pts = _pts(g, sample_curves=True)
                shapes[eid] = sgeom.LineString(pts)
        except (ValueError, TypeError, KeyError):
            continue  # malformed geometry already handled by other checks
    ids = list(shapes)
    for i, ea in enumerate(ids):
        sa = shapes[ea]
        if not sa.is_simple:
            rep.add(Issue("warn", "self-intersection", ea, "path self-intersects"))
        for eb in ids[i + 1:]:
            sb = shapes[eb]
            inter = sa.intersection(sb)
            if inter.is_empty:
                continue
            # shared endpoints / tangent touches are fine; flag real overlap
            if inter.geom_type == "Point" and _on_shared_endpoint(ents, ea, eb, inter):
                continue
            if isinstance(inter, sgeom.MultiPoint) and all(_on_shared_endpoint(ents, ea, eb, p) for p in inter.geoms):
                continue
            rep.add(Issue("warn", "overlap", ea, f"overlaps / improperly intersects {eb}"))


def _on_shared_endpoint(ents: dict[str, dict], a: str, b: str, pt) -> bool:
    pos = (float(pt.x), float(pt.y))
    for e in (ents[a], ents[b]):
        for p in _pts(e["geometry"], sample_curves=True):
            if math.hypot(p[0] - pos[0], p[1] - pos[1]) <= _EPS:
                return True
    return False
