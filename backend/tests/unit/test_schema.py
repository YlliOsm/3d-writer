"""Unit tests for the TraceForge native document schema v1 (SPEC §6)."""
import json

import pytest
from pydantic import ValidationError

from traceforge import schema
from traceforge.schema import SCHEMA_VERSION, DocumentEnvelope, build_demo_document, migrate_document


def test_schema_version_constant():
    assert SCHEMA_VERSION == "1"


def test_demo_document_roundtrip():
    env = build_demo_document()
    assert env.schemaVersion == SCHEMA_VERSION
    # serialize -> revalidate -> equal
    raw = env.model_dump_json()
    env2 = DocumentEnvelope.model_validate(json.loads(raw))
    assert env2.model_dump(mode="json") == env.model_dump(mode="json")


def test_demo_document_shape():
    env = build_demo_document()
    doc = env.document
    assert doc.units == "mm"
    assert doc.coordinateSystem == "drawing"
    assert doc.project.title
    assert len(doc.pages) >= 1
    assert len(doc.entities) >= 1
    assert doc.entities[0].id
    assert doc.entities[0].reviewStatus in {"pending", "approved", "rejected", "flagged"}
    for e in doc.entities:
        assert 0.0 <= e.confidence <= 1.0


def test_geometry_param_shapes_in_drawing_mm():
    env = build_demo_document()
    by_type = {e.type: e for e in env.document.entities}
    line = by_type["line"]
    assert line.geometry.type == "line" and line.geometry.x1 is not None
    circle = by_type["circle"]
    assert circle.geometry.r > 0
    arc = by_type["arc"]
    assert arc.geometry.direction in {"cw", "ccw"}
    polyline = by_type["polyline"]
    assert len(polyline.geometry.points) >= 2


def test_entity_rejects_bad_values():
    with pytest.raises(ValidationError):
        schema.Entity.model_validate({"id": "e1", "type": "circle", "geometry": {"type": "circle", "cx": 0, "cy": 0, "r": -3}})
    with pytest.raises(ValidationError):
        schema.Entity.model_validate({"id": "e1", "type": "circle", "geometry": {"type": "circle", "cx": 0, "cy": 0, "r": 5, "confidence": 2.0}})
    with pytest.raises(ValidationError):
        schema.Entity.model_validate({"id": "e1", "type": "hexagon", "geometry": {"type": "point", "x": 0, "y": 0}})
    # arc direction must be cw|ccw
    with pytest.raises(ValidationError):
        schema.Entity.model_validate(
            {"id": "e1", "type": "arc", "geometry": {"type": "arc", "cx": 0, "cy": 0, "r": 5, "startAngleDeg": 0, "endAngleDeg": 90, "direction": "neither"}}
        )


def test_entity_type_geometry_mismatch_rejected():
    with pytest.raises(ValidationError):
        schema.Entity.model_validate(
            {"id": "e1", "type": "line", "geometry": {"type": "circle", "cx": 0, "cy": 0, "r": 5}}
        )


def test_constraint_validation():
    env = build_demo_document()
    assert env.document.constraints, "demo should include a constraint"
    with pytest.raises(ValidationError):
        schema.Constraint.model_validate({"id": "c1", "type": "teleport", "entityIds": ["e1"]})
    with pytest.raises(ValidationError):
        schema.Constraint.model_validate({"id": "c1", "type": "coincident", "entityIds": []})
    schema.Constraint.model_validate(
        {"id": "c1", "type": "radius", "entityIds": ["e1"], "parameter": {"radius": 8}, "status": "driving"}
    )


def test_dimension_validation():
    with pytest.raises(ValidationError):
        schema.Dimension.model_validate({"id": "d1", "type": "slug", "position": {"x": 0, "y": 0}})
    dim = schema.Dimension.model_validate(
        {
            "id": "d1",
            "type": "linear",
            "parsedValue": 150.0,
            "unit": "mm",
            "position": {"x": 1, "y": 2},
            "associatedEntityIds": ["e1", "e2"],
            "confidence": 0.9,
            "verified": True,
            "status": "driving",
            "rawOcrText": "150",
        }
    )
    assert dim.verified is True


def test_machine_profile_shape_ported_from_3dwriter():
    env = build_demo_document()
    assert env.document.machineProfiles, "demo should include a bundled machine profile"
    prof = env.document.machineProfiles[0]
    assert prof.source in {"bundled", "custom", "document"}
    m = prof.machine
    for f in ("bedWidth", "bedHeight", "margin", "safeZ", "drawZ", "travelRate", "drawRate", "origin", "penUpCommand", "penDownCommand"):
        assert hasattr(m, f), f"3d-writer MachineConfig field missing: {f}"
    assert m.origin in {"bottom-left", "top-left"}


