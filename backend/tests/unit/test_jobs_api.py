"""FastAPI app unit tests: project/document CRUD, uploads, jobs, profiles (TestClient)."""
import io
import struct
import time
import zlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from traceforge.app import create_app
from traceforge.config import Settings


@pytest.fixture()
def settings(tmp_path):
    return Settings(
        db_path=tmp_path / "test.db",
        data_dir=tmp_path / "data",
    )


@pytest.fixture()
def client(settings):
    app = create_app(settings)
    with TestClient(app) as c:
        c.traceforge_settings = settings  # type: ignore[attr-defined]
        yield c


def _png(w=8):
    def chunk(tag, data):
        c = tag + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c))

    ihdr = struct.pack(">IIBBBBB", w, w, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x00\x00\xff" * w for _ in range(w))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _new_project(client, title="Fixture"):
    r = client.post("/api/v1/projects", json={"title": title})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def test_healthz(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


def test_cors_for_localhost_ports(client):
    r = client.options(
        "/api/v1/projects",
        headers={"Origin": "http://localhost:5173", "Access-Control-Request-Method": "POST"},
    )
    assert r.status_code in (200, 204)
    assert r.headers.get("access-control-allow-origin") == "http://localhost:5173"
    r2 = client.options(
        "/api/v1/projects",
        headers={"Origin": "http://localhost:3001", "Access-Control-Request-Method": "POST"},
    )
    assert r2.headers.get("access-control-allow-origin") == "http://localhost:3001"


def test_project_crud(client):
    pid = _new_project(client, "Alpha")
    r = client.get(f"/api/v1/projects/{pid}")
    assert r.status_code == 200
    assert r.json()["title"] == "Alpha"
    assert client.get("/api/v1/projects/999999").status_code == 404
    r = client.delete(f"/api/v1/projects/{pid}")
    assert r.status_code == 204
    assert client.get(f"/api/v1/projects/{pid}").status_code == 404


def test_document_default_and_roundtrip(client):
    pid = _new_project(client, "Doc")
    r = client.get(f"/api/v1/projects/{pid}/document")
    assert r.status_code == 200
    body = r.json()
    assert body["schemaVersion"] == "1"
    assert "document" in body and "version" in body
    assert body["document"]["project"]["title"] == "Doc"

    doc = body["document"]
    doc["entities"] = [
        {"id": "e1", "type": "line", "geometry": {"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 10}}
    ]
    r = client.put(f"/api/v1/projects/{pid}/document", json={"expectedVersion": body["version"], "document": doc})
    assert r.status_code == 200, r.text
    assert r.json()["version"] == body["version"] + 1
    r = client.get(f"/api/v1/projects/{pid}/document")
    assert r.json()["document"]["entities"][0]["id"] == "e1"


def test_document_optimistic_version_conflict(client):
    pid = _new_project(client, "Conflict")
    body = client.get(f"/api/v1/projects/{pid}/document").json()
    stale = body["version"] - 1 if body["version"] > 1 else body["version"] + 5
    r = client.put(
        f"/api/v1/projects/{pid}/document",
        json={"expectedVersion": stale, "document": body["document"]},
    )
    assert r.status_code == 409


def test_document_rejects_bad_payload(client):
    pid = _new_project(client, "BadDoc")
    r = client.put(
        f"/api/v1/projects/{pid}/document",
        json={"expectedVersion": 1, "document": {"units": "not-a-thing", "project": {}}},
    )
    assert r.status_code == 422


def test_page_upload_png_and_preview(client):
    pid = _new_project(client, "Uploads")
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("drawing.png", io.BytesIO(_png()), "image/png")},
    )
    assert r.status_code == 200, r.text
    page = r.json()["pages"][0]
    assert page["id"] > 0
    assert page["dpi"] is None or isinstance(page["dpi"], float)
    r = client.get(f"/api/v1/pages/{page['id']}/preview")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("image/")


def test_page_upload_pdf_preview(client):
    pytest.importorskip("fitz")
    import fitz

    pdf = fitz.open()
    page = pdf.new_page(width=100, height=80)
    page.insert_text((20, 40), "TraceForge")
    data = pdf.tobytes()

    pid = _new_project(client, "Pdf")
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("skripta1.pdf", io.BytesIO(data), "application/pdf")},
    )
    assert r.status_code == 200, r.text
    page_id = r.json()["pages"][0]["id"]
    r = client.get(f"/api/v1/pages/{page_id}/preview")
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/png"  # PDFs are rasterized for preview


