"""Hard perf gate: scoped convert of the REAL skripta1 page-3 sheet under budget.

LANE R-PERF3.  The live deployed incident was a page-3 scoped convert pinned
at ~100 % CPU for 10+ minutes right after the ``scope-mask`` stage report
(last progress 0.55, i.e. stalled inside the detect/segmentation work).  The
superlinear dense-pathology fixes (T4-F1 vectorized clustering, R1-perf
spatial bbox prescreen + slab fetching, R-PERF3 grouped residual fetch) must
keep the whole orchestration inside a hard 120 s budget at ONE worker's CPU
budget.  Runs the ``run_convert_pipeline``-equivalent orchestration exactly
like the convert-page job kind does (same store seeding path as
``test_convert_page``), on the real ``page3_rectified_reference.png``
fixture.  Skips with a reason when the fixture is not in the checkout -
never fabricates.
"""
from __future__ import annotations

import statistics
import time
from pathlib import Path

import cv2
import pytest

from traceforge.processing.ingestion import load_source
from traceforge.processing.pipeline_jobs import CONVERT_KIND
from traceforge.store import Store
from traceforge.jobs import JobRunner

# Same fixture-path pattern test_titleblock.py uses for the page-3 sheet.
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "skripta1" / "page3_rectified_reference.png"

BUDGET_S = 120.0
RUNS = 3


def test_convert_page3_scoped_under_120s(tmp_path):
    """Full convert-page orchestration of page 3 must finish under 120 s."""
    if not FIXTURE.is_file():
        pytest.skip(f"page-3 fixture not in checkout: {FIXTURE}")
    src = load_source(str(FIXTURE), dpi=200)
    ok, buf = cv2.imencode(".png", src.pixels)
    assert ok, "page-3 fixture re-encode failed"

    store = Store(db_path=tmp_path / "perf3.db", files_dir=tmp_path / "files")
    meta = store.save_raster(buf.tobytes(), "png")
    pid = store.create_project("Perf3")
    page_id = store.add_page(
        pid,
        source_ref=f"raster:{meta['file_name']}",
        dpi=None,
        meta={
            "file_name": meta["file_name"],
            "sha256": meta["sha256"],
            "size": meta["size"],
            "content_type": "image/png",
            "original_filename": "page3_rectified_reference.png",
        },
    )
    runner = JobRunner(store)

    timings: list[float] = []
    first_ids: list[str] | None = None
    last_result: dict | None = None
    for _run in range(RUNS):
        t0 = time.perf_counter()
        job = runner.run_sync(CONVERT_KIND, pid, {"pageId": page_id, "scope": "regions"})
        elapsed = time.perf_counter() - t0
        row = store.get_job(job["id"])
        assert row is not None
        assert row["status"] == "done", row.get("error")
        result = row["result"]
        timings.append(elapsed)
        ids = [e["id"] for e in result["entities"]]
        # determinism guardrail: same input -> same candidate ids every run
        if first_ids is None:
            first_ids = ids
            # the stalled incident hung between the scope-mask report and any
            # later stage: every stage must be present in the session now
            stage_timings = result["sessions"]["stageTimings"]
            for stage in ("load-raster", "preprocess", "segment-regions",
                          "scope-mask", "detect-primitives", "geometry-graph",
                          "compile"):
                assert stage in stage_timings, f"missing stage {stage}"
            assert result["sessions"]["candidateCounts"]["line"] > 0
        else:
            assert ids == first_ids, "ids changed between identical runs"
        last_result = result

    median = statistics.median(timings)
    # hard budget at one worker's CPU budget (deploy incident: 10+ minutes)
    assert median < BUDGET_S, f"page-3 convert took {median:.1f}s median > {BUDGET_S}s"
    assert last_result is not None
