"""Project/document/page endpoints (SPEC §9 v1 API)."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Literal

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response, JSONResponse

from pydantic import BaseModel, Field

from ..config import UPLOADED_MAGIC_BYTES
from ..processing import geometry_graph
from ..processing.constraints import (
    CONSTRAINT_ENTITY_LIMIT,
    candidates_from_native_entities,
    constraint_hypotheses,
    rekey_result_native_ids,
    unit_tolerances,
)
from ..processing.ingestion import MAX_PAGE_EDGE_PT, MAX_RENDER_PX
from ..processing.iso_checks import run_iso_checks
from ..processing.pipeline_jobs import CONVERT_KIND
from ..processing.scale import decide_scale
from ..schema import (
    SCHEMA_VERSION,
    Document,
    Project,
    SourcePage,
    DocumentEnvelope,
    DEFAULT_LAYERS,
    migrate_document,
)
from ..store import StaleVersionError, Store

projects_router = APIRouter(prefix="/projects", tags=["projects"])
pages_router = APIRouter(prefix="/pages", tags=["pages"])


class CreateProject(BaseModel):
    title: str = Field(min_length=1)


class PutDocument(BaseModel):
    expectedVersion: int = Field(ge=1)
    document: dict[str, Any]


def _store(request: Request) -> Store:
    return request.app.state.store


def _default_document_row(request: Request, project_id: str, title: str) -> dict:
    """Empty-but-valid v1 envelope for a newly created project."""
    now = datetime.now(timezone.utc).replace(microsecond=0)
    envelope = DocumentEnvelope(
        schemaVersion=SCHEMA_VERSION,
        document=Document(
            project=Project(id=project_id, title=title, createdAt=now, updatedAt=now),
            # LANE RT-BACK: fresh documents ship with the default layer set
            # (template kit layers l-frame / l-titleblock / l-annotation included).
            layers=[l.model_copy(deep=True) for l in DEFAULT_LAYERS],
        ),
    )
    return envelope.model_dump(mode="json")


# ----------------------------------------------------------------- projects --
@projects_router.post("")
def create_project(payload: CreateProject, request: Request):
    store = _store(request)
    pid = store.create_project(payload.title)
    document = _default_document_row(request, str(pid), payload.title)
    store.put_document(pid, document)
    return store.get_project(pid)


@projects_router.get("")
def list_projects(request: Request):
    return _store(request).list_projects()


@projects_router.get("/{project_id}")
def get_project(project_id: int, request: Request):
    row = _store(request).get_project(project_id)
    if not row:
        raise HTTPException(404, "project not found")
    return row


@projects_router.delete("/{project_id}", status_code=204)
def delete_project(project_id: int, request: Request):
    if not _store(request).delete_project(project_id):
        raise HTTPException(404, "project not found")
    return Response(status_code=204)


# ---------------------------------------------------------------- documents --
@projects_router.get("/{project_id}/document")
def get_document(project_id: int, request: Request):
    store = _store(request)
    project = store.get_project(project_id)
    if not project:
        raise HTTPException(404, "project not found")
    doc = store.get_document(project_id)
    if doc is None:
        payload = _default_document_row(request, str(project_id), project["title"])
        version = store.put_document(project_id, payload)
        doc = {"version": version, "payload": payload}
    body = doc["payload"]
    return {
        "project_id": project_id,
        "schemaVersion": body.get("schemaVersion", SCHEMA_VERSION),
        "version": doc["version"],
        "document": body["document"],
    }


def put_document(project_id: int, payload: PutDocument, request: Request):
    store = _store(request)
    if not store.get_project(project_id):
        raise HTTPException(404, "project not found")
    # Native-schema validation happens first; unknown schemaVersion -> 422.
    incoming_version = payload.document.get("schemaVersion", SCHEMA_VERSION)
    try:
        migrate_document({"schemaVersion": incoming_version, "document": {}})  # raises UnsupportedSchemaVersion
        envelope = DocumentEnvelope.model_validate({"schemaVersion": incoming_version, "document": payload.document})
    except (ValueError) as e:  # UnsupportedSchemaVersion + pydantic.ValidationError both subclass ValueError
        raise HTTPException(422, f"document rejected: {e}") from e
    payload_json = envelope.model_dump(mode="json")
    try:
        version = store.put_document(project_id, payload_json, expected_version=payload.expectedVersion)
    except StaleVersionError as e:
        raise HTTPException(409, str(e)) from e
    return {"project_id": project_id, "version": version}


@projects_router.put("/{project_id}/document")
def _put_document(project_id: int, payload: PutDocument, request: Request):
    return put_document(project_id, payload, request)


# --------------------------------------------------------------- relations ---
@projects_router.get("/{project_id}/relations/iso-check")
def project_iso_check(project_id: int, request: Request):
    """ISO 128/129 layer-semantic report for the project's committed document.

    Stateless and read-only: never mutates the document (LANE R5-ISO).
    Sibling pattern of the pages list / document GET routes: 404 unknown
    project, 200 with ``{"findings": [...], "counters": {"info": n,
    "warn": n, "error": n}}``. A project without a stored document is
    checked against the default empty-but-valid envelope (layers present,
    no entities).
    """
    store = _store(request)
    project = store.get_project(project_id)
    if not project:
        raise HTTPException(404, "project not found")
    row = store.get_document(project_id)
    if row is None:
        payload = _default_document_row(request, str(project_id), project["title"])
    else:
        payload = row["payload"]
    report = run_iso_checks(payload)
    return {"findings": report["findings"], "counters": report["counters"]}


# ------------------------------------------------------------------- pages ---
def _sniff_magic(data: bytes) -> str:
    """Returns the matched mime for allowed upload types per SPEC §9 S1."""
    pairs = [(sig, mime) for mime, (sig, _ext) in UPLOADED_MAGIC_BYTES.items()]
    for sig, mime in pairs:
        if data.startswith(sig):
            if mime == "image/tiff" and data.startswith(b"II*\x00"):
                return mime
            if mime == "image/tiff-be":
                return "image/tiff"
            if mime != "image/tiff":
                return mime
    raise HTTPException(415, "unsupported upload format (allowed: pdf/png/jpeg/tiff)")


@projects_router.post("/{project_id}/pages")
def upload_pages(project_id: int, request: Request, files: list[UploadFile] = File(...)):
    store = _store(request)
    settings = request.app.state.settings
    if not store.get_project(project_id):
        raise HTTPException(404, "project not found")
    if store.count_pages(project_id) + len(files) > settings.upload_max_pages:
        raise HTTPException(413, "upload_max_pages exceeded (SPEC §9: 50 pages)")
    out = []
    for f in files:
        raw = f.file.read(settings.upload_max_bytes + 1)
        if len(raw) > settings.upload_max_bytes:
            raise HTTPException(413, f"file {f.filename!r} exceeds upload_max_bytes (40 MB)")
        f.file.close()
        mime = _sniff_magic(raw)
        ext = UPLOADED_MAGIC_BYTES[mime][1]
        meta = store.save_raster(raw, ext)
        page_meta = {
            "file_name": meta["file_name"],
            "sha256": meta["sha256"],
            "size": meta["size"],
            "content_type": mime,
            "original_filename": f.filename,
        }
        page_id = store.add_page(project_id, source_ref=f"raster:{meta['file_name']}", dpi=None, meta=page_meta)
        page = store.get_page(page_id)
        assert page
        out.append(page)
    return {"pages": out}


@projects_router.get("/{project_id}/pages")
def list_project_pages(project_id: int, request: Request):
    """List the project's stored pages (id, source_ref, created_at, meta)."""
    store = _store(request)
    if not store.get_project(project_id):
        raise HTTPException(404, "project not found")
    pages = []
    for row in store.list_pages(project_id):
        pages.append({
            "id": row["id"],
            "sourceRef": row.get("source_ref"),
            "createdAt": row.get("created_at"),
            "meta": row.get("meta") or {},
        })
    return {"pages": pages}