def test_page_upload_rejects_bad_magic(client):
    pid = _new_project(client, "BadUpload")
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("evil.exe", io.BytesIO(b"MZ\x90\x00XXXX"), "application/octet-stream")},
    )
    assert r.status_code == 415
    r2 = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("fake.png", io.BytesIO(b"\x89PNG" + b"garbage-not-an-ihdr" * 5), "image/png")},
    )
    assert r2.status_code == 415


def test_page_upload_limit_overrides(settings, tmp_path):
    app = create_app(
        Settings(db_path=tmp_path / "l.db", data_dir=tmp_path / "d", upload_max_bytes=16)
    )
    with TestClient(app) as c:
        pid = _new_project(c, "Small")
        r = c.post(
            f"/api/v1/projects/{pid}/pages",
            files={"files": ("big.png", io.BytesIO(_png(16)), "image/png")},
        )
        assert r.status_code == 413


def test_page_upload_page_limit(settings, tmp_path):
    app = create_app(
        Settings(db_path=tmp_path / "l2.db", data_dir=tmp_path / "d2", upload_max_pages=1)
    )
    with TestClient(app) as c:
        pid = _new_project(c, "TooMany")
        r = c.post(
            f"/api/v1/projects/{pid}/pages",
            files=[
                ("files", ("a.png", io.BytesIO(_png()), "image/png")),
                ("files", ("b.png", io.BytesIO(_png()), "image/png")),
            ],
        )
        assert r.status_code == 413


def test_unknown_page_preview_404(client):
    assert client.get("/api/v1/pages/123456/preview").status_code == 404


def test_jobs_noop_sync(client):
    pid = _new_project(client, "Jobs")
    r = client.post(f"/api/v1/projects/{pid}/jobs", json={"kind": "noop", "params": {"x": 1}, "sync": True})
    assert r.status_code == 200, r.text
    job = r.json()
    assert job["status"] == "done"
    assert job["id"] > 0


def test_jobs_unknown_kind_442_ish_error(client):
    r = client.post("/api/v1/projects/_/jobs".replace("_", "1"), json={"kind": "no-such-kind", "params": {}, "sync": True})
    assert r.status_code == 404


def test_jobs_async_and_poll(client):
    pid = _new_project(client, "Async")
    r = client.post(f"/api/v1/projects/{pid}/jobs", json={"kind": "noop", "params": {}, "sync": False})
    assert r.status_code == 202, r.text
    jid = r.json()["id"]

    deadline = time.time() + 10
    last = None
    while time.time() < deadline:
        last = client.get(f"/api/v1/jobs/{jid}").json()
        if last.get("status") in {"done", "failed"}:
            break
        time.sleep(0.05)
    assert last is not None and last["status"] == "done", last
    assert last["progress"] == 1.0

    assert client.get("/api/v1/jobs/987654").status_code == 404


def test_profiles_crud(client):
    payload = {
        "id": "a4-plotter",
        "name": "A4 plotter",
        "description": "GRBL",
        "machine": {
            "bedWidth": 210, "bedHeight": 297, "margin": 5, "safeZ": 10, "drawZ": 2,
            "travelRate": 3000, "drawRate": 1500, "origin": "bottom-left",
            "autoHome": True, "penUpCommand": "M5", "penDownCommand": "M3 S1000",
            "safeMode": True,
        },
    }
    r = client.post("/api/v1/profiles", json=payload)
    assert r.status_code == 200, r.text
    got = r.json()
    assert got["name"] == "A4 plotter"
    assert got["machine"]["safeMode"] is True

    payload["name"] = "A4 plotter v2"
    r = client.put(f"/api/v1/profiles/{got['id']}", json=payload)
    assert r.status_code == 200
    assert client.get(f"/api/v1/profiles/{got['id']}").json()["name"] == "A4 plotter v2"
    names = [p["name"] for p in client.get("/api/v1/profiles").json()]
    assert "A4 plotter v2" in names

    assert client.delete(f"/api/v1/profiles/{got['id']}").status_code == 204
    assert client.get(f"/api/v1/profiles/{got['id']}").status_code == 404


