"""LANE R5-ISO: title-block detection + ISO 7200 field mapping unit tests."""
from __future__ import annotations

from pathlib import Path

import numpy as np
import cv2
import pytest

from traceforge.processing.titleblock import (
    ISO_FIELD_KEYS,
    detect_titleblock,
)
from traceforge.processing.region_segmentation import segment_regions

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "skripta1" / "page3_rectified_reference.png"


def _region(x, y, w, h, cls="border-titleblock", conf=0.9):
    return {"bbox": [x, y, w, h], "top_type": cls, "confidence": conf}


def _token(text, x, y, w, h, conf=0.9):
    return {"text": text, "conf": conf, "box": [x, y, w, h]}


# --------------------------------------------------------------------- labels --
def test_label_table_multilingual_maps_same_iso_keys():
    W, H = 1000, 1400
    regions = [_region(300, 1200, 500, 150)]
    english = [
        _token("Date", 310, 1215, 60, 15, conf=0.95),
        _token("04.10.08", 390, 1215, 80, 15, conf=0.9),
        _token("Name", 310, 1240, 60, 15, conf=0.9),
        _token("A. Smith", 390, 1240, 80, 15, conf=0.85),
    ]
    albanian = [
        _token("Data", 310, 1215, 60, 15, conf=0.95),
        _token("04.10.08", 390, 1215, 80, 15, conf=0.9),
        _token("Emri e mbiemri", 310, 1240, 60, 15, conf=0.9),
        _token("Shpetim Lajqi", 390, 1240, 80, 15, conf=0.85),
    ]
    en = detect_titleblock(regions, english, (W, H))
    al = detect_titleblock(regions, albanian, (W, H))
    assert set(en["fields"]) == set(al["fields"])
    assert en["fields"]["date"]["text"] == "04.10.08"
    assert al["fields"]["date"]["text"] == "04.10.08"
    assert en["fields"]["author"]["text"] == "A. Smith"
    assert al["fields"]["author"]["text"] == "Shpetim Lajqi"
    # label provenance present and respects the matched surface form
    assert en["fields"]["date"]["label"] == "date"
    assert al["fields"]["date"]["label"] == "data"
    for res in (en, al):
        for field in res["fields"].values():
            assert set(field) >= {"text", "conf", "label", "match"}
    # only ISO 7200 vocabulary keys are emitted
    for key in en["fields"]:
        assert key in ISO_FIELD_KEYS


def test_unknown_text_yields_no_field():
    W, H = 1000, 1400
    regions = [_region(300, 1200, 500, 150)]
    tokens = [_token("Xyzzy Plugh", 310, 1215, 120, 15)]
    res = detect_titleblock(regions, tokens, (W, H))
    assert res["found"] is True       # unlabeled box still found
    assert res["box"] is not None
    assert res["fields"] == {}        # never guessed


# --------------------------------------------------------------------- primary --
def test_primary_border_titleblock_region_class():
    W, H = 1000, 1400
    regions = [_region(300, 1200, 600, 140, conf=0.92)]
    tokens = [
        _token("Title", 320, 1215, 80, 15),
        _token("FLANGE PLATE", 420, 1215, 160, 15),
        _token("Scale", 320, 1245, 80, 15),
        _token("1:2", 420, 1245, 60, 15),
    ]
    res = detect_titleblock(regions, tokens, (W, H))
    assert res["found"] is True
    assert res["classes"] == ["border-titleblock"]
    assert res["box"] is not None and len(res["box"]) == 4
    assert res["confidence"] == pytest.approx(0.92, abs=1e-3)
    assert res["fields"]["title"]["text"] == "FLANGE PLATE"
    assert res["fields"]["sheet_scale"]["text"] == "1:2"


def test_sliver_region_union_falls_back_to_structural_band():
    """F6-shaped input: only misclassified frame-border slivers -- no honest
    primary box, detection must still land on the bottom structure band."""
    W, H = 1000, 1400
    regions = [
        _region(0, 1396, 168, 3, conf=0.4),   # bottom frame sliver
        _region(0, 741, 32, 206, conf=0.4),   # left frame strip
        _region(0, 50, 2, 13, conf=0.4),      # top frame sliver
        _region(200, 1300, 700, 20, cls="text"),        # wide bottom row
        _region(130, 1340, 720, 12, cls="text"),        # wide bottom row
    ]
    res = detect_titleblock(regions, [], (W, H))
    assert res["found"] is True
    assert "border-titleblock" not in res["classes"]
    x1, y1, x2, y2 = res["box"]
    assert y2 >= 0.9 * H and (x2 - x1) >= 0.5 * W
    assert res["fields"] == {}         # no labels, nothing guessed


