# Accuracy targets — primitive detection (Wave-1, lane B3)

Scope: S5 synthetic-geometry milestone only — lines (`line_detection.py`),
circles (`circle_fitting.py`), arcs (`arc_fitting.py`), candidate graph
(`geometry_graph.py`). Clean synthetic rasters (white background, 2–3px black
strokes). Real scans are Wave 5 and get separate targets (per SPEC §10, never a
single blanket figure).

Constraints enforced by tests (anti-rules, SPEC S5):
- never merge nearby non-collinear lines (parallel strokes offset 2px with a
  small axial gap must NOT merge),
- never merge across large category gaps,
- never promote an arc to a full circle without coverage justification
  (circles require ≥300° angular coverage).

| Metric | Target | Test name |
|---|---|---|
| Line endpoint error (solid segment grid, 2px & 3px stroke) | ≤ 3 px | `test_line_detection.py::test_solid_grid_2px_stroke_endpoints_within_3px` / `..._3px_...` |
| Line axis angle error | ≤ 1 deg (long exact reference line) | `test_solid_grid_*` |
| Stroke-style classification (dashed / dash-dot / dot / solid) | exact class match | `test_line_detection.py::test_dash_patterns_correctly_classified` |
| Collinear fragments (10 px gap) merge into 1 segment | merged, endpoints ≤ 2.5 px, evidenceCount ≥ 2 | `test_line_detection.py::test_collinear_fragments_10px_gap_merge` |
| Parallel pair 2 px offset | NOT merged (2 distinct segments) | `test_line_detection.py::test_parallel_pair_2px_offset_not_merged` |
| Circle radius recovery (r=120px, t=2px) | ≤ 2 % of radius | `test_circle_fitting.py::test_circle_r120_recovered_within_2_percent` |
| Circle center recovery | ≤ 2 px | `test_circle_r120...`, `test_circle_3px_stroke_recovered` |
| Circle residual RMS (t=2px / t=3px) | ≤ 1.5 px radial | `test_circle_r120...` |
| 3px-stroke circle confidence | > 0.55 (thickness-aware) | `test_circle_3px_stroke_recovered` |
| Concentric pair r=120/60 | radii distinct (Δ>10px), centers ≤ 2px | `test_circle_fitting.py::test_concentric_pair_kept_distinct` |
| 270° arc promoted to circle? | forbidden (non-promoted, circle stage returns no full circle) | `test_circle_fitting.py::test_270deg_arc_not_promoted_to_full_circle` |
| 270° arc sweep recovery | 265–275 deg, boundaries ≤ 5 deg | `test_arc_fitting.py::test_270deg_arc_recovered_as_arc` |
| 60° shorter-sweep arc | sweep 55–65 deg, kind = 'shorter' | `test_arc_fitting.py::test_60deg_shorter_sweep_arc` |
| Full-circle points (350° coverage) | Reported as full circle | `test_arc_fitting.py::test_full_circle_points_reported_as_full_circle` |
| Arc residual RMS (t=2px) | ≤ 1.5 px | `test_270deg_arc_recovered_as_arc` |
| Endpoint tangency (delta ≤ 8°) | 1 tangent hit, offending segment rejected | `test_arc_fitting.py::test_endpoint_tangency_detection` |
| Graph ids/counts (L#/C#/A#), adjacency symmetry | structural match | `test_geometry_graph.py::test_graph_entities_ids_stats_and_no_solver` |
| Endpoint-sharing adjacency | symmetric, shared point ≤ 3.5 px | `test_geometry_graph.py::test_endpoint_sharing_adjacency_symmetric` |
| Relation notes: near-parallel / near-tangent / near-concentric / near-tangent-at-endpoint | emitted with delta ≤ 4° / 12° tolerances | respective `test_geometry_graph.py` tests |

Method notes (for reviewers):
- Lines: cv2.HoughLinesP hypotheses grouped per ink component, collinear merge
  by angle (2°) + perpendicular offset (1.6px cross-component) + axial gap
  (15px); endpoint/stroke refinement from supporting ink pixels; style from
  axis-aligned ink run-lengths (rendered dash ≈18px, dot ≈6px at 2–3px stroke).
- Circles: RANSAC over ink pixels (3-point hypotheses), Kasa algebraic + GN
  least-squares refinement, multi-round with inlier removal for nested circles;
  acceptance needs ≥300° angular coverage → arcs are never auto-promoted.
- Arcs: robust circle fit + largest-gap angular analysis (analytic boundary
  angles, cw/ increasing-angle sweep convention in image coords, y down);
  tangency checked against analytic radius-perpendicular at endpoints.
