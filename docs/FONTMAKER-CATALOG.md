# FONTMAKER-CATALOG -- What Calligraphr exposes (mined, report-only)

Lane FM-0 output. Consumed by FM-CORE / FM-PDF / FM-SCAN / FM-FONT. This file documents the
Calligraphr web app as recovered from the saved app snapshot; every value is quoted from a
named source file (see `Source:` tags) or marked UNKNOWN. Values were recovered by text
extraction of the non-minified app JS plus a pixel measurement of the saved
`Calligraphr-Template.pdf` page image; the JS was never executed.

Machine-readable charset data: `docs/fontmaker/charsetsData.json`
(groups -> kits -> ranges/chars, plus a `deferred` array for PRO-only kits).
JSON shape: `{"groups":[{"id","label","order","kits":[{"id","label","order","desc","ranges"?,
"chars"}]}],"deferred":[{"id","label","reason"}]}`. `ranges` are INCLUSIVE codepoint pairs.
A kit carries `chars` always and `ranges` optionally.

Normalization note: Calligraphr's app splits charset strings with `.split("")` (UTF-16 code
units). The catalog stores codepoints, so any multi-codepoint glyph (combining marks, emoji,
surrogate pairs) is kept as separate codepoints here; consumers must be aware this differs
from the original UI behavior (templates_sidedrawer_vEyy.js treats codepoint>1 glyphs as
ligatures and locks their charset for free users).

---------------------------------------------------------------
1. DATA SOURCES (saved snapshot, read-only)
---------------------------------------------------------------
- Calligraphr.html -- outer page, inline `window.gn_config` (plan limits), fe_user config.
- Calligraphr-Template.pdf -- a generated A4 template (2 rendered page images, PyFPDF
  1.7.2, CreationDate 2026-10-31); used for geometry measurements. Page image is 1601x2301
  px for a MediaBox of 595.28 x 841.89 pt (210.0 x 297.0 mm) -> 0.13117 mm/px.
- Calligraphr_files/{misc_charactersets,script_charactersets,starter_kit_templates,
  unicode_range}_vEyy.js -- charset data.
- Calligraphr_files/templates_sidedrawer_vEyy.js -- charset GROUP headers and kit rendering.
- Calligraphr_files/templates_modals_BuildTemplate_vEyy.js -- template build form defaults.
- Calligraphr_files/fonts_modals_createFont_vEyy.js -- build-font form settings.
- Calligraphr_files/fonts_modals_vEyy.js + mithril_model_vEyy.js -- font metric defaults.
- Calligraphr_files/font_modals_adjustBaseline_vEyy.js -- baseline/scale adjust dialogs.
- Calligraphr_files/glyphs_modals_set_bearings_vEyy.js -- bearing sliders.
- Calligraphr_files/fonts_modals_uploadTemplate_vEyy.js -- scan/upload options.
- Calligraphr_files/cldr_vEyy.js -- CLDR language exemplar data (73 languages + labels).

---------------------------------------------------------------
2. CHARACTER-SET SCRIPT GROUPS AND KITS
---------------------------------------------------------------
Group structure `Source: templates_sidedrawer_vEyy.js` (4 sidebar headers: Basics,
Common Scripts, Miscellaneous, Languages). TraceForge regroups them into 6 groups
(latin, japanese, greek, cyrillic, misc, languages) so the owner-required Albanian kit
lives inside the latin group; the JSON `order` fields follow that list. 94 kits total
+ 2 deferred.

2.1 Basics / starter kits `Source: starter_kit_templates_vEyy.js`
- En base everywhere: A-Z a-z plus `, . ? ! : ; ' "` (var stk_base_chars).
- Minimal English (kit latin-basic): base chars; digits are NOT part of Calligraphr's 'en'
  starter; TraceForge folds them in so the kit carries ranges [65,90],[97,122],[48,57]
  (see separate 'Numbers' kit).
- Minimal German (latin-basic-german): base + U+00FC U+00F6 U+00E4 U+00DC U+00D6 U+00C4
  U+00DF + U+00A8.
