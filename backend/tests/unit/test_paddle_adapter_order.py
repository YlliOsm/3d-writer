"""Regression tests for the paddle adapter import-order landmine.

Deploy-box context (2026-10-31, paddle 2.6.2 + paddleocr 2.7.3 on AVX2):
`import pyclipper` after `import paddle` fails with
zlib.error("inconsistent stream state"), raised from
paddleocr/ppocr/postprocess/__init__.py -> would crash the job runner's
recognize() path and (worse) make the factory *silently* believe paddle is
usable (the old subprocess probe only ran `import paddle`, which succeeds
right before the crash). Local no-AVX VMs never reach this path - stub
adapter per ADR-005 - so the guard is source-level, not runtime.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

import traceforge.processing.ocr.paddle_adapter as paddle_adapter

SOURCE = Path(paddle_adapter.__file__).read_text(encoding="utf-8")


def test_load_engine_imports_pyclipper_before_paddle() -> None:
    """In _load_engine the pyclipper (and shapely) import must precede paddle."""
    body = SOURCE.split("def _load_engine", 1)[1]
    first_paddle = body.index("import paddle")
    first_pyclipper = body.index("import pyclipper")
    first_shapely = body.index("import shapely")
    assert first_pyclipper < first_paddle
    assert first_shapely < first_paddle


def test_probe_checks_the_real_import_chain() -> None:
    """The subprocess probe must exercise the same chain as _load_engine.

    A probe running only `import paddle` returns True on the deploy box even
    though the later paddleocr chain import crashes - the silent-stub bug.
    """
    proc_call = re.search(r"\[.*?sys\.executable.*?\"\-c\",.*?\"(.*?)\"", SOURCE, re.S)
    assert proc_call is not None, "probe command shape changed; update this test"
    chain = proc_call.group(1)
    assert chain.index("pyclipper") < chain.index("paddle")
    assert chain.index("paddleocr") > chain.index("paddle")


def test_probe_chain_fails_fast_as_not_usable(monkeypatch, tmp_path) -> None:
    """A subprocess that cannot import the chain => probe returns False."""
    calls: dict = {}

    class FakeProc:
        returncode = 1  # subprocess exit non-zero (import error raised inside)
        stderr = b"zlib.error: inconsistent stream state"

    def fake_run(cmd, capture_output, timeout):
        calls["cmd"] = cmd
        return FakeProc()

    monkeypatch.setattr(paddle_adapter.subprocess, "run", fake_run)
    assert paddle_adapter._probe_paddle(timeout_s=0.5) is False
    assert any("pyclipper" in c for c in calls["cmd"]), calls


def test_timeout_raises_uses_fresh_import_when_probe_passes_but_engine_fails() -> None:
    """recognize() surfaces an engine failure as OcrBackendUnavailableError... 

    ...only for missing backend; an in-process import crash must NOT be
    silently swallowed (regression guard against the old silent-stub bug).
    """
    adapter = paddle_adapter.PaddleOcrAdapter(
        probe=lambda *_: True  # probe says usable...
    )

    def boom():
        raise ImportError("zlib.error: inconsistent stream state (simulated)")

    adapter._load_engine = boom  # ...but the real engine load explodes
    with pytest.raises(ImportError):
        adapter.recognize({"image": "x"})
