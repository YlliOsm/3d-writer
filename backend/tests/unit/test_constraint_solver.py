"""Lane B5 tests: scoped constraint solver (SPEC §4, ADR-001)."""
import math

import pytest

from traceforge.processing.constraint_solver import run, SolverMSError


def C(cid, ctype, entity_ids, **parameter):
    return {"id": cid, "type": ctype, "entityIds": list(entity_ids),
            "parameter": parameter or None, "status": "driving", "enabled": True}


def test_rectangle_closed_by_chains_of_constraints():
    # 16 vars; 4 coincident (8) + 2 horizontal + 2 vertical + fixed corner (2)
    # + 2 fixed lengths = 16 residuals -> fully constrained rigid rectangle.
    ents = {
        "L-bottom": {"type": "line", "x1": 0.0, "y1": 0.0, "x2": 10.0, "y2": 0.3},
        "L-right":  {"type": "line", "x1": 10.2, "y1": 0.0, "x2": 9.9, "y2": 8.0},
        "L-top":    {"type": "line", "x1": 10.0, "y1": 8.3, "x2": 0.0, "y2": 7.9},
        "L-left":   {"type": "line", "x1": 0.2, "y1": 8.0, "x2": 0.0, "y2": 0.2},
    }
    cons = [
        C("c1", "coincident", ["L-bottom", "L-right"]),
        C("c2", "coincident", ["L-right", "L-top"]),
        C("c3", "coincident", ["L-top", "L-left"]),
        C("c4", "coincident", ["L-left", "L-bottom"]),
        C("c5", "horizontal", ["L-bottom"]),
        C("c6", "horizontal", ["L-top"]),
        C("c7", "vertical", ["L-right"]),
        C("c8", "vertical", ["L-left"]),
        C("c9", "fixed-point", ["L-bottom"], which=1, x=0.0, y=0.0),
        C("c10", "fixed-length", ["L-bottom"], length=10.0),
        C("c11", "fixed-length", ["L-left"], length=8.0),
    ]
    res = run(ents, cons)
    assert res["status"] == "fully-constrained", res["perConstraintResiduals"]
    assert res["unconstrainedDof"] == 0
    adj = res["adjustedEntities"]
    for cid, r in res["perConstraintResiduals"].items():
        assert r < 1e-6, (cid, r)
    # rectangle verified closed: shared corners coincide
    b, rt, tp, lf = (adj[k] for k in ("L-bottom", "L-right", "L-top", "L-left"))
    assert b["x2"] == pytest.approx(rt["x1"], abs=1e-7)
    assert b["y2"] == pytest.approx(rt["y1"], abs=1e-7)
    assert rt["x2"] == pytest.approx(tp["x1"], abs=1e-7)
    assert rt["y2"] == pytest.approx(tp["y1"], abs=1e-7)
    assert tp["x2"] == pytest.approx(lf["x1"], abs=1e-7)
    assert tp["y2"] == pytest.approx(lf["y1"], abs=1e-7)
    assert lf["x2"] == pytest.approx(b["x1"], abs=1e-7)
    assert lf["y2"] == pytest.approx(b["y1"], abs=1e-7)
    assert math.hypot(b["x2"] - b["x1"], b["y2"] - b["y1"]) == pytest.approx(10.0, abs=1e-6)


def test_tangent_line_arc_propagates_radius_change():
    base = {
        "arc": {"type": "arc", "cx": 0.0, "cy": 0.0, "r": 10.0,
                "startAngleDeg": 0.0, "endAngleDeg": 180.0},
        "line": {"type": "line", "x1": 12.0, "y1": 1.0, "x2": 30.0, "y2": 0.5},
    }
    cons = [
        C("ca", "fixed-point", ["arc"], which=0, x=0.0, y=0.0),
        C("cr", "radius", ["arc"], radius=10.0),
        C("ct", "tangent-line-arc", ["line", "arc"]),
    ]
    r1 = run(base, cons)
    adj = r1["adjustedEntities"]
    assert abs(r1["perConstraintResiduals"]["ct"]) < 1e-5

    def _tangency_residual_mm(a, l):
        dx, dy = l["x2"] - l["x1"], l["y2"] - l["y1"]
        ln = math.hypot(dx, dy)
        return abs(((a["cy"] - l["y1"]) * dx - (a["cx"] - l["x1"]) * dy) / ln - a["r"])

    assert _tangency_residual_mm(adj["arc"], adj["line"]) < 1e-6

    # now drive the arc radius to 20 and re-solve from the previous solution
    cons2 = [c if c["id"] != "cr" else C("cr", "radius", ["arc"], radius=20.0) for c in cons]
    r2 = run({k: dict(adj[k]) for k in adj}, cons2)
    adj2 = r2["adjustedEntities"]
    assert adj2["arc"]["r"] == pytest.approx(20.0, abs=1e-6)
    assert abs(r2["perConstraintResiduals"]["ct"]) < 1e-5
    # line stays tangent to the (now larger) arc: |dist(center, line) - r| ~ 0
    assert _tangency_residual_mm(adj2["arc"], adj2["line"]) < 1e-6