- Minimal French (latin-basic-french): base + lowercase dias "E acute/grave, C-cedilla,
  E-diaeresis, O grave/circ/flex, U grave, A grave/circ, E circ, I circ" (U+00E9 U+00E8
  U+00E7 U+00EB U+00F2 U+00F4 U+00F6 U+00F9 U+00E0 U+00E2 U+00EA U+00EE) + their
  uppercases + guillemets U+00AB U+00BB + accents as separate glyphs U+00B4 ` U+02C6
  U+00A8 U+00B8.
- Minimal Spanish (latin-basic-spanish): base + U+00E1 U+00E9 U+00ED U+00F3 U+00FA U+00F1
  + uppercases + U+00BF U+00A1 + U+25CC U+0303 (inverted punctuation+tilde setup) U+00B4
  U+00A8. CAUTION: contains a 2-codepoint glyph; Calligraphr UI therefore disables this
  charset for non-upgraded users.
- Minimal Japanese (japanese-starter): 343-char hand-picked cover set incl. hiragana, katakana
  (incl. voiced), a Kanji list, and decorative symbols; verbatim in charsetsData.json.
- Minimal Numbers (latin-numbers): 0-9. Minimal Punctuation (latin-basic-punctuation):
  `"=.,;:!?'` + `-()@+/&%` (16 chars, ASCII only).

2.2 Common script sets `Source: script_charactersets_vEyy.js`
Kit ids/labels (each stores the full glyph string as `chars`):
- latin-adobe-1 "Adobe Latin 1" -- 226 glyphs. Western European; desc "Covers major
  Western European Latin languages."; languages list ends: ..., Swedish, Walloon.
- latin-adobe-2 "Adobe Latin 2" -- 246 glyphs. "Minimum for Western language Standard
  fonts."; adds uppercase-slasher-O U+00D8, U+00F8, U+0131, U+0141... plus math-ish extras.
- latin-adobe-3 "Adobe Latin 3" -- 327 glyphs. "Minimum character set for Western Pro
  fonts."; adds Central-/Eastern-European accented letters incl. U+015F, U+011F, U+2026,
  U+20BA U+20BD...
- greek-modern "Modern Greek" (monotonic) 75 glyphs; greek-ancient "Ancient Greek"
  (polytonic) 315 glyphs.
- cyrillic-adobe-1 "Adobe Cyrillic 1" 107 glyphs; cyrillic-adobe-2 "Adobe Cyrillic 2"
  155 glyphs (Kazakh/Tatar/etc. additions, U+04A2..., U+2116).
(Char counts above are deduplicated codepoints from the source strings; the exact
arrays are in the JSON.)

2.3 Albanian letters (owner hard requirement) `Source: cldr_vEyy.js` "sq" language
Kit `latin-albanian` in the latin group: chars C-cedilla U+00C7, U+00E7 and E-diaeresis
U+00CB, U+00EB; ranges [[199,199],[203,203],[231,231],[235,235]]. Lowercase forms come
from the CLDR sq exemplar; uppercase forms are what Calligraphr's Languages renderer
creates with toUpperCase() (templates_sidedrawer_vEyy.js). Also still present inside the
Languages group as kit `lang-sq` "Albanian".

2.4 Miscellaneous group `Source: misc_charactersets_vEyy.js`
- misc-math-basic "Basic Mathematical" (69 glyphs incl. angle integral/nabla/Greek caps),
- misc-math "Mathematical" (256 glyphs, extended operators/relations),
- misc-punctuation-basic "Basic Punctuation" (36 glyphs incl. smart quotes),
- misc-punctuation "Punctuation" (69 glyphs incl. dashes, bullets, prime marks, smart quotes),
- misc-currencies "Currencies" (9: U+0024 U+20AC U+00A5 U+00A3 U+5143 U+20A9 U+20BA U+20BD
  U+20B9),
- misc-dingbats "Dingbats" (136 ornament glyphs, U+2700 block and arrows U+2780..).
- misc-ligatures "Ligatures" -> DEFERRED (see 2.6).

2.5 Languages group `Source: cldr_vEyy.js` + `templates_sidedrawer_vEyy.js`
73 kits `lang-<code>` labeled from cldr.languages (they are the CLDR languages);
chars = exemplar set + toUpperCase() of every 1-codepoint exemplar glyph, uniquified,
nothing else. This matches the app's Languages rendering exactly. Note the app does NOT include CLDR `punctuation` or `auxiliary` sets here.

