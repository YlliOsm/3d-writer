# TraceForge — Implementation Status (honest matrix)

Legend: [x] implemented + tested — [~] partially implemented — [ ] planned/not implemented.

## Pipeline (SPEC §5)
- [x] S1 Import: PDF (PyMuPDF, page select, native-vector detection hook), PNG/JPEG/TIFF, magic-byte validation, size/page caps (tests: rejection of mislabeled/oversized)
- [x] S2 Page detection/rectification: boundary quad (contour + shadow-robust fallback + corner estimate, certainty flags), orientation/deskew, homography rectification w/ stored matrix + quality residual, manual corners; warp correction = documented no-op (v1 simplest-adequate)
- [x] S3 Enhancement: grayscale, contrast, illumination correction, bilateral/median denoise, adaptive/Otsu/Sauvola, morphology, previews; faint-line preservation enforced by test
- [x] S4 Region analysis: 11-type taxonomy w/ heuristic confidences; all marks kept; manual correction via editor layers/review (UI), region masks feed primitive stages
- [x] S5 Primitives: Hough lines + collinear merge + dash-pattern classification (solid/dash/dash-dot/dot), RANSAC circles (concentric groups, coverage gate), analytic arcs (extent/sweep/direction, tangent candidates), candidate graph w/ evidence refs; synthetic ground-truth suites + fixture tests. R1 Wave B (2026-10-31, merged): full-page complexity FIXED (region-scoped: p1 4.3 s / p2 14.9 s / p3 0.7 s, measured on merged main); `compile.py` turns S5 candidates into native-schema entities (ISO layers, provenance, reviewStatus=pending); frontend convert review queue shipped (see docs/RESTRATEGY.md)
- [~] S6 OCR/dimensions: grammar parser (linear/R/diameter/angle/±tolerances, ambiguity flags), typed Dimension entities, association engine (arrow/leader/type-consistency; proximity-alone rejected) — TESTED with stub; PaddleOCR adapter implemented + lazy-probed but real-model execution only on AVX2 deploy box (dev VM lacks AVX); live-model accuracy NOT yet measured
- [x] S7 Calibration: 2-point, dimension-reference, multi-reference w/ residuals/anisotropy, conflict rejection, DPI-only forbidden; API/UI wiring present (verify refs in editor)
- [x] S8 Reconstruction/constraints: scoped solver (18 constraint types, states incl. underconstrained/inconsistent, locked bit-exactness), geometry graph, priority-ordered promotion policy enforced by dimension driving/reference model
- [~] S9 Review: confidence badges, review status approve/flag/reject + batch, difference overlay (vs snapshot baseline), unresolved navigation; side-by-side mode planned
- [x] S10 Export prep: validation module (12 checks, severity tiers) + export report in exporter responses

## Native document (§6) — [x] versioned schema v1 (Pydantic), optimistic concurrency, migration hook, demo builder, round-trip tests

## Editor (§7)
- [x] Select/move/rotate(numeric)/delete/duplicate; add line/circle/arc/point (drag + numeric forms); endpoint/center numeric editing; join endpoints; split line/arc; trim/extend; dedupe; snapping (endpoints/centers/intersections/grid/tangency w/ distinct markers); layers panel (visibility + export inclusion); properties/constraints/dimensions/validation/review panels; jobs strip w/ progress/stage/warnings; undo/redo (cap 100); copy/paste; lock/construction toggles; keyboard shortcuts; grid snapping
- [~] Multi-view/complex region ops, side-by-side, template components: planned (Phase 5+)

## Exports (§8)
- [x] SVG (analytic primitives, layer groups, annotation toggle, metadata), vector PDF (sizes/orientation/scale/dash/title block/unverified-scale warning), DXF (layers/units/arc-direction handling; constraints-not-carried documented), HPGL (chord tolerance, dialect config)
- [x] G-code: preparation/validation (path merge, NN ordering w/ reversal, bounds check, draw/travel estimates, GRBL framing, safeMode macro allowlist) + machine-coordinate emission for both origins; simulation preview = bounds + path report in API; interactive toolpath animation [ ] planned
- [~] Machine profiles: CRUD API + 3d-writer profile store carried over; profile trust hardening verified

## 3d-writer carry-over (§13) — [x] all 13 baseline bullets carried into web/src/plot3dwriter (structural test), standalone-functional, machine-profile sync shim to backend, Pen Plotter Studio naming; e2e + unit suites green

