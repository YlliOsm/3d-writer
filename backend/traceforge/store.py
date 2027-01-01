"""SQLite DAO for TraceForge (ADR-003): projects, pages, documents, jobs, exports, profiles.

Also hosts the content-addressed raster store: raw uploaded files land under
``<data_dir>/files/<sha256>.<ext>`` and are never mutated afterwards (SPEC §3:
rasters stored immutable, separate from the geometry DB).

Thread-safety: a single connection with ``check_same_thread=False`` guarded by
an RLock — good enough for the single-user prototype; the connections* DAO
design keeps a later PostgreSQL swap contained.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,
  dpi REAL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  project_id INTEGER,
  status TEXT NOT NULL DEFAULT 'queued',
  progress REAL NOT NULL DEFAULT 0.0,
  stage TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  result_ref TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS exports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS machine_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  trusted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, id);
CREATE INDEX IF NOT EXISTS idx_pages_project ON pages(project_id);
"""


class StaleVersionError(RuntimeError):
    """Optimistic-concurrency violation: caller tried to save an older version."""


class RasterPathError(ValueError):
    """A raster file name resolves outside the store's files dir (traversal guard)."""


# Job results are stored inline in ``result_ref`` (JSON) up to this size;
# larger payloads spill to ``<data_dir>/results/job-<id>.json`` and the row
# keeps a ``file:results/...`` ref (T5-F3: panels read ``job.result``).
RESULT_INLINE_MAX_BYTES = 262_144


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _parse_result_ref(ref: str | None, data_dir: Path | None) -> Any:
    """Resolve a job ``result_ref`` into the parsed result payload.

    Two ref shapes are understood: inline JSON (small results, the common
    case) and ``file:<relative-path>`` refs pointing inside the data dir
    (spilled large results). Unparseable/missing refs resolve to ``None``
    — job rows predate results all over the DB, so this never raises.
    """
    if not ref:
        return None
    content: str | None = None
    if ref.startswith("file:"):
        if data_dir is None:
            return None
        rel = ref[5:].lstrip("/")
        candidate = (data_dir / rel).resolve()
        root = data_dir.resolve()
        if root != candidate and root not in candidate.parents:
            return None  # traversal attempt — never read outside the data dir
        try:
            content = candidate.read_text(encoding="utf-8")
        except OSError:
            return None
    else:
        content = ref
    try:
        return json.loads(content)
    except (json.JSONDecodeError, TypeError):
        return None


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    """Row -> dict with *_json blobs parsed and the trusted flag as real bool."""
    d = dict(row)
    for key in ("meta_json", "payload_json", "warnings_json", "params_json"):
        if d.get(key) is not None:
            try:
                d[key[:-5]] = json.loads(d[key]) if d[key] else {}
            except (json.JSONDecodeError, TypeError):
                d[key[:-5]] = d[key]
    if "trusted" in d:
        d["trusted"] = bool(d["trusted"])
    return d


