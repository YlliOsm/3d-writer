"""Standalone job worker (ADR-004): python -m traceforge.worker.

Claims queued jobs from the shared SQLite DB (UPDATE ... WHERE status='queued')
and runs registered processing kinds. SIGTERM/SIGINT drain gracefully.
"""
from __future__ import annotations

import logging
import signal
import threading

from .config import get_settings as _get_settings
from .jobs import JobRunner
from .store import Store

logger = logging.getLogger(__name__)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(threadName)s %(name)s %(levelname)s %(message)s")
    cfg = _get_settings()
    store = Store(db_path=cfg.resolved_db_path, files_dir=cfg.data_dir / "files")
    runner = JobRunner(store, poll_interval=cfg.worker_poll_interval, max_workers=cfg.worker_pool_max_workers)
    # processing/export lanes register their kinds lazily on import of those modules;
    # 'noop' ships builtin.
    stop = threading.Event()

    def _handle(signum, _frame):
        logger.info("worker received signal %s, draining", signum)
        stop.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handle)
        except (ValueError, OSError):  # pragma: no cover
            pass

    runner.start()
    logger.info("TraceForge worker running (db=%s, kinds=%s)", store.db_path, runner.known_kinds())
    try:
        while not stop.wait(0.5):
            pass
    except KeyboardInterrupt:  # pragma: no cover
        stop.set()
    runner.stop()
    store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