## Font Maker (ADR-007) — [x] wave 1 shipped 2026-11-01 (browser-only, zero backend changes, zero new npm deps)
- [x] Font Lab internal tab switcher (Fonts | Font Maker); existing Fonts tab unchanged — mounted in the DEPLOYED shell font lab (web/src/pages/FontLabPage.tsx + addGeneratedFont plumbing, commit 1a9acc8) as well as the plot3dwriter standalone copy; live-smoked on the dev stack with a real browser (tab switch, project create -> S2 kit browser + template-PDF button, persistence across tab switches)
- [x] S1 projects: IndexedDB 'fontmakerProjects' store (DB v1->v2 in both openers), CRUD + templates defaults
- [x] S2 template builder: charset kit browser generated from the mined Calligraphr catalog (6 groups / 94 kits; Albanian kit; ligatures deferred), config controls (page, columns, cell mm, guides, hint letters from a library font with gray level), live SVG preview, print-ready PDF via hand-rolled vector writer (fiducials + guides + labels + hint outlines)
- [x] S3 scan: photo/scan upload -> worker (fiducials >=3-corner rule, homography warp, Otsu, per-cell extraction with guide-row exclusion + quality flags), variant accumulation across multiple uploads, primary flag per char
- [x] S4 review: thumbnail grid, primary radio, delete, canvas eraser + undo, re-threshold preview, traced-outline overlay
- [x] S5 export: marching-squares trace + RDP + Catmull-Rom -> opentype.js font, '.otf' (OTTO/CFF container, verified via fontTools + fc-scan; true-glyf TTF = wave 2), auto-add to plotter library (source 'uploaded'), sample-text preview
- [~] waved 2+: randomization picker at plot time (variant data already persisted), ligatures, single-line/centerline mode, glyf serializer, smoothing overshoot refinement
- Gates at merge (2026-11-01, sha c31b290): web 21 files / 212 tests green (pre-wave 120 -> +83), tsc clean, build green, e2e 3/3, backend 410 passed untouched
- [x] Wave 2 shipped 2026-11-01 (sha abef13a, reviewer verdict NEXT-BATCH-READY; adversarial review passed) — web 30 files / 317 tests green, tsc clean, build green, e2e 3/3, backend untouched
  - [x] W2-TTF: hand-rolled true-glyf TTF serializer (lib/fontmaker/builder/ttf.ts, zero deps; cubic->quadratic de Casteljau, all core tables; fontTools + fc-scan evidence committed, __w2-ttf-logs.md); S5 dual export (.ttf registers library + carries onExportedFont path, .otf download-only); documented deviations: glyf-bbox vs reparsed-OTF <= 5 units (opentype.js charstring rounding), containment test via shared prep control hull
  - [x] W2-RAND: deterministic PUA allocator (lib/fontmaker/pua.ts, 0xE000-0xF8FF, typed over-capacity error) — ALL inked non-primary variants embedded at PUA cmap slots in both OTF and TTF (primary stays at real codepoint); glyphMap sidecar format-1 persisted to localStorage '3dwriter.fontmaker.glyphmap.<familyId>' at TTF export; plot engine per-position seeded variant pick (mulberry32, no global counter) in both plotter.ts mirrors; Workspace inspector Variant shuffle toggle (shown only for fonts with multi-variant sidecar entries); S5 'Randomized demo' preview
  - [x] W2-STROKE: Zhang-Suen centerline extraction (lib/fontmaker/centerline.ts, junction-aware, spur-pruned, deterministic); project writingMode 'single-line' bakes TRUE degenerate (zero-area, full-retrace, no-Z) closed contours into both flavors (fontTools evidence __w2-stroke-logs.md); both plotter.ts mirrors collapse zero-area closed polylines to ONE open pen stroke (unit-scaled epsilon); S2 writing-mode select; single-line + multi-variant/sidecar combos verified
  - [x] W2-LIGA: LigatureDef via S4 'Set as ligature' clone flow (bitmap-duplicate glyphRecord + sequence input, allocator PUA preview, stale-warning card); ligature glyphs embedded at allocator slots in both flavors; sidecar ligaturePua; plot-time longest-match-first PUA substitution in both mirrors gated on sidecar + default-ON TextBlock.liga Workspace toggle; S5 summary rows + demo
  - [x] W2-FIX: DEFAULT_TEMPLATE_CONFIG deep clone + plotter-mirror byte-equality structural gate (plotter.ts/worker/types pairs)
  - [x] Wave 3 shipped 2026-11-01 (sha d6d86c8 ship tip; reviewer verdict NEXT-BATCH-READY; live smoke S2-ligature flow green on the deployed stack) — web 32 files / 364 tests, tsc clean, build green, e2e 3/3, backend unchanged (423)
  - [x] W3-HARD: F1 glyphmap sidecar loader deep-validate + sanitize (pua.ts sanitizeGlyphMapInfo — per-entry drop, null only on mis-shape; plotter-mirror belt-and-braces guards: malformed variants -> primary fallback, malformed ligaturePua -> sequence dropped, byte-identical mirrors); F2 removeGlyphMapSidecar wired into both App copies' font-delete path + localStorage cleanup test; engine replay matrix vs malformed payloads (byte-equal fallback gcode)
  - [x] W3-SMOOTH: smoothContour per-coordinate clamp into ink bbox inflated by upstream simplify tolerance (1px lattice argument; anchors untouched, winding/order preserved); centerline audit: max 0.093px overshoot (sub-RDP-tolerance quantization artifact, left unclamped by design) + property-test guard; fixture snapshots UNCHANGED
  - [x] W3-LIGA-KIT: template ligature cells (pendingLigatures 2-5 chars S2 section; wide cells after char cells, page-fit cap, char-cell layout byte-unchanged vs committed pre-w3 fixture; 7pt sequence label + hint outlines); scan flow auto-ingests (ScannedGlyph.ligatureSequence -> LIGA_GLYPH_CHAR record + LigatureDef, S4 no false stale); embed/substitution pipeline unchanged (verified gcode byte-compare); zero new deps

