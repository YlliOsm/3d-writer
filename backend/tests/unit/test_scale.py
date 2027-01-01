"""Consensus scale engine + scale-consensus endpoint tests (LANE R3-SCALE).

Engine (brief deliverable A tests):
  - 5 agreeing references at 0.5 px/mm + 1 outlier at 0.62 ->
    confirmed 0.5, residual <= 0.5 %, outlier listed as a rejected reference.
  - two disagreeing multi-reference clusters -> ambiguous.
  - a single reference -> unresolved ("too few references"), never confirmed.
  - anisotropy: x/y consensuses differing > 2 % -> not auto-confirmed,
    "anisotropic-scale" warning with a split x/y report.
  - the DPI-only dead end: magnitude-only records (or none) without frame
    dims -> unresolved (assert NOT confirmed - the SPEC red line).
  - frame channel (pageDims mm vs drawn frame px) as a second reference.
Endpoint (deliverable B surface): typed 404 unknown page, 422 malformed
body, 200 thin decision block (no persistence).
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from traceforge.app import create_app
from traceforge.config import Settings
from traceforge.processing import scale as scale_engine
from traceforge.processing.scale import decide_scale


# ------------------------------------------------------------------ helpers --
def _record(
    rid: str,
    magnitude: float,
    measured_px: float | None,
    *,
    conf: float = 0.95,
    kind: str = "extension",
    box: tuple[float, float, float, float] = (0.0, 0.0, 100.0, 20.0),
    entity_id: str | None = "C0001",
) -> dict:
    """One frozen-schema DimensionRecord (wide default box -> x-axis text)."""
    return {
        "id": rid,
        "text": str(magnitude),
        "conf": conf,
        "box": list(box),
        "value": {"magnitude": magnitude, "unit": "mm"},
        "parsing": "plain",
        "associations": [
            {"entityId": entity_id, "measuredPx": measured_px, "kind": kind}
        ],
        "evidence": {"tokenOverlap": 0.8, "axisCoincidence": 0.9},
    }


def _agreeing_set(scale: float = 0.5, outlier_scale: float | None = 0.62) -> list[dict]:
    ids = [f"D{i:04d}" for i in range(5)] + (["D0005"] if outlier_scale else [])
    magnitude = 100.0
    return [
        _record(rid, magnitude, scale * magnitude if rid != "D0005" else (outlier_scale or 0.5) * magnitude)
        for rid in ids
    ]


# ----------------------------------------------------------- engine: confirmed --
def test_confirmed_consensus_with_one_outlier():
    records = _agreeing_set(scale=0.5, outlier_scale=0.62)
    decision = decide_scale(records)
    assert decision["state"] == "confirmed"
    assert decision["pxPerMm"] == pytest.approx(0.5)
    assert decision["agreementCount"] == 5
    assert decision["residualPct"] <= 0.5
    rejected = decision.get("rejected") or []
    rejected_scales = [entry["pxPerMm"] for entry in rejected]
    assert any(
        pytest.approx(0.62) == value for value in rejected_scales
    ), f"outlier must be listed as a rejected reference: {rejected}"
    rejected_refs = [ref for entry in rejected for ref in entry["references"]]
    assert "D0005" in rejected_refs


def test_confirmed_scale_is_deterministic():
    records = _agreeing_set()
    first = decide_scale(records)
    second = decide_scale(list(reversed(records)))
    assert first == second


# ------------------------------------------------------------ engine: ambiguous --
def test_two_disagreeing_clusters_state_ambiguous():
    records = [
        _record("D0000", 100.0, 40.0),  # 0.40 px/mm
        _record("D0001", 200.0, 80.0),  # 0.40 px/mm
        _record("D0002", 100.0, 60.0),  # 0.60 px/mm
        _record("D0003", 200.0, 120.0),  # 0.60 px/mm
    ]
    decision = decide_scale(records)
    assert decision["state"] == "ambiguous"
    candidates = decision["candidates"]
    assert len(candidates) == 2
    assert {entry["count"] for entry in candidates} == {2}
    scales = [entry["pxPerMm"] for entry in candidates]
    assert any(pytest.approx(0.4) == value for value in scales)
    assert any(pytest.approx(0.6) == value for value in scales)
    assert "pxPerMm" not in decision  # nothing auto-applicable


# ----------------------------------------------------------- engine: unresolved --
def test_single_reference_is_unresolved_never_confirmed():
    records = [_record("D0000", 100.0, 50.0)]
    decision = decide_scale(records)
    assert decision["state"] == "unresolved"
    assert "too few references" in decision["reason"]
    assert decision["state"] != "confirmed"
    # the lone reference stays attached for rendering
    scales = [entry["pxPerMm"] for entry in decision.get("candidates", [])]
    assert any(pytest.approx(0.5) == value for value in scales)


# --------------------------------------------------------- engine: anisotropy --
def test_anisotropic_axes_split_into_report_not_auto_confirmed():
    wide = (0.0, 0.0, 100.0, 20.0)  # x-axis text
    tall = (0.0, 0.0, 20.0, 100.0)  # y-axis text
    records = [
        _record("D0000", 100.0, 200.0, box=wide),  # x: 2.0 px/mm
        _record("D0001", 100.0, 200.0, box=wide),
        _record("D0002", 100.0, 210.0, box=tall),  # y: 2.1 px/mm (> 2 % apart)
        _record("D0003", 100.0, 210.0, box=tall),
    ]
    decision = decide_scale(records)
    assert decision["state"] == "ambiguous"
    assert decision["warnings"] == ["anisotropic-scale"]
    assert scale_engine.ANISOTROPIC_WARNING in decision["warnings"]
    axes = decision["axes"]
    assert axes["x"]["state"] == "confirmed"
    assert axes["x"]["pxPerMm"] == pytest.approx(2.0)
    assert axes["y"]["state"] == "confirmed"
    assert axes["y"]["pxPerMm"] == pytest.approx(2.1)
    assert "pxPerMm" not in decision  # no single auto-confirmed scale


def test_quiet_anisotropy_below_threshold_merges_to_confirmed():
    wide = (0.0, 0.0, 100.0, 20.0)
    tall = (0.0, 0.0, 20.0, 100.0)
    records = [
        _record("D0000", 100.0, 200.0, box=wide),  # x: 2.0
        _record("D0001", 100.0, 200.0, box=wide),
        _record("D0002", 100.0, 201.2, box=tall),  # y: 2.012 (< 2 % apart)
    ]
    decision = decide_scale(records)
    # the 0.5 % band splits them into two clusters, but the rival has only one
    # reference and the axis diff is under the 2 % guard -> confirmed x scale
    assert decision["state"] == "confirmed"
    assert decision["pxPerMm"] == pytest.approx(2.0)
    assert decision["agreementCount"] == 2


# ------------------------------------------------------------- engine: red line --
def test_dpi_only_records_never_resolve():
    # magnitude-only records (no association measuredPx) + no frame dims:
    # exactly the DPI-only posture -> unresolvable, and importantly never confirmed
    records = [
        _record("D0000", 100.0, None, entity_id=None),
        _record("D0001", 48.0, None, entity_id=None),
    ]
    decision = decide_scale(records)
    assert decision["state"] == "unresolved"
    assert decision["state"] != "confirmed"
    reason = decision["reason"]
    assert "dpi" in reason.lower()
    assert "no scale references" in reason.lower() or "references" in reason.lower()


def test_engine_has_no_dpi_input():
    import inspect

    signature = inspect.signature(decide_scale)
    assert "dpi" not in signature.parameters


def test_scale_module_does_not_import_convert():
    # the lane constraint: compile against the frozen schema ALONE, no convert.py
    import inspect

    source = inspect.getsource(scale_engine)
    for line in source.splitlines():
        stripped = line.strip()
        if stripped.startswith(("import ", "from ")):
            assert "convert" not in stripped


# --------------------------------------------------------- engine: frame channel --
def test_frame_channel_agrees_and_joins_the_consensus():
    records = _agreeing_set(scale=0.5, outlier_scale=None)
    # A4 landscape sheet: 148.5 px / 297 mm -> x 0.5, 105 px / 210 mm -> y 0.5
    decision = decide_scale(
        records,
        page_dims_mm={"w": 297.0, "h": 210.0},
        frame_px={"w": 148.5, "h": 105.0},
    )
    assert decision["state"] == "confirmed"
    assert decision["pxPerMm"] == pytest.approx(0.5)
    # the two frame references join the five agreeing text references
    assert decision["agreementCount"] == 7


def test_frame_channel_disagreement_is_a_rival_cluster_not_noise():
    records = _agreeing_set(scale=0.5, outlier_scale=None)
    # committed frame says 0.4 px/mm on both axes: a genuine disagreement
    decision = decide_scale(
        records,
        page_dims_mm={"w": 297.0, "h": 210.0},
        frame_px={"w": 118.8, "h": 84.0},
    )
    assert decision["state"] == "ambiguous"
    candidates = decision["candidates"]
    assert candidates[0]["pxPerMm"] == pytest.approx(0.5)  # modal: the text pool
    assert candidates[0]["count"] == 5
    assert any(pytest.approx(0.4) == entry["pxPerMm"] for entry in candidates[1:])


def test_frame_only_two_axes_agree_to_confirmed():
    decision = decide_scale(
        None,
        page_dims_mm={"w": 297.0, "h": 210.0},
        frame_px={"w": 594.0, "h": 420.0},
    )
    assert decision["state"] == "confirmed"
    assert decision["pxPerMm"] == pytest.approx(2.0)
    assert decision["agreementCount"] == 2


def test_frame_channel_anisotropic_same_guard():
    # committed pageDims + a frame whose x and y ratios disagree, backed up by
    # text references so BOTH axes reach a confirmed consensus:
    #   x: 2 text refs @2.0 + frame x 594/297 = 2.0   -> x confirmed 2.0
    #   y: 2 text refs @1.905 + frame y 400/210 ~ 1.905 -> y confirmed 1.905
    # (1.905 vs 1.90476 is inside the 0.5 % band) -> x/y differ ~5 % > 2 %
    wide = (0.0, 0.0, 100.0, 20.0)
    tall = (0.0, 0.0, 20.0, 100.0)
    records = [
        _record("D0000", 100.0, 200.0, box=wide),
        _record("D0001", 100.0, 200.0, box=wide),
        _record("D0002", 100.0, 190.5, box=tall),
        _record("D0003", 100.0, 190.5, box=tall),
    ]
    decision = decide_scale(
        records,
        page_dims_mm={"w": 297.0, "h": 210.0},
        frame_px={"w": 594.0, "h": 400.0},
    )
    assert decision["state"] == "ambiguous"
    assert decision["warnings"] == ["anisotropic-scale"]
    axes = decision["axes"]
    assert axes["x"]["state"] == "confirmed"
    assert axes["x"]["pxPerMm"] == pytest.approx(2.0)
    assert axes["y"]["state"] == "confirmed"
    assert axes["y"]["pxPerMm"] == pytest.approx(1.905, rel=1e-3)


# ------------------------------------------------------------------ endpoint --
@pytest.fixture()
def settings(tmp_path):
    return Settings(db_path=tmp_path / "scale.db", data_dir=tmp_path / "scale-data")


@pytest.fixture()
def client(settings):
    app = create_app(settings)
    with TestClient(app) as c:
        yield c


def _upload_page(client: TestClient) -> tuple[int, int]:
    """Create a project + one blank page; returns (project_id, page_id)."""
    import cv2
    import numpy as np

    img = np.full((64, 64), 255, np.uint8)
    ok, buf = cv2.imencode(".png", img)
    assert ok
    r = client.post("/api/v1/projects", json={"title": "Scale"})
    assert r.status_code == 200, r.text
    pid = r.json()["id"]
    r = client.post(
        f"/api/v1/projects/{pid}/pages",
        files={"files": ("blank.png", buf.tobytes(), "image/png")},
    )
    assert r.status_code == 200, r.text
    return pid, r.json()["pages"][0]["id"]


def test_scale_consensus_endpoint_returns_thin_decision(client):
    _, page_id = _upload_page(client)
    r = client.post(
        f"/api/v1/pages/{page_id}/scale-consensus",
        json={"records": _agreeing_set()},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["pageId"] == page_id
    decision = body["decision"]
    assert decision["state"] == "confirmed"
    assert decision["pxPerMm"] == pytest.approx(0.5)
    assert decision["agreementCount"] == 5
    assert decision["residualPct"] <= 0.5


def test_scale_consensus_endpoint_no_persistence(client):
    pid, page_id = _upload_page(client)
    payload = {"records": [_record("D0000", 100.0, None, entity_id=None)]}
    r = client.post(f"/api/v1/pages/{page_id}/scale-consensus", json=payload)
    assert r.status_code == 200
    assert r.json()["decision"]["state"] == "unresolved"
    # the decision lives only in the response: no job record was created and a
    # re-run of the same input returns the identical (pure) decision block
    jobs = client.get(f"/api/v1/projects/{pid}/jobs").json()
    assert not any(jobs.values()), f"scale-consensus must not persist jobs: {jobs}"
    r2 = client.post(f"/api/v1/pages/{page_id}/scale-consensus", json=payload)
    assert r2.json() == r.json()  # pure: same input -> same decision


def test_scale_consensus_endpoint_unknown_page_404_typed(client):
    r = client.post("/api/v1/pages/123456/scale-consensus", json={"records": []})
    assert r.status_code == 404
    assert r.json()["detail"]["code"] == "page-not-found"


def test_scale_consensus_endpoint_malformed_body_422(client):
    _, page_id = _upload_page(client)
    r = client.post(f"/api/v1/pages/{page_id}/scale-consensus", json={"records": "not-a-list"})
    assert r.status_code == 422
    r = client.post(
        f"/api/v1/pages/{page_id}/scale-consensus",
        json={"records": [], "framePx": {"w": -1, "h": 0}},
    )
    assert r.status_code == 422
    raw = client.post(
        f"/api/v1/pages/{page_id}/scale-consensus",
        content=b"{not json", headers={"Content-Type": "application/json"},
    )
    assert raw.status_code == 422
