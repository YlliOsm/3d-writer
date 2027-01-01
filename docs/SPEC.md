# TraceForge — Product & Technical Specification (captured brief)

> Status: normative for all implementation lanes. Working title TraceForge (MVP name: "TraceForge Studio").
> Derived verbatim from the owner's master development prompt (2026-10-28). Sections mirror the original numbering.

## 1. Mission

Convert scanned/photographed technical drawings (test source: `Skripta1.pdf`, 3 photographed A4 sheets) into accurate, editable, parameterized digital geometry, printable / CAD-exportable / plottable via pen plotter or pen-equipped 3D printer.

Full pipeline: **source document → image correction → drawing analysis → geometry reconstruction → dimension interpretation → constraint solving → interactive editing → validation → vector/document export → machine-ready toolpath.**

Architecture & data model first; working end-to-end workflow before feature sprawl. Modular, testable.

### Test cases
- **A (sheet 1):** mechanical drawing — concentric circles, solid/dashed/dash-dot lines, centerlines, extension lines, arrows, numeric dimensions (150, 60, 48, 28, 50, R11/R17/R25 …), section hatching, title block, intersecting closely spaced linework. Distinguish part geometry from annotations/construction/hidden/borders/hatch/text.
- **B (sheet 2):** circles/arcs, tangent transitions, radius labels, angular dimensions; recover true arcs (center, radius, endpoints, direction), relationships: tangent, coincident, perpendicular.
- **C (sheet 3):** circles of different radii with connecting arcs, explicit spacing/radius values; a coherent geometric model, not visually similar unrelated curves.

### Scan reality
Uneven light, shadows, skew, binding shadows (left edge). Source is 3 embedded rasters (no native vectors): page rect 595.3×841.7 pt each.
Rules: original immutable; source-pixel ↔ reconstructed-entity links preserved; black mark ≠ design edge; photographed page scale not uniform; never invent unreadable dimensions; mark uncertain reconstructions for review. Skripta1 is a challenge fixture, not auto ground truth; verified reference measurements must be established before quantitative accuracy claims.

## 2. Core principles
1. **Real geometry, not traced pixels:** points, line segments, connected polylines, circles, circular arcs (center, radius, start/end angle, direction), ellipses (where necessary), Bézier/splines (genuinely non-circular only), text & dimension annotations, construction geometry, constraints & dimensional parameters. Keep raw vector traces when a simpler primitive would lose information.
2. **Separate observation from interpretation:** (1) source evidence — pixels/edges/source coords; (2) candidate geometry; (3) design intent — dimensions/relationships/parameters; (4) output geometry. Scanned line = evidence, not proof. Radius label = hypothesis until verified; user-confirmed dimension may become driving constraint.
3. **Measurable accuracy:** report rectification quality, fit residuals, calibration uncertainty, dimension-interpretation confidence, solver status, conflicts vs declared dimensions, discretization error at export. Expose uncertainty end to end.
4. **SVG is an export, not the source of truth:** versioned native project model (geometry, constraints, dimensions, layers, calibration, source references, machine settings). SVG/PDF/DXF/HPGL/Gcode generated FROM the model. Native project remains editable after save/reopen. Editing an SVG export must not update the native project.

## 3. Technology stack (owner-approved)
- **Frontend:** React + TypeScript + Vite; SVG-based vector editor + synchronized raster layer; Zustand (or eq.) for editor state; TanStack Query for API/jobs; Tailwind + accessible components. Single drawing viewport: pan/zoom/fit/selection/snapping/overlays. ONE consistent coordinate system with explicit conversion functions + tests (no ad-hoc per-layer transforms). SVG editor first; canvas (React Konva) only if profiling demands.
- **Backend:** Python + FastAPI; Pydantic; OpenCV; NumPy/SciPy fitting; PyMuPDF; **PaddleOCR** (secondary engine optional); `ezdxf` DXF; dedicated export module (SVG, vector PDF, HPGL, G-code).
- **Deployment:** Docker Compose (frontend, API, worker, DB, queue/broker, file storage, test runner). Local dev usable without external cloud. Pin versions, commit lockfiles.
- **Persistence:** SQLite + local files for single-user prototype; persistence layer designed so PostgreSQL is possible without redesigning the geometry model. Persist projects, source refs, job status, native geometry docs, versions/revisions, calibration, export profiles/machine settings, export history. Rasters stored immutable, separate from geometry DB.

