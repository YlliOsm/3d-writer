"""Unit tests for S5-candidates -> native-schema compile (LANE R1-compile).

Contract under test (docs/LANE-R1-COMPILE.md):
``compile_candidates(candidates: dict[str, list], *, source_page_id: str,
scale: ScaleInfo | None = None) -> CompileResult`` with an ISO-conformant
layer set, deterministic stable ids, provenance payloads, reviewStatus
always "pending", and schema round-trippable entity dicts.
"""
from __future__ import annotations

from datetime import datetime, timezone

import pytest

from traceforge.processing.compile import ScaleInfo, compile_candidates
from traceforge.schema import (Document, DocumentEnvelope, Dims, Entity, Layer,
                               Project, SourcePage)

NOW = datetime.now(timezone.utc).replace(microsecond=0)


# --------------------------------------------------------------- fixtures ---
def a_line(p1=(0.0, 0.0), p2=(100.0, 0.0), styleClass="solid", **extra):
    return {
        "type": "line",
        "p1": list(p1),
        "p2": list(p2),
        "length": 100.0,
        "angleDeg": 0.0,
        "styleClass": styleClass,
        "evidencePoints": [[0.0, 0.0], [100.0, 0.0]],
        **extra,
    }


def a_circle(cx=200.0, cy=200.0, r=30.0, confidence=0.9, residualRms=0.4,
             coverageDeg=360.0, **extra):
    return {
        "type": "circle",
        "cx": cx,
        "cy": cy,
        "r": r,
        "confidence": confidence,
        "residualRms": residualRms,
        "coverageDeg": coverageDeg,
        "evidencePoints": [[170.0, 200.0], [230.0, 200.0]],
        **extra,
    }


def an_arc(cx=300.0, cy=300.0, r=10.0, startAngleDeg=0.0, endAngleDeg=90.0,
           sweepDeg=90.0, kind="shorter", confidence=0.8, residualRms=0.2, **extra):
    return {
        "type": "arc",
        "cx": cx,
        "cy": cy,
        "r": r,
        "startAngleDeg": startAngleDeg,
        "endAngleDeg": endAngleDeg,
        "sweepDeg": sweepDeg,
        "kind": kind,
        "confidence": confidence,
        "residualRms": residualRms,
        "evidencePoints": [[310.0, 300.0], [300.0, 310.0]],
        **extra,
    }


def mixed_candidates():
    return {
        "lines": [a_line(), a_line(p1=(0.0, 50.0), p2=(80.0, 50.0), styleClass="dashed"),
                  a_line(p1=(0.0, 100.0), p2=(120.0, 100.0), styleClass="dash-dot"),
                  a_line(p1=(0.0, 150.0), p2=(60.0, 150.0), styleClass="dot")],
        "circles": [a_circle()],
        "arcs": [an_arc()],
    }


# ------------------------------------------------------------ ScaleInfo -----
class TestScaleInfo:
    def test_fields_and_defaults(self):
        s = ScaleInfo()
        assert s.pxPerMm is None
        assert s.verified is False
        assert s.uncertaintyPct is None

    def test_negative_pxpermm_rejected(self):
        with pytest.raises(ValueError):
            ScaleInfo(pxPerMm=-0.1, verified=True)


# ----------------------------------------------------- shape / tolerance ----
class TestShape:
    def test_empty_input(self):
        result = compile_candidates({}, source_page_id="p1")
        assert result.entities == []
        assert result.units == "px"
        assert result.warnings and all(isinstance(w, str) for w in result.warnings)

    def test_missing_keys_treated_empty(self):
        result = compile_candidates({"circles": [a_circle()]}, source_page_id="p1")
        assert len(result.entities) == 1
        assert result.entities[0]["type"] == "circle"

    def test_unknown_keys_ignored(self):
        result = compile_candidates({"lines": [a_line()], "blobs": [1, 2, 3]}, source_page_id="p1")
        assert len(result.entities) == 1

    def test_malformed_candidates_dropped_with_warning(self):
        result = compile_candidates(
            {"lines": [a_line(), {"type": "line", "p1": [0, 0]}], "circles": [], "arcs": []},
            source_page_id="p1")
        assert len(result.entities) == 1
        assert "malformed line candidate(s): 1" in "\n".join(result.warnings) or any(
            "malformed" in w and "1" in w for w in result.warnings)


