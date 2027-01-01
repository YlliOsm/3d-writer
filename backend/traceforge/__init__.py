"""TraceForge backend core (Wave-1 lane B1).

Public modules:
- config    : env-overridable settings (pydantic-settings)
- units     : mm / inch / pt / px conversion helpers
- coords    : the five coordinate-system mappings (ADR: Architecture "Coordinate systems")
- schema    : versioned native document schema v1 (SPEC §6, ADR-003)
- store     : SQLite DAO + content-addressed raster storage (ADR-003)
- jobs      : SQLite-backed job queue + in-process runner (ADR-004)
- app       : FastAPI factory
- worker    : standalone polling worker (python -m traceforge.worker)
"""

__version__ = "0.1.0"
