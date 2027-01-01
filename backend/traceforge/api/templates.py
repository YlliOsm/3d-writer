"""Template descriptor + render endpoints (LANE RT-BACK, FROZEN CONTRACT).

GET  /api/v1/templates -> descriptor {sheetSizes, frames, titleBlocks, tablePresets}
POST /api/v1/projects/{project_id}/templates/render
     body {kind, name, pageW, pageH, params} -> 200 {entities, warnings}

The render endpoint does NOT commit anything: it hands back native entity
dicts for the client to place via the optimistic document PUT. Unknown
template kind/name -> 404; invalid params -> 422 (typed error bodies in the
same style as the pages-convert endpoint).
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, model_validator

from .. import templates as T
from ..store import Store

templates_router = APIRouter(tags=["templates"])


class TemplateRenderRequest(BaseModel):
    kind: str
    name: str
    pageW: float
    pageH: float
    params: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _page_positive(self) -> "TemplateRenderRequest":
        if self.pageW <= 0.0 or self.pageH <= 0.0:
            raise ValueError(
                f"pageW/pageH must be positive mm (got {self.pageW}, {self.pageH})"
            )
        return self


def _store(request: Request) -> Store:
    return request.app.state.store


@templates_router.get("/templates")
def get_templates():
    """Template descriptor the template kit UI codes against (may not change)."""
    return T.templates_descriptor()


@templates_router.post("/projects/{project_id}/templates/render")
def render_templates(project_id: int, payload: TemplateRenderRequest, request: Request):
    """Render template entities for the client to place; nothing is committed."""
    store = _store(request)
    if not store.get_project(project_id):
        raise HTTPException(
            404,
            detail={"code": "project-not-found", "projectId": project_id,
                    "message": "unknown project"},
        )
    params = dict(payload.params or {})
    # pageW/pageH travel in params too so the factories see the sheet frame
    params.setdefault("pageW", payload.pageW)
    params.setdefault("pageH", payload.pageH)
    # titleblock without an explicit origin hacks to the sheet frame
    # bottom-right corner (pageW, pageH)
    if payload.kind == "titleblock":
        params.setdefault("origin", [payload.pageW, payload.pageH])
    try:
        entities = T.render(payload.kind, payload.name, params)
    except T.UnknownTemplate as exc:
        raise HTTPException(
            404,
            detail={"code": "unknown-template",
                    "kind": payload.kind, "name": payload.name,
                    "message": str(exc)},
        ) from exc
    except T.InvalidTemplateParams as exc:
        raise HTTPException(
            422,
            detail={"code": "invalid-template-params",
                    "kind": payload.kind, "name": payload.name,
                    "message": str(exc)},
        ) from exc
    return {
        "entities": [e.model_dump(mode="json") for e in entities],
        "warnings": [],
    }