## 4. Constraint solver policy
Dedicated geometry engine + `ConstraintSolver` interface. Investigate FreeCAD Sketcher / SolveSpace before choosing; do NOT build a complete general CAD solver. **Licensing is an architectural decision** (GPL obligations); keep the solver behind a replaceable adapter.

Minimum first-release constraints: coincident; horizontal/vertical; parallel/perpendicular; tangent (line-arc, arc-arc); concentric; equal length/radius; fixed length/radius/diameter; horizontal/vertical distance; point distance; angles; fixed/anchored geometry.
Solver states: underconstrained / fully constrained / inconsistent / failed. MUST NOT silently alter user-locked dimensions to fake consistency.

## 5. Pipeline stages (each an identifiable module with inputs/outputs/validation/error reporting)

**S1 Import:** PDF/PNG/JPEG/TIFF; multi-page/multi-file. For PDFs detect pages, dims, orientation, native vector info (do not rasterize usable vector PDFs). Controlled processing resolution. Immediate pageable zoomable view; crop/rotate/reorder/delete; metadata. Original preserved.

**S2 Page detection/rectification:** boundary detection, orientation, deskew, perspective homography (flat pages; cannot fix arbitrary curved-paper warp), crop/border removal, optional warp correction. Simplest adequate transform. Before/after comparison; manual corner adjustment; uncertain boundaries flagged; distortion warnings.

**S3 Enhancement:** grayscale, contrast normalization, background illumination correction, denoise, adaptive + alternative thresholding, morphological cleanup, optional line-strength enhancement. NEVER auto-erase faint lines. Original scan always available as overlay; previews of alternatives.

**S4 Region analysis:** classify: main geometry, dimensions, extension lines, leaders/arrows, text/symbols, centerlines, hidden lines, hatching, borders/title block, construction, unknown. Combine image processing + spatial relations + line-style evidence + OCR. Manual correction supported. Region/view selection so users can reconstruct part of a crowded sheet.

**S5 Primitive detection:** lines (segments, endpoints/orientation, collinear merge only with evidence, dashed/centerline vs solid distinction, intersections, avoid unconnected merges); circles (center+radius fit to edge evidence, concentric groups, full vs fragment, cross-check with nearby dimensions); arcs (supporting circle, start/end angles, direction sweep, tangent points, reconstruct analytically not by following contour); ellipse/freeform preserved when unjustifiable. Robust (outlier-resistant) fitting; skeletonization only where appropriate (false-branch watch).

**S6 OCR/dimension interpretation:** linear dims, `R20` radius, ⌀ diameter, angles `45°`, ± tolerances, arrows/dimension-extension relations, general/title-block text. Keep OCR text + interpreted value + units + confidence + location. Typed dimension parser → typed representations. Association via arrow endpoints, leader direction, proximity, orientation, candidate type, cross-consistency — never proximity alone. All OCR reviewable; manual correction: fix text, pick intended geometry, set type/value/units, verify, convert driving↔reference.

**S7 Scale calibration:** MANDATORY before dimensioned output. Methods: 2 points + known distance; confirm existing dimension; multiple measurements to estimate/check; advanced multi-point/aspect correction. Pixels↔drawing coordinates = explicit stored mapping; drawing units mm (default). Multi-reference scale with per-reference residuals, exposure of anisotropy→possibly separate H/V scales. Never infer physical size from image DPI alone. Editable-without-calibration allowed; dimensional export must warn if scale missing/unreliable.

**S8 Reconstruction & constraints:** coherent 2D geometry graph; stable IDs; shared endpoints/tangencies as constraints (never hidden in rendering). Priority: 1 explicit user dims/constraints → 2 user-approved relationships → 3 verified annotations → 4 high-confidence inferred → 5 unconstrained image-fit. Never promote uncertain OCR or pixel fit to design intent without showing the user. Provenance: supporting pixels, fit method, influencing dims, applicable constraints, manual-edit flag. Constraint inspector with per-constraint state; conflicts highlighted; multiple valid solutions → show alternatives.

