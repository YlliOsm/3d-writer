"""S3 Enhancement chain — independently callable, preview-producing stages.

Rule-of-thumb conventions
-------------------------
* Input images: BGR**3ch or gray uint8/float — every stage copies before
  writing (no in-place on caller arrays).
* Output convention: ``binarize`` returns an **ink mask**: 255 = ink
  (dark marks), 0 = paper — driving the S4/S5 stages.
* SPEC S3 hard rule (see :func:`thin_faint_lines`): the chain **never**
  auto-erases faint-but-real lines, and the original is always available
  for overlay comparison.

Stages (each independently callable, combinable via a params *dict* /
list of (name, params) steps):

=======================  ========================================================
``to_grayscale``         {} — 3ch → 1ch luminance.
``normalize_contrast``   {low=2, high=98} percentile stretch.
``correct_illumination`` {sigma_frac} — divide by large-sigma Gaussian
                         background estimate (uneven light, binding shadow).
``denoise``              {method='bilateral'|'median', strength} — bilateral
                         ~8, median ≈ strength px kernel.
``binarize``             {method='adaptive_gaussian'|'otsu'|'sauvola',
                         block=?, c=?, k=?, r=?} — adaptive Gaussian (cv2),
                         Otsu (global), Sauvola (pure numpy/cv2 — no
                         skimage, no new deps).
``morph_cleanup``        {op='open'|'close'|'both', ksize=3,
                         iterations=1, shape='rect'|'ellipse'|'cross'}.
``invert``               {} — 255-mask flip (also flips ink convention).
``thin_faint_lines``     {} — **NO-OP**; documented SPEC S3 rule.
=======================  ========================================================

Chain builder
-------------
``run_chain(image, [(stage_name, {...}), ...]) -> (image_after, previews)``
where each ``previews[i] = {"stage": name, "index": i, "params": {...},
"image": result_ndarray}`` — the per-stage preview metadata the
editor UI renders (SPEC S3 "previews of alternatives").  ``stage_name``
unknown ⇒ :class:`UnknownStageError`.

Field contract of a preview dict (S3 → UI, consumed by lane B1):
``{stage: str, index: int, params: dict, image: np.ndarray}``.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

import cv2

__all__ = [
    "PreprocessError", "UnknownStageError", "StagePreview",
    "to_grayscale", "normalize_contrast", "correct_illumination",
    "denoise", "binarize", "sauvola_binarize", "morph_cleanup",
    "invert", "thin_faint_lines", "run_chain", "STAGES",
]

STAGES = (
    "to_grayscale", "normalize_contrast", "correct_illumination",
    "denoise", "binarize", "sauvola_binarize", "morph_cleanup",
    "invert", "thin_faint_lines",
)


class PreprocessError(ValueError):
    """Bad stage parameters (kernel size ≤0 etc.)."""


class UnknownStageError(PreprocessError):
    """Stage name not in :data:`STAGES`."""


@dataclass
class StagePreview:
    """One preview item: stage identity + resulting image (for the UI)."""
    stage: str
    index: int
    params: dict
    image: np.ndarray


def _as_gray_like(image: np.ndarray) -> np.ndarray:
    img = np.asarray(image)
    if img.ndim == 2:
        return img.copy()
    if img.ndim == 3 and img.shape[2] == 3:
        return cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    raise PreprocessError(f"expected gray or BGR uint8, got {img.shape} {img.dtype}")


# ------------------------------------------------------------------- stages


def to_grayscale(image: np.ndarray) -> np.ndarray:
    """3ch BGR → 1ch luminance (copy)."""
    return _as_gray_like(image)


def normalize_contrast(image: np.ndarray, low: int = 2, high: int = 98) -> np.ndarray:
    """Percentile-stretch luminance to full 0..255 range."""
    g = _as_gray_like(image).astype(np.float32)
    a, b = np.percentile(g, [low, high])
    if b - a < 1e-6:
        return g.astype(np.uint8)
    out = np.clip((g - a) * 255.0 / (b - a), 0, 255)
    return out.astype(np.uint8)


def correct_illumination(image: np.ndarray, sigma_frac: float = 0.02) -> np.ndarray:
    """Background-illumination flatten via large-sigma Gaussian divide.

    ``sigma_frac`` ∙ max(h,w) controls the background-estimate blur:
    large enough to average out local ink strokes, small enough to track
    the lighting gradient / binding shadow.  Output contrast between
    (now-flat) paper and (locally dark) ink rises.
    """
    g = _as_gray_like(image).astype(np.float32)
    h, w = g.shape
    sigma = max(h, w) * float(sigma_frac)
    ksize = max(int(sigma * 3) | 1, 31)
    bg = cv2.GaussianBlur(g, (ksize, ksize), sigma)
    bg = np.maximum(bg, 1.0)
    norm = g / bg * 255.0
    return np.clip(norm, 0, 255).astype(np.uint8)


def denoise(image: np.ndarray, method: str = "bilateral", strength: float = 8.0) -> np.ndarray:
    """Edge-preserving denoise; ``strength`` = bilateral sigma or median ksize."""
    g = _as_gray_like(image)
    if method == "bilateral":
        return cv2.bilateralFilter(g, d=-1, sigmaColor=float(strength),
                                   sigmaSpace=max(float(strength) / 2.0, 1.0))
    if method == "median":
        k = int(strength) | 1
        if k < 1:
            raise PreprocessError("median strength must be ≥ 1")
        return cv2.medianBlur(g, k)
    raise PreprocessError(f"unknown denoise method: {method!r}")


# --- binarize ---------------------------------------------------------------


def _adaptive_gaussian(g: np.ndarray, block: int, c: float) -> np.ndarray:
    k = int(block) | 1
    if k < 3:
        raise PreprocessError("adaptive block must be ≥ 3")
    ink = cv2.adaptiveThreshold(g, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
                                cv2.THRESH_BINARY_INV, k, float(c))
    return ink  # ink=255 (dark marks highlighted)


def _otsu(g: np.ndarray, inverse: bool = True) -> np.ndarray:
    thresh, ink = cv2.threshold(g, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    return ink


def sauvola_binarize(image: np.ndarray, window: int = 25, k: float = 0.2,
                     r: float = 128.0) -> np.ndarray:
    """Sauvola local-mean x local-deviation threshold, pure numpy + cv2.

    No skimage dependency: mean via ``cv2.boxFilter``, and the local
    standard deviation via the identity σ = sqrt(E[x²] − E[x]²) with a
    second boxFilter of x² — output convention: ink = 255.
    """
    g = _as_gray_like(image).astype(np.float32)
    ksize = int(window) | 1
    if ksize < 3:
        raise PreprocessError("sauvola window must be ≥ 3")
    mean = cv2.boxFilter(g, ddepth=-1, ksize=(ksize, ksize), normalize=True)
    sq_mean = cv2.boxFilter(g * g, ddepth=-1, ksize=(ksize, ksize), normalize=True)
    var = np.maximum(sq_mean - mean * mean, 0.0)
    std = np.sqrt(var)
    thresh = mean * (1.0 + float(k) * (std / float(r) - 1.0))
    ink = (g < thresh).astype(np.uint8) * 255
    return ink


def binarize(image: np.ndarray, method: str = "adaptive_gaussian",
             block: int = 71, c: float = 12.0, window: int = 25,
             k: float = 0.2, r: float = 128.0) -> np.ndarray:
    """Detect and keep *every* mark (binary = the S3 → S5 contract)."""
    g = _as_gray_like(image)
    if method == "adaptive_gaussian":
        return _adaptive_gaussian(g, block, c)
    if method == "otsu":
        return _otsu(g)
    if method == "sauvola":
        return sauvola_binarize(g, window=window, k=k, r=r)
    raise PreprocessError(f"unknown binarize method: {method!r}")


# --- morphology / invert ----------------------------------------------------


def morph_cleanup(image: np.ndarray, op: str = "both", ksize: int = 3,
                  iterations: int = 1,
                  shape: str = "rect") -> np.ndarray:
    """Open then close the ink mask with a parameterized structuring shape."""
    img = np.asarray(image)
    if img.dtype != np.uint8:
        raise PreprocessError("morph_cleanup expects a uint8 mask/image")
    shape_map = {
        "rect": cv2.MORPH_RECT,
        "ellipse": cv2.MORPH_ELLIPSE,
        "cross": cv2.MORPH_CROSS,
    }
    if shape not in shape_map:
        raise PreprocessError(f"unknown structure shape: {shape!r}")
    k = int(ksize)
    if k < 1:
        raise PreprocessError("ksize must be ≥ 1")
    kernel = cv2.getStructuringElement(shape_map[shape], (k, k))
    out = img
    if op in ("open", "both"):
        out = cv2.morphologyEx(out, cv2.MORPH_OPEN, kernel,
                               iterations=int(iterations))
    if op in ("close", "both"):
        out = cv2.morphologyEx(out, cv2.MORPH_CLOSE, kernel,
                               iterations=int(iterations))
    return out


def invert(image: np.ndarray) -> np.ndarray:
    """Flip 255↔0 (also flips the ink convention — see warnings)."""
    return _as_gray_like(image) ^ 255


def thin_faint_lines(image: np.ndarray, **params: object) -> np.ndarray:
    """**Intentional NO-OP** — returns a copy.

    SPEC S3 mandates the exact opposite stage and imposes a hard rule:
    "**NEVER auto-erase faint lines**".  Faint-but-real linework
    (partially broken/dashed pen strokes, light pencil construction) is
    design intent, not noise: any intensity-based removal here silently
    deletes geometry downstream in S5 (broken endpoints, gaps).  A
    line-strength stage is scheduled for a later wave once there is a
    *manual-review* control over removal (SPEC S3 implies "optional
    line-strength enhancement" under human preview).  Until then this
    stage documents the rule and passes data through unchanged.
    """
    return np.asarray(image).copy()


# ------------------------------------------------------------------- chain


def run_chain(image: np.ndarray,
              steps: "list[tuple[str, dict | None]]") -> "tuple[np.ndarray, list[StagePreview]]":
    """Run stages in order; every step yields a :class:`StagePreview`.

    Each step is a tuple ``(name, params)``.  Stages with no params may
    pass ``None``; ``params`` is passed as STAGE(image, **params).
    """
    img = np.asarray(image)
    previews: list[StagePreview] = []
    for i, (name, params) in enumerate(steps):
        if name not in STAGES:
            raise UnknownStageError(f"unknown stage {name!r}; known: {STAGES}")
        fn = globals()[name]
        kw = dict(params or {})
        try:
            img = fn(img, **kw)
        except TypeError as exc:  # wrong-stage params
            raise PreprocessError(f"bad params for stage {name!r}: {exc}") from exc
        previews.append(StagePreview(stage=name, index=i,
                                     params=dict(kw), image=img.copy()))
    return img, previews