# ------------------------------------------------------------ layer code ----
class TestLayerMapping:
    def test_line_style_to_layer(self):
        result = compile_candidates(mixed_candidates(), source_page_id="p1")
        by_layer = {}
        for e in result.entities:
            if e["type"] == "line":
                by_layer[e["layerId"]] = e
        assert set(by_layer) == {"visible", "hidden", "center", "construction"}
        assert by_layer["visible"]["stroke"]["dash"] == "solid"
        assert by_layer["hidden"]["stroke"]["dash"] == "dash"
        assert by_layer["center"]["stroke"]["dash"] == "dashdot"
        assert by_layer["construction"]["stroke"]["dash"] == "dot"
        # dot lines are construction geometry per SPEC §7 layers
        assert by_layer["construction"].get("construction", False) is True
        assert by_layer["visible"].get("construction", False) is False

    def test_circles_and_arcs_visible_with_dash_carried(self):
        result = compile_candidates(
            {"circles": [a_circle(), a_circle(cx=500.0, styleClass="dashed")],
             "arcs": [an_arc(styleClass="dash-dot")]},
            source_page_id="p1")
        ents = [e for e in result.entities if e["type"] in ("circle", "arc")]
        assert all(e["layerId"] == "visible" for e in ents)
        dash_by_id = {e["id"]: e["stroke"]["dash"] for e in ents}
        assert set(dash_by_id.values()) == {"dash", "dashdot", "solid"}

    def test_iso_layers_emitted_as_schema_layer_dicts(self):
        result = compile_candidates(mixed_candidates(), source_page_id="p1")
        ids = [l["id"] for l in result.layers]
        assert ids == ["visible", "hidden", "center", "dimension", "hatch",
                       "text", "title-block", "construction"]
        layers = [Layer.model_validate(l) for l in result.layers]

# -------------------------------------------------------- ids / provenance --
class TestIdsAndProvenance:
    def test_deterministic_stable_ids(self):
        a = compile_candidates(mixed_candidates(), source_page_id="p1")
        b = compile_candidates(mixed_candidates(), source_page_id="p1")
        ids_a = [e["id"] for e in a.entities]
        assert ids_a == [e["id"] for e in b.entities]
        # key order in the candidates dict must not matter
        keys = dict(list(mixed_candidates().items())[::-1])
        assert [e["id"] for e in a.entities] == [
            e["id"] for e in compile_candidates(keys, source_page_id="p1").entities]

    def test_id_format_and_uniqueness_and_order(self):
        result = compile_candidates(mixed_candidates(), source_page_id="p1")
        ids = [e["id"] for e in result.entities]
        import re
        assert all(re.fullmatch(r"C[0-9a-f]{4,}", i) for i in ids)
        assert len(set(ids)) == len(ids)
        assert [e["type"] for e in result.entities] == [
            "line", "line", "line", "line", "circle", "arc"]

    def test_provenance_payload(self):
        result = compile_candidates({"circles": [a_circle()]}, source_page_id="page-x")
        e = result.entities[0]
        ev = result.provenance[e["id"]]
        assert ev["sourcePageId"] == "page-x"
        assert ev["evidencePoints"] == [[170.0, 200.0], [230.0, 200.0]]
        assert ev["method"] == "auto-detection"
        assert ev["detectorStage"] == "circles"
        assert ev["residualRms"] == 0.4
        assert ev["coverageDeg"] == 360.0
        # schema-visible source-px link + provenance origin
        assert e["sourceEvidence"]["pageId"] == "page-x"
        assert e["sourceEvidence"]["pixelRef"] == [170.0, 200.0]
        assert e["provenance"]["origin"] == "detect"

    def test_line_provenance_detector_stage(self):
        result = compile_candidates({"lines": [a_line()]}, source_page_id="p1")
        ev = result.provenance[result.entities[0]["id"]]
        assert ev["detectorStage"] == "lines"
        assert "residualRms" not in ev          # absent stays absent
        assert "coverageDeg" not in ev

    def test_review_status_and_confidence(self):
        result = compile_candidates({"circles": [a_circle(confidence=0.9)]}, source_page_id="p1")
        e = result.entities[0]
        assert e["reviewStatus"] == "pending"
        assert e["confidence"] == 0.9

    def test_missing_confidence_omitted(self):
        result = compile_candidates({"lines": [a_line()]}, source_page_id="p1")
        e = result.entities[0]
        assert "confidence" not in e            # schema default kicks in (friction)
        assert result.provenance[e["id"]]["confidence"] is None


# ------------------------------------------------------------- filters ------
class TestFilters:
    def test_zero_length_lines_dropped(self):
        result = compile_candidates(
            {"lines": [a_line(), a_line(p1=(5.0, 5.0), p2=(5.5, 5.0))], "circles": [], "arcs": []},
            source_page_id="p1")
        assert len(result.entities) == 1
        assert any("zero-length" in w and "1" in w for w in result.warnings)

    def test_radius_bounds_dropped(self):
        result = compile_candidates(
            {"lines": [], "circles": [a_circle(r=1.0), a_circle(cx=1500.0, cy=1500.0, r=100000.0)],
             "arcs": [an_arc()]},
            source_page_id="p1")
        assert len(result.entities) == 1
        assert result.entities[0]["type"] == "arc"
        warnings = "\n".join(result.warnings)
        assert "tiny-radius" in warnings and "1" in warnings
        assert "oversized-radius" in warnings and "1" in warnings


