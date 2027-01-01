"""SQLite-backed job queue + runner (ADR-004, SPEC §9).

- ``registered kinds``: handlers registered in the builtin registry (start
  with ``noop``); unknown kind submission is rejected at the call site.
- Claim semantics: ``UPDATE ... WHERE status='queued'`` keeps multiple workers
  safe; a running job's progress/stage/warnings live on the job row.
- Both the API process (in-process ThreadPool) and the standalone worker use
  this runner. Safe retry model: a ``failed`` job stays failed; callers rerun
  by enqueueing a new job (no silent clobbering of newer document edits).
"""
from __future__ import annotations

import json
import logging
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

from .store import Store

logger = logging.getLogger(__name__)

ProgressReporter = Callable[..., None]
JobHandler = Callable[[dict, dict, ProgressReporter], dict]

BUILTIN_JOB_KINDS: dict[str, JobHandler] = {}


def register_pipeline_kinds() -> None:
    """Add wave-3b processing kinds (LANE-F2: solver/validation/compare/export).

    Idempotent; a single import of the glue module — failures are logged but
    never block builtin 'noop' registration. The stateful ``export`` kind is
    registered per-runner in :func:`bind_pipeline_handlers` (it needs the
    store's data dir); the three pure kinds land in BUILTIN_JOB_KINDS.
    """
    try:
        from .processing import pipeline_jobs as _pipeline_jobs

        for kind, fn in _pipeline_jobs.HANDLERS.items():
            BUILTIN_JOB_KINDS.setdefault(kind, fn)
        logger.info("registered pipeline job kinds: %s", sorted(_pipeline_jobs.HANDLERS))
    except Exception:  # noqa: BLE001 - optional glue; runner still serves noop
        logger.exception("pipeline job-kind glue failed to load")


def bind_pipeline_handlers(runner: "JobRunner") -> None:
    """Bind the stateful kinds (needs a store with files dir) onto a runner."""
    try:
        from .processing import pipeline_jobs as _pipeline_jobs

        _pipeline_jobs.register(runner)
    except Exception:  # noqa: BLE001 - optional glue
        logger.exception("failed to bind stateful pipeline job kinds")


register_pipeline_kinds()
UnknownJobKind = KeyError


def register_kind(kind: str, *kinds: str) -> Callable[[JobHandler], JobHandler]:
    """Decorator-based registration for processing stages (S2..S8, exports)."""
    names = (kind, *kinds)

    def deco(fn: JobHandler) -> JobHandler:
        for n in names:
            if n in BUILTIN_JOB_KINDS:
                raise ValueError(f"job kind {n!r} already registered")
            BUILTIN_JOB_KINDS[n] = fn
        return fn

    return deco


def noop(job: dict, params: dict, report: ProgressReporter) -> dict:
    report(progress=0.5, stage="noop")  # type: ignore[call-arg]
    return {"noop": True, "params": params, "job_id": job.get("id")}


BUILTIN_JOB_KINDS["noop"] = noop


class JobRunner:
    """Runs registered job kinds: synchronous inline or via a polling thread."""

    def __init__(self, store: Store, poll_interval: float = 1.0, max_workers: int = 1):
        self.store = store
        self.poll_interval = float(poll_interval)
        self.kinds: dict[str, JobHandler] = dict(BUILTIN_JOB_KINDS)
        self._core_pool = ThreadPoolExecutor(max_workers=max(1, max_workers), thread_name_prefix="traceforge-jobs")
        self._stop = threading.Event()
        self._poll_thread: threading.Thread | None = None
        bind_pipeline_handlers(self)

    # ---------------- registration ----------------
    def register(self, kind: str, handler: JobHandler) -> None:
        if kind in self.kinds:
            raise ValueError(f"job kind {kind!r} already registered")
        self.kinds[kind] = handler

    def register_all(self, handlers: dict[str, JobHandler]) -> None:
        for kind, fn in handlers.items():
            self.register(kind, fn)

    def known_kinds(self) -> list[str]:
        return sorted(self.kinds)

    # ---------------- submission ----------------
    def submit(self, kind: str, project_id: int | None, params: dict | None = None) -> dict:
        """Create a queued job row (validated kind). Callers return HTTP 202."""
        if kind not in self.kinds:
            raise UnknownJobKind(f"unknown job kind {kind!r}; known: {self.known_kinds()}")
        return self.store.enqueue_job(kind, project_id, params)

    def run_sync(self, kind: str, project_id: int | None, params: dict | None = None) -> dict:
        """Submit + execute inline (dev/test convenience, ADR 'sync')."""
        job = self.submit(kind, project_id, params)
        claimed = self.store.claim_job(job["id"])
        if claimed is None:
            return self.store.get_job(job["id"]) or job
        self._execute(claimed)
        return self.store.get_job(job["id"]) or claimed

    # ---------------- execution ----------------
    def _execute(self, job: dict) -> None:
        job_id = job["id"]
        handler = self.kinds.get(job["kind"])

        def report(progress: float | None = None, stage: str | None = None, warnings: list[str] | None = None) -> None:
            self.store.update_job_progress(job_id, progress=progress, stage=stage, warnings=warnings)

        if handler is None:  # claim raced with a restart that lost a kind
            self.store.fail_job(job_id, error=f"no handler registered for kind {job['kind']!r}")
            return
        try:
            params = json.loads(job.get("params_json", "{}")) if isinstance(job.get("params_json"), str) else (job.get("params") or {})
            result = handler(job, params, report)
            self.store.complete_job(job_id, result_ref=json.dumps(result or {}), warnings=None)
        except Exception as exc:  # noqa: BLE001 - job boundary; surface on the row
            logger.exception("job %s failed", job_id)
            self.store.fail_job(job_id, error=f"{type(exc).__name__}: {exc}\n{traceback.format_exc(limit=4)}")

    # ---------------- polling loop ----------------
    def start(self) -> None:
        """Start the background claim loop (used by the API and by worker.py)."""
        if self._poll_thread is None or not self._poll_thread.is_alive():
            self._stop.clear()
            self._poll_thread = threading.Thread(target=self._poll_loop, name="traceforge-job-claim", daemon=True)
            self._poll_thread.start()

    def stop(self, wait: bool = True) -> None:
        self._stop.set()
        if wait and self._poll_thread is not None:
            self._poll_thread.join(timeout=5)
        try:
            self._core_pool.shutdown(wait=False, cancel_futures=True)
        except Exception:  # pragma: no cover
            pass

    def _poll_loop(self) -> None:
        while not self._stop.is_set():
            try:
                job = self.store.claim_next_job()
            except Exception:  # pragma: no cover
                logger.exception("job claim loop failed")
                job = None
            if job is None:
                self._stop.wait(self.poll_interval)
                continue
            try:
                future = self._core_pool.submit(self._execute, job)
                future.result()  # execute serially; keep DB claim semantics simple
            except Exception:  # pragma: no cover
                logger.exception("job execution worker crashed")
