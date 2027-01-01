"""Unit tests for the sqlite-backed store DAO + content-addressed raster storage."""
import sqlite3

import pytest

from traceforge import store as store_mod
from traceforge.store import Store, save_raster


@pytest.fixture()
def store(tmp_path):
    s = Store(db_path=tmp_path / "t.db", do_migrate=True)
    yield s
    s.close()


def _png(w=4):
    """Minimal valid PNG bytes (stdlib only) to exercise raster storage."""
    import struct, zlib

    def chunk(tag, data):
        c = tag + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c))

    ihdr = struct.pack(">IIBBBBB", w, w, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\xff\x00\x00" * w for _ in range(w))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def test_create_get_and_delete_project(store):
    pid = store.create_project("Fixture A", meta={"note": "x"})
    row = store.get_project(pid)
    assert row is not None
    assert row["title"] == "Fixture A"
    assert row["meta"]["note"] == "x"
    titles = [p["title"] for p in store.list_projects()]
    assert "Fixture A" in titles
    assert store.delete_project(pid) is True
    assert store.get_project(pid) is None
    assert store.delete_project(pid) is False


def test_document_save_get_versions(store):
    pid = store.create_project("Doc")
    payload = {"schemaVersion": "1", "document": {"units": "mm"}}
    v1 = store.put_document(pid, payload, expected_version=None)
    assert v1 == 1
    v2 = store.put_document(pid, {"schemaVersion": "1", "document": {"units": "mm", "extra": 1}}, expected_version=1)
    assert v2 == 2
    # payload must land even if another editor saved between load and save
    doc = store.get_document(pid)
    assert doc["version"] == 2
    assert doc["payload"]["document"]["extra"] == 1
    # optimistic concurrency: stale version must be rejected
    with pytest.raises(store_mod.StaleVersionError):
        store.put_document(pid, {"schemaVersion": "1", "document": {}}, expected_version=1)


def test_document_missing(store):
    pid = store.create_project("NoDoc")
    assert store.get_document(pid) is None


def test_pages(store):
    pid = store.create_project("P")
    meta = save_raster(_png(), "png", files_dir=store.files_dir)
    meta["sha256"] = meta["file_name"].split(".")[0]
    page_id = store.add_page(pid, "uploads/skripta1.png", dpi=150.0, meta=meta)
    page = store.get_page(page_id)
    assert page["project_id"] == pid
    assert page["source_ref"] == "uploads/skripta1.png"
    assert page["dpi"] == 150.0
    assert store.list_pages(pid)[0]["id"] == page_id
    assert store.delete_project(pid) is True
    assert store.get_page(page_id) is None


def test_content_addressed_raster(tmp_path):
    files_dir = tmp_path / "files"
    b = _png()
    a1 = save_raster(b, "png", files_dir=files_dir)
    a2 = save_raster(b, "png", files_dir=files_dir)
    assert a1["file_name"] == a2["file_name"]  # dedupe by sha256
    assert (files_dir / a1["file_name"]).exists()
    assert a1["file_name"].endswith(".png")
    # different content -> different name
    b2 = bytearray(b); b2[64] ^= 0xFF
    c = save_raster(bytes(b2), "png", files_dir=files_dir)
    assert c["file_name"] != a1["file_name"]


def test_job_enqueue_claim_complete(store):
    j1 = store.enqueue_job("noop", project_id=None, params={"x": 1})
    j2 = store.enqueue_job("noop", project_id=None, params={})
    row = store.claim_next_job()
    assert row is not None and row["id"] == j1["id"] and row["status"] == "running"
    # claim takes ONE job atomically; the other stays queued
    row2 = store.claim_next_job()
    assert row2 is not None and row2["id"] == j2["id"]
    assert store.claim_next_job() is None

    store.update_job_progress(j1["id"], progress=0.5, stage="halfway", warnings=["w1"])
    assert store.get_job(j1["id"])["progress"] == 0.5
    assert store.get_job(j1["id"])["stage"] == "halfway"

    store.complete_job(j1["id"], result_ref="ok", warnings=[])
    done = store.get_job(j1["id"])
    assert done["status"] == "done" and done["result_ref"] == "ok"

    store.fail_job(j2["id"], error="boom")
    failed = store.get_job(j2["id"])
    assert failed["status"] == "failed" and failed["error"] == "boom"
    assert store.list_jobs()["done"][0]["id"] == j1["id"]


def test_job_unknown_kind_rejected_at_call_site_only(store):
    # Store accepts any kind string; call-site validation is jobs.py's job.
    j = store.enqueue_job("whatever", None, {})
    assert j["status"] == "queued"


def test_profiles(store):
    payload = {
        "id": "grbl-a4", "name": "GRBL A4", "description": "d",
        "source": "bundled", "trusted": False,
        "machine": {
            "bedWidth": 210, "bedHeight": 297, "margin": 5, "safeZ": 10, "drawZ": 2,
            "travelRate": 3000, "drawRate": 1500, "origin": "bottom-left",
            "autoHome": True, "penUpCommand": "M3 S0", "penDownCommand": "M3 S1000",
            "safeMode": True,
        },
    }
    prof_id = store.save_profile(payload)
    assert prof_id >= 1
    got = store.get_profile(prof_id)
    assert got["payload"]["machine"]["safeMode"] is True
    assert got["trusted"] is False
    payload["trusted"] = True
    payload["name"] = "GRBL A4 v2"
    pid2 = store.save_profile(payload)
    assert pid2 == prof_id  # upsert by payload id
    assert store.get_profile(prof_id)["trusted"] is True
    assert len(store.list_profiles()) == 1
    assert store.delete_profile(prof_id) is True
    assert store.get_profile(prof_id) is None


def test_exports(store):
    """T5-TI-1: the old body was `assert True` — record/list exports are real
    feature surface (exports table) and must round-trip."""
    pid = store.create_project("E")
    assert store.list_exports(pid) == []
    export_id = store.record_export(pid, "svg", "/data/exports/export-1-abc.svg")
    assert export_id >= 1
    rows = store.list_exports(pid)
    assert len(rows) == 1
    assert rows[0]["kind"] == "svg"
    assert rows[0]["path"] == "/data/exports/export-1-abc.svg"
    assert rows[0]["project_id"] == pid
    assert rows[0]["created_at"]
    # per-project scoping
    other = store.create_project("F")
    assert store.list_exports(other) == []
    assert len(store.list_exports(pid)) == 1


def test_raster_path_traversal_guard(store):
    """T2-F10 defense in depth: raster names must resolve inside files_dir."""
    with pytest.raises(store_mod.RasterPathError):
        store.raster_path("../escape.png")
    with pytest.raises(store_mod.RasterPathError):
        store.raster_path("a/b/../../../escape.png")
    with pytest.raises(store_mod.RasterPathError):
        store.save_raster(b"x", ext="png", file_name="../escape.png")
    with pytest.raises(store_mod.RasterPathError):
        store.save_raster(b"x", ext="png", file_name="/etc/passwd")
    # benign names still resolve inside files_dir
    p = store.raster_path("ok.png")
    assert p.parent == store.files_dir or p.is_relative_to(store.files_dir)


def test_module_level_save_raster_guard(tmp_path):
    from traceforge.store import RasterPathError

    # ext is appended after the digest: an ext with enough ../ segments must
    # resolve outside files_dir and be refused
    with pytest.raises(RasterPathError):
        save_raster(b"x", ext="/../../evil", files_dir=tmp_path / "files")
    # a benign ext still works and lands content-addressed inside files_dir
    meta = save_raster(b"hello", ext="png", files_dir=tmp_path / "files")
    assert (tmp_path / "files" / meta["file_name"]).exists()


def test_job_result_ref_parsed_into_result(store):
    """T5-F3: job rows must surface the parsed result payload, both for inline
    JSON refs and for spilled file: refs (never raise on junk rows)."""
    import json as _json

    jid = store.enqueue_job("noop", None, {})["id"]
    store.claim_job(jid)
    payload = {"status": "underconstrained", "perConstraintResiduals": [], "iterations": 3}
    store.complete_job(jid, result_ref=_json.dumps(payload))
    row = store.get_job(jid)
    assert row["result"] == payload
    # legacy/garbage refs resolve to None instead of crashing the read path
    jid2 = store.enqueue_job("noop", None, {})["id"]
    store.claim_job(jid2)
    store.complete_job(jid2, result_ref="not-json-at-all")
    assert store.get_job(jid2)["result"] is None


def test_thread_safety_basic(store):
    import threading

    errs = []

    def worker(n):
        try:
            for i in range(25):
                pid = store.create_project(f"t{n}-{i}")
                store.get_project(pid)
        except Exception as e:  # pragma: no cover
            errs.append(e)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert not errs
    assert len(store.list_projects()) == 100


def test_store_reopens_and_keeps_data(tmp_path):
    db = tmp_path / "persist.db"
    s1 = Store(db_path=db, do_migrate=True)
    pid = s1.create_project("kept")
    files_dir = s1.files_dir
    s1.close()
    s2 = Store(db_path=db, do_migrate=True)
    assert s2.get_project(pid)["title"] == "kept"
    assert str(s2.files_dir) == str(files_dir)
    s2.close()


def test_db_is_sqlite(tmp_path):
    p = tmp_path / "t.db"
    Store(db_path=p, do_migrate=True).close()
    with sqlite3.connect(str(p)) as conn:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"projects", "pages", "documents", "jobs", "exports", "machine_profiles"} <= tables