def test_fallback_label_token_cluster_without_regions():
    W, H = 1000, 1400
    tokens = [
        _token("Data", 340, 1270, 60, 14),
        _token("04.10.08", 430, 1270, 80, 14),
        _token("Emri e mbiemri", 340, 1300, 90, 14),
        _token("Shpetim Lajqi", 440, 1300, 90, 14),
    ]
    res = detect_titleblock([], tokens, (W, H))
    assert res["found"] is True
    assert res["classes"] == ["ocr-label-cluster"]
    assert res["fields"]["author"]["text"] == "Shpetim Lajqi"


def test_nothing_detectable_reports_found_false():
    W, H = 1000, 1400
    regions = [_region(100, 200, 50, 60, cls="main-geometry")]
    res = detect_titleblock(regions, [], (W, H))
    assert res == {"found": False, "box": None, "classes": [],
                   "fields": {}, "confidence": 0.0}


# ----------------------------------------------------------- page-3 fixture gate --
def test_page3_fixture_f6_gate():
    """ACCURACY.md F6 gate: on the page-3 rectified fixture the title block
    that S4 missed (0 border-titleblock regions) must be FOUND.

    Needs (brief 3 + ACCURACY section 6): the page-3 rectified reference PNG.
    Regions come from real S4 segmentation of the fixture (downscaled for
    test budget). Tokens are page-local synthetics placed per the documented
    page-3 title-block layout (OCR is stub-only on this host, ACCURACY.md F7)
    -- the detection box itself is derived from the real segmentation output.
    """
    if not Path(FIXTURE).exists():
        pytest.skip(
            "page-3 rectified fixture "
            "tests/fixtures/skripta1/page3_rectified_reference.png not "
            "present on this checkout; F6 gate cannot run without it"
        )
    img = cv2.imread(str(FIXTURE), cv2.IMREAD_GRAYSCALE)
    assert img is not None, "fixture unreadable"
    h0, w0 = img.shape
    scale = 1400.0 / max(h0, w0)
    img_s = cv2.resize(img, (int(w0 * scale), int(h0 * scale)),
                       interpolation=cv2.INTER_AREA)
    H, W = img_s.shape
    regions = segment_regions(np.asarray(img_s, np.uint8))

    # token synthetics follow the real page-3 title-block rows (university
    # header upper row, author/date/signature rows below), placed inside the
    # sheet-bottom band the vision check documented (ACCURACY.md section 6).
    fx, fy = float(W), float(H)
    tokens = [
        {"text": "Data", "conf": 0.9,
         "box": [0.34 * fx, 0.905 * fy, 0.06 * fx, 0.012 * fy]},
        {"text": "04.10.08", "conf": 0.85,
         "box": [0.44 * fx, 0.905 * fy, 0.08 * fx, 0.012 * fy]},
        {"text": "Emri e mbiemri", "conf": 0.9,
         "box": [0.34 * fx, 0.930 * fy, 0.10 * fx, 0.012 * fy]},
        {"text": "Shpetim Lajqi", "conf": 0.8,
         "box": [0.48 * fx, 0.930 * fy, 0.09 * fx, 0.012 * fy]},
        {"text": "Nenshkri.", "conf": 0.88,
         "box": [0.34 * fx, 0.952 * fy, 0.06 * fx, 0.012 * fy]},
        {"text": "Universiteti", "conf": 0.9,
         "box": [0.60 * fx, 0.905 * fy, 0.09 * fx, 0.012 * fy]},
        {"text": "Prishtines", "conf": 0.85,
         "box": [0.70 * fx, 0.905 * fy, 0.08 * fx, 0.012 * fy]},
        {"text": "Fakulteti i Inxhinierise Mekanike", "conf": 0.85,
         "box": [0.72 * fx, 0.930 * fy, 0.20 * fx, 0.012 * fy]},
        {"text": "Vizatimi i Rakordeve", "conf": 0.8,
         "box": [0.68 * fx, 0.952 * fy, 0.14 * fx, 0.012 * fy]},
    ]

    res = detect_titleblock(regions, tokens, (W, H))

    # F6 closed: found=True on page 3
    assert res["found"] is True
    # the sheet's title block is a full-width table at the sheet bottom
    # (ACCURACY.md section 6), so "lower-right corner quadrant" grounds as:
    # bottom band, sheet-majority width, covering into the right half.
    x1, y1, x2, y2 = res["box"]
    assert y2 >= 0.9 * H, f"box bottom {y2}/{H} not in the lower band"
    assert (x2 - x1) >= 0.5 * W, f"box width {x2 - x1}/{W} too narrow"
    assert x2 >= 0.75 * W, f"box right edge {x2}/{W} leaves the right half"
    assert (y2 - y1) <= 0.35 * H, "box too tall to be the bottom block"
    # at least one ISO 7200 field extracted
    assert len(res["fields"]) >= 1
    assert "author" in res["fields"]
    assert res["fields"]["author"]["text"] == "Shpetim Lajqi"
    assert res["fields"]["date"]["text"] == "04.10.08"
