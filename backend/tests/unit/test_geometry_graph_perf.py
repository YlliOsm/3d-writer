"""LANE-R-FIX-GRAPH hard perf gate: graph build on real document sizes.

The measured regression (LANE-R-FIX-GRAPH.md): the real KitProof document
(1370 line + 4 circle + 11 arc entities) drove the pre-fix
build_geometry_graph to 9.8-12.5 s (dev-VM baseline measured here: 9.0 s
median), making the constraints endpoint graph-bound. The indexed fast
path (dict grid for endpoint sharing + canonical-orientation buckets for
near-parallel) must keep the build far under the 2 s contract on a
synthetic document with the same entity mix.
"""
from __future__ import annotations

import math
import random
import time

from traceforge.processing import geometry_graph as gg


def _kitproof_like_candidates() -> list[dict]:
    """1385 candidates, same mix as the real sheet: 1370 lines (jittered
    box walls, scan noise, short template strokes), 4 circles, 11 arcs."""
    rng = random.Random(11)
    lines: list[dict] = []
    bw, bh = 100.0, 80.0
    cols, rows = 20, 14   # 280 boxes = 1120 wall lines
    for r in range(rows):
        for c in range(cols):
            x0 = c * bw + rng.uniform(-1.0, 1.0)
            y0 = r * bh + rng.uniform(-1.0, 1.0)
            lines += [
                {"type": "line", "p1": [x0, y0], "p2": [x0 + bw, y0]},
                {"type": "line", "p1": [x0 + bw, y0], "p2": [x0 + bw, y0 + bh]},
                {"type": "line", "p1": [x0 + bw, y0 + bh], "p2": [x0, y0 + bh]},
                {"type": "line", "p1": [x0, y0 + bh], "p2": [x0, y0]},
            ]
    while len(lines) < 1324:  # scan-noise filler
        x0 = rng.uniform(0, cols * bw)
        y0 = rng.uniform(0, rows * bh)
        a = rng.choice([0.0, 90.0, rng.uniform(0, 180)])
        length = rng.uniform(6, 40)
        lines.append({"type": "line", "p1": [x0, y0],
                      "p2": [x0 + length * math.cos(math.radians(a)),
                             y0 + length * math.sin(math.radians(a))]})
    for i in range(46):       # short template strokes -> exactly 1370 lines
        lines.append({"type": "line", "p1": [30.0 + i * 4, 1140.0],
                      "p2": [33.0 + i * 4, 1143.0]})
    cands = list(lines)
    cands += [
        {"type": "circle", "cx": 150.0, "cy": 100.0, "r": 25.0},
        {"type": "circle", "cx": 150.0, "cy": 100.0, "r": 60.0},
        {"type": "circle", "cx": 900.0, "cy": 400.0, "r": 32.0},
        {"type": "circle", "cx": 900.0, "cy": 400.0, "r": 70.0},
    ]
    for i in range(11):
        cands.append({"type": "arc", "cx": 1200.0 + i * 20, "cy": 900.0,
                      "r": 12.0 + i, "startAngleDeg": 10.0,
                      "endAngleDeg": 130.0})
    return cands


# hard dev-VM measured bound: median of the perf-gate runs; the 2 s
# LANE-R-FIX-GRAPH gate is the outer contract, this is the CI-resilient
# inner assert kept under the observed median x 3.
PERF_GATE_LIMIT_S = 1.5


def test_geometry_graph_1370_lines_under_two_seconds():
    cands = _kitproof_like_candidates()
    counts = {"line": 1370, "circle": 4, "arc": 11}
    assert len(cands) == 1385
    timings = []
    graph: dict = {}
    for _ in range(3):  # median of 3 runs, cold-cache first run included
        t0 = time.perf_counter()
        graph = gg.build_geometry_graph(cands)
        timings.append(time.perf_counter() - t0)
    timings.sort()
    median = timings[len(timings) // 2]
    # hard gate (LANE-R-FIX-GRAPH): the real-size graph build must clear
    # 2 s; the strict bound is kept under the dev-VM observed median x 3
    # for CI headroom (see PERF_GATE_LIMIT_S).
    assert median < 2.0, f"median graph build time {median:.3f}s >= 2s"
    assert median < PERF_GATE_LIMIT_S, \
        f"median graph build time {median:.3f}s >= {PERF_GATE_LIMIT_S}s"
    # sanity: the build actually produced the expected graph payload
    assert graph["stats"]["counts"] == counts
    assert graph["stats"]["relationCount"] == len(graph["relations"])
    print(f"\nmedian build_geometry_graph time: {median:.3f}s "
          f"(runs: {', '.join(f'{t:.3f}' for t in timings)})")
