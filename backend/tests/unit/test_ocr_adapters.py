"""Lane B4 tests — OCR adapters (stub determinism, lazy paddle, factory)."""
import sys

import pytest

from traceforge.processing.ocr import (
    OcrBackendUnavailableError,
    OcrToken,
    PaddleOcrAdapter,
    StubOcrAdapter,
    get_adapter,
)
from traceforge.processing.ocr import paddle_adapter as pa


# --------------------------------------------------------------- OcrToken ---
def test_token_shape_and_validation():
    t = OcrToken(text="R25", conf=0.91, box=[10, 20, 40, 12])
    assert t.text == "R25" and 0 <= t.conf <= 1 and len(t.box) == 4
    with pytest.raises(ValueError):
        OcrToken(text="x", conf=1.7)
    with pytest.raises(ValueError):
        OcrToken(text="x", conf=0.5, box=[0, 0, 0])


# ------------------------------------------------------------------- stub ---
def test_stub_emits_expected_tokens_deterministic():
    stub = StubOcrAdapter()
    inp = {
        "roi_ndarray": None,
        "image": None,
        "expected": [
            {"text": "150", "conf": 0.97, "box": [100, 40, 60, 20]},
            {"text": "R25", "conf": 0.9, "box": [200, 220, 50, 18]},
        ],
    }
    toks = stub.recognize(inp)
    assert [t.text for t in toks] == ["150", "R25"]
    toks2 = StubOcrAdapter().recognize(dict(inp))
    assert [(t.text, t.conf, tuple(t.box)) for t in toks] == \
        [(t.text, t.conf, tuple(t.box)) for t in toks2]


def test_stub_never_invents_text():
    stub = StubOcrAdapter()
    assert stub.recognize({"roi_ndarray": None, "image": None}) == []


# ----------------------------------------------------------------- paddle ---
def test_module_import_never_imports_paddle():
    assert "paddle" not in sys.modules
    assert "paddleocr" not in sys.modules


def test_unavailable_backend_raises_typed_error():
    adapter = PaddleOcrAdapter(probe=lambda _t=None: False)
    assert adapter.available() is False
    with pytest.raises(OcrBackendUnavailableError):
        adapter.recognize({"image": None, "expected": []})


def test_get_adapter_auto_falls_back_to_stub(monkeypatch):
    monkeypatch.setattr("traceforge.processing.ocr.paddle_adapter.probe_paddle_usable",
                        lambda _t=None: False)
    a = get_adapter("auto")
    assert isinstance(a, StubOcrAdapter)


def test_get_adapter_auto_uses_paddle_when_probe_succeeds(monkeypatch):
    monkeypatch.setattr("traceforge.processing.ocr.paddle_adapter.probe_paddle_usable",
                        lambda _t=None: True)
    a = get_adapter("auto")
    assert isinstance(a, PaddleOcrAdapter)


def test_get_adapter_paddle_raises(monkeypatch):
    monkeypatch.setattr("traceforge.processing.ocr.paddle_adapter.probe_paddle_usable",
                        lambda _t=None: False)
    with pytest.raises(OcrBackendUnavailableError):
        get_adapter("paddle")


def test_probe_runshape_is_subprocess_import():
    # the real probe must spawn `python -c 'import paddle'` (never in-process)
    src = open(PaddleOcrAdapter.__init__.__globals__["__file__"]).read()
    assert "'import paddle'" in src
    assert "subprocess.run" in src


def test_stub_cache_same_input_same_output():
    stub = StubOcrAdapter()
    inp = {"expected": [{"text": "60", "conf": 0.8, "box": [5, 5, 20, 10]}]}
    assert stub.recognize(inp) == stub.recognize(inp)
