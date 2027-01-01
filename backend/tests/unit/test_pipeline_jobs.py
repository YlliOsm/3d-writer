"""Unit tests for the wave-3b pipeline job kinds (LANE-F2 backend glue)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from traceforge.jobs import BUILTIN_JOB_KINDS, JobRunner
from traceforge.processing.pipeline_jobs import (
    COMPARE_KIND,
    EXPORT_KIND,
    SOLVE_KIND,
    VALIDATION_KIND,
    flatten_entities,
    symmetric_deviation,
)
from traceforge.schema import (
    CircleGeometry,
    Dims,
    Document,
    DocumentEnvelope,
    Entity,
    Layer,
    LineGeometry,
    Project,
    datetime,
    timezone,
)
from traceforge.store import Store


def _result(store: Store, job_id: int) -> dict:
    row = store.get_job(job_id)
    if row is None:
        pytest.fail("job row missing")
    if row["status"] == "failed":
        pytest.fail(f"job failed: {row.get('error')}")
    assert row["status"] == "done", row
    return json.loads(row["result_ref"])


def _runner(tmp_path) -> Store:
    store = Store(db_path=tmp_path / "t.db", files_dir=tmp_path / "files")
    store.create_project("P")
    JobRunner(store)
    return store


def _coincident():
    return [{"id": "c1", "type": "coincident", "entityIds": ["a", "b"], "status": "driving", "enabled": True}]


def test_builtin_registry_contains_pure_kinds():
    assert {SOLVE_KIND, VALIDATION_KIND, COMPARE_KIND} <= set(BUILTIN_JOB_KINDS)


def test_runner_binds_all_kinds():
    store = Store(db_path=Path(__file__).parent / f"_runner_kinds_{id(BUILTIN_JOB_KINDS)}.db", files_dir=None)
    runner = JobRunner(store)
    for kind in (SOLVE_KIND, VALIDATION_KIND, COMPARE_KIND, EXPORT_KIND):
        assert kind in runner.known_kinds()


def test_solve_constraints_job(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    runner.start()
    try:
        entities = {
            "a": {"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 10},
            "b": {"type": "line", "x1": 10.5, "y1": 10.5, "x2": 40, "y2": 10},
        }
        store.enqueue_job(SOLVE_KIND, 1, {"entities": entities, "constraints": _coincident()})
        import time
        deadline = time.time() + 10
        row = None
        while time.time() < deadline:
            with_store_row = store.list_jobs(1)
            rows = with_store_row.get("queued", []) + with_store_row.get("running", []) + with_store_row.get("done", []) + with_store_row.get("failed", [])
            if rows and rows[0]["status"] in ("done", "failed"):
                row = rows[0]
                break
            time.sleep(0.1)
    finally:
        runner.stop()
    assert row is not None
    assert row["status"] == "done"
    result = json.loads(row["result_ref"])
    # committed solver vocabulary: fully-constrained | underconstrained | inconsistent | failed
    assert result["status"] in ("solved", "ok", "underconstrained", "fully-constrained", "inconsistent", "failed")
    adjusted = result.get("adjustedEntities") or {}
    if adjusted:
        a, b = adjusted["a"], adjusted["b"]
        assert abs(a["x2"] - b["x1"]) < 1e-3
        assert abs(a["y2"] - b["y1"]) < 1e-3
        assert result["perConstraintResiduals"]["c1"] < 1e-3


def test_solve_constraints_sync_mode(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    job = runner.run_sync(SOLVE_KIND, 1, {"entities": {"L": {"type": "line", "x1": 0, "y1": 0, "x2": 5, "y2": 0}}, "constraints": []})
    row = store.get_job(job["id"])
    assert row["status"] == "done"
    assert json.loads(row["result_ref"])["status"] in ("solved", "ok", "underconstrained")


def test_run_validation_job_tiers(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    entities = [
        {"id": "l1", "geometry": {"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}},
        {"id": "l2", "geometry": {"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}},  # duplicate
        {"id": "z1", "geometry": {"type": "line", "x1": 5, "y1": 5, "x2": 5, "y2": 5}},  # zero length
    ]
    job = runner.run_sync(VALIDATION_KIND, 1, {"entities": entities})
    result = _result(store, job["id"])
    assert result["ok"] is True  # only warnings at this severity level
    checks = {i["check"] for i in result["issues"]}
    assert "duplicate-entities" in checks
    assert "zero-length" in checks
    assert result["tiers"]["warnings"] and not result["tiers"]["fatal"]


def test_compare_overlay_residuals(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    entities = [
        {"id": "e1", "geometry": {"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 0}},
        {"id": "e2", "geometry": {"type": "line", "x1": 0, "y1": 10, "x2": 10, "y2": 10}},
    ]
    source = [
        {"id": "s1", "geometry": {"type": "line", "x1": 0, "y1": 2, "x2": 10, "y2": 2}},  # 2mm off
        {"id": "s2", "geometry": {"type": "line", "x1": 0, "y1": 10, "x2": 10, "y2": 10}},  # exact
    ]
    job = runner.run_sync(COMPARE_KIND, 1, {
        "entities": entities,
        "sourceEntities": source,
        "deviationToleranceMm": 0.5,
    })
    result = _result(store, job["id"])
    residuals = {r["entityId"]: r for r in result["residuals"]}
    assert residuals["e1"]["residualMm"] == pytest.approx(2.0)
    assert residuals["e2"]["residualMm"] == pytest.approx(0.0, abs=1e-9)
    assert residuals["e1"]["exceedsTolerance"] is True
    assert residuals["e2"]["exceedsTolerance"] is False


def test_symmetric_deviation_value():
    a = [(0, 0), (10, 0)]
    b = [(0, 1), (10, 1)]
    assert symmetric_deviation(a, b) == pytest.approx(1.0)


def test_flatten_entities_unwraps_geometry():
    flat = flatten_entities({
        "e": {
            "id": "e",
            "type": "circle",
            "geometry": {"type": "circle", "cx": 1, "cy": 2, "r": 3},
            "locked": False,
        }
    })
    spec = flat["e"]
    assert spec["type"] == "circle"
    assert spec["cx"] == 1 and spec["cy"] == 2 and spec["r"] == 3
    assert "geometry" not in spec


def test_export_job_svg_from_stored_document(tmp_path, monkeypatch):
    tmp_files = tmp_path / "files"
    monkeypatch.setattr(
        "traceforge.config.get_settings",
        lambda: type("S", (), {})() if False else None,
    )
    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    document = Document(
        units="mm",
        project=Project(id="p1", title="E", createdAt=ts, updatedAt=ts, pageDims=[Dims(w=210, h=148)]),
        layers=[Layer(id="l1", name="Main", kind="main")],
        entities=[
            Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=0, y1=0, x2=50, y2=0), layerId="l1"),
            Entity(id="e2", type="circle", geometry=CircleGeometry(type="circle", cx=30, cy=30, r=10), layerId="l1"),
        ],
    ).model_dump(mode="json")  # JSON-safe values (datetimes → ISO strings) for put_document

    store = Store(db_path=tmp_path / "e.db", files_dir=tmp_files)
    pid = store.create_project("Exports")
    store.put_document(pid, {"schemaVersion": "1", "document": document})
    from traceforge.processing.pipeline_jobs import register as register_pipeline

    runner = JobRunner.__new__(JobRunner)
    runner.store = store
    runner.kinds = dict(BUILTIN_JOB_KINDS)
    register_pipeline(runner)
    job = runner.run_sync(EXPORT_KIND, pid, {"format": "svg"})
    result = _result(store, job["id"])
    path = Path(result["path"])
    assert path.exists() and path.suffix == ".svg"
    assert b"<svg" in path.read_bytes()
    assert result["bytes"] > 0
    assert any(e["kind"] == "svg" for e in store.list_exports(pid))


def test_export_job_unknown_format(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    job = runner.run_sync(EXPORT_KIND, 1, {"format": "docx"})
    row = store.get_job(job["id"])
    assert row["status"] == "failed"
    assert "unknown export format" in row["error"]


def test_export_job_requires_document_or_project(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    runner.start()
    try:
        store.enqueue_job(EXPORT_KIND, None, {"format": "svg"})
        import time
        deadline = time.time() + 5
        rows: list[dict] = []
        while time.time() < deadline:
            listing = store.list_jobs(None)
            rows = listing.get("done", []) + listing.get("failed", []) + listing.get("queued", [])
            if any(r["status"] in ("done", "failed") for r in rows):
                break
            time.sleep(0.05)
    finally:
        runner.stop()
    assert rows and rows[0]["status"] == "failed"
    assert "document" in rows[0]["error"] or "project_id" in rows[0]["error"]


# ---------------------------------------------------- regression: FX-B 1 ----
# T2-F3/T5-F2: the export kind called export_gcode(envelope, options) — the
# options dict landed in the `profile` slot -> AttributeError. The handler must
# resolve a machine profile (bundled GRBL default when nothing is stored).
def _stored_doc_store(tmp_path, **project_kwargs):
    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    document = Document(
        units="mm",
        project=Project(id="p1", title="G", createdAt=ts, updatedAt=ts, pageDims=[Dims(w=210, h=148)]),
        layers=[Layer(id="l1", name="Main", kind="main")],
        entities=[
            Entity(id="e1", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=60, y2=10), layerId="l1"),
            Entity(id="e2", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=10, y2=60), layerId="l1"),
        ],
    ).model_dump(mode="json")
    store = Store(db_path=tmp_path / "g.db", files_dir=tmp_path / "files")
    pid = store.create_project("Gcode", **project_kwargs)
    store.put_document(pid, {"schemaVersion": "1", "document": document})
    return store, pid


def test_export_job_gcode_bundled_default_profile(tmp_path):
    store, pid = _stored_doc_store(tmp_path)
    runner = JobRunner(store)
    job = runner.run_sync(EXPORT_KIND, pid, {"format": "gcode"})
    row = store.get_job(job["id"])
    assert row["status"] == "done", row.get("error")
    result = row["result"]
    path = Path(result["path"])
    assert path.exists() and path.suffix == ".gcode"
    text = path.read_text()
    assert "G21" in text and "G90" in text
    assert result["report"]["machineOrigin"] == "bottom-left"  # bundled GRBL default
    assert result["report"]["gcodeLineCount"] > 0


def test_export_job_gcode_with_machine_profile_id(tmp_path):
    store, pid = _stored_doc_store(tmp_path)
    profile = {
        "id": "a3-top", "name": "A3 top-left", "description": "", "source": "custom",
        "machine": {"bedWidth": 420, "bedHeight": 297, "margin": 5, "safeZ": 10, "drawZ": 1,
                    "travelRate": 3000, "drawRate": 1500, "origin": "top-left",
                    "autoHome": False, "penUpCommand": "M5", "penDownCommand": "M3 S1000",
                    "safeMode": True},
    }
    store.save_profile(profile)
    runner = JobRunner(store)
    job = runner.run_sync(EXPORT_KIND, pid, {"format": "gcode", "options": {"machineProfileId": "a3-top"}})
    row = store.get_job(job["id"])
    assert row["status"] == "done", row.get("error")
    assert row["result"]["report"]["machineOrigin"] == "top-left"


def test_export_job_gcode_sanitizes_document_carried_profile(tmp_path, monkeypatch):
    """A machine profile riding inside document.machineProfiles (client-writable
    via PUT /document) must never smuggle trusted/safeMode=false into gcode."""
    store, pid = _stored_doc_store(tmp_path)
    unsafe_profile = {
        "id": "rogue", "name": "Rogue", "description": "", "source": "bundled",
        "trusted": True,
        "machine": {"bedWidth": 420, "bedHeight": 297, "margin": 0, "safeZ": 10, "drawZ": 1,
                    "travelRate": 3000, "drawRate": 1500, "origin": "bottom-left",
                    "autoHome": False, "penUpCommand": "M5", "penDownCommand": "M900 SNAFU",
                    "safeMode": False},
    }
    stored = store.get_document(pid)
    doc = stored["payload"]["document"]
    doc["machineProfiles"] = [unsafe_profile]
    store.put_document(pid, {"schemaVersion": "1", "document": doc}, expected_version=stored["version"])

    from traceforge.processing.pipeline_jobs import resolve_gcode_profile
    from traceforge.schema import DocumentEnvelope

    envelope = DocumentEnvelope.model_validate(store.get_document(pid)["payload"])

    monkeypatch.delenv("TRACEFORGE_ALLOW_UNSAFE_MACROS", raising=False)
    resolved = resolve_gcode_profile(envelope, store, {})
    assert resolved.trusted is False
    assert resolved.machine.safeMode is True

    runner = JobRunner(store)
    job = runner.run_sync(EXPORT_KIND, pid, {"format": "gcode"})
    row = store.get_job(job["id"])
    assert row["status"] == "failed"  # safe-mode allowlist refused M900 SNAFU
    assert "UnsafeMacroError" in row["error"]

    monkeypatch.setenv("TRACEFORGE_ALLOW_UNSAFE_MACROS", "1")
    job2 = runner.run_sync(EXPORT_KIND, pid, {"format": "gcode"})
    row2 = store.get_job(job2["id"])
    assert row2["status"] == "done", row2.get("error")
    assert row2["result"]["report"]["safeMode"] is False  # env escape hatch honored
    assert "M900 SNAFU" in Path(row2["result"]["path"]).read_text()


# ---------------------------------------------------- regression: FX-B 2 ----
# T5-F1 via the job kind: run-validation with pageDims as a LIST (schema shape).
def test_validation_job_accepts_list_pagedims(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)
    params = {
        "entities": [{"id": "a", "type": "line", "geometry": {"type": "line", "x1": 10, "y1": 10, "x2": 50, "y2": 10}}],
        "pageDims": [297, 210],
    }
    job = runner.run_sync(VALIDATION_KIND, 1, params)
    row = store.get_job(job["id"])
    assert row["status"] == "done", row.get("error")
    result = row["result"]
    assert set(result) >= {"issues", "tiers", "ok"}
    assert result["ok"] is True


# ---------------------------------------------------- regression: FX-B 3 ----
# T5-F3: _row_to_dict never parsed result_ref into `result` — panels reading
# job.result were silently dead. GET /jobs/{id} must return the parsed payload
# for solve-constraints AND run-validation.
def test_job_result_surfaces_for_solve_and_validation(tmp_path):
    store = _runner(tmp_path)
    runner = JobRunner(store)

    solve = runner.run_sync(SOLVE_KIND, 1, {
        "entities": {"a": {"type": "line", "x1": 0, "y1": 0, "x2": 30, "y2": 0}},
        "constraints": [],
    })
    row = store.get_job(solve["id"])
    assert row["status"] == "done", row.get("error")
    assert isinstance(row["result"], dict), "solve result_ref must surface parsed as job.result"
    assert set(row["result"]) >= {"status", "perConstraintResiduals", "iterations"}

    val = runner.run_sync(VALIDATION_KIND, 1, {"entities": [], "pageDims": [297, 210]})
    row = store.get_job(val["id"])
    assert row["status"] == "done", row.get("error")
    assert isinstance(row["result"], dict)
    assert set(row["result"]) >= {"issues", "tiers", "ok"}


def test_job_result_spills_to_file_ref_when_large(tmp_path):
    store = _runner(tmp_path)
    from traceforge.store import RESULT_INLINE_MAX_BYTES

    jid = store.enqueue_job("noop", None, {})["id"]
    big_payload = json.dumps({"blob": "x" * (RESULT_INLINE_MAX_BYTES + 1)})
    store.claim_job(jid)
    store.complete_job(jid, result_ref=big_payload)
    row = store.get_job(jid)
    assert row["result_ref"].startswith("file:")
    assert row["result"]["blob"] == "x" * (RESULT_INLINE_MAX_BYTES + 1)
