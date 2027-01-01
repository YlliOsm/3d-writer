"""Unit tests for the vector PDF exporter (lane B6)."""
import pymupdf
import pytest

from traceforge.export import pdf as pdf_exporter
from traceforge.schema import (
    Dims, Document, DocumentEnvelope, Entity, Layer, LineGeometry, CircleGeometry,
    ArcGeometry, Project, datetime, timezone,
)


def make_doc(with_verified_calibration=False, entities=None) -> DocumentEnvelope:
    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    project = Project(id="p1", title="Test drawing", createdAt=ts, updatedAt=ts,
                      pageDims=[Dims(w=297, h=210)])
    if with_verified_calibration:
        from traceforge.schema import Calibration, CalibrationReference, SourcePage, Dims as _D
        page = SourcePage(
            id="pg1", ref="raster:test.png", originalDims=_D(w=100, h=100),
            rasterDims=_D(w=100, h=100),
            calibration=Calibration(
                references=[CalibrationReference(
                    endpointsApx=[[0, 0], [10, 0]], endpointsBpx=[[0, 0], [10, 0]],
                    declaredValueMm=10.0, status="verified")],
            ),
        )
        return DocumentEnvelope(document=Document(
            units="mm", sourcePageId="pg1", project=project, pages=[page],
            layers=[Layer(id="l-main", name="Main geometry")],
            entities=entities or [],
        ))
    return DocumentEnvelope(document=Document(
        units="mm", sourcePageId=None, project=project,
        layers=[Layer(id="l-main", name="Main geometry")],
        entities=entities or [],
    ))


def test_pdf_loadable_one_page():
    env = make_doc(entities=[
        Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=100, y2=10), layerId="l-main"),
        Entity(id="e2", type="circle", geometry=CircleGeometry(type="circle", cx=50, cy=50, r=15), layerId="l-main"),
        Entity(id="e3", type="arc", geometry=ArcGeometry(type="arc", cx=120, cy=60, r=11, startAngleDeg=0, endAngleDeg=135, direction="cw"), layerId="l-main"),
    ])
    result = pdf_exporter.render_pdf(env, {})
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    assert len(doc) == 1
    page = doc[0]
    assert page.rect.width == pytest.approx(595.28, abs=0.5)
    assert page.rect.height == pytest.approx(841.89, abs=0.5)
    # drawings exist and circle is drawn
    drawings = page.get_drawings()
    assert len(drawings) >= 3


def test_corner_warning_when_unset_calibration():
    env = make_doc(entities=[
        Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=100, y2=10), layerId="l-main"),
    ])
    result = pdf_exporter.render_pdf(env, {})
    assert any("not at a verified physical scale" in w for w in result.report["warnings"])
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    text = doc[0].get_text()
    assert "verified physical scale" in text


def test_verified_calibration_no_warning():
    env = make_doc(with_verified_calibration=True, entities=[
        Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=100, y2=10), layerId="l-main"),
    ])
    result = pdf_exporter.render_pdf(env, {})
    assert result.report["verifiedScale"] is True
    assert not any("verified physical scale" in w for w in result.report["warnings"])


def test_page_size_options():
    env = make_doc()
    a4 = pdf_exporter.render_pdf(env, {"page": "a4", "orientation": "portrait"})
    assert a4.report["pageSizePt"] == pytest.approx([595.28, 841.89], abs=0.5)
    letter = pdf_exporter.render_pdf(env, {"page": "letter", "orientation": "landscape"})
    assert letter.report["pageSizePt"] == pytest.approx([792, 612], abs=0.5)
    custom = pdf_exporter.render_pdf(env, {"page": "custom", "customSizeMm": [100, 50]})
    assert custom.report["pageSizePt"] == pytest.approx([283.46, 141.73], abs=0.5)


def test_iso_a_series_page_sizes_rt_back():
    """A0..A5 in STANDARD_SIZES match the ISO 216 mm contract (LANE RT-BACK)."""
    m = 72.0 / 25.4
    expected_mm = {
        "a0": (841, 1189), "a1": (594, 841), "a2": (420, 594),
        "a3": (297, 420), "a4": (210, 297), "a5": (148, 210),
    }
    for key, (wm, hm) in expected_mm.items():
        assert key in pdf_exporter.STANDARD_SIZES, key
        w_pt, h_pt = pdf_exporter.STANDARD_SIZES[key]
        assert (w_pt / m, h_pt / m) == pytest.approx((wm, hm), abs=0.01)
        assert w_pt < h_pt  # portrait canonical (w<h)


def test_pdf_renders_a3_and_a1():
    env = make_doc()
    a3 = pdf_exporter.render_pdf(env, {"page": "a3"})
    assert a3.report["page"] == "a3"
    # 297x420 mm portrait
    assert a3.report["pageSizePt"] == pytest.approx(
        [297 * 72 / 25.4, 420 * 72 / 25.4], abs=0.5)
    doc = pymupdf.open(stream=a3.data, filetype="pdf")
    assert len(doc) == 1
    assert doc[0].rect.width == pytest.approx(297 * 72 / 25.4, abs=0.5)
    assert doc[0].rect.height == pytest.approx(420 * 72 / 25.4, abs=0.5)

    a1 = pdf_exporter.render_pdf(env, {"page": "a1", "orientation": "landscape"})
    # landscape swaps the A1 portrait pair (594x841 mm)
    assert a1.report["pageSizePt"] == pytest.approx(
        [841 * 72 / 25.4, 594 * 72 / 25.4], abs=0.5)
    doc = pymupdf.open(stream=a1.data, filetype="pdf")
    assert doc[0].rect.width == pytest.approx(841 * 72 / 25.4, abs=0.5)
    assert doc[0].rect.height == pytest.approx(594 * 72 / 25.4, abs=0.5)


def test_print_scale_reported():
    env = make_doc(entities=[])
    r1 = pdf_exporter.render_pdf(env, {"printScale": 2.0})
    assert r1.report["printScale"] == 2.0
    assert any("printScale 2" in w for w in r1.report["warnings"])
    r0 = pdf_exporter.render_pdf(env, {"printScale": 1.0})
    assert not any("printScale" in w for w in r0.report["warnings"])


def test_title_block():
    env = make_doc()
    result = pdf_exporter.render_pdf(env, {"titleBlock": True})
    doc = pymupdf.open(stream=result.data, filetype="pdf")
    text = doc[0].get_text()
    assert "Test drawing" in text
