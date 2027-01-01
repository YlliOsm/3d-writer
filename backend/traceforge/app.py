"""FastAPI app factory (SPEC §9 API surface, ADR-004 in-process runner option)."""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import APIRouter, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import __version__
from .config import Settings, get_settings
from .jobs import JobRunner
from .store import Store
from .api.jobs import jobs_router
from .api.projects import pages_router, projects_router
from .api.templates import templates_router


def create_app(settings: Settings | None = None) -> FastAPI:
    """Build the FastAPI app: CORS for web dev ports, store + job runner in state."""
    cfg = settings or get_settings()
    store = Store(db_path=cfg.resolved_db_path, files_dir=cfg.data_dir / "files")
    runner = JobRunner(store, poll_interval=cfg.worker_poll_interval, max_workers=cfg.worker_pool_max_workers)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        runner.start()
        yield
        runner.stop()

    app = FastAPI(title="TraceForge API", version=__version__, lifespan=lifespan)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.cors_origins,  # localhost:5173 + localhost:3001
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.state.store = store
    app.state.runner = runner
    app.state.settings = cfg

    router = APIRouter(prefix="/api/v1")
    router.include_router(projects_router)
    router.include_router(pages_router)
    router.include_router(jobs_router)
    router.include_router(templates_router)
    app.include_router(router)

    @app.get("/healthz", tags=["health"])
    def healthz():
        return {"status": "ok", "version": __version__}

    return app


def __getattr__(name: str):  # PEP 562: lazy ASGI instance binds for `uvicorn traceforge.app:app`
    if name == "app":
        app_inst = create_app(get_settings())
        globals()["app"] = app_inst
        return app_inst
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