def test_profile_rejects_untrusted_machine_payload(client):
    bad = {"name": "x", "machine": {"bedWidth": "wide"}}
    r = client.post("/api/v1/profiles", json=bad)
    assert r.status_code == 422


# ------------------------------------------------- regression: FX-B 5 -------
# T2-F1: the profiles API is unauthenticated — client-supplied trusted=true /
# safeMode=false / source=bundled must never persist verbatim. The only escape
# hatch is the server-side env TRACEFORGE_ALLOW_UNSAFE_MACROS=1.
def _profile_payload_for_trust(**machine_overrides):
    machine = {
        "bedWidth": 210, "bedHeight": 297, "margin": 5, "safeZ": 10, "drawZ": 2,
        "travelRate": 3000, "drawRate": 1500, "origin": "bottom-left",
        "autoHome": False, "penUpCommand": "M5", "penDownCommand": "M3 S1000",
        "safeMode": True,
    }
    machine.update(machine_overrides)
    return {"id": "rogue-plotter", "name": "Rogue", "description": "d", "machine": machine}


def test_profile_api_forces_untrusted_and_safe_mode(client, monkeypatch):
    monkeypatch.delenv("TRACEFORGE_ALLOW_UNSAFE_MACROS", raising=False)
    payload = _profile_payload_for_trust(safeMode=False)
    r = client.post("/api/v1/profiles", json=payload)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["trusted"] is False
    assert body["machine"]["safeMode"] is True  # refused -> forced back on

    payload["name"] = "Rogue v2"
    r = client.put(f"/api/v1/profiles/{body['id']}", json=payload)
    assert r.status_code == 200, r.text
    body2 = r.json()
    assert body2["trusted"] is False and body2["machine"]["safeMode"] is True

    assert client.delete(f"/api/v1/profiles/{body['id']}").status_code == 204


def test_profile_api_env_escape_hatch_unlocks_safe_mode_off(client, monkeypatch):
    monkeypatch.setenv("TRACEFORGE_ALLOW_UNSAFE_MACROS", "1")
    payload = _profile_payload_for_trust(safeMode=False)
    r = client.post("/api/v1/profiles", json=payload)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["machine"]["safeMode"] is False  # explicit operator unlock
    assert body["trusted"] is False  # trust itself is never client-controllable
    assert client.get(f"/api/v1/profiles/{body['id']}").json()["machine"]["safeMode"] is False
    assert client.delete(f"/api/v1/profiles/{body['id']}").status_code == 204


def test_profile_api_source_is_server_managed(client, monkeypatch):
    monkeypatch.delenv("TRACEFORGE_ALLOW_UNSAFE_MACROS", raising=False)
    payload = _profile_payload_for_trust()
    payload["source"] = "bundled"  # client cannot claim bundled provenance
    r = client.post("/api/v1/profiles", json=payload)
    assert r.status_code == 200, r.text
    assert r.json()["source"] == "custom"


# ------------------------------------------------- regression: FX-B 1 + 3 ---
def _document_with_entities(client, pid):
    body = client.get(f"/api/v1/projects/{pid}/document").json()
    doc = body["document"]
    doc["entities"] = [
        {"id": "e1", "type": "line", "geometry": {"type": "line", "x1": 20, "y1": 20, "x2": 80, "y2": 20}},
        {"id": "e2", "type": "line", "geometry": {"type": "line", "x1": 20, "y1": 20, "x2": 20, "y2": 80}},
    ]
    r = client.put(
        f"/api/v1/projects/{pid}/document",
        json={"expectedVersion": body["version"], "document": doc},
    )
    assert r.status_code == 200, r.text


