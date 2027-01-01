# TraceForge — Architecture & ADRs

Monorepo: `backend/` (FastAPI + processing package), `web/` (React forked from 3d-writer), `deploy/` (compose), `docs/`.

## Component diagram

```
[BROWSER] React web app (Vite build served by frontend container)
   |  TanStack Query (REST)          |  WebSocket-less polling of /jobs/{id}
   v
[API] FastAPI  :8000  ── SQLite (projects, pages, jobs, documents, profiles, exports)
   |  enqueues jobs                    immutable rasters: backend/data/files/
   v
[WORKER] same traceforge image, polls sqlite job table ── runs processing stages
   S2 rectify -> S3 preprocess -> S4 regions -> S5 primitives -> S6 OCR -> S7 calibration -> S8 graph/solve
   exporters: SVG / vector PDF / DXF / HPGL / G-code
```

Processing logic lives ONLY in `backend/traceforge/processing/*`; both API process and worker import it. For the single-user prototype the API can run stages in-process with a thread pool; compose still defines the separate `worker` service for forward-compatibility.

## ADR-001: Constraint solver — own scoped solver behind an adapter
SolveSpace is GPL-3 (linked-binary distribution obligations) and FreeCAD Sketcher is not embeddable as a library. Decision: implement a deterministic L2-gradient-deformation solver (with numeric line-search) supporting the SPEC §4 constraint set, behind `ConstraintSolver` ABC (replaceable). States: `underconstrained|fully|inconsistent|failed`. Never silently perturb locked dimensions (conflict is reported, not smoothed). If GPL constraints ever change, only the adapter implementation changes.

## ADR-002: Frontend base = forked 3d-writer
`web/` starts from 3d-writer (React 19 + Vite 7 + TS strict; no UI library). Keeps: machine profiles + macro safety mode, plotter Web Worker (`plotter.worker.ts`, travel optimization), font lab, hatch fill, calibration sheets, batch fill, IndexedDB autosave, versioned project doc v2. TraceForge editor is added over the same viewport component; the 3d-writer text blocks become entities that coexist with reconstructed geometry when generating combined toolpaths. Canvas rendering (Konva) deferred until profiling demands.

## ADR-003: Persistence — SQLite + JSON native documents
SQLite (stdlib `sqlite3`, thin DAO in `traceforge/store.py`) holds projects/pages/jobs/profile rows; the versioned geometry document is stored as a `traceforge_document_v1` JSON blob with Pydantic validation (`traceforge/schema.py`). Rasters immutable under `backend/data/files/` (content-addressed names). Designed so PostgreSQL swap touches only the DAO.

## ADR-004: Jobs — SQLite-backed queue + worker
No Redis in MVP. `jobs` table (id, kind, status, progress, stage, warnings, error, result_ref, created, updated). Worker service polls with `UPDATE … WHERE status='queued'` claim semantics and heartbeat; API re-checks document version before writing results (no silent clobbering). API also supports `?sync=true` for small stages in dev.

## ADR-005: OCR — PaddleOCR CPU-only (owner decision), adapter interface
`processing/ocr/` exposes `recognize(image, roi) -> OcrToken{text, conf, box}`. Paddle adapter chosen; a Tesseract adapter may slot in later. Model download happens once at container start (internet required for first run; baked into image where possible).
**Hardware constraint (verified 2026-10-28):** the dev VM reports only SSE4.2 (QEMU, no AVX/AVX2); `import paddle/paddleocr` raises SIGILL there. No AVX-free cp312 wheel exists upstream. Consequences: the Paddle adapter MUST lazy-import and degrade to a `StubOcrAdapter` when paddle is unusable (all OCR lane tests run against the stub locally); real OCR executes on the deploy target (i7-7700, AVX2) inside the Docker backend. This is a dev-environment limitation, not a product limitation.