# ---------------------------------------------------- units and scaling -----
class TestUnitsAndScale:
    def test_missing_scale_keeps_px_and_warns(self):
        result = compile_candidates(mixed_candidates(), source_page_id="p1")
        assert result.units == "px"
        e = result.entities[0]
        assert e["geometry"]["x1"] == a_line()["p1"][0]
        assert result.provenance[e["id"]]["requiresCalibration"] is True
        assert any("missing-scale" in w for w in result.warnings)
        assert any("require calibration" in w for w in result.warnings)

    def test_scale_with_none_pxpermm_same_as_none(self):
        r1 = compile_candidates(mixed_candidates(), source_page_id="p1")
        r2 = compile_candidates(mixed_candidates(), source_page_id="p1",
                                scale=ScaleInfo(pxPerMm=None, verified=True))
        assert r1.entities == r2.entities
        assert r1.warnings == r2.warnings
        assert r2.units == "px"

    def test_mm_scale_rounded_three_decimals_evidence_stays_px(self):
        scale = ScaleInfo(pxPerMm=0.5, verified=True, uncertaintyPct=2.0)
        result = compile_candidates(mixed_candidates(), source_page_id="p1", scale=scale)
        assert result.units == "mm"
        line_ent = result.entities[0]
        circle_ent = result.entities[4]
        assert line_ent["geometry"]["x2"] == pytest.approx(50.0)
        assert circle_ent["geometry"]["r"] == pytest.approx(15.0)
        # rounding to 3 decimals
        assert all(round(v, 3) == v for ent in result.entities
                   for v in _geometry_coords(ent))
        # evidence points remain SOURCE PIXELS (SPEC: source-px links preserved)
        ev = result.provenance[line_ent["id"]]
        assert ev["evidencePoints"] == line_ent["sourceEvidence"]["pixelRef"] or \
            ev["evidencePoints"] == a_line()["evidencePoints"]
        assert ev["requiresCalibration"] is False
        assert ev["units"] == "mm"

    def test_unverified_scale_warns(self):
        scale = ScaleInfo(pxPerMm=0.5, verified=False)
        result = compile_candidates(mixed_candidates(), source_page_id="p1", scale=scale)
        assert result.units == "mm"
        assert any("unverified-scale" in w for w in result.warnings)
        assert not any("missing-scale" in w for w in result.warnings)

    def test_verified_scale_no_scale_warnings(self):
        scale = ScaleInfo(pxPerMm=0.5, verified=True)
        result = compile_candidates(mixed_candidates(), source_page_id="p1", scale=scale)
        warnings = "\n".join(result.warnings)
        assert "missing-scale" not in warnings
        assert "unverified-scale" not in warnings


# --------------------------------------------------------- low confidence ---
class TestConfidenceWarning:
    def test_low_confidence_counted(self):
        result = compile_candidates(
            {"lines": [a_line()], "circles": [a_circle(confidence=0.3)],
             "arcs": [an_arc(confidence=0.85)]},
            source_page_id="p1")
        msg = [w for w in result.warnings if "confidence < 0.5" in w][0]
        assert "1 of 3" in msg
        assert "no reported confidence" in msg

    def test_all_high_confidence_still_lists_zero(self):
        result = compile_candidates({"circles": [a_circle(confidence=0.9)]}, source_page_id="p1")
        msg = [w for w in result.warnings if "confidence < 0.5" in w][0]
        assert "0 of 1" in msg


# ------------------------------------------------------ schema round-trip ---
def _geometry_coords(entity):
    geom = {k: v for k, v in entity["geometry"].items() if k != "type"}
    return [v for v in geom.values() if isinstance(v, int | float)]


class TestSchemaRoundTrip:
    def test_entities_validate_against_schema_model(self):
        result = compile_candidates(mixed_candidates(), source_page_id="page-1")
        for e in result.entities:
            Entity.model_validate(e)

    def test_full_document_roundtrip(self):
        result = compile_candidates(mixed_candidates(), source_page_id="page-1")
        page = SourcePage(id="page-1", ref="raster:test/page-1.png",
                          originalDims=Dims(w=595.3, h=841.7),
                          rasterDims=Dims(w=1240, h=1754))
        project = Project(id="proj-1", title="t", createdAt=NOW, updatedAt=NOW)
        doc = Document(units=result.units, sourcePageId="page-1", project=project,
                       pages=[page], layers=list(result.layers), entities=list(result.entities))
        DocumentEnvelope(schemaVersion="1", document=doc)

    def test_mm_scaled_entities_roundtrip(self):
        result = compile_candidates(mixed_candidates(), source_page_id="page-1",
                                    scale=ScaleInfo(pxPerMm=0.4, verified=True))
        for e in result.entities:
            Entity.model_validate(e)
