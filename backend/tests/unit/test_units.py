"""Unit tests for traceforge.units (mm / inch / pt / px@dpi conversions)."""
import pytest

from traceforge import units


def test_mm_inch_roundtrip():
    assert units.mm_to_inch(25.4) == pytest.approx(1.0, abs=1e-9)
    assert units.inch_to_mm(1.0) == pytest.approx(25.4, abs=1e-9)
    assert units.inch_to_mm(units.mm_to_inch(123.4)) == pytest.approx(123.4, abs=1e-9)


def test_pt_conversions():
    # 1 pt = 1/72 inch; 72 pt == 25.4 mm
    assert units.pt_to_mm(72.0) == pytest.approx(25.4, abs=1e-9)
    assert units.mm_to_pt(25.4) == pytest.approx(72.0, abs=1e-9)
    assert units.pt_to_inch(72.0) == pytest.approx(1.0, abs=1e-9)
    assert units.inch_to_pt(1.0) == pytest.approx(72.0, abs=1e-9)


def test_px_at_dpi():
    assert units.mm_to_px(25.4, 300) == pytest.approx(300.0, abs=1e-6)
    assert units.px_to_mm(300, 300) == pytest.approx(25.4, abs=1e-6)
    # A4 width 210mm at 150 dpi
    assert units.mm_to_px(210, 150) == pytest.approx(210 / 25.4 * 150, abs=1e-6)


def test_pt_px_identity_at_72dpi():
    # At 72 dpi, 1 pt maps to exactly 1 px.
    assert units.pt_to_px(48, 72) == pytest.approx(48.0, abs=1e-9)
    assert units.px_to_pt(96, 72) == pytest.approx(96.0, abs=1e-9)


def test_roundtrips_arbitrary_values():
    for v in (0.0, 1.0, 13.7, 1000.0):
        assert units.mm_to_pt(units.pt_to_mm(v)) == pytest.approx(v, abs=1e-6)
        assert units.mm_to_px(units.px_to_mm(v, 127), 127) == pytest.approx(v, abs=1e-6)
        assert units.px_to_mm(units.mm_to_px(v, 96), 96) == pytest.approx(v, abs=1e-6)


def test_invalid_dpi_rejected():
    with pytest.raises(ValueError):
        units.mm_to_px(10, 0)
    with pytest.raises(ValueError):
        units.px_to_mm(10, -72)
