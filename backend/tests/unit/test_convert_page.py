"""convert-page orchestration + endpoint tests (LANE R1-orch).

Covers (brief item 6):
(i)    end-to-end convert on a SYNTHETIC page seeded through the same store
       path a real page upload uses (save_raster + add_page), asserting the
       entities/layers/warnings/stage-timings envelope shape,
(ii)   the scope-mask selection code path with the TWO masks (extension-line /
       text / hatching handling),
(iii)  the accepted-but-graded runOcr warning,
(iv)   unknown-page + malformed-body API tests (404 typed / 422 typed) plus the
       202 standard-job-submission path,
(v)    result stability: same input -> same ids.
"""
from __future__ import annotations

import time

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from pathlib import Path

from traceforge.app import create_app
from traceforge.config import Settings
from traceforge.jobs import JobRunner
from traceforge.processing.convert import (
    CONVERT_PAGE_KIND,
    SCOPE_CIRCLE_CLASSES,
    SCOPE_LINE_CLASSES,
    build_scope_masks,
)
from traceforge.processing.pipeline_jobs import CONVERT_KIND
from traceforge.processing.region_segmentation import Region, RegionHypothesis
from traceforge.schema import Entity, Layer
from traceforge.store import Store


# ------------------------------------------------------------------ helpers --
def _synthetic_png(width: int = 320, height: int = 240) -> bytes:
    """Small canvas: one drawn line + one drawn circle (3 px strokes)."""
    img = np.full((height, width), 255, np.uint8)
    cv2.line(img, (30, 60), (290, 60), 0, 3)
    cv2.circle(img, (140, 150), 45, 0, 3)
    ok, buf = cv2.imencode(".png", img)
    assert ok
    return buf.tobytes()


def _seed_page(store: Store, png_bytes: bytes, project_id: int | None = None) -> tuple[int, int]:
    """Seed a page through the same store path the upload endpoint uses."""
    if project_id is None:
        project_id = store.create_project("Convert")
    meta = store.save_raster(png_bytes, "png")
    page_id = store.add_page(
        project_id,
        source_ref=f"raster:{meta['file_name']}",
        dpi=None,
        meta={
            "file_name": meta["file_name"],
            "sha256": meta["sha256"],
            "size": meta["size"],
            "content_type": "image/png",
            "original_filename": "synthetic.png",
        },
    )
    return project_id, page_id


def _store_with_synthetic_page(tmp_path) -> tuple[Store, int, int]:
    store = Store(db_path=tmp_path / "convert.db", files_dir=tmp_path / "files")
    pid, page_id = _seed_page(store, _synthetic_png())
    return store, pid, page_id


@pytest.fixture()
def settings(tmp_path):
    return Settings(db_path=tmp_path / "api.db", data_dir=tmp_path / "api-data")


@pytest.fixture()
def client(settings):
    app = create_app(settings)
    with TestClient(app) as c:
        yield c


def _result(store: Store, job_id: int) -> dict:
    row = store.get_job(job_id)
    assert row is not None
    assert row["status"] == "done", row.get("error")
    return row["result"]