@pages_router.get("/{page_id}/preview")
def page_preview(page_id: int, request: Request):
    store = _store(request)
    page = store.get_page(page_id)
    if not page:
        raise HTTPException(404, "page not found")
    meta = page["meta"] or {}
    path = store.raster_path(meta["file_name"])
    if not path.exists():
        raise HTTPException(404, "raster missing from storage")
    content_type = meta.get("content_type", "application/octet-stream")
    if content_type == "application/pdf":
        # T2-F5 fix: PyMuPDF parse/render failures are client-input problems
        # (truncated/corrupt/oversized declarations) -> 422, never a 500.
        try:
            return Response(_pdf_first_page_png(path), media_type="image/png")
        except HTTPException:
            raise
        except Exception as exc:  # fitz.FileDataError, FzError*, malloc failures
            raise HTTPException(422, f"unreadable pdf document: {type(exc).__name__}: {exc}") from exc
    return FileResponse(path, media_type=content_type)


# ---------------------------------------------------------------- convert ----
class ConvertPageRequest(BaseModel):
    """Body for POST /pages/{page_id}/convert (LANE R1-orch)."""

    scope: Literal["regions", "full"] = "regions"
    runOcr: bool = False


@pages_router.post("/{page_id}/convert")
def convert_page(page_id: int, payload: ConvertPageRequest, request: Request):
    """Submit the `convert-page` orchestration job for one stored page.

    Standard job submission path: 202 {jobId}; clients poll
    GET /jobs/{id} for the result envelope (entities/layers/warnings/sessions),
    which lives only in the job record until committed via the document PUT.
    Accepted-but-graded OCR: `runOcr: true` returns 202 normally; the job
    result carries the graded `ocr-unavailable-on-host` warning.
    """
    store = _store(request)
    page = store.get_page(page_id)
    if page is None:
        raise HTTPException(
            404,
            detail={"code": "page-not-found", "pageId": page_id,
                    "message": "unknown page"},
        )
    job = request.app.state.runner.submit(
        CONVERT_KIND,
        page["project_id"],
        {"pageId": page_id, "scope": payload.scope, "runOcr": payload.runOcr},
    )
    return JSONResponse(status_code=202, content={"jobId": job["id"]})


