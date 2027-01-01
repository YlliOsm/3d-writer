"""Ingestion unit tests (S1): PDF/raster loading, magic-byte validation."""
import numpy as np
import pytest

import pymupdf

from traceforge.processing.ingestion import (
    InvalidParameterError,
    MalformedSourceError,
    PageNotFoundError,
    SourceImage,
    UnsupportedSourceError,
    load_source,
    sniff_format,
)


def _make_pdf(path, pages=2):
    doc = pymupdf.open()
    for i in range(pages):
        p = doc.new_page(width=595.3, height=841.7)
        p.draw_rect(pymupdf.Rect(100, 100, 400, 300), color=(0, 0, 0), width=2)
        p.insert_text((120, 150), f"page {i + 1}", fontsize=14)
    doc.save(str(path))
    doc.close()


def test_pdf_load_scales_and_links(tmp_path):
    pdf = tmp_path / "doc.pdf"
    _make_pdf(pdf)
    src = load_source(pdf, dpi=100, page=2)
    assert isinstance(src, SourceImage)
    assert src.pixels.dtype == np.uint8 and src.pixels.ndim == 3 and src.pixels.shape[2] == 3
    assert src.width == src.pixels.shape[1] and src.height == src.pixels.shape[0]
    # 595.3pt at 100dpi = 595.3 * 100 / 72 ≈ 827 px (allow rounding)
    assert abs(src.width - 595.3 * 100 / 72) < 3
    assert src.page_rect_pt == pytest.approx((0, 0, 595.3, 841.7), abs=1e-3)
    assert src.format == "pdf" and src.page_index == 1
    assert len(src.source_hash) == 64


def test_pdf_page_out_of_range(tmp_path):
    pdf = tmp_path / "doc.pdf"
    _make_pdf(pdf, pages=1)
    with pytest.raises(PageNotFoundError):
        load_source(pdf, page=9)


def test_pdf_vector_info_warning(tmp_path):
    pdf = tmp_path / "vec.pdf"
    _make_pdf(pdf, pages=1)
    src = load_source(pdf, page=1)
    assert any("native_vectors" in w for w in src.warnings)


def test_png_load(tmp_path):
    fake = tmp_path / "frame.png"
    img = np.zeros((120, 200, 3), dtype=np.uint8)
    img[:] = (200, 200, 200)
    ok, buf = __import__("cv2").imencode(".png", img)
    assert ok
    fake.write_bytes(buf.tobytes())
    src = load_source(fake, dpi=200)
    assert src.format == "png" and src.page_rect_pt is None
    assert (src.width, src.height) == (200, 120)
    assert src.pixels[0, 0, 0] == 200


def test_jpeg_and_tiff_sniff(tmp_path):
    import cv2
    img = np.full((50, 50, 3), 128, np.uint8)
    ok, jpg = cv2.imencode(".jpg", img)
    assert ok
    j = tmp_path / "x.jpg"; j.write_bytes(jpg.tobytes())
    assert load_source(j).format == "jpeg"
    ok, tif = cv2.imencode(".tiff", img)
    assert ok
    t = tmp_path / "x.tiff"; t.write_bytes(tif.tobytes())
    assert load_source(t).format == "tiff"


