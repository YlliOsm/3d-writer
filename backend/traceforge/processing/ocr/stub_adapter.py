"""Deterministic stub OCR adapter (ADR-005 fallback).

Local VMs lack AVX, so ``import paddle`` crashes with SIGILL — every test
and dev run uses this adapter. It performs **no real recognition**: it never
invents unreadable text (SPEC §5 S6). Two behaviours:

1. If the input dict contains an ``expected`` key — a list of token dicts
   ``{text, box, conf}`` (or bare namespace markers) — those are re-emitted
   verbatim as :class:`OcrToken`s (with validation/normalisation). This is
   the hook test suites use to build token sets programmatically.
2. Otherwise it returns ``[]``: an honest empty observation, never a guess.

Determinism: same input dict (compared by shape+values of arrays; numpy
arrays hashed via ``tobytes``) always maps to the same output list.
"""
from __future__ import annotations

import numpy as np

from traceforge.processing.ocr import OcrToken

__all__ = ["StubOcrAdapter", "_input_fingerprint"]


def _input_fingerprint(ocr_input: dict) -> str:
    """Stable hash of an OCR input dict (arrays via tobytes)."""
    parts = []
    for key in sorted(ocr_input):
        val = ocr_input[key]
        if isinstance(val, np.ndarray):
            parts.append(f"{key}:array:{val.dtype.str}:{val.shape}:{val.tobytes()}")
        else:
            parts.append(f"{key}:{repr(val)}")
    return "|".join(parts)


class StubOcrAdapter:
    """Deterministic no-op OCR. See module docstring."""

    name = "stub"

    def __init__(self, **_params):
        self._last_fingerprint: str | None = None
        self._last_tokens: list[OcrToken] = []
        self._cache: dict[str, list[OcrToken]] = {}

    # ------------------------------------------------------------------ api #
    def available(self) -> bool:
        """Stub is always available (it needs nothing)."""
        return True

    def recognize(self, ocr_input: dict) -> list[OcrToken]:
        """Return deterministic tokens for ``ocr_input`` (dict-based contract)."""
        if not isinstance(ocr_input, dict):
            raise TypeError("StubOcrAdapter.recognize expects a dict OCRInput")
        fp = _input_fingerprint(ocr_input)
        if fp in self._cache:
            tokens = self._cache[fp]
        else:
            raw = ocr_input.get("expected")
            tokens: list[OcrToken] = []
            if raw is not None:
                for item in raw:
                    tokens.append(_as_token(item))
            # deterministic cache: identical inputs -> identical token lists
            self._cache[fp] = tokens
        self._last_fingerprint = fp
        self._last_tokens = list(tokens)
        return list(tokens)


def _as_token(item) -> OcrToken:
    """Normalise an ``expected`` dict (or OcrToken) into an OcrToken."""
    if isinstance(item, OcrToken):
        return item
    if isinstance(item, str):
        return OcrToken(text=item, conf=1.0, box=[0.0, 0.0, 0.0, 0.0])
    if isinstance(item, dict):
        return OcrToken(
            text=str(item["text"]),
            conf=float(item.get("conf", 1.0)),
            box=list(map(float, item.get("box", [0.0, 0.0, 0.0, 0.0]))),
            pageId=item.get("pageId"),
            regionId=item.get("regionId"),
        )
    raise TypeError(f"unsupported expected-token entry: {type(item).__name__}")
