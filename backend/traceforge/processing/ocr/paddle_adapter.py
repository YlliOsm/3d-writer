"""PaddleOCR adapter (real engine) + engine-selection factory.

ADR-005: on the local VM, ``import paddle`` exits with SIGILL (no AVX), and a
hard module-level import would take down every import of this package.
Guarantees enforced here:

- **No paddle import at module import time.** The only module-level work is
  stdlib + numpy.
- **Lazy probe**: the backend is checked inside :func:`_probe_paddle`, which
  runs a *tiny separate subprocess* (``python -c 'import paddle'``) with a 10s
  timeout — a SIGILL crash in the child never kills this process. Non-zero
  exit / timeout / spawn failure ⇒ :class:`OcrBackendUnavailableError`.
- :func:`get_adapter(engine)` — factory: ``'auto'`` probes paddle and selects
  :class:`PaddleOcrAdapter` when usable, else :class:`StubOcrAdapter`;
  ``engine='paddle'`` raises the typed error when unavailable; ``engine='stub'``
  never probes. ``_probe_paddle`` is injectable (monkeypatch-able) so factory
  selection is unit-testable without touching paddle at all.

The real adapter itself imports paddle *inside* :meth:`PaddleOcrAdapter.recognize`
(the only method that would ever touch it) and converts expected params
through the standard OCRInput contract.
"""
from __future__ import annotations

import subprocess
import sys

from traceforge.processing.ocr import OcrBackendUnavailableError, OcrToken, StubOcrAdapter

__all__ = ["PaddleOcrAdapter", "get_adapter", "probe_paddle_usable"]

_PADDLE_PROBE_TIMEOUT_S = 30.0  # run-time import chain (pyclipper..paddleocr) needs real seconds


def _probe_paddle(timeout_s: float = _PADDLE_PROBE_TIMEOUT_S) -> bool:
    """Return True iff ``import paddle`` succeeds in a fresh subprocess.

    Uses the *current* interpreter. Never imports paddle in this process.
    Any exception (spawn failure, timeout, non-zero exit incl. SIGILL) is
    reported as "not usable" at this layer via OcrBackendUnavailableError by
    callers that require paddle; availability check itself returns bool.
    """
    try:
        proc = subprocess.run(
            [
                sys.executable,
                "-c",
                # Same chain as the runtime _load_engine() path (including the
                # pyclipper-first order workaround below) - a probe that only
                # does `import paddle` lies about real usability.
                "import pyclipper, shapely, paddle, paddleocr",
            ],
            capture_output=True,
            timeout=timeout_s,
        )
    except subprocess.TimeoutExpired:
        return False
    except OSError:
        return False
    return proc.returncode == 0


def probe_paddle_usable(timeout_s: float = _PADDLE_PROBE_TIMEOUT_S) -> bool:
    """Public probe wrapper (kept separate so tests can monkeypatch it)."""
    return _probe_paddle(timeout_s)


class PaddleOcrAdapter:
    """Adapter for the real PaddleOCR engine.

    Construction is cheap and side-effect free; the backend is validated on
    first use (``recognize`` / ``available``) via the lazy subprocess probe.
    Paddle is imported only inside :meth:`recognize`.
    """

    name = "paddle"

    def __init__(self, probe=None, timeout_s: float = _PADDLE_PROBE_TIMEOUT_S):
        self._probe = probe or probe_paddle_usable
        self._timeout_s = timeout_s
        self._usable: bool | None = None

    # ------------------------------------------------------------------ api #
    def available(self) -> bool:
        """True only if the lazy probe succeeds (cached after first probe)."""
        if self._usable is None:
            try:
                self._usable = bool(self._probe(self._timeout_s))
            except TypeError:
                self._usable = bool(self._probe())
        return self._usable

    def _require_backend(self) -> None:
        if not self.available():
            raise OcrBackendUnavailableError(
                "PaddleOCR backend is unavailable on this host "
                "(subprocess `import paddle` probe failed; note: no-AVX CPUs "
                "abort paddle with SIGILL — see docs/ARCHITECTURE.md ADR-005)."
            )

    def _load_engine(self):
        # Import-order landmine (deploy box: paddle 2.6.2 + paddleocr 2.7.3,
        # AVX2 host): loading paddle first corrupts the subsequent import of
        # the pyclipper C-extension - zlib.error("inconsistent stream state")
        # raised from paddleocr/ppocr/postprocess. Verified 2026-10-31 on the
        # deploy image: pyclipper imports clean BEFORE paddle, always fails
        # AFTER. pyclipper + shapely are paddleocr's own transitive pins in
        # requirements.txt, so loading them first is dependency-clean.
        # Local no-AVX dev VMs never reach this path (stub adapter, ADR-005).
        import pyclipper  # noqa: F401  (order-sensitive, see comment above)
        import shapely  # noqa: F401
        import paddle
        from paddleocr import PaddleOCR

        if getattr(self, "_engine", None) is None:
            self._engine = PaddleOCR(use_angle_cls=True, lang="en", show_log=False)
        return self._engine

    def recognize(self, ocr_input: dict) -> list[OcrToken]:
        if not isinstance(ocr_input, dict):
            raise TypeError("PaddleOcrAdapter.recognize expects a dict OCRInput")
        self._require_backend()
        result = self._load_engine().ocr(ocr_input.get("image"))
        return self._parse_result(result)

    # --------------------------------------------------------- paddle glue #
    def _parse_result(self, result) -> list[OcrToken]:
        tokens: list[OcrToken] = []
        for page in result or []:
            for line in page or []:
                box, (text, prob) = line[0], line[1]
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                tokens.append(OcrToken(
                    text=str(text),
                    conf=float(min(max(prob, 0.0), 1.0)),
                    box=[float(min(xs)), float(min(ys)),
                         float(max(xs) - min(xs)), float(max(ys) - min(ys))],
                ))
        return tokens


def get_adapter(engine: str = "auto", probe=None) -> StubOcrAdapter | PaddleOcrAdapter:
    """Factory: choose the OCR adapter without importing paddle eagerly.

    engine='auto'   — probe paddle; usable ⇒ PaddleOcrAdapter, else Stub.
    engine='paddle' — paddle only; raises OcrBackendUnavailableError if probe fails.
    engine='stub'   — determinstic stub, no probing.
    """
    engine = engine.lower()
    if engine == "stub":
        return StubOcrAdapter()
    if engine == "paddle":
        adapter = PaddleOcrAdapter(probe=probe)
        adapter._require_backend()
        return adapter
    if engine == "auto":
        probe_fn = probe or probe_paddle_usable
        try:
            usable = bool(probe_fn(_PADDLE_PROBE_TIMEOUT_S))
        except TypeError:
            usable = bool(probe_fn())
        if usable:
            return PaddleOcrAdapter(probe=probe)
        return StubOcrAdapter()
    raise ValueError(f"unknown engine {engine!r}; use auto|paddle|stub")
