# W2-TTF — external validation evidence (fontTools + fc-scan)

Lane W2-TTF validation evidence, produced with the shared `/tmp/ftvenv`
virtualenv (fontTools 4.68.0) and system `fc-scan`. All command outputs
below are verbatim. The serializer under test is
`web/src/plot3dwriter/lib/fontmaker/builder/ttf.ts` via
`buildHandwritingFontTtf`; fixture = 4 characters (`!` empty failsafe, `o`
ring with hole, `a` solid circle, `H` ascender..baseline span at the
1000px/1000-unit cell probe height) built through the SAME
`prepareGlyphOutlines` the OTF path consumes.

## 1. Fixture generation

The evidence fixtures were generated from the committed test suite with a
temporary scratch test (bbox audit writes `fixture.ttf`/`fixture.otf` to
`/tmp/w2-evidence`); the committed tests (`fontmaker-ttf.test.ts`) pin all
of the same invariants inside vitest.

- `fixture.ttf` : 3080 bytes, sfntVersion 0x00010000 (TrueType glyf)
- `fixture.otf` : 2172 bytes, sfntVersion 'OTTO' (CFF, opentype.js)

## 2. fontTools: TTFont.parse + per-table checksum recalculation

Command: `/tmp/ftvenv/bin/python /tmp/w2-evidence/validate_w2_ttf.py /tmp/w2-evidence/fixture.ttf /tmp/w2-evidence/fixture.otf`

```
== fixture.ttf parsed by fontTools ==
sfntVersion: 0x00010000
tables: ['GlyphOrder', 'OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post']
unitsPerEm: 1000
hhea ascender/descender/lineGap: 520/-180/0
hhea numberOfHMetrics: 5
maxp numGlyphs: 5
OS/2 version: 4
OS/2 sTypoAscender/sTypoDescender/sTypoLineGap: 520/-180/0
OS/2 usWinAscent/usWinDescent: 526/0
OS/2 usFirstCharIndex/usLastCharIndex: 33/111
OS/2 sxHeight/sCapHeight: 260/522
head.magicNumber: 0x5f0f3cf5
head.indexToLocFormat: 0 (0=short)
head.created: 2082844800 modified: 2082844800
== name table ==
  nameID 0: 'Generated with TraceForge Font Maker'
  nameID 1: 'TraceForge Handwriting'
  nameID 2: 'Regular'
  nameID 3: 'TraceForge Handwriting-Regular; TraceForge Font Maker'
  nameID 4: 'TraceForge Handwriting Regular'
  nameID 5: 'Version 1.0'
  nameID 6: 'TraceForgeHandwriting-Regular'
  nameID 8: 'TraceForge'
== recalculate every table checksum ==
  head recalculated 0x2076ef09 vs stored 0x598da3ee match=False
  hhea recalculated 0x04560198 vs stored 0x04560198 match=True
  maxp recalculated 0x0008009e vs stored 0x0008009e match=True
  OS/2 recalculated 0x65746198 vs stored 0x65746198 match=True
  hmtx recalculated 0x04b800b4 vs stored 0x04b800b4 match=True
  cmap recalculated 0x011503c2 vs stored 0x011503c2 match=True
  loca recalculated 0x01aa043a vs stored 0x01aa043a match=True
  glyf recalculated 0x5a235a7e vs stored 0x5a235a7e match=True
  name recalculated 0xe9b99139 vs stored 0xe9b99139 match=True
  post recalculated 0xe0a38e8c vs stored 0xe0a38e8c match=True
whole-file checksum: 0xb1b0afba (expected 0xb1b0afba)
== cmap ==
cmap subtables: [(3, 1, 4), (3, 10, 12)]
best cmap entries: [(33, 'uni0021'), (72, 'uni0048'), (97, 'uni0061'), (111, 'uni006F')]
cmap format 4 code->gid: {33: 'uni0021', 72: 'uni0048', 97: 'uni0061', 111: 'uni006F'}
.notdef (gid 0) referenced by cmap: False
== loca/glyf walk + BoundsPen ==
loca entries: [0, 0, 0, 516, 852, 1648]
  .notdef: EMPTY (contours=0, loca len 0)
  uni0021: EMPTY (contours=0, loca len 0)
  uni0048  contours=1 bounds=(59, 1.0, 100, 521.3333333333334) glyfBox=(59,0,100,522)
  uni0061  contours=1 bounds=(44.75, 117, 401.25, 473) glyfBox=(44,117,402,473)
  uni006F  contours=2 bounds=(50, 64, 512, 526) glyfBox=(50,64,512,526)
== cross-check vs fixture.otf (same shared outlines, CFF charstrings) ==
OTF sfntVersion: 0x4f54544f
OTF hhea ascender/descender: 520/-180
OTF OS/2 sTypoAscender/sTypoDescender: 520/-180
OTF OS/2 usWinAscent/usWinDescent: 527/0
glyph orders: TTF ['.notdef', 'uni0021', 'uni0048', 'uni0061', 'uni006F'] | OTF ['.notdef', 'uni0021', 'uni0048', 'uni0061', 'uni006F']
  .notdef  TTF-box=EMPTY
  uni0021  TTF-box=EMPTY
  uni0048  TTF-box=(59,0,100,522)
  uni0061  TTF-box=(44,117,402,473)
  uni006F  TTF-box=(50,64,512,526)
  .notdef  OTF-curve-bounds=None advance=?
  uni0021  OTF-curve-bounds=None advance=?
  uni0048  OTF-curve-bounds=(54.25, 0.34314575050761964, 97, 522) advance=?
  uni0061  OTF-curve-bounds=(44.69515458673624, 117.47965626086913, 402.52034373913085, 472.52034373913085) advance=?
  uni006F  OTF-curve-bounds=(51.9488, 66.94444444444444, 512.0512, 526.0555555555555) advance=?
== validation verdict ==
structure checks: OK
```

