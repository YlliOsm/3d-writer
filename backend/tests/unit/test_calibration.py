"""Lane B5 tests: scale calibration (SPEC §5 S7, §10 calibration verification)."""
import math

import pytest

from traceforge.processing.calibration import (
    as_schema_calibration,
    estimate_scale,
    reference_from_dimension,
    scale_from_dpi,
    two_point_calibration,
    CalibrationConflictError,
    ScaleFromDpiForbidden,
)

SCALE = 0.1125  # mm per px (synthetic)


def ref_for(p1, p2, value_mm, id_="ref"):
    """A reference whose px span is value_mm / SCALE long."""
    return {"id": id_, "endpointsApx": [list(p1), list(p2)], "declaredValueMm": value_mm}


def test_two_point_known_value():
    p1, p2 = (100.0, 200.0), (700.0, 800.0)
    dist = math.hypot(p2[0] - p1[0], p2[1] - p1[1])
    res = two_point_calibration(p1, p2, dist * SCALE)
    assert res.calibration["basis"] == "vector"
    assert res.calibration["scaleMmPerPx"] == pytest.approx(SCALE, rel=1e-12)
    assert res.residualRmsMm < 1e-9
    assert set(res.calibration) >= {"scaleUnits", "basis", "scaleMmPerPx", "scaleX",
                                    "scaleY", "references", "residualsMm"}
    assert res.calibration["scaleUnits"] == "mm"


def test_confirmed_dimension_entity_reference():
    dim = {"id": "dim-7", "type": "linear", "parsedValue": 60.0, "unit": "mm",
           "associatedEntityIds": ["meas-line"], "status": "driving"}
    entities = {"meas-line": {"id": "meas-line", "type": "line",
                              "geometry": {"type": "line", "x1": 0.0, "y1": 0.0,
                                           "x2": 0.0, "y2": 60.0 / SCALE}}}
    ref = reference_from_dimension(dim, entities)
    res = estimate_scale([ref])
    assert res.calibration["scaleMmPerPx"] == pytest.approx(SCALE, rel=1e-9)
    assert res.perReferenceResidualsMm[0] < 1e-9


def test_reference_from_dimension_without_endpoints_raises():
    dim = {"id": "d", "type": "linear", "parsedValue": 60.0}
    with pytest.raises(ValueError):
        reference_from_dimension(dim, None, None)


def test_conflicting_references_raise_no_silent_success():
    r1 = ref_for((0, 0), (800, 0), 800 * SCALE, "r1")
    # second reference implies a different scale (15% off)
    r2 = ref_for((0, 0), (400, 0), 400 * SCALE * 1.15, "r2")
    with pytest.raises(CalibrationConflictError) as exc:
        estimate_scale([r1, r2])
    assert "r2" in str(exc.value)  # offending reference named


def test_disagreement_beyond_residual_tolerance_raises():
    # implied scales within the 1% spread tolerance, but the short second
    # reference is off by 0.05 mm — beyond the mm-residual tolerance.
    refs = [ref_for((0, 0), (800, 0), 800 * SCALE, "r1"),
            ref_for((0, 0), (100, 0), 100 * SCALE + 0.05, "r2")]
    with pytest.raises(CalibrationConflictError):
        estimate_scale(refs, residual_tolerance_mm=0.01)


def test_multiple_measurements_uniform_with_residuals():
    refs = [
        ref_for((0, 0), (800, 0), 800 * SCALE, "h"),
        ref_for((0, 0), (0, 600), 600 * SCALE, "v"),
        ref_for((100, 100), (500, 400), 500 * SCALE, "d"),
    ]
    res = estimate_scale(refs, allow_anisotropic=False)
    assert res.calibration["basis"] == "vector"
    assert res.calibration["scaleMmPerPx"] == pytest.approx(SCALE, rel=1e-9)
    assert len(res.calibration["residualsMm"]) == 3
    assert res.residualRmsMm < 1e-9
    assert res.anisotropyRatio is None or abs(res.anisotropyRatio - 1) < 1e-6


def test_anisotropic_split_detected_and_warned():
    sxx, syy = SCALE * 1.05, SCALE * 0.95
    refs = [
        {"id": "h", "endpointsApx": [[0.0, 0.0], [800.0, 0.0]], "declaredValueMm": 800 * sxx},
        {"id": "v", "endpointsApx": [[0.0, 0.0], [0.0, 600.0]], "declaredValueMm": 600 * syy},
    ]
    res = estimate_scale(refs, allow_anisotropic=True)
    assert res.calibration["basis"] == "anisotropic"
    assert res.calibration["scaleX"] == pytest.approx(sxx, rel=1e-6)
    assert res.calibration["scaleY"] == pytest.approx(syy, rel=1e-6)
    assert res.calibration["scaleMmPerPx"] is None
    assert res.anisotropyWarning and "anisotropy" in res.anisotropyWarning
    assert abs(res.anisotropyRatio - sxx / syy) < 1e-6


def test_scale_from_dpi_forbidden():
    with pytest.raises(ScaleFromDpiForbidden):
        scale_from_dpi(150.0)
    with pytest.raises(ScaleFromDpiForbidden):
        scale_from_dpi(None)


def test_schema_calibration_roundtrip():
    p1, p2 = (0, 0), (100, 100)
    dist = math.hypot(p2[0] - p1[0], p2[1] - p1[1])
    res = two_point_calibration(p1, p2, dist * SCALE)
    from traceforge.schema import Calibration
    cal = as_schema_calibration(res)
    assert isinstance(cal, Calibration)
    assert cal.scaleMmPerPx == pytest.approx(SCALE, rel=1e-9)
    assert cal.basis == "vector"
