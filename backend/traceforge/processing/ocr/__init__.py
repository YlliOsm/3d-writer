"""S6 OCR adapters (lane B4) — engine selection + shared token types.

Package layout:
- :class:`OcrToken` — one recognised text element (text / confidence / box).
- :class:`StubOcrAdapter`  — deterministic, crate-local fallback (ADR-005:
  paddle crashes with SIGILL on AVX-less VMs, so tests run on the stub).
- :class:`PaddleOcrAdapter` — real engine adapter; **never imports paddle at
  module import** — the backend is probed lazily inside a method/subprocess.
- :class:`OcrBackendUnavailableError` — typed failure for a bad paddle probe.
- :func:`get_adapter` — factory: paddle when usable, else stub.

All adapters implement ``recognize(input: OCRInput) -> list[OcrToken]``
where ``OCRInput`` is ``dict {roi_ndarray?, image?, expected?}``:
``image`` is the full page raster (H, W) uint8/float, ``roi_ndarray`` an
optional cropped region mask/image (H, W) or (H, W, 3); ``expected`` is a
stub-only hook (list of ``{text, box, conf}`` dicts) — the stub re-emits
exactly those tokens deterministically; the real adapter ignores it.

``OcrToken`` field contract: ``text: str``, ``conf: float in [0, 1]``,
``box: [x, y, w, h]`` in pixel coordinates of ``image`` (token bounding
rectangle; y-down, same convention as OpenCV masks).
"""
from __future__ import annotations

from dataclasses import dataclass, field


class OcrBackendUnavailableError(RuntimeError):
    """PaddleOCR backend could not be initialised (probe failed, no AVX, …)."""


@dataclass
class OcrToken:
    """One recognised text element. ``box`` = [x, y, w, h] in image px."""

    text: str
    conf: float
    box: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0, 0.0])
    pageId: str | None = None
    regionId: str | None = None

    def __post_init__(self) -> None:
        if len(self.box) != 4:
            raise ValueError("OcrToken.box must be [x, y, w, h]")
        if not (0.0 <= float(self.conf) <= 1.0):
            raise ValueError("OcrToken.conf must be within [0, 1]")


def _tokens_from_expected(expected):
    tokens = []
    for item in expected:
        if not isinstance(item, str):
            tokens.append(item)
            continue
        tokens.append({"text": item, "conf": 1.0, "box": [0.0, 0.0, 0.0, 0.0]})
    return tokens


from .stub_adapter import StubOcrAdapter  # noqa: E402
from .paddle_adapter import PaddleOcrAdapter, get_adapter  # noqa: E402

__all__ = [
    "OcrToken",
    "OcrBackendUnavailableError",
    "StubOcrAdapter",
    "PaddleOcrAdapter",
    "get_adapter",
]