**S9 Interactive review:** overlay on scan; scan-opacity slider, vector-only/source-only, side-by-side, difference overlay, entity selection, confidence indicators, unresolved-item navigation, auto/manual re-reconstruction controls, validation warnings. Approve individually/batches. Auditable provenance: auto-inferred vs solver-adjusted vs manually-edited.

**S10 Export prep:** unsupported entity check; constraint status; scale/units; open contours (where closure required); duplicate/overlapping segments; page bounds; low-confidence/unreviewed warnings; preview exact geometry+layers. Export report with warnings + validation measurements.

## 6. Native document schema (versioned, validated, JSON)

Project: id, title, schema version, timestamps, default units, page dims, source refs, revision history.
Source page: image/PDF ref, original dims, raster dims/resolution, crop, rectification transform, calibration, preprocessing settings, processing history.
Entity: stable ID; type; numeric params; layer ID; constraints; stroke/line-style; construction/production status; locked; confidence + review status; source-evidence ref; editing provenance. Circle = {cx, cy, radius}; arc = {cx, cy, radius, startAngle, endAngle, direction}.
Constraint: type; referenced entity IDs; parameter/target; driving|reference; enabled; solver result; residual.
Dimensions/annotations independent of geometry: text, typed value, units, position/orientation, associated entities, confidence, verified, driving|reference, evidence ref.
See `backend/traceforge/schema.py` for the implemented Pydantic model (source of truth).

## 7. Editor
Three regions: left (pages, layers, entity tree) / center (canvas: source image + geometry + selection + overlays) / right (properties, parameters, dimensions, constraints, validation). Contextual toolbar + keyboard shortcuts.
Operations: select/move/rotate/delete/duplicate; add line/circle/arc/point; numeric parameter editing; join endpoints; split line/arc; trim/extend; remove duplicates; create/edit constraints; add/edit dimensions; numeric editing of radii/diameters/lengths/angles; toggle construction; reassign layers; undo/redo; copy/paste; lock. Snapping: endpoints, centers, intersections, tangencies, grid. Precise numeric input mode mandatory (drag is never the only edit path).
Driving-dimension edits update geometry through the solver; conflicts shown, cancellable/repairable; reference dimensions report-only. Layers: main geometry, visible outlines, hidden edges, centerlines, construction, dimensions/annotations, hatching, text, framing/title block, unclassified — per-layer editor visibility + per-export inclusion.

## 8. Exports (independent modules consuming the native doc)
- **SVG:** correct viewBox/page dims, scale/transforms, primitives not raster traces, layer groups, optional annotations, configurable stroke, geometry-only or full-drawing.
- **PDF:** vector; standard/custom sizes; portrait/landscape; print scale; optional annotations/title block; correct dash/stroke; warning when not at verified physical scale.
- **DXF (ezdxf):** LINE, ARC, CIRCLE, LWPOLYLINE, SPLINE (necessary), TEXT/MTEXT, dimension entities or visible annotation geometry; layers + units preserved. DXF does NOT preserve parametric constraints — documented the distinction.
- **HPGL/PLT:** dialect/device compatibility = explicit configuration.
- **G-code:** separate toolpath generator; machine profiles (working area, units, origin, axis directions, max travel, feed rates, rapid, pen-up/down method (servo/extruder), lift height, safe limits, arc/g2-g3 support, controller syntax); ≥1 configurable GRBL-style profile; extensible postprocessors.
- **Toolpath:** layer selection; drawing→machine coords; ordering optimization; reverse open paths to cut travel; preserve required path direction; pen-up travel never drawn; safe transitions; bounds check; estimated draw distance + time. Never silently alter geometry.
- **Simulation/safety:** preview showing pen-down vs pen-up moves, page + machine bounds, origin/axis, estimated movement, out-of-bounds detection. Validated profile required before machine output marked ready; dry-run option; warnings on missing pen-lift config; never claim universal hardware compatibility.