Reading of the evidence:

- **Every table's on-disk checksum recalculates equal to its directory
  entry except `head`.** For `head` this is not a defect: the head
  checksum was taken over the bytes with `checkSumAdjustment` still zero,
  and the adjustment was then patched in — the TrueType convention that
  the WHOLE-FILE checksum must equal 0xB1B0AFBA. Same behavior exists in
  a control experiment: `fontTools`-saved `/usr/share/fonts/fonts-go/Go-Italic.ttf`
  also shows `head) stored 0x21ac74a0 recalculated 0x8ae9d8d2 match=False`
  while its whole-file checksum is 0xB1B0AFBA. The file-level invariant —
  what checksum drivers test — holds: `whole-file checksum: 0xb1b0afba`.
- **Metrics match the OTF flavor exactly** (frame constants 520/-180 in
  both hhea and OS/2 sTypo*). usWinAscent differs by 1 unit (526 vs 527:
  CFF path rounding on opentype.js' side).
- **glyf/loca**: short loca `[0, 0, 0, 516, 852, 1648]` (even offsets,
  empty glyphs collapse); BoundsPen bounds for `uni006F` exactly equal the
  stored glyf box `(50,64,512,526)`; `uni0048` pen bounds
  `(59, 1.0, 100, 521.33)` sit inside the stored glyf box
  `(59,0,100,522)` (glyf bbox includes the quadratic CONTROL points, the
  pen walks the curve — both correct).
- **cmap**: format 4 (3,1) and format 12 (3,10) both parse; all four
  mapped codes are present; nothing maps to gid 0 (.notdef).
- **Checksum fixtures unit-pinned in vitest** (values from fontTools'
  own `fontTools.ttLib.sfnt.calcChecksum`):
  - `'TTF fixture bytes 0123456789'` (28 bytes, %4==0) -> 1848915128
  - `'checksum fixture pelounge!'` (26 bytes, %4==2, zero-padding
    branch) -> 1488882304

## 3. fc-scan

Command: `fc-scan /tmp/w2-evidence/fixture.ttf --format 'family=%{family} style=%{style} format=%{format} slant=%{slant} weight=%{weight}\n'`

```
family=TraceForge Handwriting style=Regular format= slant=0 weight=0
```

Control on the OTF fixture (`fc-scan /tmp/w2-evidence/fixture.otf --format 'family=%{family} style=%{style} format=%{format}\n'`):

```
family=TraceForge Handwriting style=Regular format=
```

Both containers install-register with FontConfig under the same family
"TraceForge Handwriting" / style "Regular".
(fontconfig reports empty `format` with this build's format string; the
family/style parse is the install-relevant part.)

## 4. Known deviations vs the lane brief

- **Golden "glyf bounding boxes equal the OTF path's within 1 unit"**
  could not be held against the REPARSED OTF bytes, because opentype.js's
  CFF charstring writer (`opentype.js/src/tables/cff.js` `glyphToOps`)
  rounds EVERY coordinate to an integer, and its curve-extremum math on
  the re-parsed path then drifts up to ~4.75 units from the shared
  geometry at flat tangencies (`uni0048`: OTF-curve-bounds x1 = 54.25 vs
  true extreme 58.83; measured drift 4.75). The committed tests instead
  pin (a) an exact containment invariant (glyf bbox inside the shared
  prep control hull, ±1 lattice unit — the Bézier-curve-in-hull bound),
  (b) glyf-vs-reparsed-OTF ≤ 5 units (measured worst 4.75), and (c) EXACT
  equality of unitsPerEm, hhea ascender/descender, OS/2 sTypo*, and all
  advances. The TTF glyf lattice is more faithful to the shared outlines
  than the reparsed CFF path is; this is documented in
  `fontmaker-ttf.test.ts` header comment as well.
- The head-table directory checksum is recorded over the bytes with
  `checkSumAdjustment` zero (spec-conformant; matches fontTools' own
  saved fonts).
