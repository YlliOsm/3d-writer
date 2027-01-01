"""S1 Ingestion: load a drawing source file into pixels (DOC: fields).

Accepts PDF (PyMuPDF render), PNG, JPEG, TIFF (cv2 decode).  Format is
validated by **magic bytes**, never by the filename suffix — a renamed
file must be rejected (SPEC §9: uploads validated, contents never
treated as executable).

``load_source(path, dpi=200, page=1) -> SourceImage`` with fields:

====================  ==================================================
``pixels``            BGR ``np.uint8``, shape (H, W, 3) — always 3-channel
                      so downstream stages never re-branch on channel count.
``dpi``               rendered/assumed dots-per-inch (int), 50..1200.
``width`` / ``height``  pixel dimensions (H/W of ``pixels``, ints).
``source_hash``       sha256 hex digest of the **original file bytes** —
                      the immutable-source identity used for provenance.
``page_rect_pt``      ``(x0, y0, width, height)`` of PDF page in points
                      (origin top-left, PyMuPDF), or ``None`` for rasters.
``format``            one of ``"pdf" | "png" | "jpeg" | "tiff"``.
``page_index``        0-based PDF page actually rendered (0 for rasters).
====================  ==================================================

Typed errors (:class:`SourceError` hierarchy, all ``ValueError``):

* :class:`UnsupportedSourceError` — magic bytes do not match any
  supported container (includes an ``.exe`` renamed to ``.png``);
  ``format_hint`` attribute carries the detected sniff (or ``None``).
* :class:`MalformedSourceError` — container recognized but payload is
  corrupt/truncated/undecodable.
* :class:`PageNotFoundError` — PDF page index out of range.
* :class:`InvalidParameterError` — bad ``dpi`` / missing path.

The original file is never modified; pixels are a fresh copy.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

try:  # pymupdf >= 1.24 exposes the canonical module name
    import pymupdf as _fitz
except ImportError:  # pragma: no cover - fallback for old installs
    import fitz as _fitz  # type: ignore[no-redef]

import cv2

__all__ = [
    "SourceImage",
    "SourceError",
    "UnsupportedSourceError",
    "MalformedSourceError",
    "PageNotFoundError",
    "InvalidParameterError",
    "OversizedPageError",
    "load_source",
    "sniff_format",
]

MIN_DPI = 50
MAX_DPI = 1200
# 40MB/page cap mirrors ARCHITECTURE "Security posture".
MAX_SOURCE_BYTES = 40 * 1024 * 1024
# T2-F4 fix: a PDF render target must never exceed this on the long edge —
# the dpi is reduced accordingly before rasterization.
MAX_RENDER_PX = 4096
# T2-F4 fix: pages declaring a MediaBox larger than 2m x 2m (points) are
# rejected outright instead of being rendered (zip-bomb-ish allocation).
MAX_PAGE_EDGE_PT = 2000.0 / 25.4 * 72.0  # 2 metres in points ≈ 5669.29pt


class SourceError(ValueError):
    """Base class for typed ingestion failures."""


class UnsupportedSourceError(SourceError):
    """Magic bytes match no supported container.

    ``format_hint``: best-effort sniff of what the bytes *do* look like
    (e.g. ``"exe"``, ``"zip"``, ``"unknown"``) for error reporting.
    """

    def __init__(self, message: str, format_hint: str | None = None):
        super().__init__(message)
        self.format_hint = format_hint


class MalformedSourceError(SourceError):
    """Container recognized but undecodable / truncated / empty."""


class PageNotFoundError(SourceError):
    """Requested PDF page index is out of range."""


class OversizedPageError(MalformedSourceError):
    """PDF page MediaBox exceeds the 2m x 2m limit (unbounded-render guard)."""


class InvalidParameterError(SourceError):
    """Caller passed a nonsensical ``dpi`` / empty path etc."""


@dataclass
class SourceImage:
    """Loaded single page.  Field meanings are documented in the module docstring."""

    pixels: np.ndarray  # BGR uint8 (H, W, 3)
    dpi: int
    width: int
    height: int
    source_hash: str
    page_rect_pt: tuple[float, float, float, float] | None
    format: str
    page_index: int = 0
    warnings: list[str] = field(default_factory=list)


# ---------------------------------------------------------------- magic check

_MAGIC_TABLE = {
    "pdf": ("pdf",),
    "png": ("png",),
    "jpeg": ("jpeg",),
    "tiff": ("tiff",),
}


def sniff_format(head: bytes) -> str | None:
    """Return canonical format name for *head* (first bytes) or ``None``."""
    if head.startswith(b"%PDF"):
        return "pdf"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "tiff"
    # Common unsupported sniff hints (for good error messages only).
    if head[:2] == b"MZ":
        return "exe"
    if head[:4] == b"PK\x03\x04":
        return "zip"
    if head[:4] == b"\x1f\x8b\x08\x00" or head[:2] == b"\x1f\x8b":
        return "gzip"
    if len(head) >= 5 and head[1:5] == b"ELF":
        return "elf"
    return None


# ------------------------------------------------------------------- loading


def _read_file(path: Path) -> bytes:
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise MalformedSourceError(f"cannot read source file {path}: {exc}") from exc
    if len(data) == 0:
        raise MalformedSourceError(f"source file is empty: {path}")
    if len(data) > MAX_SOURCE_BYTES:
        raise MalformedSourceError(
            f"source file exceeds {MAX_SOURCE_BYTES // (1024 * 1024)}MB cap: {len(data)} bytes"
        )
    return data


def _load_raster(data: bytes, fmt: str) -> np.ndarray:
    """Decode raster bytes to BGR/HWC uint8 via cv2 (content-based)."""
    buf = np.frombuffer(data, dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if img is None:
        raise MalformedSourceError(
            f"declared {fmt.upper()} container but the image data "
            f"is corrupt, truncated or unsupported (cv2.imdecode failed)"
        )
    if img.ndim != 3 or img.shape[2] != 3:
        raise MalformedSourceError(f"decoded {fmt} is not a 3-channel image: {img.shape!r}")
    return img


def clamp_render_dpi(dpi: int, w_pt: float, h_pt: float) -> tuple[int, bool]:
    """Effective dpi so the long render edge stays <= ``MAX_RENDER_PX`` (T2-F4).

    Returns ``(dpi, clamped)``; ``clamped`` is False when the requested dpi
    already fits the cap.
    """
    long_pt = max(float(w_pt), float(h_pt), 1e-9)
    max_dpi = MAX_RENDER_PX * 72.0 / long_pt
    if float(dpi) <= max_dpi:
        return int(dpi), False
    return max(1, int(max_dpi)), True


def _render_pdf(data: bytes, dpi: int, page_index: int, path: Path):
    """Return (BGR pixels, page_rect_pt, n_pages, warnings)."""
    warnings: list[str] = []
    try:
        doc = _fitz.open(stream=data, filetype="pdf")
    except Exception as exc:  # pymupdf raises assorted exception types
        raise MalformedSourceError(f"PDF container is corrupt: {exc}") from exc
    try:
        if page_index >= doc.page_count:
            raise PageNotFoundError(
                f"PDF page index {page_index} out of range (doc has {doc.page_count} pages)"
            )
        page = doc[page_index]
        if page.rect.get_area() <= 0:
            raise MalformedSourceError(f"PDF page {page_index} has degenerate size")
        rect = page.rect
        if rect.width > MAX_PAGE_EDGE_PT or rect.height > MAX_PAGE_EDGE_PT:
            raise OversizedPageError(
                f"PDF page {page_index} MediaBox {rect.width:.0f}x{rect.height:.0f}pt "
                f"exceeds the 2m x 2m limit ({MAX_PAGE_EDGE_PT:.0f}pt per edge)"
            )
        eff_dpi, clamped = clamp_render_dpi(dpi, rect.width, rect.height)
        if clamped:
            warnings.append(
                f"pdf render dpi clamped {dpi} -> {eff_dpi}: page "
                f"{rect.width:.0f}x{rect.height:.0f}pt would exceed the "
                f"{MAX_RENDER_PX}px render cap"
            )
        # Detect usable native vector content: for such PDFs the caller
        # (lane B1) may take the vector path instead of rasterization.
        vector_info = page.get_drawings() if doc.is_pdf else []
        if vector_info:
            warnings.append(
                f"pdf_page_has_native_vectors:{len(vector_info)}-objects "
                "- consider vector import path before rasterizing"
            )
        try:
            pix = page.get_pixmap(dpi=eff_dpi, colorspace=_fitz.csRGB, alpha=False)
        except Exception as exc:  # e.g. FzErrorSystem malloc failures
            raise MalformedSourceError(f"PDF page {page_index} could not be rendered: {exc}") from exc
        if pix.n != 3 or pix.width <= 0 or pix.height <= 0:
            raise MalformedSourceError("PyMuPDF returned a degenerate pixmap")
        rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
        pixels = np.ascontiguousarray(rgb[:, :, ::-1])  # RGB -> BGR
        rect_out = (float(rect.x0), float(rect.y0),
                    float(rect.width), float(rect.height))
        return pixels, rect_out, warnings
    finally:
        doc.close()


def load_source(path: str | Path, dpi: int = 200, page: int = 1) -> SourceImage:
    """Load *path* (PDF | PNG | JPEG | TIFF) into a :class:`SourceImage`.

    ``page`` is 1-based.  ``dpi`` applies to PDF rasterization
    (controlled processing resolution, SPEC §5/S1; rasters keep their
    intrinsic scale and ``dpi`` is recorded as provided).
    """
    p = Path(path)
    if not p.is_file():
        raise InvalidParameterError(f"source not found: {p}")
    if not isinstance(dpi, int) or not (MIN_DPI <= dpi <= MAX_DPI):
        raise InvalidParameterError(
            f"dpi must be an int in [{MIN_DPI}, {MAX_DPI}]: {dpi!r}"
        )

    data = _read_file(p)
    sniffed = sniff_format(data[:16])
    if sniffed is None:
        raise UnsupportedSourceError(
            f"unsupported source format for {p.name}: magic bytes "
            f"{data[:8]!r} do not match PDF/PNG/JPEG/TIFF",
            format_hint="unknown",
        )
    if sniffed not in _MAGIC_TABLE:  # recognized-but-unsupported sniff hint
        raise UnsupportedSourceError(
            f"unsupported source format for {p.name}: content looks like "
            f"{sniffed.upper()}, not PDF/PNG/JPEG/TIFF",
            format_hint=sniffed,
        )
    fmt = sniffed

    if fmt == "pdf":
        if page < 1:
            raise InvalidParameterError(f"page index is 1-based: {page}")
        pixels, page_rect_pt, warn = _render_pdf(data, dpi, page - 1, p)
        page_index = page - 1
    else:
        page_rect_pt = None
        page_index = 0
        warn = []
        pixels = _load_raster(data, fmt)

    h, w = pixels.shape[:2]
    if w < 8 or h < 8:
        raise MalformedSourceError(f"source image is degenerate: {w}x{h}")

    return SourceImage(
        pixels=pixels,
        dpi=dpi,
        width=int(w),
        height=int(h),
        source_hash=hashlib.sha256(data).hexdigest(),
        page_rect_pt=page_rect_pt,
        format=fmt,
        page_index=page_index,
        warnings=warn,
    )