# -------------------------------------------------------- scale consensus ----
class ScaleConsensusFrameDims(BaseModel):
    """Optional drawn-frame / sheet dims pair (mm for pageDimsMm, px for framePx)."""

    w: float = Field(gt=0)
    h: float = Field(gt=0)


class ScaleConsensusRequest(BaseModel):
    """Body for POST /pages/{page_id}/scale-consensus (LANE R3-SCALE).

    ``records`` is the LAST convert job's ``sessions["dimensions"]["records"]``
    array verbatim (the frozen R2 DimensionRecord schema). The frame channel
    inputs are optional; nothing else is accepted: in particular there is no
    DPI input, so image-DPI-only inference is structurally impossible.
    """

    records: list[dict[str, Any]] = Field(default_factory=list)
    pageDimsMm: ScaleConsensusFrameDims | None = None
    framePx: ScaleConsensusFrameDims | None = None


@pages_router.post("/{page_id}/scale-consensus")
def scale_consensus(page_id: int, payload: ScaleConsensusRequest, request: Request):
    """Pure consensus-scale evaluation for one stored page (LANE R3-SCALE).

    Thin + stateless like the convert endpoint but WITHOUT the job machinery:
    no persistence, no session writes, no document mutation. It validates the
    page exists (404 typed), runs the deterministic engine over the posted
    records and returns the decision block verbatim. The decision is a
    SUGGESTION only: applying it stays a user action in the convert panel
    (manual scale override input).
    """
    store = _store(request)
    if store.get_page(page_id) is None:
        raise HTTPException(
            404,
            detail={"code": "page-not-found", "pageId": page_id,
                    "message": "unknown page"},
        )
    decision = decide_scale(
        payload.records,
        page_dims_mm=payload.pageDimsMm.model_dump() if payload.pageDimsMm else None,
        frame_px=payload.framePx.model_dump() if payload.framePx else None,
    )
    return {"pageId": page_id, "decision": decision}


# ------------------------------------------------------------ constraints ----
def _graph_stable_id_map(pairs) -> dict[str, str]:
    """Graph stable id (L1/C1/A1) -> native entity id, mirroring the exact
    counter walk of geometry_graph.build_geometry_graph over the same
    candidate order (unknown types are skipped by it, as here)."""
    counters = {"line": 0, "circle": 0, "arc": 0}
    prefix = {"line": "L", "circle": "C", "arc": "A"}
    mapping: dict[str, str] = {}
    for cand, native_id in pairs:
        t = cand.get("type")
        if t not in counters:
            continue
        counters[t] += 1
        mapping[f"{prefix[t]}{counters[t]}"] = native_id
    return mapping


