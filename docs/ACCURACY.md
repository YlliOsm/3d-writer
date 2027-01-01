# ACCURACY — measured pipeline results on the Skripta1 fixture (T4)

> Verification lane T4, 2026-10-28. Report-only: nothing in the pipeline was
> changed. Every number below was measured on this host; method is stated
> beside each figure. **No mm-accuracy claim is made without a verified
> reference** (SPEC §1: "Skripta1 is a challenge fixture, not auto ground
> truth"). OCR cannot run locally (Paddle SIGILL, no AVX — see F7), so all
> callout *text* remains hypothesis-grade; what follows separates what pixels
> can and cannot verify.

Fixtures: `backend/tests/fixtures/skripta1/page{1,2,3}_rectified_reference.png`
(200 dpi renders of photographed A4 sheets: uneven light, left binding shadow,
slight skew). Pipeline run in-process, S1→S5 (see §7 repro).

---

## 1. Reference-verification status

| Reference | Status | Evidence (measured) |
|---|---|---|
| Paper = A4 (210×297 mm) | **Pixel-verified** | `detect_page_boundary` quad on all 3 pages; aspect h/w = 1.4296 / 1.4461 / 1.4397 vs 1.4143 (+1.08 % / +2.25 % / +1.79 %); photo fills 97.8–100 % of the 200 dpi page rect (§2) |
| Page-scale px/mm | **Pixel-verified** (±1 %) | Quad edges → 7.734/7.818 px/mm (p1 W/H), 7.698/7.871 (p2), 7.722/7.860 (p3). Independent corroboration: top-section gap sequence matches callouts at this scale to ≤2 % (§5.3) |
| Top-section spacing callouts “15, 4, 4, 10, 4, 4” | **Corroborated by pixel sequence** | Measured gap sequence at page scale: **14.92, 3.92, 4.05, 9.90, 3.92, 4.05 mm** (row-projection of the 6-line band) — every gap within ~2 % of callout; 6-gap structural match is unlikely by chance, but the *labels themselves* were read by a vision model (not deployable OCR), so still user-unconfirmed |
| “150” overall width (page-1 ortho view) | **Geometric support, association unverified** | Solid vertical line pairs at 1140–1191 px = **146.6–153.2 mm** at page scale (−2.2 %/+2.2 %), extents consistent with part edges (§5.1) |
| “60”, “48”, “28”, “50” (page-1) | **Geometric support, association unverified** | Multiple solid line-pair separations within ±3 % of each hypothesis in both H and V directions (§5.2); with 4233 candidate lines some matches are coincidental — support ≠ verification |
| “R11 / R17 / R25” (SPEC §1 callouts) | **NOT verified** | Vision-model zoom reads associate R11→left set, R17→mid set, R25→right set (plus R13, R21, R3?); implied px/mm per set **disagree** (13.4 / 11.5 / 14.5 — §4.3), so the callouts cannot all attach as read. Value-level verification requires reading the leader arrows — impossible without OCR (F7) |
| Callout values as mm-true at 1:1 paper scale | **NOT verified, partially contradicted** | If R11/R17/R25 attached to the best-consistent page-1 triplet (§4.2), implied scale = 13.46 px/mm — 1.71× the verified page scale (7.78). Either the exercises are drawn at an enlarged scale or the hypothesis is wrong; cannot be resolved from pixels |

---

## 2. S1–S4 per-page results (full pipeline, in-process, unmodified defaults)

Ingest → `detect_page_boundary` → `rectify` → `run_chain[to_grayscale,
correct_illumination, normalize_contrast, denoise, binarize, morph_cleanup]` →
`segment_regions`. All stages ran on all pages.

| Metric | Page 1 | Page 2 | Page 3 |
|---|---|---|---|
| Raster (200 dpi) | 1654×2338 | 1654×2338 | 1654×2338 |
| Boundary method / certainty | contour / high | contour / high | contour / high |
| Quad edge lengths px (T,B,L,R) | 1595, 1653, 2307, 2337 | 1580, 1653, 2338, 2337 | 1590, 1653, 2332, 2337 |
| px/mm W, H (÷210, ÷297) | 7.734, 7.818 | 7.698, 7.871 | 7.722, 7.860 |
| Aspect error vs A4 | +1.08 % | +2.25 % | +1.79 % |
| Rectification corner residual | 0.0 px (by construction — see note) | 0.0 px | 0.0 px |
| Orientation estimate | 0.5°, strength 0.60, high | 0.5°, 0.53, high | 0.5°, 0.55, high |
| Otsu-dark fraction, raw gray | 8.27 % | 4.37 % | 5.09 % |
| …after illumination correction | 7.66 % | 4.02 % | 4.82 % |
| Ink fraction after binarize | 9.56 % | 4.94 % | 5.81 % |
| Ink fraction after morph_cleanup | 9.15 % (344 997 px) | 4.82 % (182 084 px) | 5.72 % (216 393 px) |
| Regions total | 672 | 248 | 261 |
| main-geometry | 189 | 80 | 68 |
| hatching | 130 | 51 | 57 |
| text rows | 75 | 22 | 17 |
| extension-line / leader-arrow | 69 / 37 | 27 / 14 | 42 / 15 |
| centerline / hidden-line regions | 3 / 6 | 0 / 1 | 0 / 1 |
| border-titleblock | 9 | 11 | **0 (miss — see F6)** |
| unknown | 154 | 42 | 61 |

*Method note:* `RectifiedPage.residual_px` is the homography’s own corner
re-projection (exact by construction), so it is **not** a quality measure of
corner *placement*; the honest rectification-quality signals here are the A4
aspect error (+1.1…+2.3 %) and page-fill percentages above. Corner-placement
accuracy would need click-verified corners (§9).

---

## 3. S5 primitive detection — measured behavior on real scans

| Run | Result |
|---|---|
| `detect_lines`, full pages 1–3, default params | **Does not complete**: killed at a 420 s cap on all 3 pages (page 1 was allowed 48+ CPU-min in an earlier run without finishing). Root cause: O(n²) pure-Python clustering in `_cluster_within` + cross-component merge on dense components (page 1 is one 108 k-px connected component). **F1** |
| `detect_lines`, page-1 ortho-view crop 1202×766 | 4233 segments in 216 s — styles: **solid 4034, dashed 118, dash-dot 59, dot 22** |
| `detect_lines`, page-2 crop 820×900 | 1283 lines in 73 s — solid 1251, dashed 15, dash-dot 16, dot 1 |
| `detect_lines`, page-3 crop 820×1100 | 2624 lines in 130 s — solid 2542, dashed 38, dash-dot 34, dot 10 |
| `detect_circles`, full pages, default params | **0 circles on every page**, 0.2 s each. Deterministic cause: hardcoded 8000-point analysis pool (circle_fitting.py:~160) divides inlier counts by the sampling stride (≈44 on page 1); no ring can reach the 30 %-of-circumference acceptance. Verified arithmetic + measured. **F2** |
| `detect_circles`, 15-tile grid (820×700 tiles, 4× downscale, `rounds_max=14`) | merged 89 / 100 / 90 circles (p1/p2/p3). Real rings are recovered (§4), but the set also contains clear false positives — large-radius annuli fitted to parallel-line/hatching bands (e.g. page-1 “circles” r≈330–344 px at y≈348 inside the top parallel-line section) and hatching annuli. Precision is **not quantifiable** without annotation. **F4** |
| `fit_arc` per residual component (page-2 crop / page-3 crop, post-line-consumption) | 75 / 80 accepted arcs (`sweepDeg` 30–345, `residualRms` ≤ 2.0). Mixture of plausible real fillet/tangent arcs (e.g. r=24.6 px, sweep 87.6°, rms 1.35) and corner/text artifacts (r=8.6 px sweep 234°; r=816 px sweep 57°). Noisy but alive on real scans |
| `build_geometry_graph`, page-2 crop | **Crashes: `KeyError: 'cx'`** — blocks the graph + all relation notes on any sheet where a line shares an endpoint with an arc (tangent-transition sheets 2/3 always). **F3** |

The S4→S5 combination that works today on real scans is therefore regional:
crop (or region-select) → detect_lines → circles/arcs on the residual ink,
with circles needing the tile/downscale workaround for F2.

---

## 4. Page-1 concentric-circle sets (calibration-verification story)

### 4.1 Fitted rings (per-set tight crops, real `detect_circles`, 4× downscale, `rounds_max=14`; radii re-verified at full resolution by radial ink histograms)

Rings below: `r_refined` = full-res radial-histogram peak (±1 px); rms =
detector residual on the 4× image ×4 (inflated by downscale blockiness —
treat as upper bound).

**Left set (solid strokes)** — center ≈ (390, 754) rectified px:

| r_refined px | ±1 px hist count | rms px (scaled) | coverage |
|---|---|---|---|
| 147 | 221 | 4.9 | 354.0° |
| 169 | 226 | 5.0 | 354.8° |
| 193 | 222 | 4.8 | 325.7° |
| 214 | 292 | 5.1 | 355.3° |
| 229 | 217 | 5.1 | 356.0° |
| 255 | 307 | 4.9 | 356.1° |
| 283 | 250 | 4.6 | 333.2° |
| 339 | 225 | 5.2 | 357.4° |
| 351 | 228 | 5.2 | 350.6° |
| 365 | 248 | 5.1 | 308.0° |

Ring-to-ring spacing: 22, 24, 21, 15, 26, 28, 56, 12, 14 px (one double gap —
a ring near r≈311 is likely missed between 283 and 339).

**Middle set (dashed)** — center ≈ (878, 773): rings 123, 157, 198, 216, 275,
290, 321, 356, 396 px (rms 4.7–5.1, coverage 302–357°). At default
`rounds_max=6` on a 2× crop this set returned **0 fits** — dash gaps + the
30 % coverage rule interact; it needed the parameterized regional run.

**Right set (dash-dot)** — center ≈ (1287, 745): rings 163, 196, 217, 246,
268, 292, 315, 352, 383 px (rms 4.2–5.3, coverage 306–357°).

Set-center spacing (page scale): left→mid 488 px = 62.8 mm, mid→right
410 px = 52.7 mm — no round-value interpretation established.

### 4.2 R11/R17/R25 internal-consistency scan

For every 3-ring combination × assignment of (11, 17, 25), the implied
px/mm spread was computed. Best per set:

| Set | Best triplet (px) → (R) | px/mm per ring | mean px/mm | spread |
|---|---|---|---|---|
| left (solid) | 147, 229, 339 → (11, 17, 25) | 13.364, 13.471, 13.560 | 13.465 | **1.46 %** |
| mid (dashed) | 123, 198, 290 → (11, 17, 25) | 11.182, 11.647, 11.600 | 11.476 | 4.05 % |
| right (dash-dot) | 163, 246, 352 → (11, 17, 25) | 14.818, 14.471, 14.080 | 14.456 | 5.11 % |

The left-set triplet is *internally* consistent to 1.46 % — but it is the
**best of all 84–120 three-ring combinations per set (×6 assignments
each)** — a selection effect — and the three
sets’ implied scales disagree with each other by −21 % / +7 % relative — so
the three groups do **not** share one consistent R11/R17/R25 interpretation
(contrast with the top-section sequence, §5.3, which does match end-to-end).

### 4.3 Scale conclusions for the circle sets

- Verified scale (A4 page quad): **≈ 7.78 px/mm** (anisotropy ~1 %, see §2).
- If the SPEC callouts attached at 1:1, R25 → 194 px; the measured outer rings
  are 339–396 px (≈ 43–51 mm on paper) — **inconsistent**.
- Best-scoring assignment implies 13.46 px/mm = 1.71× page scale — no
  corroborating evidence (no scale callout readable).
- Verdict: the R-callouts stay **unverified hypotheses**; the pixel data
  (radii, spacings, residuals) is reported above so the owner can confirm or
  correct the labels.

---

## 5. Page-1 linear dimensions vs page scale (hypothesis-consistency)

Method: real `detect_lines` output on the ortho-view crop (4233 segments);
solid axis-aligned segments ≥ 60 px; pair separation within ±3 % of the
hypothesis at the A4-verified page scale; extent-overlap ≥ 0.5. Full pair
lists in `/tmp/t4/page1_dim_consistency.json` (not committed).

### 5.1 “150” overall width — strongest structural match

Vertical pairs (crop coords; part-edge candidates are the long ones):

| pair x (crop px) | separation px | mm at page scale | vs 150 | line lengths |
|---|---|---|---|---|
| 2.6 → 1183.4 | 1180.8 | 151.9 | +1.24 % | 64 / 308 |
| 2.6 → 1194.0 | 1191.4 | 153.2 | +2.15 % | 64 / 475 |
| 43.1 → 1183.4 | 1140.3 | 146.6 | −2.24 % | 100 / 308 |
| 43.1 → 1194.0 | 1150.9 | 148.0 | −1.33 % | 100 / 475 |

### 5.2 “60 / 48 / 28 / 50”

Each hypothesis has multiple supporting pairs within ±3 % in both directions
(examples, mm at page scale): 60 → 59.19 H / 60.97 V / 59.63 V; 48 → 48.84 H /
47.19 V; 28 → 28.57 H / 28.01 V; 50 → 49.98 H / 51.44 V. Caveat repeated:
pair-matching at ±3 % over 4233 lines yields chance matches; only the
label→pair association (needs OCR + arrow analysis, SPEC S6) would make these
verifications.

### 5.3 Top-section spacing sequence — cleanest corroboration on the sheet

Measured row-projection gaps (mm at page scale): **14.92, 3.92, 4.05, 9.90,
3.92, 4.05** vs callout sequence **15, 4, 4, 10, 4, 4** (vision-model read).
Deviations: −0.5 %, −2.0 %, +1.3 %, −1.0 %, −2.0 %, +1.3 %. The alternating
structure (one wide gap, groups of narrow gaps) matches exactly. This is the
best available joint check of both the page scale and the fixture’s printed
values — but still rests on a non-deployable vision read of the digits.

---

## 6. Line-style classification sanity (lane step 4)

- **Centerlines / hidden lines on page 1: yes, regionally.** Ortho crop:
  118 dashed + 59 dash-dot + 22 dot segments among 4233 (≈ 4.7 % non-solid);
  page-2 crop 15 dashed + 16 dash-dot; page-3 crop 38 + 34. Region
  segmentation additionally tagged 3 centerline and 6 hidden-line regions on
  page 1 (top-level region counts, §2).
- **Hatching: found on all pages** — 130 / 51 / 57 hatching regions
  (top-40 bboxes retained in the run JSONs). Caveat: hatching is also a
  false-positive source for the circle stage (F4).
- **Title block: found on pages 1–2** (9 / 11 `border-titleblock` regions),
  **missed on page 3** (0 regions, though a full-width title block exists at
  the sheet bottom — F6).

---

## 7. Known failures and defects (all measured; report-only, none fixed)

| # | Failure | Evidence / repro | Severity |
|---|---|---|---|
| F1 | `detect_lines` does not terminate on full-page scans — O(n²) Python clustering over dense components (page 1: one 108 k-px component; >48 CPU-min without finishing) | `env -u PYTHONPATH .venv/bin/python /tmp/t4/t4_run2.py 1 420` → “detect_lines TIMED OUT after 420.0s” on all 3 pages; earlier uncapped run exceeded 48 CPU-min | **High** — S5 unusable on full pages |
| F2 | `detect_circles` returns **0** on any scan whose ink ≫ 8000 px: hardcoded analysis-pool cap (`circle_fitting.py`, stride ≈ 44 on page 1) makes the 30 %-coverage / min-inlier acceptance unreachable | full-page runs: 0 circles, 0.2 s, all 3 pages; works on downscaled tiles (§3). Unit tests pass because synthetic canvases stay under the cap | **High** |
| F3 | `build_geometry_graph` crashes `KeyError: 'cx'` when a line (id ≠ “L1”) shares an endpoint with an arc — `geometry_graph.py:235` hardcodes `lid = "L1"` (should be `pair[0]`) | minimal repro: 2 lines + 1 arc sharing an endpoint → crashes 40/40 (`/tmp/t4` heredoc repro, §7.1); page-2 crop graph run crashed identically. Blocks graph + relation notes on tangent-heavy sheets (test case B/C) | **High** (crash) |
| F4 | Circle/arc false positives on real scans: large-radius annuli fitted to parallel-line bands and hatching (page-1 merged 89 “circles”, includes e.g. r≈330–344 px at y≈348 in a line-band region; arcs r=8.6 px sweep 234° on text) | §3, §4; precision unquantifiable without annotation | Medium |
| F5 | Binding-shadow zone injects false ink: blank bottom-left margin shows 9.7 % / 11.2 % ink (pages 2/3) after the default chain; left-8 % band ink = 1.19–1.21× the page middle | column-band ink measurements, §7.2 | Medium |
| F6 | Title-block region missed on page 3 (0 `border-titleblock` regions despite a present full-width title block) | §2 region tables + vision check | Medium |
| F7 | OCR unavailable on this host (Paddle SIGILL / no AVX — stub adapter only): no dimension-interpretation verification possible locally; vision-model reads of callouts are inconsistent across zoom levels (ortho view read: {150, 48, 16, 26, 11, 25}; full-page read: {150, 50, 28, 11, 16, 25}) and are not deployable evidence | LANE-T-common; §1 | Blocking for mm-verification |
| F8 | Rectification corner residual is uninformative (0.0 px by construction) — corner-placement accuracy is only bounded by the A4 aspect check (+1.1…+2.3 %) until manual corners are provided | §2 method note | Advisory |

### 7.1 F3 minimal repro

```python
# env -u PYTHONPATH .venv/bin/python repro.py  (repo root, backend on sys.path)
from traceforge.processing.geometry_graph import build_geometry_graph
line_A = {"type": "line", "p1": [10., 10.], "p2": [60., 10.], "length": 50.,
          "angleDeg": 0., "styleClass": "solid", "evidencePoints": None}
line_B = {"type": "line", "p1": [150., 100.], "p2": [250., 100.], "length": 100.,
          "angleDeg": 0., "styleClass": "solid", "evidencePoints": None}
arc = {"type": "arc", "cx": 100., "cy": 100., "r": 50., "startAngleDeg": 0.,
       "endAngleDeg": 90., "sweepDeg": 90., "kind": "shorter", "residualRms": 1.,
       "confidence": .8, "evidencePoints": None}   # arc endpoint (150,100) == line_B p1
build_geometry_graph([line_A, line_B, arc])         # KeyError: 'cx' (40/40 runs)
```

### 7.2 F5 measurement

Binary ink fraction, left 8 % of columns vs middle 50 %: page 1 ratio 0.23
(clean), pages 2–3 ratio 1.19–1.21 with 9.7–11.2 % ink inside the blank
bottom-left margin — shadow noise surviving `correct_illumination` +
adaptive binarize.

---

## 8. Acceptance statement (SPEC §10: never one blanket figure)

- **Synthetic / clean-scan targets** live in
  `docs/ACCURACY-TARGETS-primitives.md` and are enforced by the unit suite
  (236 backend tests green at wave3b). They do **not** transfer to these
  photographed sheets.
- **Distorted-photo fixtures (this report):** the only defensible measured
  figures are: S1–S4 robustness (all pages: boundary found, aspect ≤ 2.3 %,
  orientation ≤ 0.5°), regional S5 recovery of ring structure (radii to ±1 px
  histogram precision, rms ≤ ~5 px scaled) and line-style classes
  (dashed/dash-dot/dot present at expected sheet locations), and the linear
  consistencies of §5. **No mm-accuracy figure is claimed for reconstructed
  geometry**, because no dimension reference on the sheets is user-verified
  (F7) and the S5 stage set has open crashes/timeouts (F1–F3).

---

## 9. What full verification would require

1. **Fix F1–F3** (line-stage complexity, circle pool cap, graph crash) so the
   unmodified pipeline completes end-to-end on full pages — current regional
   workarounds must not become the definition of "the pipeline".
2. **Verified dimension references:** deployed OCR (or the user) reading each
   callout + explicit leader→feature association (SPEC S6 association rules),
   then user confirmation per SPEC §1 ("user-confirmed dimension may become
   driving constraint").
3. **Annotated ground truth:** click-verified corner coordinates, ring
   centers/radii, and part-edge endpoints on ≥ 1 page (2–3 h of owner time);
   without it, only internal-consistency metrics like §4.2/§5 are possible.
4. **Multi-reference calibration per SPEC §10:** ≥ 3 verified references of
   mixed orientation → per-ref residuals, anisotropy, disagreement flagging
   (the calibration module already refuses DPI-derived scale —
   `ScaleFromDpiForbidden`).
5. **Golden-page annotation of the false-positive classes** (hatching annuli,
   line-band circles, text arcs) to quantify S5 precision/recall on real
   scans (F4).
6. Clean-scan and distorted-photo target sets kept separate (SPEC §10); this
   report supplies the distorted-photo baseline numbers.

---

## 10. Reproduction

```bash
cd traceforge
# per-page S1–S4 + capped S5 (writes /tmp/t4/pageN_*.json + _binary.png)
env -u PYTHONPATH .venv/bin/python /tmp/t4/t4_run2.py 1 420   # pages 2, 3 likewise
# ortho-crop line detection (page 1)          -> /tmp/t4/page1_lines_ortho.json
# circle-set radii verification (page 1)      -> /tmp/t4/page1_radii_final.json
# linear-hypothesis pair matching (page 1)    -> /tmp/t4/page1_dim_consistency.json
```
(Scripts are scratch under `/tmp/t4/` — not committed
rules. Raw JSON: `page{1,2,3}_early.json`, `page{1,2,3}_stats.json`,
`page1_lines_ortho.json`, `page1_radii_final.json`,
`page1_dim_consistency.json`, `page2_crop_graphless.json`,
`page3_crop_graphless.json`.)
