"""Templates backend + API tests (LANE RT-BACK).

Covers:
- templates.py factories: golden entity counts per preset, coords inside the
  page, editable-shaped text entities, mm fields set,
- the frozen GET /templates descriptor contract,
- POST /projects/{id}/templates/render for all three kinds + 404/422 paths,
- GET /projects/{id}/pages list (id, sourceRef, createdAt, meta),
- layer defaults: DEFAULT_LAYERS extended with l-frame / l-titleblock /
  l-annotation and shipped with fresh project documents.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from traceforge import templates as T
from traceforge.app import create_app
from traceforge.config import Settings
from traceforge.schema import (
    DEFAULT_LAYERS, DocumentEnvelope, Entity, Layer, LineGeometry, TextGeometry,
)


# ------------------------------------------------------------------ helpers --
@pytest.fixture()
def client(tmp_path):
    settings = Settings(db_path=tmp_path / "t.db", data_dir=tmp_path / "data")
    app = create_app(settings)
    with TestClient(app) as c:
        yield c


def _new_project(client, title="Tpl") -> int:
    r = client.post("/api/v1/projects", json={"title": title})
    assert r.status_code == 200, r.text
    return r.json()["id"]


# ------------------------------------------------------- module: sheet sizes --
def test_sheet_sizes_iso216_portrait_and_landscape():
    sizes = T.sheet_sizes()
    portrait = {k: v for k, v in sizes.items() if "landscape" not in k}
    assert portrait == {
        "A0": {"w": 841.0, "h": 1189.0},
        "A1": {"w": 594.0, "h": 841.0},
        "A2": {"w": 420.0, "h": 594.0},
        "A3": {"w": 297.0, "h": 420.0},
        "A4": {"w": 210.0, "h": 297.0},
        "A5": {"w": 148.0, "h": 210.0},
    }
    # landscape flavor is the swapped pair
    for name, native in portrait.items():
        land = sizes[f"{name}-landscape"]
        assert land == {"w": native["h"], "h": native["w"]}


# ------------------------------------------------------------ module: frame --
def test_render_frame_golden_count_and_geometry():
    ents = T.render_frame("iso-5457-basic", 297.0, 420.0)
    assert len(ents) == 8  # outer rect (4) + inner frame (4)
    assert all(e.type == "line" for e in ents)
    geoms = [e.geometry for e in ents]
    assert all(isinstance(g, LineGeometry) for g in geoms)
    assert all(e.layerId == "l-frame" for e in ents)
    ids = [e.id for e in ents]
    assert len(set(ids)) == len(ids)
    # every coordinate inside the sheet
    for g in geoms:
        assert 0.0 <= g.x1 <= 297.0 and 0.0 <= g.x2 <= 297.0
        assert 0.0 <= g.y1 <= 420.0 and 0.0 <= g.y2 <= 420.0
    # outer rect against the trimmed-size corners
    bottoms = [e for e in ents if e.geometry.y1 == e.geometry.y2]
    assert {min(b.geometry.y1 for b in bottoms), max(b.geometry.y1 for b in bottoms)} == {0.0, 420.0}
    lefts = [e for e in ents if e.geometry.x1 == e.geometry.x2]
    assert {min(l.geometry.x1 for l in lefts), max(l.geometry.x1 for l in lefts)} == {0.0, 297.0}
    # inner frame: 4 lines, all spots exactly 10 mm off the sheet edges
    inners = [e.geometry for e in ents if 0.0 < min(e.geometry.x1, e.geometry.y1)]
    assert len(inners) == 4
    for g in inners:
        assert pytest.approx(min(g.x1, g.x2)) in (10.0, 297.0 - 10.0)
        assert pytest.approx(min(g.y1, g.y2)) in (10.0, 420.0 - 10.0)


def test_render_frame_margin_variant_spec():
    ents = T.render_frame("iso-5457-basic", 210.0, 297.0, margin={"all": 5.0})
    assert len(ents) == 8
    ys = sorted({e.geometry.y1 for e in ents if e.geometry.y1 == e.geometry.y2})
    assert 0.0 in ys and 297.0 in ys and 5.0 in ys and 292.0 in ys
    xs = sorted({e.geometry.x1 for e in ents if e.geometry.x1 == e.geometry.x2})
    assert 0.0 in xs and 210.0 in xs and 5.0 in xs and 205.0 in xs


def test_render_frame_rejects_bad_input():
    with pytest.raises(T.UnknownTemplate):
        T.render_frame("not-a-frame", 297.0, 420.0)
    with pytest.raises(T.InvalidTemplateParams):
        T.render_frame("iso-5457-basic", 15.0, 15.0)  # 10mm inset x2 >= min(w,h)
    with pytest.raises(T.InvalidTemplateParams):
        T.render_frame("iso-5457-basic", 297.0, 420.0, margin={"left": 10})
    with pytest.raises(T.InvalidTemplateParams):
        T.render_frame("iso-5457-basic", 297.0, 420.0, margin=-3)


# ----------------------------------------------------- module: title block ---
def _title_block_common(name, expected_lines):
    ents = T.render_title_block(name, (297.0, 210.0))
    lines = [e for e in ents if isinstance(e.geometry, LineGeometry)]
    texts = [e for e in ents if isinstance(e.geometry, TextGeometry)]
    # the five placeholder fields TITLE / SCALE / DRAWN / DATE / SHEET
    assert {t.geometry.text for t in texts} == {"TITLE", "SCALE", "DRAWN", "DATE", "SHEET"}
    assert len(ents) == len(lines) + len(texts)
    assert len(texts) == 5
    assert len(lines) == expected_lines
    x0, y0, x1, y1 = 297.0 - 170.0, 210.0 - 3 * 21.3, 297.0, 210.0
    for e in lines:
        g = e.geometry
        assert x0 - 1e-9 <= g.x1 <= x1 + 1e-9 and x0 - 1e-9 <= g.x2 <= x1 + 1e-9
        assert y0 - 1e-9 <= g.y1 <= y1 + 1e-9 and y0 - 1e-9 <= g.y2 <= y1 + 1e-9
    for t in texts:
        g = t.geometry
        assert x0 <= g.x and x1 >= g.x and y0 <= g.y <= y1
        assert g.heightMm == pytest.approx(3.5)
        assert t.provenance.origin == "manual"
    assert all(e.layerId == "l-titleblock" for e in ents)
    return ents, lines, texts


def test_render_title_block_iso7200_compact():
    ents, lines, texts = _title_block_common("iso-7200-compact", 6)
    assert all(e.id.startswith("tpl-titleblock-") for e in ents)


def test_render_title_block_generic_3row():
    ents, lines, texts = _title_block_common("generic-3row", 6)
    # distinct preset but same frozen field set / block footprint
    iso = T.render_title_block("iso-7200-compact", (297.0, 210.0))
    assert [e.geometry for e in ents] != [e.geometry for e in iso]


def test_render_title_block_rejects_bad_input():
    with pytest.raises(T.UnknownTemplate):
        T.render_title_block("mtg", (297.0, 210.0))
    with pytest.raises(T.InvalidTemplateParams):
        T.render_title_block("iso-7200-compact", (100.0, 50.0))  # block does not fit


# ----------------------------------------------------------- module: table ---
def test_render_table_golden_counts_and_grid():
    ents = T.render_table(4, 8, 10.0, 30.0, origin=(50.0, 60.0))
    lines = [e for e in ents if isinstance(e.geometry, LineGeometry)]
    texts = [e for e in ents if isinstance(e.geometry, TextGeometry)]
    assert len(lines) == (4 + 8 + 2)   # golden: grid of lines
    assert len(texts) == 4 * 8         # golden: one text per cell
    assert all(e.layerId == "l-annotation" for e in ents)
    for g in (e.geometry for e in lines):
        assert 50.0 <= g.x1 <= 50.0 + 8 * 30.0 + 1e-9
        assert 60.0 <= g.y1 <= 60.0 + 4 * 10.0 + 1e-9
    for t in texts:
        assert t.geometry.text == ""   # empty editable cells
        assert t.geometry.heightMm == pytest.approx(3.5)
        assert 50.0 <= t.geometry.x <= 290.0 and 60.0 <= t.geometry.y <= 100.0
    ids = [e.id for e in ents]
    assert len(set(ids)) == len(ids)


def test_render_table_headers_first_row():
    ents = T.render_table(
        3, 3, 10.0, 20.0, origin=(0.0, 0.0),
        headers=["A", "B", "C"],
    )
    texts = [e for e in ents if e.type == "text"]
    header_texts = {t.geometry.text for t in texts if t.geometry.text}
    assert header_texts == {"A", "B", "C"}
    # header cells are the TOP row (row 0): y = (rows-1-0)*rowH + rowH/2
    top = [t for t in texts if t.geometry.text]
    assert all(t.geometry.y == pytest.approx(2 * 10.0 + 5.0) for t in top)
    # other cells stay empty
    assert sum(1 for t in texts if t.geometry.text == "") == 6


def test_render_table_rejects_bad_input():
    with pytest.raises(T.InvalidTemplateParams):
        T.render_table(0, 3, 10.0, 30.0)
    with pytest.raises(T.InvalidTemplateParams):
        T.render_table(3, 3, 0.0, 30.0)
    with pytest.raises(T.InvalidTemplateParams):
        T.render_table(3, 3, 10.0, 30.0, headers=["A", "B"])  # != cols
    with pytest.raises(T.InvalidTemplateParams):
        T.render_table(T.TABLE_MAX_ROWS + 1, 3, 1.0, 1.0)  # row cap


def test_render_dispatch_and_layer_contract():
    for kind, name, params, layer in [
        ("frame", "iso-5457-basic", {"pageW": 297.0, "pageH": 420.0}, "l-frame"),
        ("titleblock", "iso-7200-compact", {"origin": [297.0, 420.0]}, "l-titleblock"),
        ("titleblock", "generic-3row", {"origin": [297.0, 420.0]}, "l-titleblock"),
        ("table", "rows_x_cols", {"rows": 4, "cols": 8, "rowH": 10.0, "colW": 30.0}, "l-annotation"),
    ]:
        ents = T.render(kind, name, dict(params))
        assert ents, (kind, name)
        assert all(e.layerId == layer for e in ents)
    with pytest.raises(T.UnknownTemplate):
        T.render("nope", "x", {})


# ------------------------------------------------------------ schema layers --
def test_default_layers_include_template_layers():
    ids = {l.id for l in DEFAULT_LAYERS}
    assert {"l-main", "l-construction", "l-frame", "l-titleblock", "l-annotation"} <= ids
    by_id = {l.id: l for l in DEFAULT_LAYERS}
    assert by_id["l-frame"].name == "Frame"
    assert by_id["l-titleblock"].name == "Title block"
    assert by_id["l-annotation"].name == "Tables & annotations"
    assert all(Layer.model_validate(l.model_dump()) for l in DEFAULT_LAYERS)


def test_fresh_project_document_ships_default_layers(client, tmp_path):
    pid = _new_project(client, "Layers")
    doc = client.get(f"/api/v1/projects/{pid}/document").json()["document"]
    ids = {l["id"] for l in doc["layers"]}
    assert {"l-frame", "l-titleblock", "l-annotation"} <= ids
    # and the returned template entities validate against the native schema
    env = DocumentEnvelope.model_validate(
        {"schemaVersion": "1", "document": {
            **doc,
            "entities": [e.model_dump(mode="json")
                         for e in T.render_frame("iso-5457-basic", 297.0, 420.0)],
        }}
    )
    assert all(e.layerId == "l-frame" for e in env.document.entities)


# --------------------------------------------------------------- descriptors --
def test_get_templates_contract(client):
    r = client.get("/api/v1/templates")
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"sheetSizes", "frames", "titleBlocks", "tablePresets"}
    sizes = body["sheetSizes"]
    assert len(sizes) == 12  # A0..A5, both orientations
    for entry in sizes:
        assert set(entry) == {"a", "w", "h"}
        assert isinstance(entry["w"], (int, float)) and entry["w"] > 0
        assert isinstance(entry["h"], (int, float)) and entry["h"] > 0
    names = [s["a"] for s in sizes]
    for base in ("A0", "A4", "A5"):
        assert base in names and f"{base}-landscape" in names
    a4 = next(s for s in sizes if s["a"] == "A4")
    assert a4["w"] == 210 and a4["h"] == 297
    assert body["frames"] == ["iso-5457-basic"]
    assert body["titleBlocks"] == ["iso-7200-compact", "generic-3row"]
    assert body["tablePresets"] == [{"name": "rows_x_cols", "rows": 4, "cols": 8}]


def _render(client, pid, kind, name, params=None, page=(297.0, 420.0)):
    return client.post(
        f"/api/v1/projects/{pid}/templates/render",
        json={"kind": kind, "name": name, "pageW": page[0], "pageH": page[1],
              "params": params or {}},
    )


def test_render_endpoint_frame(client):
    pid = _new_project(client)
    r = _render(client, pid, "frame", "iso-5457-basic")
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"entities", "warnings"}
    assert body["warnings"] == []
    assert len(body["entities"]) == 8
    for dict_e in body["entities"]:
        Entity.model_validate(dict_e)


def test_render_endpoint_titleblock(client):
    pid = _new_project(client)
    for name in ("iso-7200-compact", "generic-3row"):
        r = _render(client, pid, "titleblock", name)
        assert r.status_code == 200, r.text
        body = r.json()
        texts = [e for e in body["entities"] if e["type"] == "text"]
        assert {t["geometry"]["text"] for t in texts} == {
            "TITLE", "SCALE", "DRAWN", "DATE", "SHEET"}
        assert all(e["layerId"] == "l-titleblock" for e in body["entities"])
        assert set(body) == {"entities", "warnings"}


def test_render_endpoint_table_via_preset(client):
    pid = _new_project(client)
    r = _render(client, pid, "table", "rows_x_cols",
                {"rows": 4, "cols": 8, "rowH": 10.0, "colW": 30.0})
    assert r.status_code == 200, r.text
    body = r.json()
    assert len([e for e in body["entities"] if e["type"] == "line"]) == 14
    assert len([e for e in body["entities"] if e["type"] == "text"]) == 32


def test_render_endpoint_header_row(client):
    pid = _new_project(client)
    r = _render(
        client, pid, "table", "rows_x_cols",
        {"rows": 2, "cols": 3, "rowH": 10.0, "colW": 20.0,
         "headers": ["A", "B", "C"], "origin": [0, 0]},
    )
    assert r.status_code == 200, r.text
    texts = [e for e in r.json()["entities"] if e["type"] == "text"]
    assert sorted(t["geometry"]["text"] for t in texts if t["geometry"]["text"]) == ["A", "B", "C"]


def test_render_endpoint_unknown_kind_or_name_404(client):
    pid = _new_project(client)
    r = _render(client, pid, "frame", "iso-9999-wild")
    assert r.status_code == 404
    detail = r.json()["detail"]
    assert detail["code"] == "unknown-template"
    assert detail["name"] == "iso-9999-wild"
    r = _render(client, pid, "trampoline", "x")
    assert r.status_code == 404
    assert r.json()["detail"]["code"] == "unknown-template"
    r = _render(client, pid, "table", "totally-not-a-preset", {"rows": 2, "cols": 2, "rowH": 5, "colW": 5})
    assert r.status_code == 404


def test_render_endpoint_invalid_params_422(client):
    pid = _new_project(client)
    r = _render(client, pid, "frame", "iso-5457-basic", {"pageW": 5.0, "pageH": 5.0})
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert detail["code"] == "invalid-template-params"
    # non-positive page dims -> pydantic-level 422
    r = client.post(
        f"/api/v1/projects/{pid}/templates/render",
        json={"kind": "frame", "name": "iso-5457-basic", "pageW": 0.0,
              "pageH": 297.0, "params": {}},
    )
    assert r.status_code == 422
    # zero row height
    r = _render(client, pid, "table", "rows_x_cols", {"rows": 2, "cols": 2, "rowH": 0.0, "colW": 5.0})
    assert r.status_code == 422
    assert r.json()["detail"]["code"] == "invalid-template-params"


def test_render_endpoint_unknown_project_404(client):
    r = client.get("/api/v1/projects/987654")
    assert r.status_code == 404
    r = _render(client, 987654, "frame", "iso-5457-basic")
    assert r.status_code == 404
    assert r.json()["detail"]["code"] == "project-not-found"


# --------------------------------------------------------------- pages list --
def test_list_project_pages(client, tmp_path):
    import cv2
    import numpy as np
    img = np.full((60, 80), 255, np.uint8)
    ok, buf = cv2.imencode(".png", img)
    assert ok
    pid = _new_project(client, "Pages")
    up = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("p1.png", buf.tobytes(), "image/png")},
    )
    assert up.status_code == 200, up.text
    page = up.json()["pages"][0]

    r = client.get(f"/api/v1/projects/{pid}/pages")
    assert r.status_code == 200, r.text
    rows = r.json()["pages"]
    assert len(rows) == 1
    row = rows[0]
    assert row["id"] == page["id"]
    assert row["sourceRef"].startswith("raster:")
    assert row["createdAt"] and "T" in row["createdAt"]
    assert row["meta"]["content_type"] == "image/png"
    assert row["meta"]["sha256"]
    # page still fetchable by id and both views agree
    direct = client.get(f"/api/v1/projects/{pid}/pages").json()["pages"][0]
    assert direct["id"] == page["id"]


def test_list_project_pages_empty_and_404(client):
    pid = _new_project(client, "NoPages")
    assert client.get(f"/api/v1/projects/{pid}/pages").json()["pages"] == []
    r = client.get("/api/v1/projects/424242/pages")
    assert r.status_code == 404
