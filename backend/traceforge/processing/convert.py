"""convert-page orchestration (LANE R1-orch): the product spine S3→S4→S5→graph→compile.

One job kind, ``convert-page``, runs the whole conversion for ONE stored page
and returns a result envelope that lives ONLY in the job record:

    {"entities": [...schema-Entity dicts...],
     "layers":   [...ISO layer dicts...],
     "warnings": [...strings...],
     "sessions": {"stageTimings": {stage: seconds}, "regionClasses": {cls: n},
                  "candidateCounts": {"line": n, "circle": n, "arc": n},
                  "graph": {...}, "scope": "...", "pageId": .., "scopeMasks": {...},
                  "arcStage": {...}, "ocrRequested": bool,
                  "ocr": {adapter, tokenCount, tokens, elapsedS} | error-stub | None,
                  "dimensions": {recordCount, unparsed, records, elapsedS}
                                | {adapter: stub, note} | {error} | None}}

Job-safety (RESTRATEGY shift 2, SPEC 9): the handler NEVER mutates the stored
document, the page row or the stored raster; the client commits results via the
existing document PUT.  Re-submission therefore never clobbers anything.

Stage plan (each timed + reported via ``report(progress, stage=...)`` in the
existing kinds' style):

  a ``load-raster``      store page lookup (typed :class:`UnknownPageError` ->
                         404-mapped at the API) + :func:`ingestion.load_source`
                         (the same S1 path a real page upload goes through).
  b ``preprocess``       S3 chain with R0 defaults (docs/RESTRATEGY.md):
                         to_grayscale, correct_illumination, normalize_contrast,
                         denoise{method:median}, binarize, morph_cleanup. The
                         pre-binarize (denoise-stage) image feeds S5; the final
                         ink mask (255=ink) feeds S4.
  c ``segment-regions``  S4 :func:`region_segmentation.segment_regions`.
  d ``scope-mask``       scope="regions" restricts the S5 ink to connected
                         components of regions whose class is in the scope class
                         set; scope="full" keeps the raw ink (fallback posture).
                         See :func:`build_scope_masks` for the exact two masks.
  e ``detect-primitives``S5 on the denoise-stage gray image:
                         detect_lines(mask_lines), detect_circles(mask_circles),
                         analytic arcs on the residual. ``cv2.setRNGSeed``
                         pins the probabilistic Hough so the SAME input yields
                         the same candidates (result/id stability).
                         WIRING NOTE (recorded per the brief, nothing faked):
                         detect_circles consumes ONLY the scope-mask exclusion,
                         NOT the line evidence — chaining line evidence into
                         the circle call makes detect_lines' own chord
                         fragments on a drawn circle's rim eat the rim before
                         RANSAC ever runs (even a clean isolated r=45 circle
                         returns ZERO candidates then; verified on a synthetic
                         regression). Consumed-ink chaining is kept for the
                         residual-arc stage, which is exactly what the existing
                         ``geometry_graph.detect_primitives_graph`` contract is.
  f ``geometry-graph``   build_geometry_graph(candidates) (observer graph; its
                         stats are reported in the envelope, the graph itself is
                         provenance-grade and kept out of the product envelope).
  g ``compile``          compile_candidates(..., scale=None) — units stay source
                         px; every entity is flagged requiresCalibration and the
                         compile warnings carry the missing-scale message.

The handler is stateful (needs the store for the page/raster lookup) and is
bound per-runner by ``processing.pipeline_jobs.register`` exactly like the
``export`` kind — never attached to the pure BUILTIN_JOB_KINDS registry.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

import cv2
import numpy as np

if TYPE_CHECKING:  # pragma: no cover - typing only
    from ..store import Store

    ProgressReporter = Any
else:
    ProgressReporter = Any

from . import preprocessing as s3
from .arc_fitting import fit_arc
from .circle_fitting import detect_circles
from .compile import compile_candidates
from .geometry_graph import build_geometry_graph
from .ingestion import MalformedSourceError, load_source
from .line_detection import detect_lines
from .region_segmentation import segment_regions
from .ocr import get_adapter  # lazy factory: paddle imports stay out of module import
from .dimensions import MAX_DIMENSION_RECORDS, build_dimension_records

__all__ = [
    "CONVERT_PAGE_KIND",
    "UnknownPageError",
    "ConvertPageError",
    "SCOPE_LINE_CLASSES",
    "SCOPE_CIRCLE_CLASSES",
    "ScopeMasks",
    "build_scope_masks",
    "run_convert_pipeline",
    "run_convert_with",
    "run_dimension_stage",
    "S3_CHAIN_STEPS",
]

CONVERT_PAGE_KIND = "convert-page"

# Typed failures surfaced on the API boundary: UnknownPageError -> 404,
# ConvertPageError / S3 errors -> job failure with the typed name in the text.
class UnknownPageError(LookupError):
    """The requested page id does not exist in the store (maps to HTTP 404)."""


class ConvertPageError(ValueError):
    """A page cannot be converted (no raster ref, unreadable/degenerate raster)."""


# Scope class set (RESTRATEGY re-strategy conclusion 3 + LANE-R1-ORCH item d):
# base geometry classes for BOTH detector calls...
SCOPE_CIRCLE_CLASSES = frozenset(
    {"main-geometry", "centerline", "hidden-line", "construction"}
)
# ...extension-line ink may stay for the LINE call (dimension annotations are
# re-anchoring evidence) but MUST be excluded for the circle call so dimension
# leader/extension strokes can never help defeat or fake a circle.  Hatching
# and text belong to NEITHER mask — hatching outbound (annulus false positives)
# and text is not geometry.  The two masks therefore actually differ.
SCOPE_LINE_CLASSES = SCOPE_CIRCLE_CLASSES | {"extension-line"}

SCOPES = ("regions", "full")

# R0 defaults (docs/RESTRATEGY.md § R0 measured results, "the chain").
S3_CHAIN_STEPS: list[tuple[str, dict | None]] = [
    ("to_grayscale", None),
    ("correct_illumination", None),
    ("normalize_contrast", None),
    ("denoise", {"method": "median"}),
    ("binarize", None),
    ("morph_cleanup", None),
]
_S5_IMAGE_STAGE = "denoise"  # last pre-binarize stage in the chain

# Determinism: cv2.HoughLinesP (line_detection._hough_segments) consumes the
# process-wide cv RNG; seeding it at the top of the detection stage makes the
# same input raster produce byte-identical candidates -> stable compiled ids.
DETECTOR_RNG_SEED = 20261

# Residual-arc stage wiring: verbatim reuse of the geometry_graph
# detect_primitives_graph residual-loop thresholds + affordability cap.
ARC_STAGE_MIN_AREA_PX = 20
ARC_STAGE_MIN_EXTENT_PX = 15
ARC_STAGE_MIN_COVERAGE_DEG = 30.0
ARC_STAGE_MAX_COVERAGE_DEG = 345.0
ARC_STAGE_MAX_RMS_PX = 2.0
ARC_STAGE_MAX_COMPONENTS = 200
ARC_STAGE_MAX_POINTS_PER_COMPONENT = 4000


# ------------------------------------------------------------- scope masks ---
@dataclass
class ScopeMasks:
    """The two S5 input masks for one convert pass (bool arrays, True = ink allowed).

    ``lines``: ink for detect_lines (geometry classes + extension-line).
    ``circles``: ink for detect_circles (geometry classes, extension-line cut).
    Both are False when ``scope="full"``: the raw ink is used unmasked.
    """

    lines: np.ndarray
    circles: np.ndarray
    includedComponentIds: dict[str, list[int]] = field(default_factory=dict)
    classCounts: dict[str, int] = field(default_factory=dict)
    scope: str = "regions"
    maskedOutInkPx: int = 0


def build_scope_masks(ink: np.ndarray, regions: list, scope: str) -> ScopeMasks:
    """Region-scoped S5 masks from the S4 regions (classify, never delete).

    The masks are derived from ``component_ids`` of the regions built by
    :func:`region_segmentation.segment_regions` on the SAME ink mask, so the
    labels are re-derived with the identical
    ``cv2.connectedComponentsWithStats(ink, connectivity=8)`` call S4 used.
    """
    ink_bool = np.asarray(ink, bool)
    if scope not in SCOPES:
        raise ConvertPageError(f"scope must be one of {SCOPES}: {scope!r}")
    if scope == "full":
        return ScopeMasks(
            lines=np.ones(ink_bool.shape, bool),
            circles=np.ones(ink_bool.shape, bool),
            scope="full",
            classCounts=_region_class_counts(regions),
        )

    labels = np.zeros(ink_bool.shape, np.int32)
    if ink_bool.any():
        # identical invocation to segment_regions._ink_mask path so the
        # component ids match the regions' component_ids exactly.
        _, labels, _, _ = cv2.connectedComponentsWithStats(
            ink_bool.astype(np.uint8), connectivity=8
        )

    line_ids: set[int] = set()
    circle_ids: set[int] = set()
    counts = _region_class_counts(regions)
    for region in regions:
        cls = getattr(region, "top_type", None) or "unknown"
        cids = getattr(region, "component_ids", ()) or ()
        if cls in SCOPE_LINE_CLASSES:
            line_ids.update(int(c) for c in cids)
        if cls in SCOPE_CIRCLE_CLASSES:
            circle_ids.update(int(c) for c in cids)

    ones = labels != 0

    def mask_for(ids: set[int]) -> np.ndarray:
        out = np.zeros(ink_bool.shape, bool)
        if not ids or not ones.any():
            return out
        wanted = np.fromiter(ids, dtype=np.int64, count=len(ids))
        members = np.isin(labels, wanted)
        return members & ones

    lines_mask = mask_for(line_ids)
    circles_mask = mask_for(circle_ids)
    masked_out = int(int(ones.sum()) - int(lines_mask.sum()))
    return ScopeMasks(
        lines=lines_mask,
        circles=circles_mask,
        includedComponentIds={
            "lines": sorted(line_ids),
            "circles": sorted(circle_ids),
        },
        classCounts=counts,
        scope="regions",
        maskedOutInkPx=int(masked_out),
    )


def _region_class_counts(regions: list) -> dict[str, int]:
    out: dict[str, int] = {}
    for region in regions:
        cls = getattr(region, "top_type", None) or "unknown"
        out[cls] = out.get(cls, 0) + 1
    return dict(sorted(out.items()))


# --------------------------------------------------------------- detection ---
def _mark_consumed(target: np.ndarray, points: Any) -> None:
    """Flag ±3 px around evidence pixels as consumed (same kernel as the
    existing detect_primitives_graph wiring so detector behaviour matches)."""
    pts = np.asarray(points, float) if points is not None else []
    h, w = target.shape
    for p in pts:
        ix, iy = int(round(float(p[0]))), int(round(float(p[1])))
        if 0 <= iy < h and 0 <= ix < w:
            target[max(0, iy - 3):iy + 4, max(0, ix - 3):ix + 4] = True


def _detect_residual_arcs(
    residual_ink: np.ndarray,
) -> tuple[list[dict], dict[str, Any]]:
    """Analytic arc fits on the residual ink (mask of allowed-and-unconsumed px).

    Exact wiring (recorded per the brief, nothing faked): for every residual
    connected component passing the same prefilter the existing
    ``geometry_graph.detect_primitives_graph`` residual loop uses
    (area >= 20 px, max(w, h) >= 15 px, points downsampled to <= 4000),
    ``arc_fitting.fit_arc(points=...)`` is tried; a fit is accepted when
    30 <= coverageDeg <= 345 and residualRms <= 2.0 px.  An affordability cap
    of 200 components guards the job budget: anything beyond is COUNTED and
    reported as skipped — never silently dropped.
    """
    arcs: list[dict] = []
    report: dict[str, Any] = {
        "ran": False,
        "componentsScanned": 0,
        "componentsSkippedForBudget": 0,
        "candidates": 0,
    }
    if residual_ink.dtype != np.uint8:
        residual = (np.asarray(residual_ink, bool)).astype(np.uint8)
    else:
        residual = residual_ink.copy()
    if not residual.any():
        return arcs, report
    report["ran"] = True
    num, labels, stats, _ = cv2.connectedComponentsWithStats(residual, 8)
    # R-PERF3 fix: per-label pixels are fetched ONCE (row-major argsort
    # grouping, the same T4-F1 discipline detect_lines uses) instead of one
    # full-raster ``np.nonzero(labels == lab)`` scan per scanned component -
    # on the page-3 raster that was ARC_STAGE_MAX_COMPONENTS full-page numpy
    # passes (~2.8 s at one worker's thread budget). A stable sort by label
    # keeps the global row-major order the per-label ``nonzero`` produced,
    # so every component's point list (and hence every arc fit and the
    # deterministic candidate set) is byte-identical.
    ys_all, xs_all = np.nonzero(labels)
    labs_all = labels[ys_all, xs_all]
    order = np.argsort(labs_all, kind="stable")
    px_x = xs_all[order]
    px_y = ys_all[order]
    del order, xs_all, ys_all
    lab_starts = np.concatenate(
        ([0], np.cumsum(np.bincount(labs_all, minlength=num)))).astype(int)
    del labs_all
    for lab in range(1, num):
        if report["componentsScanned"] >= ARC_STAGE_MAX_COMPONENTS:
            report["componentsSkippedForBudget"] = num - lab
            break
        x, y, w, h, area = stats[lab]
        if area < ARC_STAGE_MIN_AREA_PX or max(w, h) < ARC_STAGE_MIN_EXTENT_PX:
            continue
        lo, hi = int(lab_starts[lab]), int(lab_starts[lab + 1])
        pts = np.stack([px_x[lo:hi], px_y[lo:hi]], axis=1).astype(float)
        if len(pts) > ARC_STAGE_MAX_POINTS_PER_COMPONENT:
            pts = pts[:: max(1, len(pts) // ARC_STAGE_MAX_POINTS_PER_COMPONENT)]
        report["componentsScanned"] += 1
        try:
            arc = fit_arc(points=pts)
        except Exception:  # noqa: BLE001 - fit failure of one component never kills the job
            continue
        if arc is None:
            continue
        if (ARC_STAGE_MIN_COVERAGE_DEG <= float(arc["coverageDeg"]) <= ARC_STAGE_MAX_COVERAGE_DEG
                and float(arc["residualRms"]) <= ARC_STAGE_MAX_RMS_PX):
            arcs.append(arc)
    report["candidates"] = len(arcs)
    return arcs, report


# ----------------------------------------------------------------- pipeline --
def run_convert_pipeline(
    page_id: int,
    scope: str,
    run_ocr: bool,
    report: ProgressReporter,
    store: "Store",
) -> dict[str, Any]:
    """Run the full convert-page pipeline for one stored page. Pure result."""
    def _t() -> float:
        return time.perf_counter()

    timings: dict[str, float] = {}
    if scope not in SCOPES:
        raise ConvertPageError(f"scope must be one of {SCOPES}: {scope!r}")

    # ---- (a) load the page's raster --------------------------------------
    t0 = _t()
    page = store.get_page(int(page_id))
    if page is None:
        raise UnknownPageError(f"unknown page {page_id}")
    meta = page.get("meta") or {}
    file_name = meta.get("file_name")
    if not file_name:
        raise ConvertPageError(f"page {page_id} has no raster file reference")
    raster_path = store.raster_path(file_name)
    if not raster_path.exists():
        raise ConvertPageError(f"raster missing from storage: {file_name}")
    dpi = page.get("dpi")
    try:
        load_dpi = int(dpi) if dpi is not None else 200
        source = load_source(raster_path, dpi=load_dpi)
    except MalformedSourceError as exc:
        raise ConvertPageError(f"stored raster of page {page_id} is unreadable: {exc}") from exc
    timings["load-raster"] = round(_t() - t0, 3)
    report(progress=0.05, stage="load-raster")  # type: ignore[call-arg]

    # ---- (b) S3 chain (R0 defaults) --------------------------------------
    t0 = _t()
    processed, previews = s3.run_chain(source.pixels, S3_CHAIN_STEPS)
    ink = np.asarray(processed).astype(bool)  # final ink mask (255 = ink)
    s5_image = None
    for preview in previews:
        if preview.stage == _S5_IMAGE_STAGE:
            s5_image = preview.image
            break
    if s5_image is None:
        raise ConvertPageError("S3 chain did not run the denoise stage")
    timings["preprocess"] = round(_t() - t0, 3)
    report(progress=0.25, stage="preprocess")  # type: ignore[call-arg]

    # ---- (c) S4 segment_regions ------------------------------------------
    t0 = _t()
    regions = segment_regions(np.asarray(processed, np.uint8))
    timings["segment-regions"] = round(_t() - t0, 3)
    report(progress=0.45, stage="segment-regions")  # type: ignore[call-arg]

    # ---- (d) scope masks --------------------------------------------------
    t0 = _t()
    masks = build_scope_masks(ink, regions, scope)
    timings["scope-mask"] = round(_t() - t0, 3)
    report(progress=0.55, stage="scope-mask")  # type: ignore[call-arg]

    # ---- (e) S5: lines -> circles (scope mask only) -> residual arcs ------
    t0 = _t()
    cv2.setRNGSeed(DETECTOR_RNG_SEED)
    excluded_lines = ink & ~masks.lines if scope == "regions" else None
    lines = detect_lines(s5_image, excluded_mask=excluded_lines)

    # circles: scope-mask exclusion ONLY (see the wiring note in the module
    # docstring — line-evidence chaining here eats every drawn circle's rim).
    excluded_circles = ink & ~masks.circles if scope == "regions" else None
    circles = detect_circles(s5_image, excluded_mask=excluded_circles)

    consumed = np.zeros(ink.shape, bool)
    for seg in lines:
        _mark_consumed(consumed, seg.get("evidencePoints"))
    circle_consumed = consumed.copy()
    for circ in circles:
        _mark_consumed(circle_consumed, circ.get("evidencePoints"))
    # residual = scope-allowed ink that is neither line nor circle evidence
    residual = (masks.lines | masks.circles) & ink & ~circle_consumed
    arcs, arc_report = _detect_residual_arcs(residual)
    timings["detect-primitives"] = round(_t() - t0, 3)
    report(progress=0.75, stage="detect-primitives")  # type: ignore[call-arg]

    candidates_flat = [*lines, *circles, *arcs]

    # ---- (f) geometry graph ----------------------------------------------
    t0 = _t()
    graph = build_geometry_graph(candidates_flat) if candidates_flat else {"stats": {"counts": {"line": 0, "circle": 0, "arc": 0}}, "relations": []}
    timings["geometry-graph"] = round(_t() - t0, 3)
    report(progress=0.85, stage="geometry-graph")  # type: ignore[call-arg]

    # ---- (g) compile (scale=None: coordinates stay source px) ------------
    t0 = _t()
    compiled = compile_candidates(
        {"lines": lines, "circles": circles, "arcs": arcs},
        source_page_id=str(page_id),
        scale=None,
    )
    timings["compile"] = round(_t() - t0, 3)
    report(progress=0.95, stage="compile")  # type: ignore[call-arg]

    warnings = list(compiled.warnings)
    ocr_stage: dict[str, Any] = {}
    dimensions_stage: dict[str, Any] | None = None
    if run_ocr:
        # S6 OCR stage (Wave C2 handoff, now real): run the OCR adapter on the
        # stored raster and attach the raw tokens to the result session. The
        # pipeline NEVER interprets tokens here (no scale invention) - the
        # dimension-consensus consumer does that in the next wave. Engine
        # failures are graded as warnings and never block the pipeline.
        ocr_stage = _run_ocr_stage(raster_path)
        if ocr_stage.get("error"):
            warnings.insert(
                0,
                "ocr-unavailable-on-host: runOcr=true accepted but the OCR "
                f"stage failed ({ocr_stage['error']}); dimensions remain "
                "uninterpreted",
            )
        elif ocr_stage.get("adapter") == "stub":
            warnings.insert(
                0,
                "ocr-unavailable-on-host: runOcr=true accepted but this host "
                "provides only the deterministic stub OCR (no real "
                "recognition; ADR-005 no-AVX posture); dimensions remain "
                "uninterpreted",
            )
        # S6b typed-dimension stage (LANE R2-DIMS): ONLY when the OCR stage
        # produced real tokens (non-stub adapter, no engine error) does the
        # stage parse + associate them; the stub host gets the honest
        # stub-note session instead. NON-fatal: any failure grades as a
        # warning + {"error": ...} and never blocks the job.
        if ocr_stage.get("error"):
            pass  # no real tokens -> no typed records possible
        elif ocr_stage.get("adapter") == "stub":
            dimensions_stage = {
                "adapter": "stub",
                "note": (
                    "stub OCR host (ADR-005 no-AVX posture): no real tokens, "
                    "the typed-dimension stage never invents records; rerun "
                    "with real OCR on a capable host to populate records"
                ),
            }
            warnings.insert(
                0,
                "dimensions-unavailable-on-host: runOcr=true accepted but "
                "this host provides only the deterministic stub OCR, so no "
                "typed dimension records were produced (ADR-005 no-AVX "
                "posture; never invent)",
            )
        else:
            t0 = time.perf_counter()
            try:
                dimensions_stage = run_dimension_stage(
                    ocr_stage.get("tokens", []), compiled.entities
                )
            except Exception as exc:  # noqa: BLE001 - graded, never fatal
                dimensions_stage = {
                    "error": f"{type(exc).__name__}: {exc}",
                    "elapsedS": round(time.perf_counter() - t0, 1),
                }
                warnings.insert(
                    0,
                    "dimensions-stage-failed: run_dimension_stage raised "
                    f"({type(exc).__name__}: {exc}); dimensions remain "
                    "uninterpreted (graded, non-fatal)",
                )

    by_type: dict[str, int] = {"line": len(lines), "circle": len(circles), "arc": len(arcs)}
    sessions: dict[str, Any] = {
        "stageTimings": timings,
        "regionClasses": masks.classCounts,
        "candidateCounts": by_type,
        "graph": graph.get("stats", {"counts": by_type}),
        "scope": scope,
        "pageId": int(page_id),
        "scopeMasks": {
            "linesIncludedComponentIds": masks.includedComponentIds.get("lines", []),
            "circlesIncludedComponentIds": masks.includedComponentIds.get("circles", []),
            "maskedOutInkPx": masks.maskedOutInkPx if scope == "regions" else 0,
        },
        "arcStage": arc_report,
        "ocrRequested": bool(run_ocr),
        "ocr": ocr_stage if run_ocr else None,
        "dimensions": dimensions_stage if run_ocr else None,
        "sourcePageHash": source.source_hash,
    }
    return {
        "entities": compiled.entities,
        "layers": compiled.layers,
        "warnings": warnings,
        "sessions": sessions,
    }


def _run_ocr_stage(raster_path) -> dict[str, Any]:
    """One S6 OCR stage attempt: adapter rings, tokens serialized.

    NEVER raises: every failure (unavailable backend, engine import crash,
    recognition error) is returned as {"error": "..."} and graded up-stack.
    Tokens are raw - interpretation (scale consensus) is a separate stage.
    """
    t0 = time.perf_counter()
    try:
        adapter = get_adapter("auto")
    except Exception as exc:  # OcrBackendUnavailableError + anything explosiv
        return {"error": f"{type(exc).__name__}: {exc}"}
    try:
        tokens = adapter.recognize({"image": str(raster_path)})
    except Exception as exc:
        return {
            "adapter": getattr(adapter, "name", "unknown"),
            "error": f"{type(exc).__name__}: {exc}",
            "elapsedS": round(time.perf_counter() - t0, 1),
        }
    return {
        "adapter": getattr(adapter, "name", "unknown"),
        "tokenCount": len(tokens),
        "tokens": [
            {"text": t.text, "conf": round(float(t.conf), 3), "box": [round(float(v), 1) for v in t.box]}
            for t in tokens
        ],
        "elapsedS": round(time.perf_counter() - t0, 1),
    }


def run_dimension_stage(tokens: list, candidates: list) -> dict[str, Any]:
    """ONE S6b stage call (LANE R2-DIMS brief item 4): raw ocr tokens +
    compiled candidate entities -> typed dimension summary for
    ``sessions["dimensions"]``.

    Shape (frozen, brief item 5): ``{"recordCount": int, "unparsed": int,
    "records": [... <= 200 by descending conf...], "elapsedS": float}`` where
    ``recordCount`` is the total parsed-record count (the cap applies only to
    the emitted list).  Deterministic: fixed token order for ids, stable sort
    key (``-conf``, ``id``).  Raises are graded by the caller, never fatal.
    NO scale interpretation happens here (R3/R4 own that decision).
    """
    t0 = time.perf_counter()
    records, unparsed = build_dimension_records(tokens, candidates)
    ordered = sorted(records, key=lambda r: (-float(r["conf"]), str(r["id"])))
    return {
        "recordCount": len(records),
        "unparsed": int(unparsed),
        "records": ordered[:MAX_DIMENSION_RECORDS],
        "elapsedS": round(time.perf_counter() - t0, 3),
    }


def run_convert_with(store: "Store") -> Any:
    """Stateful ``convert-page`` handler bound to a store (like the export kind)."""

    def handler(job: dict, params: dict, report: ProgressReporter) -> dict[str, Any]:
        page_id = params.get("pageId")
        if page_id is None:
            raise ConvertPageError("convert-page params need a `pageId`")
        scope = params.get("scope", "regions") or "regions"
        run_ocr = bool(params.get("runOcr", False))
        return run_convert_pipeline(page_id, scope, run_ocr, report, store)

    return handler