# ------------------------------------------------------- (i) end-to-end job --
def test_convert_page_end_to_end_synthetic(tmp_path):
    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "scope": "regions"})
    result = _result(store, job["id"])

    # envelope shape
    assert set(result) >= {"entities", "layers", "warnings", "sessions"}
    layers = result["layers"]
    assert len(layers) == 8
    assert {l["id"] for l in layers} >= {
        "visible", "hidden", "center", "dimension", "hatch", "text",
        "title-block", "construction",
    }
    for layer in layers:
        Layer.model_validate(layer)  # ISO layer dicts are schema-valid

    types = [e["type"] for e in result["entities"]]
    assert "line" in types, f"synthetic line not detected: {types}"
    assert "circle" in types, f"synthetic circle not detected: {types}"
    assert result["sessions"]["candidateCounts"] == {
        "line": types.count("line"), "circle": types.count("circle"), "arc": types.count("arc")
    }

    # every entity is pending, sources px provenance and schema-valid
    layer_ids = {l["id"] for l in layers}
    for entity in result["entities"]:
        Entity.model_validate(entity)
        assert entity["reviewStatus"] == "pending"
        assert entity["layerId"] in layer_ids
        assert entity["sourceEvidence"]["pageId"] == str(page_id)
        assert entity["geometry"]["type"] == entity["type"]
    circle = next(e for e in result["entities"] if e["type"] == "circle")
    assert circle["geometry"]["r"] == pytest.approx(45.0, abs=2.0)

    # scale=None posture: px units + requiresCalibration warnings
    assert any("missing-scale" in w for w in result["warnings"])
    assert any("SOURCE PIXELS" in w for w in result["warnings"])

    # stage timings for stages a..g
    timings = result["sessions"]["stageTimings"]
    for stage in (
        "load-raster", "preprocess", "segment-regions", "scope-mask",
        "detect-primitives", "geometry-graph", "compile",
    ):
        assert stage in timings
    assert result["sessions"]["scope"] == "regions"
    assert result["sessions"]["pageId"] == page_id
    assert isinstance(result["sessions"]["regionClasses"], dict)
    assert result["sessions"]["regionClasses"]  # the synthetic got classified

    # job-safety: the stored document is NEVER mutated by the job
    doc = store.get_document(pid)
    if doc is not None:
        assert doc["payload"]["document"]["entities"] == []


def test_convert_page_unknown_page_fails_typed(tmp_path):
    store = Store(db_path=tmp_path / "u.db", files_dir=tmp_path / "uf")
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, None, {"pageId": 999999})
    row = store.get_job(job["id"])
    assert row["status"] == "failed"
    assert "UnknownPageError" in row["error"]
    assert "unknown page" in row["error"]


# ------------------------------------------------------ (ii) scope masks -----
def _labeled_regions(ink: np.ndarray, classes: list[str]) -> tuple[list[Region], np.ndarray]:
    """Label the ink with cv2 (same call build_scope_masks uses) and fabricate
    one Region per component with the given class order (scan order)."""
    _, labels, _, _ = cv2.connectedComponentsWithStats(ink.astype(np.uint8), 8)
    regions = []
    for lab, cls in enumerate(classes, start=1):
        conf = 0.9 if cls != "unknown" else 0.4
        ys, xs = np.nonzero(labels == lab)
        regions.append(Region(
            bbox=(int(xs.min()), int(ys.min()), int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1)),
            area=int(len(xs)), pixel_evidence=int(len(xs)),
            hypotheses=[RegionHypothesis(cls, conf)], top_type=cls,
            centroid=(float(xs.mean()), float(ys.mean())), component_ids=(lab,),
        ))
    return regions, labels


def test_scope_masks_two_masks_regions(tmp_path):
    ink = np.zeros((60, 140), bool)
    ink[5:10, 5:20] = True      # comp 1: a geometry stroke
    ink[5:10, 40:60] = True     # comp 2: text ink (never in scope)
    ink[20:25, 5:20] = True     # comp 3: extension-line ink
    regions, _ = _labeled_regions(ink, ["main-geometry", "text", "extension-line"])

    masks = build_scope_masks(ink, regions, "regions")
    assert set(masks.includedComponentIds["lines"]) - {0} == {1, 3}  # extension-line stays for lines
    assert set(masks.includedComponentIds["circles"]) - {0} == {1}   # but is cut for circles
    for y in range(5, 10):
        for x in range(5, 20):
            assert bool(masks.lines[y, x])
            assert bool(masks.circles[y, x])
    for y in range(5, 10):  # text ink: excluded from both masks
        assert not masks.lines[y, 50] and not masks.circles[y, 50]
    for y in range(20, 25):  # extension-line ink: lines yes, circles no
        assert masks.lines[y, 10]
        assert not masks.circles[y, 10]
    assert masks.maskedOutInkPx == int(ink[:, 40:60].sum())
    assert masks.classCounts == {"extension-line": 1, "main-geometry": 1, "text": 1}