## Platform
- [x] FastAPI + worker (SQLite queue, claim semantics, graceful drain), compose (api/worker/web, localhost-bound api), Dockerfiles; [x] tests: 274 backend + 74 web + 2 browser e2e; [x] accuracy report (docs/ACCURACY.md — honest, hypothesis-grade refs identified); [x] security audit + fixes (docs/VERIFY-T2.md; residual CVEs: paddlepaddle 2.6.2 ×2 — requires paddle 3.x bump, tracked; dev-only pytest advisory)
- [ ] Multi-user/auth, PostgreSQL, Redis queue, ONNX/learned reconstruction, batch processing, collaboration (Phase 8)

## Known limitations (tracked)
1. Real-OCR accuracy unmeasured locally (AVX constraint) — validate on deploy box first OCR run.
2. Dimension values from the fixture remain hypothesis-grade until user-verified (by design).
3. API has no auth (single-user MVP) — compose binds 127.0.0.1; LAN exposure documented as an explicit override.
4. Browser-level performance profiling pending on deploy hardware.

## Template-kit + convert-flow wave (2026-10-31, merged main @ 05aeed0)
- RT-BACK: templates backend - ISO 216 A0-A5 sheet presets, iso-5457-basic
  frame + two title-block presets + table generator (mm, native entities on
  l-frame/l-titleblock/l-annotation layers), GET /templates +
  POST /projects/{id}/templates/render (no-commit render contract) +
  GET /projects/{id}/pages list + PDF export A0-A5. Backend suite 346.
- RT-UI: sheet-size picker (project PUT via editor.update, undoable) +
  InsertTemplatePanel (frame/titleblock/table, 404/422 typed surfacing) +
  annotation-kind viewport/panel support. vitest +14.
- RT-FLOW: source-page rehydration after reload (pages list from
  GET /projects/{id}/pages; raster underlay + convert-panel selection
  survive remount) + honest manual scale override (applyScaleOverride px->mm
  transform with provenance, DEFAULT stays units:px requiresCalibration).
  vitest +17.
- FX-PUTRACE: fixed editor.update PUT race exposed by the new flows -
  concurrent PUTs shared one stale envelope (409 + silent edit loss).
  Now coalesced + serialized off the latest envelope; manual Save rides the
  same queue. 4 regression tests; traceforge.spec warm-green 3x.
- OCR (deploy box): real PaddleOCR live - pyclipper-before-paddle import
  order (silent-stub root cause), libgomp/setuptools image fix, offline
  model staging in the paddle volume, convert runOcr=true returns real
  tokens (23 on the Skripta1 page incl. title-block text).
Known pre-existing: FX-F traceforge.spec cold-start 409 diagnosed as the
editor.update race (now fixed); concurrency-fix regression tests in place.

### LAN browser proof (post-merge, 2026-10-31) - KitProof project on :8666
sheet pick A3 -> upload+select -> convert (review 1385 pending) -> commit
(PUT 200; doc read-back 1431 entities = 1385 + template inserts, 13 layers
incl. l-frame/l-titleblock/l-annotation) -> insert title block + table via
render endpoint -> RELOAD: source-page row rehydrates, ~1285 vector paths
render, zero console errors.
RESIDUAL (next lane): raster underlay after reload still absent - the
viewport raster layer needs a CALIBRATED source-page (scanned px dims +
mm page dims). Fold into the scale-consensus lane: backend upload meta must
store raster px width/height; the underlay derives pxPerMm from sheet
presets + stored px dims once calibration exists.

