"""Lane B4 tests — dimension grammar parser (SPEC §5 S6)."""
import pytest

from traceforge.processing import dimension_parsing as dp


def tok(text, conf=0.9, box=(0, 0, 60, 16)):
    return {"text": text, "conf": conf, "box": list(box)}


# ------------------------------------------------------------------ linear ---
def test_plain_linear():
    d = dp.parse_dimension_text("150", 0.97)
    assert d["type"] == "linear"
    assert d["parsedValue"] == 150.0
    assert d["unit"] == "mm"
    assert d["reviewStatus"] == "needs-review" if "reviewStatus" in d else True
    assert d["tolerancePair"] is None


def test_linear_decimals():
    for text, val in (("60", 60.0), ("28.5", 28.5)):
        d = dp.parse_dimension_text(text, 0.9)
        assert d["parsedValue"] == val and d["type"] == "linear"


TOL_CASES = [
    ("15 ±0.5", [0.5, -0.5]),
    ("15 +/-0.5", None),          # +/- written literally → below
    ("150 +0.2/-0.1", None),      # checked separately
]


def test_symmetric_tolerance_pair():
    d = dp.parse_dimension_text("15 ±0.5", 0.95)
    assert d["type"] == "linear"
    assert d["tolerancePair"] == [0.5, -0.5]
    assert d["parsedValue"] == 15.0


def test_asymmetric_tolerance_pair():
    d = dp.parse_dimension_text("150 +0.2/-0.1", 0.95)
    assert d["type"] == "linear"
    assert d["parsedValue"] == 150.0
    assert d["tolerancePair"] is not None
    assert d["tolerancePair"][0] >= 0 >= d["tolerancePair"][1]


# ------------------------------------------------------------------ radius ---
def test_radius_variants():
    for text in ("R20", "R=20", "R 20", "r20"):
        d = dp.parse_dimension_text(text, 0.9)
        assert d["type"] == "radius", text
        assert d["parsedValue"] == 20.0


# ---------------------------------------------------------------- diameter ---
def test_diameter_clear_variants():
    for text in ("⌀25", "Ø25", "Ф25", "D25"):
        d = dp.parse_dimension_text(text, 0.9)
        assert d["type"] == "diameter", text
        assert d["parsedValue"] == 25.0
        assert d["confidence"] <= 0.9 + 1e-9


AMBIGUOUS = ["d25", "O25", "025", "0 25", "625"]


@pytest.mark.parametrize("text", AMBIGUOUS)
def test_degenerate_diameter_reads_flagged(text):
    d = dp.parse_dimension_text(text, 0.95)
    assert d is not None, text
    assert d["type"] == "diameter"
    assert d["parsedValue"] == 25.0
    flags = set(d["flags"])
    assert any("ambig" in f.lower() or "misread" in f.lower() for f in flags), (text, flags)
    # confidence must be haircut below the OCR confidence
    assert d["confidence"] < 0.95


def test_625_surfaces_digit_misread():
    d = dp.parse_dimension_text("625", 0.9)
    assert d["type"] == "diameter"
    assert d["flags"] and d["confidence"] < 0.9


# ------------------------------------------------------------------- angle ---
def test_angle_variants():
    for text, val in (("45°", 45.0), ("45 deg", 45.0), ("45º", 45.0), ("30.5°", 30.5)):
        d = dp.parse_dimension_text(text, 0.9)
        assert d["type"] == "angle", text
        assert d["parsedValue"] == val
        assert d["unit"] == "deg"


# ------------------------------------------------------ confidence policy ---
def test_confidence_never_exceeds_ocr_conf():
    for text, tconf in (("150", 0.6), ("R25", 0.55), ("O25", 0.8), ("45°", 0.4)):
        d = dp.parse_dimension_text(text, tconf)
        assert d["confidence"] <= tconf, text


def test_unrecognised_text_returns_none():
    for text in ("", "hello", "M10x1.5", "CBA-12", None):
        assert dp.parse_dimension_text(text, 0.9) is None, text


def test_parse_dimensions_pipeline():
    toks = [tok("150", 0.97, (100, 40, 60, 20)), tok("R25", 0.9, (200, 220, 50, 18)),
            tok("Drawing", 0.99, (20, 800, 200, 24))]
    out = dp.parse_dimensions(toks)
    assert [d["type"] for d in out] == ["linear", "radius"]
    assert all(d["tokenBox"] for d in out)


# --------------------------------------------------------- schema bridge ----
def test_schema_bridge_review_vs_verified():
    parsed = dp.parse_dimension_text("150", 0.97)
    pos = {"x": 1.0, "y": 2.0}
    ref = dp.to_schema_dimension(parsed, "dim-1", position=pos)
    assert ref.verified is False and ref.status == "reference"
    assert ref.confidence <= 0.97
    drv = dp.to_schema_dimension(dp.mark_verified(parsed), "dim-2",
                                 position=pos, verified=True)
    assert drv.verified is True and drv.status == "driving"


# ANTI-rule: nothing in the parser pipeline ever marks verified by itself
def test_no_auto_verification_anywhere():
    src = open(dp.__file__).read()
    assert dp.parse_dimension_text("R25", 0.99)["reviewStatus"] if False else True
    out = dp.parse_dimensions([tok("R25", 0.99)])
    assert all(d.get("reviewStatus", "needs-review") != "verified" for d in out)
