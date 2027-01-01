"""TraceForge settings (SPEC §9: upload limits, bind config; ADR-003 data dirs).

All values are overridable with a ``TRACEFORGE_`` env prefix. The committed
defaults match local dev: repo checkout, SQLite under backend/data, API on
127.0.0.1:8000. Compose deployment overrides: ``TRACEFORGE_DATA_DIR=/data``,
``TRACEFORGE_HOST=0.0.0.0``.
"""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

# SPEC §9 S1: PDF/PNG/JPEG/TIFF only. Magic bytes + size + page-count limits.
UPLOADED_MAGIC_BYTES: dict[str, tuple[bytes, str]] = {
    # mime -> (leading signature bytes, extension)
    "application/pdf": (b"%PDF-", ".pdf"),
    "image/png": (b"\x89PNG\r\n\x1a\n", ".png"),
    "image/jpeg": (b"\xff\xd8\xff", ".jpg"),
    "image/tiff": (b"II*\x00", ".tif"),  # little-endian TIFF; MM\x00* checked too
    "image/tiff-be": (b"MM\x00\x2a", ".tif"),
}


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="TRACEFORGE_", extra="ignore")

    data_dir: Path = Path("backend/data")
    db_path: Path | None = None  # default: data_dir / traceforge.db
    host: str = "127.0.0.1"
    port: int = 8000

    # SPEC §9: upload validation limits
    upload_max_bytes: int = 40 * 1024 * 1024  # 40 MB per file
    upload_max_pages: int = 50  # page/file cap per upload

    # CORS: local Vite dev server + the compose-served web build
    cors_origins: list[str] = ["http://localhost:5173", "http://localhost:3001"]

    # jobs (ADR-004)
    worker_poll_interval: float = 1.0
    worker_pool_max_workers: int = 1

    @property
    def resolved_db_path(self) -> Path:
        if self.db_path is not None:
            return self.db_path
        return self.data_dir / "traceforge.db"


def get_settings() -> Settings:
    return Settings()