def test_scope_masks_full_scope_keeps_raw_ink(tmp_path):
    ink = np.zeros((30, 30), bool)
    ink[5:8, 5:8] = ink[20:22, 3:6] = True
    regions, _ = _labeled_regions(ink, ["hatching"])  # even disallowed classes
    masks = build_scope_masks(ink, [Region(
        bbox=(3, 20, 3, 2), area=6, pixel_evidence=6,
        hypotheses=[RegionHypothesis("hatching", 0.8)], top_type="hatching",
        centroid=(4.0, 21.0), component_ids=(1,))], "full")
    assert masks.scope == "full"
    assert masks.lines.all() and masks.circles.all()
    assert masks.maskedOutInkPx == 0


def test_scope_masks_class_sets():
    assert "extension-line" in SCOPE_LINE_CLASSES
    assert "extension-line" not in SCOPE_CIRCLE_CLASSES
    assert "text" not in SCOPE_LINE_CLASSES and "hatching" not in SCOPE_LINE_CLASSES
    for cls in ("main-geometry", "centerline", "hidden-line", "construction"):
        assert cls in SCOPE_CIRCLE_CLASSES and cls in SCOPE_LINE_CLASSES


def test_convert_page_hatching_is_masked_out_in_regions_scope(tmp_path):
    """Circle-defeat anti-rule: hatched fill + a clean circle; scoped convert
    must find the circle and never a hatching annulus."""
    store = Store(db_path=tmp_path / "h.db", files_dir=tmp_path / "hf")
    img = np.full((400, 600), 255, np.uint8)
    cv2.circle(img, (300, 220), 60, 0, 3)
    for offset in range(0, 100, 6):  # diagonal hatch family around the circle
        cv2.line(img, (offset, 380), (offset + 80, 300), 120, 1)
    ok, buf = cv2.imencode(".png", img)
    pid, page_id = _seed_page(store, buf.tobytes())
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id})
    result = _result(store, job["id"])
    types = [e["type"] for e in result["entities"]]
    assert "circle" in types
    circles = [e for e in result["entities"] if e["type"] == "circle"]
    assert all(e["geometry"]["r"] == pytest.approx(60.0, abs=6.0) for e in circles)
    # the hatched ink was masked out: no huge annulus fake circles at r>150
    assert all(e["geometry"]["r"] < 150.0 for e in circles)


# ------------------------------------------------------ (iii) runOcr graded --
def test_convert_page_runocr_graded_warning(tmp_path):
    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "scope": "regions", "runOcr": True})
    result = _result(store, job["id"])
    graded = [w for w in result["warnings"] if w.startswith("ocr-unavailable-on-host")]
    assert graded, result["warnings"]
    assert result["sessions"]["ocrRequested"] is True
    # New session shape (S6 OCR stage): on the stub host the stage runs and
    # records the adapter honestly; the graded warning text explains why the
    # tokens are not trustworthy dimension data (never invent).
    ocr = result["sessions"]["ocr"]
    assert isinstance(ocr, dict) and ocr.get("adapter") == "stub"
    assert "tokenCount" in ocr and isinstance(ocr["tokens"], list)
    assert not ocr.get("error"), ocr
    # again without OCR: ocr session absent (None) and no graded warning
    job2 = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id})
    result2 = _result(store, job2["id"])
    assert result2["sessions"].get("ocr") is None
    assert not any("ocr-unavailable-on-host" in w for w in result2["warnings"])


