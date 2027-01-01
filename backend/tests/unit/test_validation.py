"""Lane B5 tests: SPEC §10 validation checks (severity-tiered)."""
import pytest

from traceforge.processing.validation import validate, Issue


def line(eid, x1, y1, x2, y2, **kw):
    return {"id": eid, "type": "line", "geometry": {"type": "line", "x1": x1, "y1": y1, "x2": x2, "y2": y2}, **kw}


def circle(eid, cx, cy, r, **kw):
    return {"id": eid, "type": "circle", "geometry": {"type": "circle", "cx": cx, "cy": cy, "r": r}, **kw}


def arc(eid, cx, cy, r, a0, a1, **kw):
    return {"id": eid, "type": "arc", "geometry": {"type": "arc", "cx": cx, "cy": cy, "r": r,
                                                  "startAngleDeg": a0, "endAngleDeg": a1,
                                                  "direction": kw.pop("direction", "ccw")}, **kw}


def dims(id_, type_, value, assoc, status="driving"):
    return {"id": id_, "type": type_, "parsedValue": value,
            "associatedEntityIds": list(assoc), "status": status}


def check_of(report, check, tier="fatal"):
    bucket = {"fatal": report.fatal, "warn": report.warnings, "advisory": report.advisory}[tier]
    return [i for i in bucket if i.check == check]


def test_no_issues_clean_rectangle():
    ents = [line("a", 0, 0, 10, 0), line("b", 10, 0, 10, 8), line("c", 10, 8, 0, 8), line("d", 0, 8, 0, 0)]
    cons = [
        {"id": "c1", "type": "coincident", "entityIds": ["a", "b"]},
        {"id": "c2", "type": "coincident", "entityIds": ["b", "c"]},
        {"id": "c3", "type": "coincident", "entityIds": ["c", "d"]},
        {"id": "c4", "type": "coincident", "entityIds": ["d", "a"]},
    ]
    rep = validate(ents, cons)
    net = rep.fatal + rep.warnings + rep.advisory
    assert net == [], [i.message for i in net]


def test_duplicate_entities_detected():
    ents = [circle("c1", 10, 10, 5), circle("c2", 10, 10, 5)]
    assert check_of(validate(ents), "duplicate-entities", "warn")


def test_zero_length_segment_warns():
    assert check_of(validate([line("l", 0, 0, 0, 0)]), "zero-length", "warn")


def test_invalid_radii_and_arc_params_fatal():
    rep = validate([circle("c", 0, 0, 0), arc("a", 0, 0, 5, 90, 90)])
    assert check_of(rep, "invalid-geometry", "fatal")   # non-positive radius
    ids = [i.entityId for i in check_of(rep, "invalid-geometry", "fatal")]
    assert "a" in ids  # degenerate arc startAngle == endAngle


def test_broken_endpoint_relation_warns():
    ents = [line("a", 0, 0, 5, 0), line("b", 5, 3, 9, 0)]
    cons = [{"id": "c1", "type": "coincident", "entityIds": ["a", "b"]}]
    assert check_of(validate(ents, cons), "broken-endpoint-relation", "warn")


def test_unexpected_gap_advisory():
    ents = [line("a", 0, 0, 5, 0), line("b", 5.05, 0.0, 9, 0)]
    rep = validate(ents)
    gaps = check_of(rep, "unexpected-gap", "advisory")
    assert gaps, "sub-tolerance but real gap must be advised"


def test_self_intersection_and_overlap_warns():
    # figure-eight self-intersection
    ent = {"id": "x", "type": "polyline",
           "geometry": {"type": "polyline", "points": [[0, 0], [10, 10], [10, 0], [0, 10]]}}
    rep = validate([ent])
    assert check_of(rep, "self-intersection", "warn")
    # two overlapping collinear lines
    rep2 = validate([line("p", 0, 0, 10, 0), line("q", 5, 0, 15, 0)])
    assert check_of(rep2, "overlap", "warn")


def test_conflicting_driving_dimensions_fatal():
    ents = [line("a", 0, 0, 10, 0)]
    cons_ws = [
        {
            "id": "c1", "type": "coincident", "entityIds": ["a", "a"], "parameter": None,
        },
    ]
    ds = [dims("d1", "linear", 100.0, ["a"]), dims("d2", "linear", 120.0, ["a"])]
    rep = validate(ents, [], ds)
    issues = check_of(rep, "conflicting-driving-dimensions", "fatal")
    assert issues and "d1" in [i.entityId for i in issues] and "d2" in [i.entityId for i in issues]
    # a reference + a driving dim of different value must NOT conflict
    rep2 = validate(ents, [], [dims("d1", "linear", 100.0, ["a"]), dims("d2", "linear", 120.0, ["a"], status="reference")])
    assert not check_of(rep2, "conflicting-driving-dimensions")