@projects_router.get("/{project_id}/constraints")
def get_constraints(project_id: int, request: Request):
    """Read-only constraint hypotheses for the ACTIVE committed document.

    Stateless: hypotheses run in memory over the committed entities; the
    result is NOT persisted (a stored job-result session graph is never
    reused with persistence here) and nothing is written. Suggestion level
    is the ceiling (SPEC 2.2 red line): user approval is the only promotion
    path, and this read endpoint never applies promotions.

    Query ``pageId`` is optional (``page_id`` accepted as a spelling
    courtesy, mirroring the sibling endpoints' camelCase ``pageId``); 404
    when the page is unknown or belongs to another project. 404 when the
    project is unknown; 422 when the document has no line/circle/arc
    geometry to derive hypotheses from, or when it exceeds the
    CONSTRAINT_ENTITY_LIMIT (typed ``too-many-entities`` guard,
    LANE-R4-FIX).
    """
    store = _store(request)
    if not store.get_project(project_id):
        raise HTTPException(
            404,
            detail={"code": "project-not-found", "projectId": project_id,
                    "message": "unknown project"},
        )
    page_qp = request.query_params.get("pageId") \
        or request.query_params.get("page_id")
    page_id = None
    if page_qp:
        try:
            page_id = int(page_qp)
        except ValueError as e:
            raise HTTPException(
                422,
                detail={"code": "invalid-page-id", "pageId": page_qp,
                        "message": "pageId must be an integer"},
            ) from e
        page = store.get_page(page_id)
        if page is None or page.get("project_id") != project_id:
            raise HTTPException(
                404,
                detail={"code": "page-not-found", "pageId": page_id,
                        "message": "unknown page in this project"},
            )
    doc = store.get_document(project_id)
    document = (doc or {}).get("payload", {}).get("document") or {}
    rows = document.get("entities") or []
    candidates = candidates_from_native_entities(rows)
    id_map = _graph_stable_id_map(
        list(zip(candidates, (e["id"] for e in rows
                              if e.get("type") in ("line", "circle", "arc")))))
    if not candidates:
        raise HTTPException(
            422,
            detail={"code": "no-geometry", "projectId": project_id,
                    "message": "document has no line/circle/arc geometry "
                               "to derive constraint hypotheses from"},
        )
    if len(candidates) > CONSTRAINT_ENTITY_LIMIT:
        # LANE-R4-FIX typed guard: over the entity budget the endpoint
        # answers 422 instead of computing on a document-size that hangs.
        raise HTTPException(
            422,
            detail={"code": "too-many-entities", "projectId": project_id,
                    "limit": CONSTRAINT_ENTITY_LIMIT,
                    "message": f"document has {len(candidates)} line/circle/"
                               "arc entities; constraint hypotheses are "
                               f"computed for at most {CONSTRAINT_ENTITY_LIMIT}"},
        )
    graph = geometry_graph.build_geometry_graph(
        candidates, **unit_tolerances(document.get("units", "mm")))
    result = rekey_result_native_ids(constraint_hypotheses(graph), id_map)
    return {
        "suggestions": result["suggestions"],
        "conflicts": result["conflicts"],
        "perEntity": result["perEntity"],
        "entityCount": len(candidates),
        "pageId": page_id,
    }


def _pdf_first_page_png(path, dpi: int = 120) -> bytes:
    """Rasterize page 1 of a stored PDF for the quick preview endpoint."""
    import fitz  # pymupdf

    with fitz.open(path) as pdf:
        page = pdf[0]
        rect = page.rect
        if rect.width > MAX_PAGE_EDGE_PT or rect.height > MAX_PAGE_EDGE_PT:
            raise HTTPException(
                422,
                f"pdf page MediaBox {rect.width:.0f}x{rect.height:.0f}pt exceeds "
                f"the 2m x 2m limit ({MAX_PAGE_EDGE_PT:.0f}pt per edge)",
            )
        long_pt = max(float(rect.width), float(rect.height), 1e-9)
        zoom = min(float(dpi) / 72.0, MAX_RENDER_PX / long_pt)
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom))
        return pix.tobytes("png")