def test_convert_page_ocr_stage_engine_crash_graded_not_fatal(monkeypatch, tmp_path):
    """An engine crash inside the OCR stage must NOT fail the job: it grades."""
    store, pid, page_id = _store_with_synthetic_page(tmp_path)

    from traceforge.processing import convert as convert_mod

    class _ExplodingAdapter:
        name = "paddle"

        def recognize(self, ocr_input):
            raise ImportError("zlib.error: inconsistent stream state (simulated)")

    monkeypatch.setattr(convert_mod, "get_adapter", lambda engine="auto": _ExplodingAdapter())
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "scope": "regions", "runOcr": True})
    result = _result(store, job["id"])
    ocr = result["sessions"]["ocr"]
    assert ocr.get("adapter") == "paddle" and "ImportError" in (ocr.get("error") or "")
    graded = [w for w in result["warnings"] if w.startswith("ocr-unavailable-on-host")]
    assert graded
    # entities still produced (pipeline never blocked by OCR)
    assert result["entities"]


def test_convert_page_ocr_stage_factory_failure_graded_not_fatal(monkeypatch, tmp_path):
    """A factory-level unavailability (probe fail) grades and still converts."""
    from traceforge.processing.ocr import OcrBackendUnavailableError

    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    from traceforge.processing import convert as convert_mod

    def _boom(engine="auto"):
        raise OcrBackendUnavailableError("probe failed: no AVX host")

    monkeypatch.setattr(convert_mod, "get_adapter", _boom)
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "scope": "regions", "runOcr": True})
    result = _result(store, job["id"])
    assert "error" in result["sessions"]["ocr"]
    graded = [w for w in result["warnings"] if w.startswith("ocr-unavailable-on-host")]
    assert graded
    assert result["entities"]


# ------------------------------------------------------------ (v) stability --
def test_convert_page_result_stability_same_ids(tmp_path):
    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    runner = JobRunner(store)
    job_a = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id})
    job_b = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id})
    ra = _result(store, job_a["id"])
    rb = _result(store, job_b["id"])
    ids_a = [e["id"] for e in ra["entities"]]
    ids_b = [e["id"] for e in rb["entities"]]
    assert ids_a == ids_b
    assert [e["geometry"] for e in ra["entities"]] == [e["geometry"] for e in rb["entities"]]


# ------------------------------------------------------------- (iv) the API --
def _upload_synthetic_page(client) -> int:
    r = client.post(
        "/api/v1/projects", json={"title": "ConvertApi"},
    )
    assert r.status_code == 200, r.text
    pid = r.json()["id"]
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("synthetic.png", _synthetic_png(), "image/png")},
    )
    assert r.status_code == 200, r.text
    return r.json()["pages"][0]["id"]


def test_pages_convert_endpoint_202_and_async_result(client):
    page_id = _upload_synthetic_page(client)
    r = client.post(f"/api/v1/pages/{page_id}/convert", json={})
    assert r.status_code == 202, r.text
    body = r.json()
    assert set(body) == {"jobId"} or "jobId" in body
    job_id = body["jobId"]

    deadline = time.time() + 30
    last = None
    while time.time() < deadline:
        last = client.get(f"/api/v1/jobs/{job_id}").json()
        if last.get("status") in {"done", "failed"}:
            break
        time.sleep(0.05)
    assert last is not None and last["status"] == "done", last
    assert last["progress"] == 1.0
    result = last["result"]
    assert set(result) >= {"entities", "layers", "warnings", "sessions"}
    types = [e["type"] for e in result["entities"]]
    assert "line" in types and "circle" in types


def test_pages_convert_unknown_page_404_typed(client):
    r = client.post("/api/v1/pages/123456/convert", json={})
    assert r.status_code == 404
    assert r.json()["detail"]["code"] == "page-not-found"


def test_pages_convert_malformed_body_422(client):
    page_id = _upload_synthetic_page(client)
    r = client.post(f"/api/v1/pages/{page_id}/convert", json={"scope": "vine"})
    assert r.status_code == 422
    raw = client.post(
        f"/api/v1/pages/{page_id}/convert",
        content=b"{not json", headers={"Content-Type": "application/json"},
    )
    assert raw.status_code == 422