def test_exe_renamed_image_rejected(tmp_path):
    """Upload validation: content is never treated as executable / sniff by magic."""
    fake = tmp_path / "renamed.png"
    fake.write_bytes(b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff\x00\x00" + b"\x00" * 64)
    with pytest.raises(UnsupportedSourceError) as exc:
        load_source(fake)
    assert exc.value.format_hint == "exe"


def test_zip_and_unknown_rejected(tmp_path):
    z = tmp_path / "z.png"; z.write_bytes(b"PK\x03\x04" + b"\x00" * 16)
    with pytest.raises(UnsupportedSourceError):
        load_source(z)
    u = tmp_path / "u.png"; u.write_bytes(b"\x00\x00\x00\x00" * 8)
    with pytest.raises(UnsupportedSourceError):
        load_source(u)


def test_malformed_containers_rejected(tmp_path):
    # PNG magic but truncated payload
    bad = tmp_path / "bad.png"
    bad.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00\x01" * 32)
    with pytest.raises(MalformedSourceError):
        load_source(bad)
    # JPEG magic, garbage payload
    badj = tmp_path / "bad.jpg"
    badj.write_bytes(b"\xff\xd8\xff\xe0" + b"\xde\xad" * 64)
    with pytest.raises(MalformedSourceError):
        load_source(badj)
    # PDF magic, corrupt body
    badp = tmp_path / "bad.pdf"
    badp.write_bytes(b"%PDF-1.4 \x00\x01garbage-not-a-pdf")
    with pytest.raises(MalformedSourceError):
        load_source(badp)


def test_empty_and_missing(tmp_path):
    e = tmp_path / "e.png"; e.write_bytes(b"")
    with pytest.raises(MalformedSourceError):
        load_source(e)
    with pytest.raises(InvalidParameterError):
        load_source(tmp_path / "missing.png")
    with pytest.raises(InvalidParameterError):
        load_source(tmp_path / "e.png", dpi=10)


def test_sniff_format_table():
    assert sniff_format(b"%PDF-1.7 rest") == "pdf"
    assert sniff_format(b"\x89PNG\r\n\x1a\nxxxx") == "png"
    assert sniff_format(b"\xff\xd8\xff\xe0\x00") == "jpeg"
    assert sniff_format(b"II*\x00") == "tiff"
    assert sniff_format(b"MM\x00*") == "tiff"
    assert sniff_format(b"\x00\x01\x02\x03") is None


# ------------------------------------------------- regression: FX-B 7 -------
# T2-F4: unbounded PDF pixmap allocation (MediaBox-controlled malloc). Pages
# declaring > 2m x 2m must be rejected with a typed error; legal-but-huge
# pages must have the render dpi clamped so the long edge stays <= 4096px.
def _make_pdf_with_page_size(path, w_pt, h_pt):
    doc = pymupdf.open()
    p = doc.new_page(width=w_pt, height=h_pt)
    p.draw_rect(pymupdf.Rect(100, 100, 400, 300), color=(0, 0, 0), width=2)
    doc.save(str(path))
    doc.close()


def test_huge_mediabox_pdf_rejected_with_typed_error(tmp_path):
    from traceforge.processing.ingestion import OversizedPageError

    pdf = tmp_path / "huge.pdf"
    _make_pdf_with_page_size(pdf, 20000, 20000)  # ~7m x 7m
    with pytest.raises(OversizedPageError, match="2m x 2m"):
        load_source(pdf, dpi=120, page=1)


def test_clamp_render_dpi_cap_long_edge():
    from traceforge.processing.ingestion import MAX_RENDER_PX, clamp_render_dpi

    # a normal page is untouched
    dpi, clamped = clamp_render_dpi(200, 595.3, 841.7)
    assert (dpi, clamped) == (200, False)
    # a huge page gets clamped so long_edge_px = dpi/72*long_pt <= MAX_RENDER_PX
    dpi, clamped = clamp_render_dpi(1200, 20000, 20000)
    assert clamped is True
    assert dpi * 20000 / 72.0 <= MAX_RENDER_PX
    assert dpi >= 1


def test_large_but_legal_page_loads_with_clamped_render(tmp_path):
    pdf = tmp_path / "big.pdf"
    _make_pdf_with_page_size(pdf, 5000, 5000)  # legal (<2m) but huge at 1200dpi
    src = load_source(pdf, dpi=1200, page=1)
    long_edge = max(src.pixels.shape[0], src.pixels.shape[1])
    assert long_edge <= 4096
    assert any("clamped" in w for w in src.warnings)