def test_inconsistent_tangent_case_is_reported_not_settled():
    # line end1 fixed on the circle + tangency at the FAR side is impossible:
    # tangency at (10,0) requires a vertical line, but end2 is pinned at (30,0)
    # and the sub-tangent configuration cannot satisfy both -> inconsistent.
    base = {
        "arc": {"type": "arc", "cx": 0.0, "cy": 0.0, "r": 10.0,
                "startAngleDeg": 0.0, "endAngleDeg": 180.0},
        "line": {"type": "line", "x1": 12.0, "y1": 1.0, "x2": 30.0, "y2": 0.5},
    }
    cons = [
        C("ca", "fixed-point", ["arc"], which=0, x=0.0, y=0.0),
        C("cr", "radius", ["arc"], radius=10.0),
        C("cc", "coincident", ["line", "arc"], endA=1, endB=1),
        C("ct", "tangent-line-arc", ["line", "arc"]),
        C("cfp", "fixed-point", ["line"], which=2, x=30.0, y=0.0),
        C("cfl", "fixed-length", ["line"], length=20.0),
    ]
    res = run(base, cons)
    assert res["status"] == "inconsistent"
    bad = [k for k, v in res["perConstraintResiduals"].items() if v > 1e-6]
    assert bad, "inconsistent solve must name the conflicting constraints"


def test_conflicting_fixed_lengths_report_inconsistent_and_keep_locked_dim():
    # the line itself is a locked (user-locked) dimension of length 50; a
    # driving constraint claims 60 -> irreducible conflict.
    locked = {"type": "line", "x1": 0.0, "y1": 0.0, "x2": 50.0, "y2": 0.0, "locked": True}
    unlocked = dict(locked)
    unlocked["locked"] = False
    res_lock = run({"L": locked}, [
        C("c-len-ref", "fixed-point", ["L"], which=1, x=0.0, y=0.0),
        C("c-len-50", "fixed-length", ["L"], length=50.0),
        C("c-len-60", "fixed-length", ["L"], length=60.0),
    ])
    unlocked_call_50 = C("c-len-50", "fixed-length", ["L"], length=50.0)
    res_unlock = run({"L": unlocked}, [
        unlocked_call_50,
        C("c-len-60", "fixed-length", ["L"], length=60.0),
    ])
    # in BOTH cases the solver must not silently settle
    for res in (res_lock, res_unlock):
        assert res["status"] == "inconsistent"
        bad = [k for k, v in res["perConstraintResiduals"].items() if v > 1e-6]
        assert "c-len-60" in bad
    # locked dimension must be bit-exact
    assert res_lock["adjustedEntities"]["L"]["x1"] == locked["x1"]
    assert res_lock["adjustedEntities"]["L"]["x2"] == locked["x2"]
    assert res_lock["adjustedEntities"]["L"]["y1"] == locked["y1"]
    assert res_lock["adjustedEntities"]["L"]["y2"] == locked["y2"]


def test_underconstrained_reports_dof():
    ents = {
        "a": {"type": "line", "x1": 0, "y1": 0, "x2": 5, "y2": 3},
        "b": {"type": "line", "x1": 5, "y1": 3, "x2": 9, "y2": 4},
        "c": {"type": "circle", "cx": 20, "cy": 20, "r": 4},
    }
    res = run(ents, [C("c1", "coincident", ["a", "b"])])
    assert res["status"] == "underconstrained"
    # 4+4+3 = 11 vars, 2 residuals -> at least 9 free DOF
    assert res["unconstrainedDof"] >= 9
    free_circle = {"type": "circle", "cx": 20, "cy": 20, "r": 4}
    res2 = run({"c": free_circle}, [])
    assert res2["status"] == "underconstrained" and res2["unconstrainedDof"] == 3


def test_locked_entity_never_moved_in_successful_solve():
    anchor = {"type": "point", "x": 3.0, "y": 4.0, "locked": True}
    free = {"type": "point", "x": 30.0, "y": 40.0}
    res = run({"anchor": anchor, "free": free},
              [C("d", "point-distance", ["anchor", "free"], value=12.5)])
    assert res["adjustedEntities"]["anchor"]["x"] == 3.0
    assert res["adjustedEntities"]["anchor"]["y"] == 4.0
    a = res["adjustedEntities"]
    assert math.hypot(a["free"]["x"] - a["anchor"]["x"], a["free"]["y"] - a["anchor"]["y"]) == pytest.approx(12.5, abs=1e-6)


def test_unknown_constraint_type_raises():
    with pytest.raises(SolverMSError):
        run({"a": {"type": "line", "x1": 0, "y1": 0, "x2": 1, "y2": 1}},
            [C("bad", "co-incident-unknown", ["a"])])