## ADR-006: G-code/HPGL generation — backend exporter from native document
The backend `export_gcode` module converts geometry-document paths with machine-profile translation, travel optimization, bounds check, and dialect config (GRBL-328p default profile). The 3d-writer plotter worker stays for live font-lab/text-block preview; the backend remains the authority for exported machine files so both share the same machine-profile JSON schema (ported field-for-field from 3d-writer `MachineConfig`/`MachineProfile`).

## ADR-007: Font Maker — client-side handwriting font creation (owner decision 2026-10-31)
The Font Lab gains a second internal tab ('Font Maker') implementing a Calligraphr-style
pipeline entirely in the browser: template PDF generation (hand-rolled zero-dependency
vector PDF writer, fiducials + cell grid + guide lines + light outline hint letters,
opentype.js glyph outlines as vector paths; no embedded PDF fonts), scan/photo processing
(web worker: fiducial detection with a >=3-corner rule, closed-form homography warp, Otsu
thresholding, per-cell ink extraction with guide-row exclusion), glyph review/edit, and
font build (marching-squares trace + RDP + Catmull-Rom smoothing -> opentype.js Font).
The emitted container is OTTO/CFF ('.otf') because opentype.js 1.3.4 has no glyf
serializer; verified installable (fontTools parse, fc-scan). True-glyf TTF output, glyph
randomization at plot time, ligatures and single-line/centerline mode are parked for
later waves. State (projects, per-char variant lists accumulated across multiple template
uploads, primary-variant flags, edited bitmaps) lives in IndexedDB store
'fontmakerProjects' (DB '3dwriter-studio' bumped v1 -> v2 in BOTH openers:
web/src/lib/indexedDb.ts and web/src/plot3dwriter/lib/indexedDb.ts). Zero backend changes
by design; the derived font is added to the plotter font library through the existing
client-side font store. Wave 1 exports only the primary variant; multi-variant data is
already persisted for wave-2 randomization.
Measured honesty notes (wave 1): probes validated baseline frame externally (fontTools:
H-span yMin~0, yMax~520 em; ascender/descender 520/-180 consistent, hhea + OS/2); known
wave-2 quality items: Catmull-Rom corner overshoot (~0.4 mm on small features), CFF
container, worker/canvas glue exercised only by live browser smoke.

## Coordinate systems (single source: `traceforge/coords.py`)
- **PDF page coords:** points, origin top-left (PyMuPDF).
- **Source raster px:** origin top-left; `page_dx` = pt→px factor per page (rendered dpi).
- **Rectified px:** after homography; stored as 3×3 `rectification.matrix` (rectified-px → source-px mapping).
- **Drawing coords:** mm, origin **bottom-left, +X right, +Y up** (CAD-like). `y = (imgH - ypx) * scale`. Calibration = uniform scale + optional H/V anisotropy; stored with residuals.
- **Machine coords:** per profile (origin bottom-left|top-left, axis flips).
Every conversion is a named pure function with unit tests; no layer may hand-roll transforms.

## Directory plan
```
backend/traceforge/{__init__,app,config,schema,store,coords,units,jobs,api/}, processing/{ingestion,page_detection,rectification,preprocessing,region_segmentation,line_detection,circle_fitting,arc_fitting,ocr,dimension_parsing,geometry_graph,constraint_solver,validation}, export/{svg,pdf,dxf,hpgl,gcode}, tests/fixtures/
web/src/{App,api,state,editor/{viewport,tools,panels},plot3dwriter/…3d-writer code…,plotter machine-profile lib}
deploy/docker-compose.yml, Dockerfile.backend, Dockerfile.web
tests/ (orchestrated golden-fixture integration)
```

## Security posture
Bind API to localhost inside compose only; no auth in MVP (single-user, LAN) but requests rate-limited and uploads validated (magic bytes, size ≤ 40MB/page-count cap). Profile macros: strict allowlist mode ported from 3d-writer (regex-checked `M3/M5/F/S/P` lines). No shell-outs on file content; PDFs coerced via PyMuPDF only. Dependencies locked in `backend/requirements.txt` / `web/package-lock.json`.