2.6 PRO-only kits -> top-level `deferred` key in the JSON (not in groups)
- misc-ligatures "Ligatures": 50 multi-character glyphs (ff fi fl Th ck st sp qu ch sch th
  Er on an ch st mm nn ee ss tt the and for are or ing ion tio ent ati his ere con res ter
  tion atio ther ment ting ...). Reason: a charset with any glyph of >1 codepoint is
  NOT clickable unless `fe_user.is_upgraded`; tooltip "Ligatures are only available in the
  Pro version." (`templates_sidedrawer_vEyy.js`); free plan build also filters glyphs with
  >1 codepoint (`fonts_modals_createFont_vEyy.js`).
- custom-ligature-entry "Custom ligatures (user-defined)": modal strings exist ('Add
  Ligatures', 'Ligatures separated by comma') but the ligature code path in
  templates_module_vEyy.js is commented out; owner defers ligatures to wave 2.

---------------------------------------------------------------
3. TEMPLATE-BUILD OPTIONS `Source: templates_modals_BuildTemplate_vEyy.js`
---------------------------------------------------------------
Form defaults (vm):
- format: 'pdf' (radio PDF | PNG).
- name: "Calligraphr-Template" (default_name).
- col_nr (slider label "Size of template cells", INVERTED: smaller number = bigger
  cells): 6 default; slider walk 4..10 available_col_nrs step 1; request mapper:
  number_cols = 10 - col_nr + 4.
- helplines: TRUE default (checkbox "Draw helplines"). NOTE app_labels_vEyy.js tooltip:
  "Help lines are grey lines inside the template cells which will help you to place your
  characters at the correct height. However, they might create visual artefacts with some
  scanners so this option is disabled by default." -- tooltip text contradicts the vm
  default TRUE. Record both; measured generated template HAS the lines.
- background_chars: FALSE default (checkbox "Characters as background"; tooltip "Print
  the character in light grey into the cell."). Measured template has NO background chars.
- prefill: debug-only checkbox, hidden unless gn_config.enable_debug_opt (False in the
  snapshot).
- marker_hint sent with the request: the label text "Include all those four markers
  untrimmed on your photo or scan." (app_labels_vEyy.js).
- Request POSTs to /webapp/glyphlist_to_template/ with {glyphs[], format, name, col_nr,
  add_info{counter,prefill}, helplines, background_chars, marker_hint}.
UNKNOWN: a page-size selector (A4 vs Letter). Not present in this app version; the only
observed template page is A4 (MediaBox 595.28 x 841.89 pt).

---------------------------------------------------------------
4. TEMPLATE PAGE GEOMETRY (MEASURED from Calligraphr-Template.pdf page images)
---------------------------------------------------------------
All px are on the 1601x2301 px page image (0.13117 mm/px; A4 portrait).
Source: measured pixel scan of page 1 (values rounded to 0.1 mm):
- Page: A4 210 x 297 mm.
- Grid: 6 columns x 7 rows = 42 cell slots; one slot (row 1, col 6, top-right) is replaced
  by a QR code block (the QR image spans the full slot area y 96..399 px, and appears to
  extend into the top margin). 41 writable cells.
- Column vertical rules at x = 0, 228, 457, 685, 914, 1142, 1371, 1600 px -> cell pitch
  228.6 px = 30.0 mm; cells share border lines (near-zero gap); each cell 30.0 mm wide.
- Row horizontal rules at y = 96 and 2176 px bounding the grid; row pitch 297 px = 38.9 mm.
- Cell internal layout per writing row (measured on cell column x 230..455):
  * top strip y 96..144 px (47.5 px = 6.2 mm) holding the character prompt (small glyph
    printed in the strip, seen at cell left);
  * writing box y 144..393 px (249 px = 32.7 mm tall x 30.0 mm wide; taller than wide).
- Guide lines (helplines) inside the writing box, faint grey (measured value ~215/255):
  y = 181, 231, 311, 356 px -> fractions of writing-box height from top:
  0.149, 0.349, 0.671, 0.851. These match helplines_top [0.15, 0.35, 0.67, 0.85] exactly
  (font_modals_adjustBaseline_vEyy.js comment: "we use the same values here as the
  helplines in the template_creator.py"). Interpretation (from those fractions and the
  matching app comment): top-down ascender line 0.15, x-height line 0.35, baseline 0.67,
  descender line 0.85. Lowercase body sits in the 0.35..0.67 band; ascenders reach 0.15;
  descenders reach 0.85.
- Fiducial markers: concentric black/white/black square pattern, observed outer square
  85 px = 11.2 mm (ring thickness 12 px black, 12 px white gap, inner 37 px black block
  with a 12 px white core and a centered black dot). Positions observed:
  * top-left marker at page origin (x 0..84 px, y 0..84 px approx).
  * bottom-left and bottom-right markers in the footer strip (y ~2175..2289 px).
  * top-right: a small dark block at x 1515..1600, y 0..84 px adjacent to the QR cell;
    the QR code's own finder corner also anchors that corner.
- Footer strip (y 2176+ px): left = fiducial marker + text "Include all those four markers
  untrimmed on your photo or scan."; right = fiducial marker; the printed text also shows
  "www.calligraphr.com" below the grid.
- Top strip (y 0..69 px): "Calligraphr" word/logo printed left-of-center.
- Background letters: absent on the measured page (background_chars default false).
UNKNOWN: exact stroke width of printed rules in pt (image shows ~1-2 px at 0.13 mm/px);
marker detection algorithm (backend-only in Calligraphr; TraceForge owns its own).

---------------------------------------------------------------
5. FONT / GLYPH METRIC DEFAULTS
---------------------------------------------------------------
5.1 Font-level `Source: mithril_model_vEyy.js Fonts.create_new + fonts_modals_vEyy.js`
- default_glyph_advance: 1.0 (= 100%). EditFontForm slider "Letter spacing": min 0, max 3,
  step 0.01, shown as percent (Calligraphr stores the value x100 for the backend;
  glyphs_modals_set_bearings_vEyy.js multiplies by 100).
- scale_factor: 1.0. Slider "Font size": min 0.25, max 2.75, step 0.01.
- word_spacing: 250. Slider "Word spacing": min 0, max 1000, step 10.
- font_version: 1 (pattern "[0-9](\\.[0-9]{1,3})?" i.e. 1.000..9.999 when re-set).
- name: '' default (maxlength 32); style: 'Regular', first of ["Regular","Bold","Italic",
  "Bold Italic"].
- Metadata (upgraded accounts only in the app): copyright/manufacturer/designer/
  description/licence_desc fields; max lengths: 98 / 98 / 99 / 300.
- Em-square: fontforge canvas dimension 1000 (var ff_dim in
  glyphs_modals_set_bearings_vEyy.js); bearing UI factor = 300 (tool_height) / 1000.

5.2 Variant (glyph) level `Source: mithril_model_vEyy.js Variants.create_new,
font_modals_adjustBaseline_vEyy.js, glyphs_modals_set_bearings_vEyy.js`
- isDefault: false (first uploaded variant effectively becomes the plotted one).
- base_adjustment: 0 (baseline shift as fraction of glyph height, steps 0.01 arrow /
  0.05 shift+arrow / +/- buttons; max |base_adjustment| = 0.7 (buttons disabled beyond,
  var max_base_adjust); displayed as percent.
- scale_factor: 1 (limits 0.05..2.45, steps 0.01 / 0.05; reset returns 0 / 1).
- left_bearing / right_bearing: 0 default; sliders -600..+600 (FontForge units), step 1;
  default marker derived from the font default advance (default_glyph_advance*100/2).
- custom_advance: 0 (DEPRECATED by left/right bearings; kept for old records).
- baseline-adjust dialog geometry: glyphs equalized to a display height of 180 px;
  guide lines drawn at helplines_top = [0.15, 0.35, 0.67, 0.85] of that height.

5.3 Randomization / variants / plan limits
`Source: Calligraphr.html gn_config + fonts_modals_createFont_vEyy.js`
- "Randomize characters" checkbox: auto-set enabled in the controller when any glyph has
  >1 variant; per-page free-plan caps: plan_limits = {nr_fonts: 1, nr_glyphs: 75,
  nr_variants: 2}, current_plan 'Free'; absolute max_limits = {nr_glyphs: 600,
  nr_variants: 15, nr_fonts: 20}.
- Build sends, for non-randomized fonts, ONLY the isDefault variant (or variant[0]
  if none is flagged). Plans truncate to plan_limits: glyphs to nr_glyphs, variants
  per glyph to nr_variants.
- Free-plan build order keeps the most important chars when the cap bites:
  A-Za-z first, then ,.;:?!@, then 0-9 and +- , then U+00FC U+00F6 U+00E4 U+00DC
  U+00D6 U+00C4 U+00DF U+00E9 U+00E8 U+00E7 U+00EB U+00F2 U+00F4 U+00F6 U+00F9
  U+00E0 U+00E2, then everything else alphabetical.

---------------------------------------------------------------
6. SCAN / UPLOAD SIDE `Source: fonts_modals_uploadTemplate_vEyy.js`
(reported for FM-SCAN context; Calligraphr processing is server-side here)
---------------------------------------------------------------
- Upload endpoint /webapp/template2images/ with multipart files (form names file0..N)
  plus an auto_clean boolean form field.
- max_file_size_upload = 8 MB per file; visible file picker stops offering files after
  files().length > 5 (UI says "Max. number of files reached." at 6+).
- auto_clean checkbox "Automatically groom templates." default TRUE.
- On overlap with already-existing glyphs the user picks replace_existing: radio
  'overwrite' ("Overwrite existing characters.") or 'variants' ("Create variants."),
  default 'variants'. Variant cap enforced vs max_limits.nr_variants.
- Result payload shape: {glyphs[{chars, base64encoded}], number_templates,
  user_messages[]}; single-codepoint glyphs are characters, countSymbols(chars)>1 means
  ligature.
- Preview glyph thumbnails for the found chars; glyphs_to_add > 100 triggers a "be
  patient" hint.
UNKNOWN: the actual detection (fiducials/perspective/cell/threshold) parameters.

---------------------------------------------------------------
7. UNICODE-PICKER BANKS `Source: unicode_range_vEyy.js`
---------------------------------------------------------------
41 pickable ranges {t: title, r: [start, end] inclusive, l: full codepoint list} used by
the manual character picker. Titles (ASCII): Armenian [1329,1423], Arrows [8592,8703],
Basic Latin [33,127], Block Elements [9600,9631], Box Drawing [9472,9599], Combining
Diacritical Marks [768,879], Currency Symbols [8352,8399], Cyrillic [1024,1279], Deseret
[66560,66639], Ethiopic [4608,4991], Ethiopic Extended [11648,11743], Ethiopic Supplement
[4992,5023], General Punctuation [8192,8303], Geometric Shapes [9632,9727], Glagolitic
[11264,11359], Gothic [66352,66383], Greek Extended [7936,8191], Greek and Coptic
[880,1023], Hebrew [1424,1535], IPA Extensions [592,687], Latin Extended Additional
[7680,7935], Latin Extended-A [256,383], Latin Extended-B [384,591], Latin Extended-C
[11360,11391], Latin Extended-D [42784,43007], Latin-1 Supplement [128,255], Letterlike
Symbols [8448,8527], Mathematical Operators [8704,8959], Miscellaneous Symbols
[9728,9983], Modifier Tone Letters [42752,42783], NKo [1984,2047], Number Forms
[8528,8591], Ogham [5760,5791], Old Italic [66304,66351], Phonetic Extensions [7424,7551],
Phonetic Extensions Supplement [7552,7615], Runic [5792,5887], Shavian [66640,66687],
Spacing Modifier Letters [688,767], Superscripts and Subscripts [8304,8351], Vai
[42240,42559].

---------------------------------------------------------------
8. KNOWN GAPS / UNKNOWN LIST
---------------------------------------------------------------
- Page-size selector (A4/Letter): UNKNOWN (not in snapshot; A4 observed).
- Exact rule stroke widths/cell geometry in pt as the backend would emit: UNKNOWN
  (measured px only, 0.13117 mm/px scale).
- Fiducial detection algorithm and scan thresholds: UNKNOWN (server side in Calligraphr).
- Template helplines default: app_vm says TRUE, tooltip text says default disabled;
  CONFLICT reported, resolve in TraceForge UI (recommended: match tooltip, default off).
- Guide-line semantic labels (ascender/x-height/baseline/descender) are an
  interpretation of the measured fractions plus the app comment; Calligraphr docs not
  included in the snapshot.
- 'Numbers'/'Punctuation' starter kits are separate in Calligraphr, folded into the
  latin group here by design decision (owner rule: Latin basic kit must carry digits and
  Albanian letters... the digit fold is TraceForge's to keep the sanity floor).
- Language exemplar labels use cldr.languages titles; any translation differences versus
  pl.t('lang_name.*') (app_labels fallbacks exist) are not enumerated here.
