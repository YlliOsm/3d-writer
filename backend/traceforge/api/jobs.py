"""Job-queue + machine-profile endpoints (SPEC §9: job status, machine profiles)."""
from __future__ import annotations

import os

from fastapi import APIRouter, HTTPException, Request

from pydantic import BaseModel, Field, ValidationError

from ..jobs import UnknownJobKind
from ..schema import MachineProfile
from ..store import Store, StaleVersionError

jobs_router = APIRouter(tags=["jobs", "profiles"])

# T2-F1 escape hatch: with TRACEFORGE_ALLOW_UNSAFE_MACROS=1 a local power
# user may persist machine.safeMode=false through the profiles API. Default
# (unset/other) REFUSES unsafe macros from any untrusted request.
ALLOW_UNSAFE_MACROS_ENV = "TRACEFORGE_ALLOW_UNSAFE_MACROS"


def _allow_unsafe_macros() -> bool:
    return os.environ.get(ALLOW_UNSAFE_MACROS_ENV, "") == "1"


class CreateJob(BaseModel):
    kind: str
    params: dict = Field(default_factory=dict)
    sync: bool = False


def _store(request: Request) -> Store:
    return request.app.state.store


# --------------------------------------------------------------------- jobs --
@jobs_router.post("/projects/{project_id}/jobs")
def create_job(project_id: int, payload: CreateJob, request: Request):
    store = _store(request)
    if not store.get_project(project_id):
        raise HTTPException(404, "project not found")
    from fastapi.responses import JSONResponse

    try:
        if payload.sync:
            result = request.app.state.runner.run_sync(payload.kind, project_id, payload.params)
            return result  # 200
        result = request.app.state.runner.submit(payload.kind, project_id, payload.params)
    except UnknownJobKind as exc:
        raise HTTPException(404, str(exc)) from exc
    return JSONResponse(status_code=202, content=result)


@jobs_router.get("/jobs/{job_id}")
def get_job(job_id: int, request: Request):
    job = _store(request).get_job(job_id)
    if not job:
        raise HTTPException(404, "job not found")
    return job


@jobs_router.get("/projects/{project_id}/jobs")
def list_project_jobs(project_id: int, request: Request):
    return _store(request).list_jobs(project_id)


# ----------------------------------------------------------------- profiles --
def _profile_payload(request: Request, profile: MachineProfile) -> dict:
    """Validate body against the ported 3d-writer MachineProfile shape.

    Server-side trust hardening (T2-F1): the profiles API is unauthenticated,
    so client-supplied trust fields are never persisted verbatim —

    * ``source`` is forced to ``'custom'`` (a client cannot claim ``bundled``),
    * ``trusted`` is forced to ``False`` (trust is granted out-of-band only),
    * ``machine.safeMode`` cannot be ``False`` unless the server was started
      with ``TRACEFORGE_ALLOW_UNSAFE_MACROS=1`` (explicit operator unlock for
      local power users; the default refuses).
    """
    payload = profile.model_dump()
    payload["source"] = "custom"
    payload["trusted"] = False
    if not _allow_unsafe_macros():
        payload["machine"]["safeMode"] = True
    return payload


@jobs_router.post("/profiles")
def create_profile(request: Request, profile: MachineProfile):
    store = _store(request)
    row_id = store.save_profile(_profile_payload(request, profile))
    row = store.get_profile(row_id)
    return _profile_response(row)


@jobs_router.get("/profiles")
def list_profiles(request: Request):
    return [_profile_response(p) for p in _store(request).list_profiles()]


@jobs_router.get("/profiles/{profile_id}")
def get_profile(profile_id: int, request: Request):
    row = _store(request).get_profile(profile_id)
    if not row:
        raise HTTPException(404, "profile not found")
    return _profile_response(row)


@jobs_router.put("/profiles/{profile_id}")
def update_profile(profile_id: int, request: Request, profile: MachineProfile):
    store = _store(request)
    if not store.get_profile(profile_id):
        raise HTTPException(404, "profile not found")
    payload = _profile_payload(request, profile)
    store.update_profile(profile_id, payload)
    return _profile_response(store.get_profile(profile_id))


@jobs_router.delete("/profiles/{profile_id}", status_code=204)
def delete_profile(profile_id: int, request: Request):
    if not _store(request).delete_profile(profile_id):
        raise HTTPException(404, "profile not found")


def _profile_response(row: dict | None) -> dict:
    if row is None:
        return {}
    body = dict(row["payload"])
    body.pop("id", None)  # row id becomes the REST id
    return {"id": row["id"], "trusted": bool(row.get("trusted")), **body}


# keep LocalValidationError importable name for readers
_ = ValidationError
_ = StaleVersionError
