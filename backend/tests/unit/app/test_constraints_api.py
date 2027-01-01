"""Endpoint test: GET /api/v1/projects/{id}/constraints (LANE R4-CONSTRAINTS).

Covers the read-only hypothesis surface over the ACTIVE committed document:
- 404 unknown project,
- 404 unknown pageId / pageId from another project,
- 422 on a document with zero line/circle/arc geometry,
- happy-path shape contract: suggestions/conflicts/perEntity keys,
  suggestion-level ceiling (no promotions/driving shapes in the payload),
  perEntity keyed by native entity ids.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from traceforge.app import create_app
from traceforge.config import Settings


@pytest.fixture()
def client(tmp_path):
    settings = Settings(db_path=tmp_path / "t.db", data_dir=tmp_path / "data")
    app = create_app(settings)
    with TestClient(app) as c:
        # keep a handle: the store is needed to attach a source page without
        # going through the raster upload path (this lane is geometry-only)
        c.store = c.app.state.store
        yield c


def _new_project(client, title="Constraints") -> int:
    r = client.post("/api/v1/projects", json={"title": title})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def _square_entities():
    out = []
    segs = [(0, 0, 100, 0), (100, 0, 100, 100), (100, 100, 0, 100), (0, 100, 0, 0)]
    for i, (x1, y1, x2, y2) in enumerate(segs, start=1):
        out.append({
            "id": f"poly-l-{i}",
            "type": "line",
            "geometry": {"type": "line", "x1": x1, "y1": y1, "x2": x2, "y2": y2},
            "layerId": "l-main",
            "confidence": 0.9,
        })
    return out


def _commit_entities(client, project_id: int, entities) -> None:
    doc = client.get(f"/api/v1/projects/{project_id}/document").json()
    body = dict(doc["document"])
    body["entities"] = entities
    r = client.put(f"/api/v1/projects/{project_id}/document",
                   json={"expectedVersion": doc["version"], "document": body})
    assert r.status_code == 200, r.text


def test_constraints_404_unknown_project(client):
    r = client.get("/api/v1/projects/99999/constraints")
    assert r.status_code == 404, r.text
    assert r.json()["detail"]["code"] == "project-not-found"


def test_constraints_404_unknown_page(client):
    pid = _new_project(client)
    r = client.get(f"/api/v1/projects/{pid}/constraints", params={"pageId": 4242})
    assert r.status_code == 404, r.text
    assert r.json()["detail"]["code"] == "page-not-found"


def test_constraints_404_page_of_other_project(client):
    pid_a = _new_project(client, "A")
    pid_b = _new_project(client, "B")
    page_id = client.store.add_page(pid_a, source_ref="raster:a.png")
    r = client.get(f"/api/v1/projects/{pid_b}/constraints",
                   params={"pageId": page_id})
    assert r.status_code == 404, r.text
    assert r.json()["detail"]["code"] == "page-not-found"


def test_constraints_422_document_without_geometry(client):
    pid = _new_project(client)
    r = client.get(f"/api/v1/projects/{pid}/constraints")
    assert r.status_code == 422, r.text
    assert r.json()["detail"]["code"] == "no-geometry"


def test_constraints_happy_path_shape_contract(client):
    pid = _new_project(client)
    page_id = client.store.add_page(pid, source_ref="raster:sheet.png")
    _commit_entities(client, pid, _square_entities())
    r = client.get(f"/api/v1/projects/{pid}/constraints",
                   params={"pageId": page_id})
    assert r.status_code == 200, r.text
    body = r.json()
    # the read-only contract: NO promotions key, suggestion ceiling only
    assert set(body) == {"suggestions", "conflicts", "perEntity",
                         "entityCount", "pageId"}
    assert body["pageId"] == page_id
    assert body["entityCount"] == 4
    assert len(body["suggestions"]) >= 4
    for h in body["suggestions"]:
        assert set(h.keys()) == {"type", "entityIds", "confidence", "source"}
        assert isinstance(h["confidence"], float)
        assert h["source"] in ("graph-relation", "centerline")
        assert h["entityIds"] == sorted(set(h["entityIds"]))
        assert h["entityIds"] == sorted(h["entityIds"])  # native id ordering
    kinds = {h["type"] for h in body["suggestions"]}
    assert "coincident" in kinds
    # perEntity keyed by NATIVE entity ids, sorted, same payload shape
    assert set(body["perEntity"]) == {"poly-l-1", "poly-l-2", "poly-l-3",
                                      "poly-l-4"}
    for eid, hyps in body["perEntity"].items():
        assert hyps, eid
        for h in hyps:
            assert eid in h["entityIds"]
        confs = [h["confidence"] for h in hyps]
        assert confs == sorted(confs, reverse=True)
    assert body["conflicts"] == []


def test_constraints_works_without_page_param(client):
    pid = _new_project(client)
    _commit_entities(client, pid, _square_entities())
    r = client.get(f"/api/v1/projects/{pid}/constraints")
    assert r.status_code == 200, r.text
    assert r.json()["pageId"] is None


def test_constraints_422_too_many_entities_guard(client):
    # LANE-R4-FIX typed guard: over the CONSTRAINT_ENTITY_LIMIT budget the
    # endpoint answers a typed 422 instead of computing on a document-size
    # that hangs.
    from traceforge.processing.constraints import CONSTRAINT_ENTITY_LIMIT
    pid = _new_project(client)
    entities = [
        {"id": f"e-i-{i}", "type": "line",
         "geometry": {"type": "line", "x1": float(i % 500),
                      "y1": float(i // 500),
                      "x2": float(i % 500) + 4.0,
                      "y2": float(i // 500)},
         "layerId": "l-main", "confidence": 0.9}
        for i in range(CONSTRAINT_ENTITY_LIMIT + 1)
    ]
    _commit_entities(client, pid, entities)
    r = client.get(f"/api/v1/projects/{pid}/constraints")
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "too-many-entities"
    assert detail["limit"] == CONSTRAINT_ENTITY_LIMIT
    assert detail["projectId"] == pid
