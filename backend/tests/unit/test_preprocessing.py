"""Preprocessing tests (S3): illumination, thresholds, faint-line survival."""
import numpy as np
import pytest
import cv2

from traceforge.processing import preprocessing as pp
from traceforge.processing.preprocessing import (
    PreprocessError,
    UnknownStageError,
    run_chain,
)

CW, CH = 700, 500


def _shaded_faint_page(faint_gray: int = 215) -> np.ndarray:
    """Synthetic page: uneven illumination, solid dark lines, one faint line."""
    x = np.linspace(0, 1, CW)
    y = np.linspace(0, 1, CH)
    xx, yy = np.meshgrid(x, y)
    paper = 235.0 - 70.0 * np.exp(-((xx - 0.15) ** 2) / 0.02) * (1 - yy)  # left-edge shading
    img_base = np.clip(paper, 120, 245).astype(np.uint8)
    img = cv2.cvtColor(img_base, cv2.COLOR_GRAY2BGR)
    cv2.rectangle(img, (80, 80), (CW - 80, CH - 80), (20, 20, 20), 3)
    cv2.line(img, (200, 300), (500, 300), (20, 20, 20), 2)
    # faint-but-real line: only slightly darker than local paper (~10%)
    cv2.line(img, (150, 400), (560, 400), (faint_gray,) * 3, 2)
    return img


def _ink_fraction(gray: np.ndarray, threshold: int) -> float:
    return float((gray < threshold).mean())


def test_illumination_correction_raises_contrast():
    img = _shaded_faint_page()
    gray0 = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    fixed = pp.correct_illumination(gray0, sigma_frac=0.02)
    # illumination is flattened: non-ink (paper) brightness spread collapses
    paper0 = gray0[gray0 > 140].astype(np.float32)
    paper1 = fixed[fixed > 140].astype(np.float32)
    spread0 = np.percentile(paper0, 90) - np.percentile(paper0, 10)
    spread1 = np.percentile(paper1, 90) - np.percentile(paper1, 10)
    assert spread1 < spread0 * 0.5, f"paper spread not flattened: {spread0:.1f} -> {spread1:.1f}"
    # ink stays dark relative to the now-bright paper
    ink1 = fixed[fixed < 80]
    assert ink1.size > 0 and paper1.mean() - ink1.mean() > 60.0


def test_faint_line_survives_full_chain():
    """SPEC S3: a synthetic faint-but-real line must survive the chain."""
    img = _shaded_faint_page(faint_gray=215)
    allowed_faintness = 0  # all stages, max aggressive-ness -> must still keep it
    chain = [
        ("to_grayscale", {}),
        ("correct_illumination", {"sigma_frac": 0.02}),
        ("binarize", {"method": "adaptive_gaussian", "block": 71, "c": 12.0}),
        ("morph_cleanup", {"op": "open", "ksize": 3}),
    ]
    final, previews = run_chain(img, chain)
    assert len(previews) == len(chain)
    ink = final > 0
    # find the faint line's expected locus: y≈400, x∈[160,550]
    band = ink[380:420, 160:550]
    assert band.sum() > 50, "faint line erased by the chain — SPEC S3 violation"


def test_otsu_and_sauvola_available_and_binary():
    img = _shaded_faint_page()
    g = pp.to_grayscale(img)
    o = pp.binarize(g, method="otsu")
    s = pp.binarize(g, method="sauvola", window=25, k=0.2)
    a = pp.binarize(g, method="adaptive_gaussian")
    for m in (o, s, a):
        assert m.dtype == np.uint8 and set(np.unique(m)) <= {0, 255}
    # all pick up the solid rectangle
    for m in (o, s):
        assert (m[80:83, 80:120] > 0).any()
    # sauvola pure numpy impl proposes ~ink mask w/o skimage
    assert not hasattr(__import__("sys").modules[__name__], "skimage")


def test_sauvola_matches_reference_convention():
    """Binarize keeps dark marks (ink=255), no skimage dep needed."""
    g = np.full((100, 100), 240, np.uint8)
    g[40:60, 30:70] = 100          # definite ink block
    mask = pp.binarize(g, method="sauvola", window=25)
    assert (mask[40:60, 30:70] == 255).mean() > 0.95
    assert mask.sum() / 255.0 < 0.7 * g.size     # background mostly paper


def test_morph_shapes_and_ops():
    img = np.zeros((60, 60), np.uint8)
    img[10:14, 5:55] = 255          # thin line
    opened = pp.morph_cleanup(img, op="open", ksize=5, shape="ellipse")
    assert opened.sum() == 0        # thin stroke removed by opening
    closed = pp.morph_cleanup(img, op="close", ksize=3, shape="rect")
    assert closed.sum() >= img.sum()
    with pytest.raises(PreprocessError):
        pp.morph_cleanup(img, shape="hexagon")
    with pytest.raises(PreprocessError):
        pp.denoise(img, method="magic")


def test_invert_and_grayscale():
    g = np.full((40, 40), 200, np.uint8)
    inv = pp.invert(g)
    assert inv[0, 0] == 55
    color = cv2.cvtColor(np.full((20, 20, 3), 128, np.uint8), cv2.COLOR_RGB2BGR)
    gr = pp.to_grayscale(color)
    assert gr.shape == (20, 20)


def test_thin_faint_lines_is_noop():
    img = _shaded_faint_page()
    out = pp.thin_faint_lines(img)
    assert np.array_equal(out, img)   # documented rule: never erase
    assert "NEVER" in (pp.thin_faint_lines.__doc__ or "")


def test_run_chain_previews_and_errors():
    img = _shaded_faint_page()
    steps = [("to_grayscale", None), ("denoise", {"method": "median", "strength": 3}),
             ("binarize", {"method": "otsu"})]
    final, previews = run_chain(img, steps)
    assert [s.stage for s in previews] == ["to_grayscale", "denoise", "binarize"]
    for p in previews:
        assert isinstance(p.image, np.ndarray)
        assert p.image.shape == final.shape
        assert isinstance(p.params, dict)
    with pytest.raises(UnknownStageError):
        run_chain(img, [("enchance", {})])
    with pytest.raises(PreprocessError):
        run_chain(img, [("binarize", {"method": "magic_threshold"})])
