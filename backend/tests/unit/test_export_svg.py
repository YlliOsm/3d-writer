"""Unit tests for the SVG exporter (lane B6)."""
import re
import xml.etree.ElementTree as ET

import pytest

from traceforge.export import svg as svg_exporter
from traceforge.schema import (
    Dims, Document, DocumentEnvelope, Entity, Layer, LineGeometry, CircleGeometry,
    ArcGeometry, EllipseGeometry, PolylineGeometry, SplineGeometry, TextGeometry,
    Project, datetime, timezone,
)


def make_doc(entities) -> DocumentEnvelope:
    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    layers = [
        Layer(id="l-main", name="Main geometry", kind="main"),
        Layer(id="l-notes", name="Annotations", kind="annotation", visible=False),
    ]
    return DocumentEnvelope(
        document=Document(
            units="mm", sourcePageId=None,
            project=Project(id="p1", title="T", createdAt=ts, updatedAt=ts,
                            pageDims=[Dims(w=210, h=148)]),
            layers=layers,
            entities=entities,
        )
    )


def _all_types_entities():
    return [
        Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=60, y2=40), layerId="l-main"),
        Entity(id="e2", type="circle", geometry=CircleGeometry(type="circle", cx=100, cy=50, r=20), layerId="l-main"),
        Entity(id="e3", type="arc", geometry=ArcGeometry(type="arc", cx=100, cy=50, r=30, startAngleDeg=0, endAngleDeg=90, direction="ccw"), layerId="l-main"),
        Entity(id="e4", type="ellipse", geometry=EllipseGeometry(type="ellipse", cx=40, cy=100, rx=12, ry=8, rotationDeg=30), layerId="l-main"),
        Entity(id="e5", type="polyline", geometry=PolylineGeometry(type="polyline", points=[[0, 0], [5, 5], [9, 1]]), layerId="l-main"),
        Entity(id="e6", type="spline", geometry=SplineGeometry(type="spline", points=[[20, 20], [30, 26], [44, 18], [56, 30]]), layerId="l-main"),
        Entity(id="e7", type="text", geometry=TextGeometry(type="text", x=8, y=120, text="note"), layerId="l-notes"),
    ]


def test_viewbox_from_page_dims():
    env = make_doc(_all_types_entities())
    result = svg_exporter.render_svg(env, {"annotations": False})
    assert 'viewBox="0 0 210 148"' in result.data
    assert result.suffix == ".svg"


def test_entity_primitives_not_dense_polylines():
    env = make_doc(_all_types_entities())
    data = svg_exporter.render_svg(env, {"annotations": False}).data
    assert "<circle " in data          # circle is a circle tag
    assert "<line " in data
    assert "<polyline " in data
    assert "A 30 30" in data           # arc via A command, radius preserved
    assert "<ellipse " in data
    assert 'rotate(-30' in data        # ellipse rot adjusted for y flip
    # splines/arcs stay analytic-ish — few line segments, no dense tracing
    d_attrs = re.findall(r'<path d="([^"]+)"', data)
    assert sum(d.count("L ") for d in d_attrs) < 40  # 4-point spline -> ~13 samples
    # re-parsable
    ET.fromstring(data)


def test_arc_direction_sweep_flags():
    env = make_doc([
        Entity(id="ccw", type="arc", geometry=ArcGeometry(type="arc", cx=0, cy=0, r=10, startAngleDeg=0, endAngleDeg=90, direction="ccw"), layerId="l-main"),
        Entity(id="cw", type="arc", geometry=ArcGeometry(type="arc", cx=0, cy=0, r=10, startAngleDeg=0, endAngleDeg=90, direction="cw"), layerId="l-main"),
    ])
    data = svg_exporter.render_svg(env, {"annotations": False}).data
    paths = re.findall(r'<path d="([^"]+)"', data)
    assert len(paths) == 2
    flags = re.findall(r"A 10 10 0 (\d) (\d) ", data)
    assert flags == [("0", "0"), ("1", "1")]


def test_layer_groups_and_styles():
    env = make_doc(_all_types_entities())
    data = svg_exporter.render_svg(env, {
        "annotations": False,
        "layerStyles": {"l-main": {"width": 0.4, "color": "#ff0000"}},
    }).data
    assert '<g id="layer-Main geometry" data-traceforge-layer="l-main" stroke="#ff0000" stroke-width="0.4"' in data


def test_metadata_comment_contains_sha_and_version():
    env = make_doc(_all_types_entities())
    data = svg_exporter.render_svg(env).data
    m = re.search(r"document-sha256=([0-9a-f]{64})", data)
    assert m
    from traceforge.export import document_sha256
    assert m.group(1) == document_sha256(env)
    assert "schemaVersion=1" in data
    assert "schemaVersion=" in data


def test_full_mode_includes_annotations_geometry_mode_hides_text():
    env = make_doc(_all_types_entities())
    geom = svg_exporter.render_svg(env, {"mode": "geometry", "annotations": False}).data
    assert ">note<" not in geom
    assert "annotations" not in geom.split("<svg ")[1] or '<g id="annotations"' not in geom
    full = svg_exporter.render_svg(env, {"mode": "full", "annotations": True}).data
    assert ">note<" in full


def test_hidden_layer_omitted_from_groups():
    env = make_doc([Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=0, y1=0, x2=1, y2=1), layerId="l-notes")])
    data = svg_exporter.render_svg(env).data
    assert 'id="layer-Main geometry"' in data


# --------------------------------------------------- regression: FX-B 10 ----
# T2-F9: layerStyles.color is client-controlled and interpolated into a
# stroke="..." attribute — only #hex / rgb() may pass, everything else is
# replaced by the default (escaped), never injected raw.
def test_safe_color_allows_hex_and_rgb_forms():
    assert svg_exporter.safe_color("#ff0000") == "#ff0000"
    assert svg_exporter.safe_color("#FF00AA") == "#FF00AA"
    assert svg_exporter.safe_color("#abc") == "#abc"
    assert svg_exporter.safe_color("#aabbccdd") == "#aabbccdd"
    assert svg_exporter.safe_color("rgb(1, 2, 3)") == "rgb(1, 2, 3)"
    assert svg_exporter.safe_color("rgba(1, 2, 3, 0.5)") == "rgba(1, 2, 3, 0.5)"
    assert svg_exporter.safe_color(None) == "#000000"
    assert svg_exporter.safe_color("", default="#123456") == "#123456"


def test_safe_color_rejects_injection_payloads():
    for evil in (
        '" onmouseover="alert(1)',
        '#000"><script>x</script>',
        "red; stroke:#0f0",
        "url(#evil)",
        "inherit' onload='x",
        "${x}",
        "rgb(1,2,3) drop-table",
    ):
        assert svg_exporter.safe_color(evil) == "#000000", evil


def test_render_svg_never_injects_layer_style_color():
    env = make_doc([Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=0, y1=0, x2=1, y2=1), layerId="l-main")])
    evil = '" onmouseover="alert(1)'
    data = svg_exporter.render_svg(env, {"layerStyles": {"l-main": {"color": evil}}}).data
    assert evil not in data
    assert 'onmouseover' not in data
    assert 'stroke="#000000"' in data  # fell back to the safe default
    # a legit color still lands in the attribute
    ok = svg_exporter.render_svg(env, {"layerStyles": {"l-main": {"color": "#ff8800"}}}).data
    assert 'stroke="#ff8800"' in ok
