# TraceForge Studio (3DWriter)

**Scan-to-vector CAD + pen-plotter studio for 3D printers — in the browser, with an optional local Python backend.**

Live demo (GitHub Pages): **https://ylliosm.github.io/3d-writer/** — the Workspace and Font Lab run fully client-side in the browser; the TraceForge scan-to-vector tab needs the local backend (see [Quick start](#quick-start)).

## What it does

### Pen-plotter workspace (client-side, no backend)
Turn a 3D printer into a pen plotter — the successor of 3DWriter Studio:

- Live SVG plot preview with draggable text blocks
- Font library: bundled fonts, upload `ttf/otf/woff/woff2`, system fonts via Local Font Access API
- Hatch fill, outline, and outline+fill modes; travel-order optimisation in a Web Worker
- Machine profiles (origin, axis flips, feed rates, pen macros) with validation + clamping
- Macro safety allowlist for untrusted profiles; calibration-sheet generator; batch fill with token replacement
- Versioned project document export/import (v2, embedded fonts), IndexedDB autosave + recovery, diagnostics log
- G-code output for GRBL-style machines

### Font Maker (client-side, no backend)
Create your own handwriting font by hand:

1. Generate a print-ready template PDF (fiducials, guide lines, hint outlines; 94 char-set kits incl. Albanian, ligature cells)
2. Photograph / scan the filled sheet — fiducial detection, homography warp, per-cell ink extraction
3. Review glyphs, pick primary variants, erase + re-threshold
4. Export `.ttf` (hand-rolled true-glyf serializer) or `.otf`, drop it into the plotter font library
5. Multi-variant randomisation, ligatures and single-line (centreline) writing modes

### TraceForge scan-to-vector editor (needs backend)
- Import PDF / PNG / JPEG / TIFF → page detection + homography rectification → enhancement (denoise, illumination correction, adaptive/Otsu/Sauvola)
- Region segmentation, primitive extraction (lines, arcs, circles with dash classification), geometry graph
- Dimension parsing (linear / radius / diameter / angle / tolerance), OCR adapter (PaddleOCR, degrades to a stub when unavailable)
- Calibration (2-point / dimension-reference, residuals, anisotropy), 18-type constraint solver with locked-dimension bit-exactness
- Review workflow (approve/flag/reject, overlays) and exports: **SVG, vector PDF, DXF, HPGL, G-code**

## Repository layout

| Path | Contents |
| :--- | :--- |
| `web/` | React 19 + Vite 7 + TypeScript app (plotter workspace, Font Lab/Font Maker, TraceForge editor) |
| `backend/` | FastAPI + Pydantic + SQLite job queue; processing stages (OpenCV, PyMuPDF, shapely, reportlab, ezdxf), exporters |
| `deploy/` | Docker Compose stack (api, worker, web build served by nginx) |
| `docs/` | [`ARCHITECTURE.md`](docs/ARCHITECTURE.md) (ADRs), [`SPEC.md`](docs/SPEC.md), [`STATUS.md`](docs/STATUS.md) (honest implementation matrix), [`ACCURACY.md`](docs/ACCURACY.md), [`FONTMAKER-CATALOG.md`](docs/FONTMAKER-CATALOG.md) |
| `scripts/` | Charset-kit generator |

## Quick start

### Frontend only (Workspace + Font Lab — enough for the live demo)

```sh
cd web
npm ci
npm run dev        # http://localhost:5173
npm run test       # vitest unit/integration suite
npm run build      # production bundle in web/dist
```

### Full stack (adds the TraceForge scan-to-vector editor)

```sh
docker compose -f deploy/docker-compose.yml up --build
# web: http://localhost:8666   api: http://127.0.0.1:8667 (localhost-bound, no auth)
```

Or run the backend directly (Python 3.12):

```sh
cd backend
pip install -r requirements.txt
PYTHONPATH=. uvicorn traceforge.app:app --host 127.0.0.1 --port 8000
PYTHONPATH=. python -m pytest tests/unit -q
```

The web client calls `VITE_API_URL` (default `http://localhost:8000`; empty string = same-origin `/api/...` behind the nginx proxy).

## Status and limitations (honest notes)

See [`docs/STATUS.md`](docs/STATUS.md) for the full matrix. Highlights:

- Real-PaddleOCR accuracy is not yet measured on the dev host (no AVX2 → OCR adapter runs as a stub locally; it executes on the deploy target). Dimension values from scans stay "hypothesis-grade" until verified in the review UI.
- The API has **no authentication** — it binds to localhost in compose; exposing it to a LAN requires a reverse proxy and allowlist.
- Reference scan fixtures used by a few backend tests are not distributed in this repository; those tests skip automatically.
- Planned (not implemented): multi-user/auth, PostgreSQL, Redis queue, batch processing, collaboration.

## Tests

```sh
cd web && npm run test && npm run build     # 364 unit/integration tests (vitest)
cd backend && python -m pytest tests/unit -q   # backend unit suite (pytest)
```

GitHub Actions runs both on every push (`.github/workflows/ci.yml`); the Pages workflow builds `web/` with `VITE_BASE_PATH=/3d-writer/` and deploys `web/dist`.

## License

MIT — see [LICENSE](LICENSE).