def test_inconsistent_tangency_detected_geometrically():
    ents = [line("l", 0, 0, 10, 0), circle("c", 5, 3, 2)]
    cons = [{"id": "t1", "type": "tangent-line-arc", "entityIds": ["l", "c"]}]
    rep = validate(ents, cons)  # dist = 3 vs r = 2 -> residual 1 mm
    assert check_of(rep, "inconsistent-tangency")
    # matching tangency: dist = r
    ents2 = [line("l", 0, 0, 10, 0), circle("c", 5, 2, 2)]
    rep2 = validate(ents2, cons)
    assert not check_of(rep2, "inconsistent-tangency")
    # explicit stored residual also surfaces
    cons2 = [dict(cons[0], residual=0.5)]
    rep3 = validate(ents2, cons2, tangency_tolerance=1e-3)
    assert check_of(rep3, "inconsistent-tangency")


def test_unconstrained_entity_advisory_and_locked_skip():
    ents = [line("a", 0, 0, 10, 0), circle("c", 5, 2, 2, locked=True)]
    rep = validate(ents)
    ids = [i.entityId for i in check_of(rep, "unconstrained-entity", "advisory")]
    assert "a" in ids and "c" not in ids  # locked entities are exempt


def test_duplicate_dimensions_warn():
    ents = [line("a", 0, 0, 10, 0)]
    ds = [dims("d1", "linear", 100.0, ["a"], status="reference"),
          dims("d2", "linear", 100.0, ["a"], status="reference")]
    assert check_of(validate(ents, [], ds), "duplicate-dimensions", "warn")


def test_out_of_page_bounds_warns():
    ents = [line("a", 0, 0, 10, 0), circle("c", 590, 800, 20)]
    rep = validate(ents, pageDims={"w": 100, "h": 100})
    ids = [i.entityId for i in check_of(rep, "outside-page-bounds", "warn")]
    assert "a" not in ids and "c" in ids


def test_unsupported_export_type_fatal():
    ent = {"id": "e", "type": "ellipse",
           "geometry": {"type": "ellipse", "cx": 5, "cy": 5, "rx": 3, "ry": 2}}
    assert check_of(validate([ent]), "unsupported-export-type", "fatal")


def test_report_severity_structure_and_pydantic_inputs():
    from traceforge.schema import Entity, LineGeometry
    e = Entity(id="l", type="line", geometry=LineGeometry(type="line", x1=0, y1=0, x2=0, y2=0))
    rep = validate([e])
    assert check_of(rep, "zero-length", "warn")
    d = rep.to_dicts()
    assert set(d) == {"fatal", "warnings", "advisory"}
    assert isinstance(d["warnings"][0], dict)


# ------------------------------------------------- regression: FX-B 2 -------
# T5-F1: validation.py wanted pageDims as a {w,h} dict, but the schema defines
# Project.pageDims as a LIST of Dims — the run-validation job crashed with
# AttributeError 'list' object has no attribute 'get'. Both shapes must work.
def test_pagedims_list_pair_accepted():
    e = line("l1", 10, 10, 50, 10)
    # [w, h] pair of numbers (what ValidationPanel sends after schema list)
    rep = validate([e], pageDims=[297, 210])
    assert not check_of(rep, "outside-page-bounds")


def test_pagedims_list_of_dims_dicts_uses_first_page():
    inside = line("l1", 10, 10, 50, 10)
    outside = line("l2", 400, 400, 450, 450)
    rep = validate([inside, outside], pageDims=[{"w": 297, "h": 210}, {"w": 100, "h": 100}])
    assert check_of(rep, "outside-page-bounds", "warn")  # l2 beyond first page dims
    # the same entity is fine when the first page is big enough
    rep_ok = validate([inside, outside], pageDims=[{"w": 500, "h": 500}])
    assert not check_of(rep_ok, "outside-page-bounds")


def test_pagedims_legacy_dict_shape_still_works():
    e = line("l1", 10, 10, 50, 10)
    rep = validate([e], pageDims={"w": 297, "h": 210})
    assert not check_of(rep, "outside-page-bounds")
    rep_oob = validate([line("l2", 400, 400, 450, 450)], pageDims={"w": 297, "h": 210})
    assert check_of(rep_oob, "outside-page-bounds", "warn")


def test_pagedims_invalid_shape_raises_typed_error():
    e = line("l1", 10, 10, 50, 10)
    with pytest.raises(ValueError, match="pageDims"):
        validate([e], pageDims=[297])  # 1-number list
    with pytest.raises(ValueError, match="pageDims"):
        validate([e], pageDims=42)  # nonsense scalar
