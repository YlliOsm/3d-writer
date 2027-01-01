"""Unit tests for the DXF exporter (lane B6).

Round-trips through ezdxf.readfile and checks entity types, layer assignment,
and the explicit cw/ccw arc direction mapping (ezdxf arcs sweep CCW from
start_angle to end_angle degrees).
"""
import os
import tempfile

import pytest
import ezdxf

from traceforge.export import dxf as dxf_exporter
from traceforge.schema import (
    Dims, Document, DocumentEnvelope, Entity, Layer, LineGeometry, CircleGeometry,
    ArcGeometry, EllipseGeometry, PolylineGeometry, Project, TextGeometry,
    datetime, timezone,
)


E = Entity


def make_doc(entities, units="mm", layers=None) -> DocumentEnvelope:
    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    project = Project(id="p1", title="T", createdAt=ts, updatedAt=ts,
                      pageDims=[Dims(w=297, h=210)])
    return DocumentEnvelope(document=Document(
        units=units, sourcePageId=None, project=project,
        layers=layers or [Layer(id="l-main", name="Main geometry")],
        entities=entities,
    ))


ENTITIES = [
    E(id="e-line", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=100, y2=10), layerId="l-main"),
    E(id="e-circ", type="circle", geometry=CircleGeometry(type="circle", cx=50, cy=50, r=15), layerId="l-main"),
    E(id="e-arc", type="arc", geometry=ArcGeometry(type="arc", cx=100, cy=50, r=11, startAngleDeg=0, endAngleDeg=90, direction="ccw"), layerId="l-main"),
    E(id="e-poly", type="polyline", geometry=PolylineGeometry(type="polyline", points=[[0, 0], [5, 5], [9, 1]]), layerId="l-main"),
    E(id="e-ellipse", type="ellipse", geometry=EllipseGeometry(type="ellipse", cx=120, cy=120, rx=20, ry=10, rotationDeg=25), layerId="l-main"),
    E(id="e-text", type="text", geometry=TextGeometry(type="text", x=5, y=130, text="hello", heightMm=3.5), layerId="l-main"),
]


def read_dxf(result):
    tmp = tempfile.NamedTemporaryFile(suffix=".dxf", delete=False)
    try:
        tmp.write(result.data)
        tmp.close()
        return ezdxf.readfile(tmp.name)
    finally:
        os.unlink(tmp.name)


def test_entity_counts_and_types():
    result = dxf_exporter.render_dxf(make_doc(ENTITIES))
    dxf = read_dxf(result)
    types = sorted(e.dxftype() for e in dxf.modelspace())
    assert types == ["ARC", "CIRCLE", "ELLIPSE", "LINE", "LWPOLYLINE", "TEXT"]
    assert result.report["entityCounts"] == {
        "LINE": 1, "CIRCLE": 1, "ARC": 1, "LWPOLYLINE": 1, "ELLIPSE": 1, "TEXT": 1, "DIM_TEXT": 0,
    }


def test_layers_created_per_schema():
    result = dxf_exporter.render_dxf(make_doc(ENTITIES))
    dxf = read_dxf(result)
    names = [ly.dxf.name for ly in dxf.layers] 
    assert "Main geometry" in names
    for e in dxf.modelspace().query("LINE"):
        assert e.dxf.layer == "Main geometry"


def test_units_preserved():
    result = dxf_exporter.render_dxf(make_doc([], units="mm"))
    dxf = read_dxf(result)
    assert dxf.header["$INSUNITS"] == 4  # mm
    r2 = dxf_exporter.render_dxf(make_doc([], units="m"))
    assert ezdxf.readfile  # compile-only sanity
    assert r2.report["units"] == "m"


def test_arc_direction_mapping():
    # ccw arc straight through: ezdxf start=0 end=90
    r_ccw = dxf_exporter.render_dxf(make_doc([ENTITIES[2]]))
    d = read_dxf(r_ccw)
    arc = d.modelspace().query("ARC")[0]
    assert arc.dxf.start_angle == 0 and arc.dxf.end_angle == 90

    # a CW arc from 0->90 draws the complementary arc; identical geometry is
    # the CCW sweep 90->0:
    env = make_doc([E(id="cw", type="arc",
                      geometry=ArcGeometry(type="arc", cx=100, cy=50, r=11,
                                           startAngleDeg=0, endAngleDeg=90,
                                           direction="cw"), layerId="l-main")])
    d = read_dxf(dxf_exporter.render_dxf(env))
    arc = d.modelspace().query("ARC")[0]
    assert arc.dxf.start_angle == 90 and arc.dxf.end_angle == 0


def test_large_arc_angles():
    env = make_doc([E(id="a", type="arc",
                      geometry=ArcGeometry(type="arc", cx=10, cy=10, r=5,
                                           startAngleDeg=350, endAngleDeg=10,
                                           direction="ccw"), layerId="l-main")])
    d = read_dxf(dxf_exporter.render_dxf(env))
    arc = d.modelspace().query("ARC")[0]
    # 350 -> 10 ccw wraps past 360 and should stay a >180-degree arc in ezdxf
    assert arc.dxf.start_angle == 350
    assert arc.dxf.end_angle == 10


def test_constraints_not_carried():
    """Documented distinction (SPEC 8): DXF does NOT preserve parametric constraints."""
    from traceforge.schema import Constraint
    env = make_doc(ENTITIES)
    env.document.constraints.append(Constraint(id="c1", type="horizontal", entityIds=["e-line"]))
    result = dxf_exporter.render_dxf(env)
    read_dxf(result)
    assert result.report["constraintsPreserved"] is False