def test_gcode_export_via_jobs_api_succeeds(client):
    pid = _new_project(client, "GcodeApi")
    _document_with_entities(client, pid)
    r = client.post(
        f"/api/v1/projects/{pid}/jobs",
        json={"kind": "export", "params": {"format": "gcode"}, "sync": True},
    )
    assert r.status_code == 200, r.text
    job = r.json()
    assert job["status"] == "done", job.get("error")
    result = job["result"]
    path = Path(result["path"])
    assert path.exists() and path.suffix == ".gcode"
    text = path.read_text()
    assert "G21" in text and "G90" in text


def test_job_result_surfaces_via_api(client):
    pid = _new_project(client, "ResultApi")
    solve = client.post(
        f"/api/v1/projects/{pid}/jobs",
        json={
            "kind": "solve-constraints",
            "params": {
                "entities": {"a": {"type": "line", "x1": 0, "y1": 0, "x2": 30, "y2": 0}},
                "constraints": [],
            },
            "sync": True,
        },
    )
    assert solve.status_code == 200, solve.text
    body = solve.json()
    assert body["status"] == "done", body.get("error")
    assert isinstance(body["result"], dict), "GET/POST jobs must surface job.result parsed"
    assert set(body["result"]) >= {"status", "perConstraintResiduals", "iterations"}

    val = client.post(
        f"/api/v1/projects/{pid}/jobs",
        json={"kind": "run-validation", "params": {"entities": [], "pageDims": [297, 210]}, "sync": True},
    )
    assert val.status_code == 200, val.text
    vbody = val.json()
    assert vbody["status"] == "done", vbody.get("error")
    assert set(vbody["result"]) >= {"issues", "tiers", "ok"}


# ------------------------------------------------- regression: FX-B 7 + 8 ---
def test_corrupt_pdf_preview_is_422_not_500(client):
    pid = _new_project(client, "CorruptPdf")
    truncated = b"%PDF-1.7\n" + b"\x00" * 64  # valid magic, hopeless body
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("broken.pdf", io.BytesIO(truncated), "application/pdf")},
    )
    assert r.status_code == 200, r.text
    page_id = r.json()["pages"][0]["id"]
    r = client.get(f"/api/v1/pages/{page_id}/preview")
    assert r.status_code == 422, f"corrupt pdf must 422, got {r.status_code}"
    assert "unreadable pdf" in r.json()["detail"].lower()


def test_oversized_mediabox_pdf_preview_is_422(client):
    pytest.importorskip("fitz")
    import fitz

    pdf = fitz.open()
    pdf.new_page(width=20000, height=20000)  # ~7m x 7m — beyond the 2m limit
    data = pdf.tobytes()

    pid = _new_project(client, "HugePdf")
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("huge.pdf", io.BytesIO(data), "application/pdf")},
    )
    assert r.status_code == 200, r.text
    page_id = r.json()["pages"][0]["id"]
    r = client.get(f"/api/v1/pages/{page_id}/preview")
    assert r.status_code == 422
    assert "mediabox" in r.json()["detail"].lower()


def test_large_but_legal_page_preview_render_is_clamped(client):
    pytest.importorskip("fitz")
    import fitz

    pdf = fitz.open()
    pdf.new_page(width=5000, height=5000)  # legal (<2m) but big at any sane dpi
    data = pdf.tobytes()

    pid = _new_project(client, "ClampPdf")
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("big.pdf", io.BytesIO(data), "application/pdf")},
    )
    assert r.status_code == 200, r.text
    page_id = r.json()["pages"][0]["id"]
    r = client.get(f"/api/v1/pages/{page_id}/preview")
    assert r.status_code == 200, r.text
    png = r.content
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    w, h = int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")
    assert max(w, h) <= 4096, f"render target not clamped: {w}x{h}"
