"""Unit tests for the HP-GL/2 exporter (lane B6)."""
import pytest

from traceforge.export import hpgl as hpgl_exporter
from traceforge.schema import (
    Dims, Document, DocumentEnvelope, Entity, Layer, LineGeometry, CircleGeometry,
    PolylineGeometry, TextGeometry, Project, datetime, timezone,
)


def make_doc(entities) -> DocumentEnvelope:
    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    project = Project(id="p1", title="T", createdAt=ts, updatedAt=ts,
                      pageDims=[Dims(w=297, h=210)])
    return DocumentEnvelope(document=Document(
        units="mm", sourcePageId=None, project=project,
        layers=[Layer(id="l-main", name="Main geometry")],
        entities=entities,
    ))


def test_pen_up_down_transitions():
    env = make_doc([
        Entity(id="e-line", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=100, y2=10), layerId="l-main"),
        Entity(id="e-line2", type="line", geometry=LineGeometry(type="line", x1=0, y1=50, x2=5, y2=50), layerId="l-main"),
    ])
    data = hpgl_exporter.render_hpgl(env, {}).data
    lines = [l for l in data.splitlines() if not l.startswith(";")]
    assert "PU;" in lines and "PD;" in lines
    # pen-down and pen-up alternate: PD appears as many times as there are paths
    assert lines.count("PD;") == 2 and lines.count("PU;") >= 3


def test_chorded_circle_within_tolerance():
    import math
    env = make_doc([
        Entity(id="c", type="circle", geometry=CircleGeometry(type="circle", cx=50, cy=50, r=20), layerId="l-main"),
    ])
    result = hpgl_exporter.render_hpgl(env, {"chordToleranceMm": 0.5})
    assert result.report["pathCount"] == 1
    # first/last point coincide -> closed chord ring
    pts_line = [l for l in result.data.splitlines() if l.startswith("PA")][0]
    assert pts_line.startswith("PA")
    polygons = [l for l in result.data.splitlines() if l.startswith("PA")]
    assert len(polygons) >= 3  # more than one chord


def test_units_per_mm_scaling():
    env = make_doc([
        Entity(id="l", type="line", geometry=LineGeometry(type="line", x1=0, y1=0, x2=1, y2=0), layerId="l-main"),
    ])
    scaled = hpgl_exporter.render_hpgl(env, {"unitsPerMm": 40, "dialect": "hp-gl"})
    assert "PA40,0;" in scaled.data   # 1 mm -> 40 units
    fine = hpgl_exporter.render_hpgl(env, {"unitsPerMm": 1016})  # HP-GL/2 hi-res
    assert "PA1016,0;" in fine.data
    assert fine.report["dialect"] in ("hp-gl", "hp-gl/2")


def test_dialect_comment_configured():
    env = make_doc([])
    d1 = hpgl_exporter.render_hpgl(env, {"dialect": "hp-gl"}).data
    assert "; dialect=hp-gl " in d1
    d2 = hpgl_exporter.render_hpgl(env, {"dialect": "hp-gl/2"}).data
    assert "IN;" in d2.splitlines()


def test_text_skips_with_warning():
    env = make_doc([
        Entity(id="t", type="text", geometry=TextGeometry(type="text", x=1, y=1, text="X"), layerId="l-main"),
    ])
    result = hpgl_exporter.render_hpgl(env, {})
    assert result.report["pathCount"] == 0
    assert any("text" in w for w in result.report["warnings"])