# ------------------------------- LANE R2-DIMS additions (additive only) ------
# One deterministic fixture token set (brief: 4-6 tokens incl. one unparseable).
# Boxes are OcrToken xywh: "150" sits over the synthetic page's drawn line
# (y=60, x 30..290) so the end-to-end path also exercises real association.
_DIM_TOKEN_FIXTURE = [
    {"text": "150", "conf": 0.97, "box": [100, 50, 80, 20]},
    {"text": "60", "conf": 0.94, "box": [20, 120, 30, 16]},
    {"text": "\u00d8" + "48", "conf": 0.92, "box": [250, 190, 40, 16]},
    {"text": "1:2", "conf": 0.99, "box": [90, 180, 30, 16]},
    {"text": "rzz", "conf": 0.85, "box": [400, 40, 30, 16]},  # unparseable noise
]

_DIM_RECORD_KEYS = {"id", "text", "conf", "box", "value", "parsing",
                    "associations", "evidence"}


def _paddle_like_adapter():
    from traceforge.processing.ocr import OcrToken

    class _PaddleLikeAdapter:
        name = "paddle"

        def recognize(self, ocr_input):
            return [OcrToken(text=t["text"], conf=t["conf"], box=list(t["box"]))
                    for t in _DIM_TOKEN_FIXTURE]

    return _PaddleLikeAdapter()


def test_convert_page_runocr_stub_host_dimensions_graded(tmp_path):
    """Flag test: a stub-host runOcr convert gets the honest stub-note session
    and the dimensions-unavailable-on-host graded warning (no records)."""
    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "runOcr": True})
    result = _result(store, job["id"])
    graded = [w for w in result["warnings"] if w.startswith("dimensions-unavailable-on-host")]
    assert graded, result["warnings"]
    dims = result["sessions"]["dimensions"]
    assert isinstance(dims, dict) and dims.get("adapter") == "stub"
    assert "note" in dims
    assert "records" not in dims and "recordCount" not in dims  # never invented
    # the existing ocr graded warning list stays intact alongside the new one
    assert any(w.startswith("ocr-unavailable-on-host") for w in result["warnings"])

    # runOcr=false: neither stage key nor any dimensions warning anywhere
    job2 = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id})
    result2 = _result(store, job2["id"])
    assert result2["sessions"].get("dimensions") is None
    assert not any("dimensions-unavailable-on-host" in w for w in result2["warnings"])


def test_convert_page_dimensions_stage_crash_graded_not_fatal(monkeypatch, tmp_path):
    """A crash inside run_dimension_stage grades as a warning + {"error": ...}
    and never fails the convert job (brief item 4, non-fatal everywhere)."""
    from traceforge.processing import convert as convert_mod

    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    adapter = _paddle_like_adapter()
    monkeypatch.setattr(convert_mod, "get_adapter", lambda engine="auto": adapter)

    def _boom(tokens, candidates):
        raise RuntimeError("dimension-stage crash (simulated)")

    monkeypatch.setattr(convert_mod, "run_dimension_stage", _boom)
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "runOcr": True})
    result = _result(store, job["id"])  # status done
    dims = result["sessions"]["dimensions"]
    assert isinstance(dims, dict) and "error" in dims
    assert "RuntimeError" in dims["error"]
    assert "records" not in dims
    graded = [w for w in result["warnings"] if w.startswith("dimensions-stage-failed")]
    assert graded, result["warnings"]
    # the job was NOT blocked: entities are still produced
    assert result["entities"]


