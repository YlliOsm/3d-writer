"""Wave-3b pipeline job kinds: thin glue between the jobs registry (lane B1)
and the committed solver/validation/export engines (lanes B5/B6).

Registered kinds (via :func:`register` onto a JobRunner):
- ``solve-constraints`` : params {entities, constraints, tolerance?,
  maxIterations?} -> ``constraint_solver.run`` result (status,
  perConstraintResiduals, adjustedEntities, ...). Entity specs may carry a
  nested ``geometry`` mapping — flattened to the solver's param-level spec
  (``entities`` on a job is the solver flat dict form per LANE-F2).
- ``run-validation``    : params {entities, constraints?, dimensions?,
  pageDims?} -> ``{issues: [...], counts: {...}}`` — issues carry the
  severity tier (fatal/warn/advisory), the matched check name and entityId.
- ``compare-overlay``   : params {entities, sourceEntities?} ->
  per-entity deviation residuals between reconstructed geometry and source
  candidates (``{id, geometry}`` lists; positional match first, then id
  match). Pure geometry deviations — never a raw pixel diff.
- ``export``            : params {format: svg|pdf|dxf|hpgl|gcode, options?}
  over a supplied ``document`` or the stored project document; file bytes
  land in ``<data_dir>/exports`` and are registered via
  ``store.record_export``.
- ``convert-page`` (LANE R1-orch): params {pageId, scope: regions|full,
  runOcr=false} -> the S3→S4→S5→graph→compile product spine result envelope
  ({entities, layers, warnings, sessions}); lives ONLY in the job record.

Pure-glue module: the three parameter-free kinds are also registered into
``jobs.BUILTIN_JOB_KINDS`` at import time; the stateful ``export`` kind needs
writers/dirs and is only ever bound by :func:`register`.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from .constraint_solver import SOLVER_TOLERANCE, run as run_constraint_solve
from .validation import validate

if TYPE_CHECKING:  # pragma: no cover - typing only
    from ..jobs import JobRunner

    ProgressReporter = Callable[..., None]
else:
    ProgressReporter = Callable[..., None]

SOLVE_KIND = "solve-constraints"
VALIDATION_KIND = "run-validation"
COMPARE_KIND = "compare-overlay"
EXPORT_KIND = "export"
CONVERT_KIND = "convert-page"


# --------------------------------------------------------------------- helpers --


def flatten_entity_spec(entity: dict) -> dict:
    """Solver spec: numeric params at top level, plus ``locked``/``type`` keys."""
    if not isinstance(entity, dict):
        raise ValueError(f"entity spec must be a dict, got {type(entity).__name__}")
    out = dict(entity)
    geom = out.pop("geometry", None)
    if isinstance(geom, dict):
        out.update({k: v for k, v in geom.items() if k != "type"})
        out["type"] = geom.get("type", out.get("type"))
    return out


def flatten_entities(entities: dict[str, Any]) -> dict[str, dict]:
    return {eid: flatten_entity_spec(spec) for eid, spec in dict(entities).items()}


def _sample_polyline(geom: dict, samples: int = 16) -> list[tuple[float, float]]:
    """Discretize any supported geometry into a mm-space polyline."""
    if not isinstance(geom, dict):
        raise ValueError(f"geometry must be a dict, got {type(geom).__name__}")
    gtype = str(geom.get("type", ""))
    if gtype == "point":
        return [(float(geom["x"]), float(geom["y"]))]
    if gtype == "line":
        return [(float(geom["x1"]), float(geom["y1"])), (float(geom["x2"]), float(geom["y2"]))]
    if gtype in ("polyline", "spline"):
        return [(float(p[0]), float(p[1])) for p in geom.get("points", [])]
    if gtype == "circle":
        cx, cy, r = float(geom["cx"]), float(geom["cy"]), float(geom["r"])
        return [
            (cx + r * math.cos(2 * math.pi * i / samples), cy + r * math.sin(2 * math.pi * i / samples))
            for i in range(samples + 1)
        ]
    if gtype == "arc":
        cx, cy, r = float(geom["cx"]), float(geom["cy"]), float(geom["r"])
        a0 = float(geom["startAngleDeg"])
        a1 = float(geom["endAngleDeg"])
        sweep = (a1 - a0) % 360 if geom.get("direction", "ccw") == "ccw" else -((a0 - a1) % 360)
        if abs(sweep) < 1e-12:
            sweep += 360.0
        return [
            (cx + r * math.cos(math.radians(a0 + sweep * i / samples)), cy + r * math.sin(math.radians(a0 + sweep * i / samples)))
            for i in range(samples + 1)
        ]
    if gtype == "ellipse":
        cx, cy = float(geom["cx"]), float(geom["cy"])
        rx, ry = float(geom["rx"]), float(geom["ry"])
        rot = math.radians(float(geom.get("rotationDeg", 0.0)))
        cr, sr = math.cos(rot), math.sin(rot)
        pts = []
        for i in range(samples + 1):
            t = 2 * math.pi * i / samples
            lx, ly = rx * math.cos(t), ry * math.sin(t)
            pts.append((cx + lx * cr - ly * sr, cy + lx * sr + ly * cr))
        return pts
    raise ValueError(f"unsupported geometry type for deviation sampling: {gtype!r}")


def _dedup(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for p in pts:
        if not out or abs(out[-1][0] - p[0]) > 1e-9 or abs(out[-1][1] - p[1]) > 1e-9:
            out.append(p)
    return out if len(out) > 1 else pts


def symmetric_deviation(a: list[tuple[float, float]], b: list[tuple[float, float]]) -> float:
    """Mean nearest-point distance computed both ways (polylines in mm)."""
    if not a or not b:
        return math.inf

    def d2(px: float, py: float, qx: float, qy: float) -> float:
        return (px - qx) ** 2 + (py - qy) ** 2

    def mean_nearest(src: list[tuple[float, float]], dst: list[tuple[float, float]]) -> float:
        return sum(math.sqrt(min(d2(sx, sy, qx, qy) for (qx, qy) in dst)) for sx, sy in src) / len(src)

    a, b = _dedup(a), _dedup(b)
    return max(mean_nearest(a, b), mean_nearest(b, a))


# ------------------------------------------------------------------- handlers --


def run_solve(job: dict, params: dict, report: ProgressReporter) -> dict:
    report(progress=0.2, stage="prepare")  # type: ignore[call-arg]
    entities = flatten_entities(params.get("entities") or {})
    tolerance = params.get("tolerance")
    max_iterations = params.get("maxIterations")
    result = run_constraint_solve(
        entities,
        list(params.get("constraints") or []),
        tolerance=float(tolerance) if tolerance is not None else SOLVER_TOLERANCE,
        max_iterations=int(max_iterations) if max_iterations is not None else 200,
    )
    report(progress=1.0, stage="solved")  # type: ignore[call-arg]
    return result


def run_validation_job(job: dict, params: dict, report: ProgressReporter) -> dict:
    report(progress=0.2, stage="validate")  # type: ignore[call-arg]
    rep = validate(
        params.get("entities") or [],
        params.get("constraints") or [],
        params.get("dimensions") or [],
        params.get("pageDims"),
    )
    report(progress=1.0, stage="validated")  # type: ignore[call-arg]
    tiers = rep.to_dicts()  # already plain dicts, tiered fatal/warnings/advisory
    return {
        "issues": [i for tier in tiers.values() for i in tier],
        "tiers": tiers,
        "ok": rep.ok,
    }


def run_compare_overlay(job: dict, params: dict, report: ProgressReporter) -> dict:
    report(progress=0.2, stage="compare")  # type: ignore[call-arg]
    entities = [e for e in (params.get("entities") or []) if isinstance(e, dict)]
    source = [s for s in (params.get("sourceEntities") or []) if isinstance(s, dict)]
    tol = params.get("deviationToleranceMm")

    def geometry_of(item: dict) -> dict:
        if isinstance(item.get("geometry"), dict):
            return item["geometry"]
        return item

    def eid(item: dict, fallback: int) -> str:
        return str(item.get("id", f"#source{fallback}"))

    by_id: dict[str, dict] = {}
    for j, s in enumerate(source):
        by_id[eid(s, j)] = geometry_of(s)
    source_order = [geometry_of(s) for s in source]

    residuals = []
    for i, entity in enumerate(entities):
        eid_ = str(entity.get("id", f"#entity{i}"))
        candidate = geometry_of(source[i]) if i < len(source_order) else by_id.get(eid_)
        match = eid(source[i], i) if i < len(source_order) else (eid_ if eid_ in by_id else None)
        residual = None
        if candidate is not None:
            try:
                residual = symmetric_deviation(_sample_polyline(geometry_of(entity)), _sample_polyline(candidate))
            except ValueError:
                residual = None
        residuals.append({
            "entityId": eid_,
            "residualMm": residual,
            "matchedSourceId": match,
            "toleranceMm": tol,
            "exceedsTolerance": (residual is not None and tol is not None and residual > float(tol)),
        })
    report(progress=1.0, stage="compared")  # type: ignore[call-arg]
    return {
        "residuals": residuals,
        "compared": sum(1 for r in residuals if r["residualMm"] is not None),
    }


EXPORTERS = {
    "svg": ("traceforge.export.svg", "export"),
    "pdf": ("traceforge.export.pdf", "export"),
    "dxf": ("traceforge.export.dxf", "export"),
    "hpgl": ("traceforge.export.hpgl", "export"),
    "gcode": ("traceforge.export.gcode", "export_gcode"),
}


def _allow_unsafe_macros() -> bool:
    """Same operator escape hatch as the profiles API (T2-F1)."""
    import os

    return os.environ.get("TRACEFORGE_ALLOW_UNSAFE_MACROS", "") == "1"


def _sanitize_untrusted_profile_payload(payload: dict) -> dict:
    """Strip client-controlled trust fields from a profile arriving via an
    untrusted carrier (document payload / job options). Stored server-side
    profile rows are trusted as persisted (the API already hardened them)."""
    out = dict(payload)
    out["trusted"] = False
    machine = out.get("machine")
    if isinstance(machine, dict) and not _allow_unsafe_macros():
        out["machine"] = {**machine, "safeMode": True}
    return out


def resolve_gcode_profile(envelope: Any, store: Any, options: dict) -> Any:
    """Resolve the machine profile for a gcode export job (T2-F3 fix).

    Order: ``options.machineProfileId`` (looked up in the document's
    machineProfiles, then the persisted profile store) -> the document's
    first machine profile -> the bundled GRBL default built from schema
    defaults. Profiles that did not come from the persisted store are
    sanitized (client-supplied ``trusted``/``safeMode`` never survives).
    """
    from traceforge.schema import MachineProfile, bundled_grbl_profile

    options = options or {}
    doc_profiles = list(getattr(envelope.document, "machineProfiles", None) or [])

    want = options.get("machineProfileId") or options.get("profileId")
    if want is not None:
        want = str(want)
        for p in doc_profiles:
            if str(getattr(p, "id", "")) == want:
                payload = p.model_dump() if hasattr(p, "model_dump") else dict(p)
                return MachineProfile.model_validate(_sanitize_untrusted_profile_payload(payload))
        if store is not None:
            for row in store.list_profiles():
                payload = row.get("payload") or {}
                if want in (str(row.get("id")), str(payload.get("id", ""))):
                    return MachineProfile.model_validate(payload)  # persisted = server-managed
        raise ValueError(f"machine profile {want!r} not found (document profiles or store)")

    if doc_profiles:
        first = doc_profiles[0]
        payload = first.model_dump() if hasattr(first, "model_dump") else dict(first)
        return MachineProfile.model_validate(_sanitize_untrusted_profile_payload(payload))
    return bundled_grbl_profile()


def run_export_with(store: Any, files_dir: Path | None) -> Callable[[dict, dict, ProgressReporter], dict]:
    """Build the stateful ``export`` handler bound to a store + exports dir."""

    def handler(job: dict, params: dict, report: ProgressReporter) -> dict:
        report(progress=0.1, stage="document")  # type: ignore[call-arg]
        from importlib import import_module

        fmt = str(params.get("format") or "svg").lower()
        if fmt not in EXPORTERS:
            raise ValueError(f"unknown export format {fmt!r}; known: {sorted(EXPORTERS)}")
        module_name, fn_name = EXPORTERS[fmt]
        exporter = getattr(import_module(module_name), fn_name)

        document = params.get("document")
        if document is None:
            project_id = job.get("project_id") or params.get("projectId")
            if project_id is None:
                raise ValueError("export job needs `document` in params or a project_id")
            doc = store.get_document(int(project_id))
            if doc is None:
                raise ValueError(f"project {project_id} has no stored document")
            document = doc["payload"].get("document")
        report(progress=0.4, stage="export")  # type: ignore[call-arg]

        from traceforge.schema import DocumentEnvelope

        envelope = DocumentEnvelope.model_validate({"document": document})
        options = params.get("options") or {}
        if fmt == "gcode":
            # T2-F3 fix: export_gcode needs the machine profile (the options
            # dict used to land in its `profile` slot -> AttributeError).
            # safeMode comes from the sanitized profile, never from options.
            profile = resolve_gcode_profile(envelope, store, options)
            options = {k: v for k, v in options.items() if k not in ("safeMode", "profile")}
            result = exporter(envelope, profile, options)
        else:
            result = exporter(envelope, options)
        report(progress=0.8, stage="store")  # type: ignore[call-arg]
        data = result.data if isinstance(result.data, bytes) else str(result.data).encode("utf-8")

        path = None
        if files_dir is not None:
            exports_dir = Path(files_dir).parent / "exports"
            exports_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
            base = f"export-{job.get('id', 'adhoc')}-{stamp}{result.suffix}"
            path = exports_dir / base
            path.write_bytes(data)
            try:
                store.record_export(int(job.get("project_id") or params.get("projectId") or 0), fmt, str(path))
            except Exception:  # noqa: BLE001 - record best-effort; the file exists
                pass
        return {
            "format": fmt,
            "path": str(path) if path is not None else None,
            "mime": result.mime,
            "bytes": len(data),
            "report": result.report,
        }

    return handler


# ------------------------------------------------------------- registration --


def register(runner: "JobRunner") -> None:
    """Bind all four wave-3b kinds onto a JobRunner (idempotent per runner).

    Also binds the pure kinds into ``jobs.BUILTIN_JOB_KINDS`` if not already
    there so the runner's in-registry covers submission validation too.
    """
    try:
        from ..jobs import BUILTIN_JOB_KINDS

        for kind, fn in HANDLERS.items():
            BUILTIN_JOB_KINDS.setdefault(kind, fn)
    except Exception:  # noqa: BLE001 - binder missing runner-only glue is fine
        pass
    for kind, fn in HANDLERS.items():
        if kind != EXPORT_KIND and kind not in runner.kinds:
            runner.register(kind, fn)
    if EXPORT_KIND not in runner.kinds:
        files_dir = getattr(runner.store, "files_dir", None)
        runner.register(EXPORT_KIND, run_export_with(runner.store, Path(files_dir) if files_dir else None))
    # LANE R1-orch: convert-page is stateful like export (needs the store for
    # the page/raster lookup), so it too is bound per-runner, never into the
    # pure BUILTIN_JOB_KINDS registry.
    if CONVERT_KIND not in runner.kinds:
        from .convert import run_convert_with

        runner.register(CONVERT_KIND, run_convert_with(runner.store))


HANDLERS = {
    SOLVE_KIND: run_solve,
    VALIDATION_KIND: run_validation_job,
    COMPARE_KIND: run_compare_overlay,
}


__all__ = [
    SOLVE_KIND,
    VALIDATION_KIND,
    COMPARE_KIND,
    EXPORT_KIND,
    CONVERT_KIND,
    "run_solve",
    "run_validation_job",
    "run_compare_overlay",
    "run_export_with",
    "register",
    "HANDLERS",
    "resolve_gcode_profile",
    "flatten_entities",
    "flatten_entity_spec",
    "symmetric_deviation",
]
