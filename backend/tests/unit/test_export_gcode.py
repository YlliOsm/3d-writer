"""Unit tests for G-code preparation + validation (lane B6)."""
import math

import pytest

from traceforge.export import gcode as gcode_exporter
from traceforge.export import UnsafeMacroError
from traceforge.schema import (
    Dims, Machine, MachineProfile, Document, DocumentEnvelope, Entity, Layer,
    LineGeometry, CircleGeometry, PolylineGeometry, Project, datetime, timezone,
)


def make_profile(**overrides) -> MachineProfile:
    machine = Machine(bedWidth=420, bedHeight=297, margin=5,
                      penUpCommand="M5", penDownCommand="M3 S1000", **overrides.get("machine", {}))
    return MachineProfile(
        id="p-test", name="Test plotter", machine=machine,
        **{k: v for k, v in overrides.items() if k != "machine"},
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


E = Entity


def test_prepare_paths_shared_endpoint_merging():
    env = make_doc([
        E(id="a", type="line", geometry=LineGeometry(type="line", x1=10, y1=20, x2=20, y2=20), layerId="l-main"),
        E(id="b", type="line", geometry=LineGeometry(type="line", x1=20, y1=20, x2=30, y2=20), layerId="l-main"),
        E(id="c", type="line", geometry=LineGeometry(type="line", x1=30, y1=30, x2=44, y2=44), layerId="l-main"),
    ])
    prof = make_profile()
    prep = gcode_exporter.prepare_paths(env, prof)
    assert len(prep["paths"]) == 2  # 10->20->30 merged; 30,30->44,44 standalone
    merged = max(prep["paths"], key=lambda p: p["lengthMm"])
    assert merged["lengthMm"] == pytest.approx(20.0)
    assert prep["drawDistanceMm"] == pytest.approx(20.0 + 19.7990, abs=1e-3)
    assert prep["travelDistanceMm"] >= 0
    assert prep["outOfBoundsSegments"] == []


def test_nearest_neighbour_reverses_open_path_when_cheaper():
    env = make_doc([
        E(id="a", type="line", geometry=LineGeometry(type="line", x1=10, y1=0, x2=10, y2=100), layerId="l-main"),
    ])
    prof = make_profile()
    prep = gcode_exporter.prepare_paths(env, prof, {"startAt": [10, 200]})
    first = prep["paths"][0]["points"][0]
    second = prep["paths"][0]["points"][1]
    assert first == pytest.approx([10.0, 100.0]) and second == pytest.approx([10.0, 0.0])


def test_zero_out_of_bounds_and_sane_distances():
    env = make_doc([
        E(id="c", type="circle", geometry=CircleGeometry(type="circle", cx=100, cy=100, r=30), layerId="l-main"),
        E(id="p", type="polyline", geometry=PolylineGeometry(type="polyline", points=[[50, 50], [40, 60], [55, 70]]), layerId="l-main"),
    ])
    prof = make_profile()
    prep = gcode_exporter.prepare_paths(env, prof)
    assert prep["outOfBoundsSegments"] == []
    assert prep["drawDistanceMm"] == pytest.approx(2 * 3.14159 * 30 + 32.175, rel=0.01)
    # travel: pen position starts near origin
    assert 0 < prep["travelDistanceMm"] < 200


def test_out_of_bounds_detected():
    env = make_doc([
        E(id="big", type="line", geometry=LineGeometry(type="line", x1=200, y1=200, x2=450, y2=280), layerId="l-main"),
    ])
    prof = make_profile()
    prep = gcode_exporter.prepare_paths(env, prof)
    assert len(prep["outOfBoundsSegments"]) > 0
    assert any("outside bed bounds" in w for w in prep["warnings"])


def test_out_of_bounds_on_top_left_origin_profile():
    env = make_doc([
        E(id="near", type="line", geometry=LineGeometry(type="line", x1=10, y1=250, x2=20, y2=250), layerId="l-main"),
    ])
    prof = make_profile(machine={"origin": "top-left"})
    prep = gcode_exporter.prepare_paths(env, prof)
    # with a top-left machine origin, drawing y=250 maps to bed 297-250 = 47 (in bed)
    assert prep["outOfBoundsSegments"] == []


def test_gcode_framing_and_macros():
    env = make_doc([
        E(id="l", type="line", geometry=LineGeometry(type="line", x1=5, y1=5, x2=15, y2=5), layerId="l-main"),
    ])
    prof = make_profile()
    result = gcode_exporter.emit_gcode(env, prof)
    lines = [l for l in result.data.splitlines()]
    assert lines[0] == "G21 G90"
    assert lines[-1] == "M2"
    assert "M5" in lines and "M3 S1000" in lines
    assert any(l.startswith("G0 X") for l in lines)
    assert any(l.startswith("G1 X") for l in lines)
    assert result.report["safeMode"] is True


def test_safe_mode_rejects_disallowed_macro():
    env = make_doc([
        E(id="l", type="line", geometry=LineGeometry(type="line", x1=5, y1=5, x2=15, y2=5), layerId="l-main"),
    ])
    prof = make_profile()
    prof.machine.penUpCommand = "G16"  # banned raw command
    with pytest.raises(UnsafeMacroError) as err:
        gcode_exporter.emit_gcode(env, prof)
    assert "pen-up" in str(err.value)


def test_safe_mode_disabled_allows_other_macros():
    env = make_doc([
        E(id="l", type="line", geometry=LineGeometry(type="line", x1=5, y1=5, x2=15, y2=5), layerId="l-main"),
    ])
    prof = make_profile()
    prof.machine.penUpCommand = "G28 ; park"
    prof.machine.safeMode = False
    result = gcode_exporter.emit_gcode(env, prof)
    assert "G28 ; park" in result.data.splitlines()
    assert result.report["safeMode"] is False


# ---------------------------------------------------- regression: FX-B 4 ----
# T5-F4: emit_gcode used to write raw DRAWING coordinates — the machine
# transform was applied for bounds checks only, so top-left origin profiles
# plotted mirrored. Emission must go through coords.drawing_mm_to_machine.
import re as _re  # noqa: E402


def _emitted_points(gcode_text: str | bytes) -> list[tuple[float, float]]:
    if isinstance(gcode_text, bytes):
        gcode_text = gcode_text.decode("utf-8")
    pts = []
    for m in _re.finditer(r"^G[01] X(-?[\d.]+) Y(-?[\d.]+)", gcode_text, _re.M):
        pts.append((float(m.group(1)), float(m.group(2))))
    return pts


_SQUARE = [(10, 10), (50, 10), (50, 50), (10, 50), (10, 10)]


def _square_env() -> DocumentEnvelope:
    return make_doc([
        Entity(id="sq", type="polyline",
               geometry=PolylineGeometry(type="polyline", points=[list(p) for p in _SQUARE]),
               layerId="l-main"),
    ])


def test_gcode_bottom_left_emits_drawing_coords_y_up():
    prof = make_profile()  # origin bottom-left default, bedHeight 297
    result = gcode_exporter.emit_gcode(_square_env(), prof)
    pts = _emitted_points(result.data)
    assert pts, "no motion commands emitted"
    emitted = {(round(x, 3), round(y, 3)) for x, y in pts}
    expected = {(10.0, 10.0), (50.0, 10.0), (50.0, 50.0), (10.0, 50.0)}
    assert emitted == expected  # drawing == machine for bottom-left beds
    assert result.report["machineOrigin"] == "bottom-left"


def test_gcode_top_left_emits_positive_y_down_mirror():
    prof = make_profile(machine={"origin": "top-left"})
    result = gcode_exporter.emit_gcode(_square_env(), prof)
    pts = _emitted_points(result.data)
    assert pts
    bed_h = prof.machine.bedHeight
    emitted = {(round(x, 3), round(y, 3)) for x, y in pts}
    # every emitted point is the y-mirror of the drawing point about bedHeight
    expected = {(x, round(bed_h - y, 3)) for (x, y) in
                {(10.0, 10.0), (50.0, 10.0), (50.0, 50.0), (10.0, 50.0)}}
    assert emitted == expected
    assert all(y >= 0 for _, y in pts)  # positive Y-down output inside the bed
    assert result.report["machineOrigin"] == "top-left"


def test_gcode_square_stays_a_square_for_both_origins():
    """The same square must draw a square (not mirrored in X, equal sides) for
    both machine origins; the two emissions must differ (transform applied)."""
    side_lengths = []
    emissions = []
    for origin in ("bottom-left", "top-left"):
        prof = make_profile(machine={"origin": origin})
        pts = _emitted_points(gcode_exporter.emit_gcode(_square_env(), prof).data)
        assert len(pts) >= 5
        emissions.append(pts)
        # consecutive travel+draw segments of the closed square: unique vertices
        verts = list(dict.fromkeys(pts))
        sides = [math.dist(verts[i], verts[(i + 1) % len(verts)]) for i in range(len(verts) - 1)]
        side_lengths.append(sorted(round(s, 3) for s in sides))
        xs = [x for x, _ in pts]
        ys = [y for _, y in pts]
        assert max(xs) - min(xs) == pytest.approx(40.0, abs=0.01)  # X extent preserved
        assert max(ys) - min(ys) == pytest.approx(40.0, abs=0.01)  # Y extent preserved
    assert side_lengths[0] == side_lengths[1]  # congruent squares
    assert all(s == pytest.approx(40.0, abs=0.01) for s in side_lengths[0])
    assert emissions[0] != emissions[1]  # the origin transform actually applies