def test_convert_page_real_tokens_typed_dimensions_session(monkeypatch, tmp_path):
    """Real-token path on the stub-adapter host: patched get_adapter returns a
    paddle-like token set -> sessions["dimensions"] carries typed records per
    the frozen schema; the ocr session shape stays exactly as it was."""
    from traceforge.processing import convert as convert_mod

    store, pid, page_id = _store_with_synthetic_page(tmp_path)
    adapter = _paddle_like_adapter()
    monkeypatch.setattr(convert_mod, "get_adapter", lambda engine="auto": adapter)
    runner = JobRunner(store)
    job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "runOcr": True})
    result = _result(store, job["id"])

    # ocr session untouched (adapter/tokenCount honest, no graded warning)
    ocr = result["sessions"]["ocr"]
    assert ocr["adapter"] == "paddle" and ocr["tokenCount"] == len(_DIM_TOKEN_FIXTURE)
    assert not ocr.get("error")
    assert [t["text"] for t in ocr["tokens"]] == [t["text"] for t in _DIM_TOKEN_FIXTURE]

    dims = result["sessions"]["dimensions"]
    assert set(dims) == {"recordCount", "unparsed", "records", "elapsedS"}
    # 4 parseable tokens (150 / 60 / diameter / 1:2) + 1 unparseable ("rzz")
    assert dims["recordCount"] == 4
    assert dims["unparsed"] == 1
    records = dims["records"]
    for record in records:
        assert set(record) == _DIM_RECORD_KEYS
        assert record["associations"], "inline unassociated entry always present"
        assert set(record["associations"][0]) == {"entityId", "measuredPx", "kind"}

    parsed_by_text = {r["text"]: r for r in records}
    assert len(parsed_by_text) == 4
    linear = parsed_by_text["150"]
    assert linear["value"] == {"magnitude": 150.0, "unit": None}  # no mm note
    assert linear["parsing"] == "plain"
    assoc = linear["associations"][0]
    assert assoc["entityId"] is not None  # token sits over the drawn y=60 line
    assert assoc["kind"] == "span"
    assert assoc["measuredPx"] == pytest.approx(260.0, abs=60.0)  # segment length
    assert parsed_by_text["\u00d8" + "48"]["associations"][0]["kind"] == "diameter"
    assert parsed_by_text["1:2"]["parsing"] == "fraction"
    assert parsed_by_text["1:2"]["value"] is None
    assert not any(
        w.startswith(("dimensions-unavailable-on-host", "dimensions-stage-failed"))
        for w in result["warnings"]
    )
    # determinism through the whole pipeline: rerun -> identical records
    store2 = Store(db_path=tmp_path / "convert2.db", files_dir=tmp_path / "files2")
    pid2, page2 = _seed_page(store2, _synthetic_png())
    runner2 = JobRunner(store2)
    job2 = runner2.run_sync(CONVERT_KIND, pid2, {"pageId": page2, "runOcr": True})
    result2 = _result(store2, job2["id"])
    assert result2["sessions"]["dimensions"]["records"] == records


def test_convert_page_dimension_stage_replays_live_records_fixture():
    """R2-FIX regression through the orchestration stage: the 7 records of
    deployed job 4 page 1 (saved verbatim in
    backend/tests/fixtures/live_records_page1.json) replay losslessly as
    raw tokens; every record parses, the schema and the honest values come
    out byte-equal to the deploy payload, and records the deploy reported
    unassociated stay entityId None when no candidate geometry is fed."""
    import json

    from traceforge.processing.convert import (
        run_dimension_stage as _run_dimension_stage,
    )

    fixture = (Path(__file__).resolve().parents[1] / "fixtures"
               / "live_records_page1.json")
    source = json.loads(fixture.read_text(encoding="utf-8"))
    assert len(source) == 7
    tokens = []
    for record in source:
        x1, y1, x2, y2 = record["box"]
        tokens.append({"text": record["text"], "conf": record["conf"],
                       "box": [x1, y1, round(x2 - x1, 3), round(y2 - y1, 3)]})

    summary = _run_dimension_stage(tokens, [])  # no candidate geometry fed
    assert summary["recordCount"] == len(source)
    assert summary["unparsed"] == 0
    for i, (original, replay_record) in enumerate(zip(source, summary["records"])):
        assert set(replay_record) == _DIM_RECORD_KEYS
        assert replay_record["text"] == original["text"]
        assert replay_record["box"] == original["box"]
        assert replay_record["value"] == original["value"]
        assert replay_record["parsing"] == original["parsing"]
        if original["associations"][0]["entityId"] is None:
            assert replay_record["associations"][0] == {
                "entityId": None, "measuredPx": None, "kind": None
            }
            assert replay_record["evidence"] == {
                "tokenOverlap": None, "axisCoincidence": None
            }