## R2-R5 wave (2026-10-31, merged main @ ccd8e41) - the conversion phases complete
- R2-DIMS (lane/r2-dims, 400d074): dimensions.py typed DimensionRecords from
  OCR tokens + association to candidate geometry (px only, never invents);
  convert.py stage S6b gated on real OCR tokens; stub hosts graded honestly.
  NOTE: adapter boxes are xywh; record boxes are corners (docstring documents).
- R3-SCALE (lane/r3-scale, b14f068): scale.py consensus engine - channels
  a/b/c, clusters at 0.5%/axis, anisotropy guard, states
  confirmed/ambiguous/unresolved, <2 refs never confirms, DPI-only structurally
  impossible (red-line test); POST /pages/{page_id}/scale-consensus stateless;
  Scale consensus card in ConvertPagePanel - evaluate + one-click fill of the
  manual override, NEVER auto-applied.
- R4-CONS (lane/r4-cons, ca44c8a): constraints.py over the geometry graph -
  coincident/tangent/concentric/collinear/parallel/perpendicular/symmetric
  hypotheses with provenance + LADDER_RANK; suggestion ceiling (user reds stay
  untouched); conflicts recorded, never silently resolved; GET constraints
  endpoint stateless.
- R5-ISO (lane/r5-iso, 5c1d2b9): titleblock.py multilingual (EN + Albanian)
  ISO 7200 detection with honest unlabeled/found states; iso_checks.py 128/129
  semantic findings read-only; GET iso-check endpoint; page-3 F6 miss closed
  on the real fixture (found=True, author/date extracted).
- Merge notes: api/projects.py conflict r3/r4 resolved keeping both endpoints;
  foreign fm-core commit 49bcdf0 (web/src/lib fontmaker DB opener) was already
  on main from the parallel FM session - untouched, its web tests pass.
- Gates on merged main: backend 410 passed (346+10+17+21+16), vitest 147,
  build ok, playwright 3/3.

## Live-data fix round (2026-11-01, merged main @ 174b43c, deployed + verified)
- R4-FIX (43d4bbe): constraints spatial prune - endpoint 504@60s -> 200 in
  26s on the REAL 1399-entity doc (8279 hypotheses, typed payload, zero
  conflicts); 1431-entity perf gate 0.39s; 20k typed 422 guard.
  Remaining graph-build bound (~10s) -> lane/r-graph dispatched.
- R2-FIX (f4b6efa): association quality (alignment-first ranking, 150px
  radius cap, 48px min-plausible pool, ring channel); real-records replay
  fixture from the deployed job (no fabricated data). NEXT (found live):
  S5 splits dimension lines into short fragments, so span measuredPx stays
  small on the real sheet - collinear-fragment fusion is the next
  association iteration.
- Panel convert now requests runOcr=true (types.ts contract said "client
  always sets it" - R1-web dropped it; consensus card needs dimension
  records, test pinned). Commit 507ba54.
- Live consensus check on the deployed stack: frame channel decision
  confirmed 7.8758 px/mm = 200 dpi A4 (agreement 2 across axes, residual
  0.005%), junk text candidates held as rejected - engine honest.
- Known live residuals -> dispatched lanes/r-graph + lane/r-perf3
  (page-3 scoped convert stalls at scope-mask on the deploy box; API pinned
  100% CPU 10+ min while page 1 completes ~40s) - old dense-pathology class.

## Perf wave (2026-11-01, merged main @ a17dbca, deployed + live-proven)
- R-FIX-GRAPH (b7b48ab): build_geometry_graph indexed - 9.02s -> 0.55s
  median at real scale (~17x); whole-graph byte-equality reference harness
  + 120-line subset discipline; perf gate hard-asserts at the real mix.
- R-PERF3 (ad890a5): page-3 scoped orchestration completes ~10.5s locally,
  hard 120s gate test (fixture-gated); residual-arc fetch grouped like
  T4-F1 (byte-identical outputs); no stall remains on merged main. The
  deployed "stall" incident was pre-graph-index code; with both waves on
  the box, page 3 convert via the live API now completes in ~30 s with
  real OCR (job 7: dims 7 records, OCR 23 tokens).
- Constraints endpoint end-to-end now graph-unbound (build 0.55s of the
  ~26s measured - the residual is JSON serialization of ~8.3k suggestions;
  acceptable for read-only; revisit only if the review UI needs it fast).
- Backend on merged main: 423 passed. Web 203, playwright 3/3.
