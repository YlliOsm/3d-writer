"""LANE-R4-FIX hard perf gate: hypothesis pipeline on real document sizes.

The deployed regression (LANE-R4-FIX.md): the real KitProof document (1431
entities: 1370 line, 4 circle, 11 arc + template inserts) took > 60 s on
GET /api/v1/projects/{id}/constraints -> HTTP 504. The spatial-prune fix in
traceforge.processing.constraints must keep the module pipeline
(``constraint_hypotheses``) far under 5 s on a synthetic document with the
same entity mix.

The geometry graph build (upstream lane B3 scope, out of this lane's file
set) runs before the timed section; the timed section is exactly the
constraints module path the route calls after building the graph.
"""
from __future__ import annotations

import math
import random
import time

from traceforge.processing import geometry_graph as gg
from traceforge.processing import constraints as constraints_mod


def _kitproof_like_candidates() -> list[dict]:
    """1431 candidates, same mix as the real sheet: 1370 lines (jittered
    boxes walls, drawing-like), 4 circles, 11 arcs, 46 short template
    strokes."""
    rng = random.Random(11)
    lines: list[dict] = []
    bw, bh = 100.0, 80.0
    cols, rows = 20, 14  # 280 boxes = 1120 wall lines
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
    while len(lines) < 1370:  # scan-noise filler to the real line count
        x0 = rng.uniform(0, cols * bw)
        y0 = rng.uniform(0, rows * bh)
        a = rng.choice([0.0, 90.0, rng.uniform(0, 180)])
        length = rng.uniform(6, 40)
        lines.append({
            "type": "line", "p1": [x0, y0],
            "p2": [x0 + length * math.cos(math.radians(a)),
                   y0 + length * math.sin(math.radians(a))],
        })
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
    for i in range(46):
        cands.append({"type": "line", "p1": [30.0 + i * 4, 1140.0],
                      "p2": [33.0 + i * 4, 1143.0]})
    return cands


# hard dev-VM measured bound: median of the perf-gate pipeline runs; the
# 5 s LANE-R4-FIX gate is the outer contract, this is the CI-resilient
# inner assert kept under the observed median x 3.
PERF_GATE_LIMIT_S = 0.9


def test_constraints_pipeline_1431_entities_under_five_seconds():
    cands = _kitproof_like_candidates()
    assert len(cands) == 1431
    t0 = time.perf_counter()
    graph = gg.build_geometry_graph(cands)  # setup, upstream lane scope
    t_graph = time.perf_counter() - t0
    timings = []
    for _ in range(3):  # median of 3 runs, cold-cache first run included
        t0 = time.perf_counter()
        result = constraints_mod.constraint_hypotheses(graph)
        timings.append(time.perf_counter() - t0)
    timings.sort()
    median = timings[len(timings) // 2]
    # hard gate (LANE-R4-FIX): the real-size pipeline must clear 5 s; the
    # strict bound is kept under the dev-VM observed median x 3 for CI
    # headroom (see PERF_GATE_LIMIT_S below).
    assert median < 5.0, f"median pipeline time {median:.3f}s >= 5s"
    assert median < PERF_GATE_LIMIT_S, \
        f"median pipeline time {median:.3f}s >= {PERF_GATE_LIMIT_S}s"
    # sanity: the pipeline actually produced the expected payload shape
    assert set(result) == {"suggestions", "promotions", "conflicts", "perEntity"}
    print(f"\nmedian constraint_hypotheses time: {median:.3f}s "
          f"(runs: {', '.join(f'{t:.3f}' for t in timings)}, "
          f"graph build {t_graph:.2f}s)")