class Store:
    """Thread-safe SQLite-backed DAO + content-addressed raster storage."""

    def __init__(self, db_path: str | Path, files_dir: str | Path | None = None, do_migrate: bool = True):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA foreign_keys=ON")
        self.files_dir = Path(files_dir) if files_dir else self.db_path.parent / "files"
        if do_migrate:
            self.migrate()

    # ---------------- lifecycle ----------------
    def migrate(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(_SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # ---------------- projects ----------------
    def create_project(self, title: str, meta: dict | None = None) -> int:
        now = _utcnow()
        with self._lock, self._conn as conn:
            cur = conn.execute(
                "INSERT INTO projects (title, created_at, updated_at, meta_json) VALUES (?, ?, ?, ?)",
                (
                    title,
                    now,
                    now,
                    json.dumps(meta or {}),
                ),
            )
            return int(cur.lastrowid)

    def get_project(self, project_id: int) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        return _row_to_dict(row) if row else None

    def list_projects(self) -> list[dict]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM projects ORDER BY id").fetchall()
        return [_row_to_dict(r) for r in rows]

    def touch_project(self, project_id: int) -> None:
        with self._lock, self._conn:
            self._conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (_utcnow(), project_id))

    def delete_project(self, project_id: int) -> bool:
        with self._lock, self._conn as conn:
            cur = conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
            cur2 = conn.execute("DELETE FROM documents WHERE project_id = ?", (project_id,))
            cur3 = conn.execute("DELETE FROM pages WHERE project_id = ?", (project_id,))
            return (cur.rowcount or (cur2.rowcount or cur3.rowcount or 0)) > 0

    def get_document(self, project_id: int) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM documents WHERE project_id = ?", (project_id,)).fetchone()
        return (
            {"project_id": project_id, "version": row["version"], "payload": json.loads(row["payload_json"]), "updated_at": row["updated_at"]}
            if row
            else None
        )

    def put_document(self, project_id: int, payload: dict, expected_version: int | None = None) -> int:
        """Insert (no expected_version) or conditionally overwrite documents.

        Raises :class:`StaleVersionError` when ``expected_version`` doesn't match
        the stored version (optimistic concurrency — never clobber newer edits,
        ADR-004). Returns the new stored version.
        """
        now = _utcnow()
        with self._lock, self._conn:
            row = self._conn.execute("SELECT version FROM documents WHERE project_id = ?", (project_id,)).fetchone()
            stored = row["version"] if row else None
            if expected_version is None:
                new_version = 1
                self._conn.execute(
                    "INSERT INTO documents (project_id, version, payload_json, updated_at) VALUES (?, ?, ?, ?)",
                    (project_id, new_version, json.dumps(payload), now),
                )
            else:
                if stored is None or stored != expected_version:
                    raise StaleVersionError(f"version conflict: stored={stored}, expected={expected_version}")
                new_version = int(stored) + 1
                self._conn.execute(
                    "UPDATE documents SET version = ?, payload_json = ?, updated_at = ? WHERE project_id = ?",
                    (new_version, json.dumps(payload), now, project_id),
                )
            self._conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
            return new_version

    # ---------------- pages ----------------
    def add_page(self, project_id: int, source_ref: str, dpi: float | None = None, meta: dict | None = None) -> int:
        with self._lock, self._conn:
            cur = self._conn.execute(
                "INSERT INTO pages (project_id, source_ref, dpi, meta_json, created_at) VALUES (?, ?, ?, ?, ?)",
                (project_id, source_ref, dpi, json.dumps(meta or {}), _utcnow()),
            )
            self._conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (_utcnow(), project_id))
            return int(cur.lastrowid)

    def get_page(self, page_id: int) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM pages WHERE id = ?", (page_id,)).fetchone()
        return _row_to_dict(row) if row else None

    def list_pages(self, project_id: int) -> list[dict]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM pages WHERE project_id = ? ORDER BY id", (project_id,)).fetchall()
        return [_row_to_dict(r) for r in rows]

    def count_pages(self, project_id: int) -> int:
        with self._lock:
            (n,) = self._conn.execute("SELECT COUNT(*) FROM pages WHERE project_id = ?", (project_id,)).fetchone()
        return int(n)

    # ---------------- raster files (content addressed) ----------------
    def _guard_files_path(self, file_name: str | Path) -> Path:
        """Resolve ``file_name`` under files_dir; refuse escapes (T2-F10)."""
        base = self.files_dir.resolve()
        target = Path(base).joinpath(file_name).resolve()
        if target != base and base not in target.parents:
            raise RasterPathError(
                f"raster file name {file_name!r} resolves outside the data dir"
            )
        return target

    def save_raster(self, data: bytes, ext: str | None = None, file_name: str | None = None) -> dict:
        """Store raw upload bytes content-addressed; returns {file_name, sha256, size, path}."""
        if file_name is not None:
            target = self._guard_files_path(file_name)
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            return {"file_name": file_name, "sha256": digest, "size": len(data), "path": str(target)}
        ext = ext or ""
        meta = save_raster(data, ext, self.files_dir)
        return meta

    def raster_path(self, file_name: str) -> Path:
        return self._guard_files_path(file_name)

    # ---------------- jobs ----------------
    def enqueue_job(self, kind: str, project_id: int | None, params: dict | None = None) -> dict:
        now = _utcnow()
        with self._lock, self._conn as conn:
            cur = conn.execute(
                "INSERT INTO jobs (kind, project_id, status, params_json, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)",
                (kind, project_id, json.dumps(params or {}), now, now),
            )
            row = conn.execute("SELECT * FROM jobs WHERE id = ?", (cur.lastrowid,)).fetchone()
        return _row_to_dict(row)

    def claim_next_job(self) -> dict | None:
        """Atomic claim of the oldest queued job (worker-safe UPDATE...WHERE)."""
        now = _utcnow()
        with self._lock, self._conn as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT id FROM jobs WHERE status = ? ORDER BY id LIMIT 1",
                ("queued",),
            ).fetchone()
            if row is None:
                return None
            conn.execute(
                "UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?",
                ("running", now, row["id"]),
            )
            claimed = conn.execute("SELECT * FROM jobs WHERE id = ?", (row["id"],)).fetchone()
            return self._job_row_to_dict(claimed)

    def claim_job(self, job_id: int) -> dict | None:
        """Claim a specific job by id if still queued (for inline/sync runs)."""
        with self._lock, self._conn as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued' RETURNING *",
                (_utcnow(), job_id),
            ).fetchone()
            return self._job_row_to_dict(row) if row else None

    def update_job_progress(self, job_id: int, progress: float | None = None, stage: str | None = None, warnings: list[str] | None = None) -> None:
        sets, args = ["updated_at = ?"], [_utcnow()]
        if progress is not None:
            sets.append("progress = ?")
            args.append(float(progress))
        if stage is not None:
            sets.append("stage = ?")
            args.append(stage)
        if warnings is not None:
            sets.append("warnings_json = ?")
            args.append(json.dumps(warnings))
        with self._lock, self._conn:
            self._conn.execute(
                f"UPDATE jobs SET {', '.join(sets)} WHERE id = ?",
                (*args, job_id),
            )

    def complete_job(self, job_id: int, result_ref: str | None = None, warnings: list[str] | None = None) -> None:
        stored_ref = result_ref
        if result_ref and len(result_ref) > RESULT_INLINE_MAX_BYTES:
            # T5-F3: large result payloads spill to the data dir instead of
            # bloating the row; the row keeps a `file:` ref into <data_dir>.
            results_dir = self.files_dir.parent / "results"
            results_dir.mkdir(parents=True, exist_ok=True)
            spill = results_dir / f"job-{job_id}.json"
            spill.write_text(result_ref, encoding="utf-8")
            stored_ref = f"file:results/job-{job_id}.json"
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE jobs SET status = ?, result_ref = COALESCE(result_ref, ?), warnings_json = ?, progress = 1.0, updated_at = ? WHERE id = ?",
                ("done", stored_ref, json.dumps(warnings or []), _utcnow(), job_id),
            )

    def _job_row_to_dict(self, row: sqlite3.Row) -> dict[str, Any]:
        """Job row -> dict, with the result payload resolved into ``result``.

        T5-F3 fix: ``result_ref`` used to reach the API as an unparsed JSON
        string and no ``result`` key, so every panel reading ``job.result``
        (solver adjustments / validation issues / deviation overlay) was
        silently dead against the live backend.
        """
        d = _row_to_dict(row)
        ref = d.get("result_ref")
        if ref and "result" not in d:
            d["result"] = _parse_result_ref(ref, self.files_dir.parent)
        return d

    def fail_job(self, job_id: int, error: str, warnings: list[str] | None = None) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE jobs SET status = ?, error = ?, warnings_json = ?, updated_at = ? WHERE id = ?",
                ("failed", error, json.dumps(warnings or []), _utcnow(), job_id),
            )

    def get_job(self, job_id: int) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return self._job_row_to_dict(row) if row else None

    def list_jobs(self, project_id: int | None = None) -> dict[str, list[dict]]:
        with self._lock:
            if project_id is None:
                rows = self._conn.execute("SELECT * FROM jobs ORDER BY id").fetchall()
            else:
                rows = self._conn.execute("SELECT * FROM jobs WHERE project_id = ? ORDER BY id", (project_id,)).fetchall()
        out: dict[str, list[dict]] = {}
        for r in rows:
            d = self._job_row_to_dict(r)
            out.setdefault(d["status"], []).append(d)
        return out

    # ---------------- exports ----------------
    def record_export(self, project_id: int, kind: str, path: str) -> int:
        with self._lock, self._conn:
            cur = self._conn.execute(
                "INSERT INTO exports (project_id, kind, path, created_at) VALUES (?, ?, ?, ?)",
                (project_id, kind, path, _utcnow()),
            )
            return int(cur.lastrowid)

    def list_exports(self, project_id: int) -> list[dict]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM exports WHERE project_id = ? ORDER BY id", (project_id,)).fetchall()
        return [_row_to_dict(r) for r in rows]

    # ---------------- machine profiles ----------------
    def save_profile(self, profile: dict) -> int:
        """Upsert by ``profile['id']`` (stable machine profile id)."""
        payload = dict(profile)
        pid = str(payload.get("id", ""))
        name = str(payload.get("name") or pid or "unnamed")
        now = _utcnow()
        with self._lock, self._conn:
            # upsert keyed on the profile's stable payload id (not the row id)
            existing = None
            for row in self._conn.execute("SELECT id, name, payload_json FROM machine_profiles").fetchall():
                try:
                    stored_id = str(json.loads(row["payload_json"]).get("id", ""))
                except (json.JSONDecodeError, TypeError):
                    stored_id = ""
                if stored_id and stored_id == pid:
                    existing = row
                    break
            if existing:
                new_id = int(existing["id"])
                self._conn.execute(
                    "UPDATE machine_profiles SET name = ?, payload_json = ?, trusted = ? WHERE id = ?",
                    (name, json.dumps(payload), 1 if payload.get("trusted") else 0, new_id),
                )
                return new_id
            cur = self._conn.execute(
                "INSERT INTO machine_profiles (name, payload_json, trusted, created_at) VALUES (?, ?, ?, ?)",
                (name, json.dumps(payload), 1 if payload.get("trusted") else 0, now),
            )
            return int(cur.lastrowid)

    def get_profile(self, profile_id: int) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM machine_profiles WHERE id = ?", (profile_id,)).fetchone()
        return _row_to_dict(row) if row else None

    def list_profiles(self) -> list[dict]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM machine_profiles ORDER BY id").fetchall()
        return [_row_to_dict(r) for r in rows]

    def update_profile(self, profile_id: int, payload: dict) -> bool:
        """Overwrite an existing profile row by row id; returns False if missing."""
        name = str(payload.get("name") or payload.get("id") or "unnamed")
        with self._lock, self._conn:
            cur = self._conn.execute(
                "UPDATE machine_profiles SET name = ?, payload_json = ?, trusted = ? WHERE id = ?",
                (name, json.dumps(payload), 1 if payload.get("trusted") else 0, profile_id),
            )
            return (cur.rowcount or 0) > 0

    def delete_profile(self, profile_id: int) -> bool:
        with self._lock, self._conn:
            cur = self._conn.execute("DELETE FROM machine_profiles WHERE id = ?", (profile_id,))
            return (cur.rowcount or 0) > 0



def save_raster(data: bytes, ext: str, files_dir: str | Path) -> dict:
    """Module-level helper: write ``data`` content-addressed under ``files_dir``.

    Returns ``{file_name, sha256, size, path}``; safe to call repeatedly (idempotent).
    """
    digest = hashlib.sha256(data).hexdigest()
    suffix = "." + ext.lstrip(".") if ext else ""
    name = digest + suffix
    base = Path(files_dir)
    target = base.joinpath(name).resolve()
    root = base.resolve()
    if target != root and root not in target.parents:
        raise RasterPathError(f"raster extension {ext!r} resolves outside the data dir")
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return {"file_name": name, "sha256": digest, "size": len(data), "path": str(target)}
