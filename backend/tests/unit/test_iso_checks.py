"""LANE R5-ISO: ISO 128/129 layer-semantic checks + stateless endpoint tests."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from traceforge.app import create_app
from traceforge.processing.iso_checks import run_iso_checks


def _line(eid, layer_id=None, dash="solid", color=None):
    stroke = {"dash": dash, "color": color}
    return {
        "id": eid,
        "type": "line",
        "geometry": {"type": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 10},
        "layerId": layer_id,
        "stroke": stroke,
    }


_BASE_LAYERS = [
    {"id": "l-main", "name": "Main geometry", "kind": "main"},
    {"id": "l-center", "name": "Centerlines", "kind": "centerline"},
    {"id": "l-hidden", "name": "Hidden lines", "kind": "hidden"},
]


# ---------------------------------------------------------------- rules --
def test_missing_and_unknown_layer_links():
    doc = {
        "layers": list(_BASE_LAYERS),
        "entities": [
            _line("e-no-layer"),                    # no layerId at all
            _line("e-ghost", "l-missing"),          # layerId not in layers
        ],
    }
    res = run_iso_checks(doc)
    codes = {(f["code"], f["severity"]) for f in res["findings"]}
    assert ("missing-layer-id", "warn") in codes
    assert ("unknown-layer-id", "error") in codes
    by_ent = {f.get("entityId"): f for f in res["findings"]}
    assert by_ent["e-ghost"]["layerId"] == "l-missing"
    assert res["counters"] == {"info": 0, "warn": 1, "error": 1}


def test_centerline_and_hidden_style_rules():
    doc = {
        "layers": list(_BASE_LAYERS),
        "entities": [
            _line("c1", "l-center", dash="solid"),      # no center style: warn
            _line("c2", "l-center", dash="dash"),       # still not dash-dot
            _line("h1", "l-hidden", dash="solid"),      # no hidden style: warn
            _line("ok-c", "l-center", dash="dashdot"),  # correct
            _line("ok-h", "l-hidden", dash="dash"),     # correct
        ],
    }
    res = run_iso_checks(doc)
    centers = {f["entityId"]: f for f in res["findings"] if f["code"] == "centerline-style"}
    assert set(centers) == {"c1", "c2"}
    hidden = {f["entityId"]: f for f in res["findings"] if f["code"] == "hidden-style"}
    assert set(hidden) == {"h1"}
    assert res["counters"] == {"info": 0, "warn": 3, "error": 0}


def test_ok_case_zero_findings_exact_counters():
    doc = {
        "layers": list(_BASE_LAYERS),
        "entities": [
            _line("ok-c", "l-center", dash="dashdot"),
            _line("ok-h", "l-hidden", dash="dash"),
            _line("m1", "l-main", dash="solid", color="#000000"),
            _line("m2", "l-main", dash="solid", color="#000000"),
        ],
    }
    res = run_iso_checks(doc)
    assert res["findings"] == []
    assert res["counters"] == {"info": 0, "warn": 0, "error": 0}


def test_per_layer_style_consistency_is_info_only():
    doc = {
        "layers": list(_BASE_LAYERS),
        "entities": [
            _line("m1", "l-main", dash="solid", color="#ff0000"),
            _line("m2", "l-main", dash="solid", color="#0000ff"),
        ],
    }
    res = run_iso_checks(doc)
    assert [f["code"] for f in res["findings"]] == ["layer-style-inconsistency"]
    assert res["findings"][0]["severity"] == "info"
    assert res["findings"][0]["layerId"] == "l-main"
    assert res["counters"] == {"info": 1, "warn": 0, "error": 0}


def test_hand_composed_document_counters_per_severity():
    doc = {
        "layers": list(_BASE_LAYERS),
        "entities": [
            _line("e-no-layer"),                       # warn
            _line("e-ghost", "l-missing"),             # error
            _line("c1", "l-center", dash="solid"),     # warn
            _line("h1", "l-hidden", dash="solid"),     # warn
            _line("m1", "l-main", dash="solid", color="#ff0000"),
            _line("m2", "l-main", dash="dash", color="#0000ff"),  # info
        ],
    }
    res = run_iso_checks(doc)
    assert res["counters"] == {"info": 1, "warn": 3, "error": 1}
    assert all(f["severity"] in ("info", "warn", "error") for f in res["findings"])
    # read-only: input untouched
    assert doc["entities"][0]["layerId"] is None
    assert len(doc["entities"]) == 6


def test_validate_pydantic_document_objects():
    from datetime import datetime, timezone
    from traceforge.schema import (Document, Entity, Layer, LineGeometry,
                                   Project, Stroke)
    now = datetime.now(timezone.utc)
    doc = Document(
        project=Project(id="p1", title="T", createdAt=now, updatedAt=now),
        layers=[Layer(id="l-center", name="C", kind="centerline")],
        entities=[Entity(
            id="c1", type="line",
            geometry=LineGeometry(type="line", x1=0, y1=0, x2=10, y2=10),
            layerId="l-center", stroke=Stroke(dash="solid"),
        )],
    )
    res = run_iso_checks(doc.model_dump())
    assert res["counters"]["warn"] == 1
    assert res["findings"][0]["code"] == "centerline-style"


# ---------------------------------------------------------------- endpoint --
@pytest.fixture()
def settings(tmp_path):
    from traceforge.config import Settings
    return Settings(
        db_path=tmp_path / "test.db",
        data_dir=tmp_path / "data",
    )


@pytest.fixture()
def client(settings):
    app = create_app(settings)
    with TestClient(app) as c:
        yield c


def _new_project(client, title="Iso"):
    return client.post("/api/v1/projects", json={"title": title}).json()["id"]


def test_iso_check_unknown_project_404(client):
    r = client.get("/api/v1/projects/999999/relations/iso-check")
    assert r.status_code == 404


def test_iso_check_default_document_shape(client):
    pid = _new_project(client)
    r = client.get(f"/api/v1/projects/{pid}/relations/iso-check")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"findings", "counters"}
    assert set(body["counters"]) == {"info", "warn", "error"}
    # default document: layers present, no entities -> clean report
    assert body["findings"] == []
    assert body["counters"] == {"info": 0, "warn": 0, "error": 0}


def test_iso_check_reflects_committed_document(client):
    pid = _new_project(client)
    doc = client.get(f"/api/v1/projects/{pid}/document").json()
    document = doc["document"]
    document["layers"] = document["layers"] + [
        {"id": "l-center", "name": "Centerlines", "kind": "centerline"},
        {"id": "l-hidden", "name": "Hidden", "kind": "hidden"},
    ]
    document["entities"] = [
        _line("e1"),                                  # warn: missing layer link
        _line("e2", "l-ghost"),                       # error: unknown layer
        _line("e3", "l-center", dash="solid"),        # warn: center style
        _line("e4", "l-hidden", dash="solid"),        # warn: hidden style
    ]
    r = client.put(f"/api/v1/projects/{pid}/document",
                   json={"expectedVersion": doc["version"], "document": document})
    assert r.status_code == 200, r.text
    r = client.get(f"/api/v1/projects/{pid}/relations/iso-check")
    assert r.status_code == 200
    body = r.json()
    assert body["counters"] == {"info": 0, "warn": 3, "error": 1}
    codes = {f["code"]: f["severity"] for f in body["findings"]}
    assert codes["missing-layer-id"] == "warn"
    assert codes["unknown-layer-id"] == "error"
    assert codes["centerline-style"] == "warn"
    assert codes["hidden-style"] == "warn"
    # stateless/read-only: re-GET gives the same report and document untouched
    r2 = client.get(f"/api/v1/projects/{pid}/relations/iso-check")
    assert r2.json() == body
    assert len(client.get(
        f"/api/v1/projects/{pid}/document").json()["document"]["entities"]) == 4