def test_document_project_metadata():
    env = build_demo_document()
    p = env.document.project
    assert p.defaultUnits == "mm"
    assert p.createdAt <= p.updatedAt
    assert isinstance(p.pageDims, list) and p.pageDims
    assert isinstance(p.sourceRefs, list)
    assert isinstance(p.revisionHistory, list)


def test_calibration_and_rectification_stored_on_page():
    env = build_demo_document()
    page = env.document.pages[0]
    assert page.rectification is not None
    mat = page.rectification.matrix3x3
    assert len(mat) == 3 and all(len(r) == 3 for r in mat)
    assert page.calibration is not None
    assert page.calibration.basis in {"vector", "anisotropic"}
    assert page.calibration.references
    ref = page.calibration.references[0]
    assert len(ref.endpointsApx) == 2 and len(ref.endpointsBpx) == 2
    assert ref.declaredValueMm > 0


def test_stable_ids_unique_document_validator():
    env = build_demo_document()
    doc = env.document.model_copy(deep=True)
    dup = doc.entities[0].model_copy()
    doc.entities.append(dup)
    with pytest.raises(ValidationError):
        schema.Document.model_validate(doc.model_dump())


def test_migrate_doc_hook_stub():
    ok = build_demo_document().model_dump(mode="json")
    assert migrate_document(ok) == ok
    with pytest.raises(ValueError):
        migrate_document({"schemaVersion": "2", "document": {}})
    with pytest.raises(ValueError):
        migrate_document({"document": {}})  # missing version entirely


# ----------------------------------------------------- regression: FX-B 9 ---
# T2-F6: unique-id validation used ids.count(i) inside a comprehension
# (O(n^2) CPU-DoS vector on PUT /document). Set-based now: 5k entities must
# validate in < 100ms and duplicates must still be rejected.
def _envelope_payload(n_entities: int) -> dict:
    from datetime import datetime, timezone

    ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    doc = schema.Document(
        units="mm",
        project=schema.Project(id="p1", title="Bench", createdAt=ts, updatedAt=ts),
        layers=[schema.Layer(id="l1", name="Main", kind="main")],
        entities=[
            schema.Entity(id=f"e{i}", type="line",
                          geometry=schema.LineGeometry(type="line", x1=0, y1=0, x2=1, y2=1),
                          layerId="l1")
            for i in range(n_entities)
        ],
    )
    return {"document": doc.model_dump(mode="json")}


def test_unique_id_validation_5k_entities_under_100ms():
    import time

    payload = _envelope_payload(5000)
    t0 = time.perf_counter()
    DocumentEnvelope.model_validate(payload)
    elapsed_ms = (time.perf_counter() - t0) * 1000
    assert elapsed_ms < 100.0, f"5k-entity validation took {elapsed_ms:.1f}ms (O(n^2) regression?)"


def test_duplicate_stable_ids_still_rejected():
    payload = _envelope_payload(3)
    payload["document"]["entities"][1]["id"] = payload["document"]["entities"][0]["id"]
    with pytest.raises(ValidationError, match="duplicate stable ids"):
        DocumentEnvelope.model_validate(payload)


# ---------------------------------------------------- regression: FX-B 11 ---
# T3: processingHistory / editedHistory must cap at 200 entries (newest kept).
def test_processing_history_capped_at_200():
    events = [schema.ProcessingEvent(stage=f"stage-{i}") for i in range(250)]
    page = schema.SourcePage(
        id="pg1", ref="raster:x.png",
        originalDims=schema.Dims(w=100, h=100), rasterDims=schema.Dims(w=100, h=100),
        processingHistory=events,
    )
    kept = page.processingHistory
    assert len(kept) == schema.HISTORY_MAX_ENTRIES == 200
    # newest kept: the last appended stage id survives, the earliest are dropped
    assert kept[-1].stage == "stage-249"
    assert kept[0].stage == "stage-50"


def test_edited_history_capped_at_200():
    prov = schema.Provenance(edited=True, editedHistory=[f"edit-{i}" for i in range(305)])
    assert len(prov.editedHistory) == 200
    assert prov.editedHistory[-1] == "edit-304"
    assert prov.editedHistory[0] == "edit-105"