## 9. API & jobs
Versioned REST (JSON schemas) for: create project, upload doc, list pages, page preview, run preprocessing, save rectification, set/verify scale, run vector reconstruction, job status, candidate entities, OCR results, save edits, run constraint solve, run validation, machine profiles, generate/retrieve exports.
Long jobs → job id + progress/stage/warnings/failure; UI stays responsive; safe retries; must not clobber newer edits. Validate uploads, resource limits, reject malformed. Uploaded drawing file contents are never treated as executable.

## 10. Validation & QA (mandatory)
Checks: duplicates, zero-length, invalid radii/arc params, broken endpoint relations, gaps, overlap/self-intersection, conflicting dims, inconsistent tangency, unconstrained entities, duplicate dims, out-of-page geometry, unsupported export geometry. Severity tiers: fatal / recoverable-warning / advisory.
Source-to-vector comparison mode + deviation metric (not raw pixel diff); line thickness ≠ geometric position.
Calibration verification: multiple refs, chosen refs/transformation, per-ref residuals, overall error, anisotropy; beyond-tolerance disagreement = no silent success.
Golden test set: (1) synthetic known-ground-truth drawings; (2) clean scans; (3) perspective photos; (4) broken/faint lines; (5) crowded annotation regions; (6) full vs partial arcs; (7) tangent connections; (8) dashed/centerline; (9) hatch + title block; (10) Skripta1.pdf with verified regions/measurements.
Required testing: pytest (incl. all coordinate transforms + unit conversions), numerical fit/dimension/constraint tests, upload→export integration, frontend component tests, browser e2e, SVG/PDF/DXF round trips, G-code validation against profile/parser. Acceptance targets separately set for clean scans vs distorted photos — never a single blanket accuracy figure.

## 11. Implementation phases (roadmap)
P0 architecture/feasibility (ADRs: solver, image editor, persistence, export) → P1 functional vertical slice (upload 1 page, calibrate, create/edit line+circle+arc, native persistence, reopen, SVG+vector-PDF export, correct physical dims) → P2 preprocessing/calibration tools → P3 auto reconstruction (lines/circles/arcs first) → P4 OCR + parametric editing + first solver → P5 drawing classification (line types, hatch, borders, multi-view) → P6 full exports + machine integration → P7 reliability/perf → P8 optional extensions (never before core is stable).

## 12. Definition of done (milestone)
User can: import PDF ✓ inspect/orient ✓ establish scale ✓ reconstruct/create line-circle-arc ✓ edit numerically ✓ connect via constraints ✓ see conflicts ✓ save/reopen editable native project ✓ export SVG/PDF/DXF ✓ configure plotter profile ✓ preview toolpath with pen-up/down ✓ export G-code only after profile+bounds validation ✓ run tests + read accuracy report ✓. Auto conversion may remain imperfect but must explain uncertainty and allow correction.

## 13. 3d-writer merge requirement (owner addition)
The existing 3d-writer app (offline pen-plotter studio: font/text plotting, opentype glyph→path, hatch fill / outline / outline-fill, travel-order Web-Worker optimization, machine profiles + strict macro safety mode, material presets, calibration sheet generator, batch-fill token replacement, versioned project documents with embedded fonts, IndexedDB autosave/recovery) MUST be carried over into the merged app, working with the same capabilities. The 3d-writer frontend is the base of the merged frontend; backend is built from scratch. All 3d-writer features survive as the "Pen Plotter Studio" capability inside the merged app, unified with the geometry document (its text blocks and plot settings coexist with reconstructed geometry for combined toolpath preview/export) — baseline repo unpacked at `../3d-writer/3d-writer-main/`.

## 14. Deliverables + owner decisions (locked 2026-10-28)
Full local stack (FastAPI + Python worker + React). OCR = PaddleOCR. Keep all 3d-writer features. Docker Compose. Repo: monorepo `traceforge` (`web/` + `backend/` + `deploy/`); deployed with Docker Compose (see `deploy/`).
