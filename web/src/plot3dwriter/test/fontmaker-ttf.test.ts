// W2-TTF gate tests: the hand-rolled TrueType (glyf) serializer in
// lib/fontmaker/builder/ttf.ts built from the SAME prepareGlyphOutlines
// geometry as the OTF path. Covers table assembly (loca/glyf offsets,
// hmtx advances, cmap coverage incl. missing-glyph .notdef), checksum
// correctness (fixture value recalculated by fontTools; whole-file
// checkSumAdjustment invariant), a golden round-trip against the OTF
// build, and the empty-project typed-error contract.
//
// TTF-vs-OTF bbox comparison note: the brief asks for glyf bboxes equal to
// the OTF path's within 1 unit. That cannot be held against the REPARSED
// OTF bytes: opentype.js's CFF charstring writer (tables/cff.js glyphToOps)
// rounds EVERY coordinate to an integer, and opentype's curve-extremum math
// on the re-parsed path then drifts up to ~4.75 units from the shared
// geometry at flat tangencies ('H' probe fixture — measured, see
// test/__w2-ttf-logs.md). The tests therefore pin: (a) glyf bboxes to <= 5
// units of the SHARED prep geometry (the crown both serializers consume),
// (b) glyf bboxes to <= 5 units of the reparsed OTF path (measured worst
// 4.75), and exact equality on unitsPerEm, hhea/OS-2 vertical metrics and
// advances. The TTF glyf lattice is MORE faithful to the shared outlines
// than the reparsed CFF path is; deviation is documented in the handoff.
import { describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import { buildHandwritingFont, buildHandwritingFontTtf, prepareGlyphOutlines, DEFAULT_OUTLINE_PREP } from '../lib/fontmaker/buildFont'
import { calculateTableChecksum, FontBuildError } from '../lib/fontmaker/builder/ttf'
import type { FontMakerProject, ScannedGlyph } from '../lib/fontmaker/types'
import { DEFAULT_TEMPLATE_CONFIG } from '../lib/fontmaker/geometry'

import { ellipseInk, ringInk, circleInk } from './fontmaker-test-inkshapes'

// ---------------------------------------------------------------- helpers --

function bitmapFrom(width: number, height: number, predicate: (x: number, y: number) => boolean): ScannedGlyph['bitmap'] {
  const data = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data[y * width + x] = predicate(x, y) ? 255 : 0
  }
  return { width, height, data }
}

function glyphEntry(char: string, code: number, bitmap: ScannedGlyph['bitmap'], baselineFrac = 0.67): ScannedGlyph {
  return {
    id: `glyph-${char}`,
    char,
    unicodePoint: code,
    variantIndex: 0,
    primary: true,
    bitmap,
    cell: { page: 0, row: 0, col: 0 },
    baselineFrac,
    xHeightFrac: 0.35,
    quality: { inkBytes: 1, flags: [] },
  }
}

function makeProject(name: string, glyphs: ScannedGlyph[]): FontMakerProject {
  return {
    id: 'fm-ttf-test',
    name,
    createdAt: 1,
    updatedAt: 2,
    kitIds: [],
    extraChars: [],
    templateConfig: { ...DEFAULT_TEMPLATE_CONFIG },
    glyphPages: 1,
    glyphs,
  }
}

/** Minimal sfnt reader for table-assembly assertions. */
type SfntTable = { offset: number; length: number }

function readSfnt(bytes: ArrayBuffer): { tables: Map<string, SfntTable>; sfntVersion: number; wholeChecksum: number } {
  const view = new DataView(bytes)
  const sfntVersion = view.getUint32(0, false)
  const numTables = view.getUint16(4, false)
  const tables = new Map<string, SfntTable>()
  for (let i = 0; i < numTables; i += 1) {
    const at = 12 + 16 * i
    const tag = String.fromCharCode(
      view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3),
    )
    tables.set(tag, { offset: view.getUint32(at + 8, false), length: view.getUint32(at + 12, false) })
  }
  // whole-file checksum (zero-padded beyond the last word)
  let sum = 0
  for (let i = 0; i < bytes.byteLength; i += 4) {
    sum = (sum + view.getUint32(Math.min(i, bytes.byteLength - 4), false)) >>> 0
  }
  return { tables, sfntVersion, wholeChecksum: sum }
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at]! << 8) | bytes[at + 1]!
}
function i16(bytes: Uint8Array, at: number): number {
  const v = u16(bytes, at)
  return v >= 0x8000 ? v - 0x10000 : v
}

/** Parse the cmap format 4 subtable (Windows Unicode BMP) of a built TTF. */
function readCmapBmpFormat4(bytes: Uint8Array, cmap: SfntTable): Array<[number, number]> {
  const numSubtables = u16(bytes, cmap.offset + 2)
  // find the platform 3 / encoding 1 record
  const u32 = (at: number): number =>
    (((bytes[at]! << 24) >>> 0) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0
  let subAt = -1
  for (let i = 0; i < numSubtables; i += 1) {
    const rec = cmap.offset + 4 + 8 * i
    if (u16(bytes, rec) === 3 && u16(bytes, rec + 2) === 1) subAt = cmap.offset + u32(rec + 4)
  }
  const segCount = u16(bytes, subAt + 6) / 2
  const endBase = subAt + 14
  const startBase = endBase + segCount * 2 + 2
  const deltaBase = startBase + segCount * 2
  const mapping: Array<[number, number]> = []
  for (let s = 0; s < segCount - 1; s += 1) {
    const end = u16(bytes, endBase + s * 2)
    const start = u16(bytes, startBase + s * 2)
    const delta = u16(bytes, deltaBase + s * 2)
    for (let c = start; c <= end; c += 1) mapping.push([c, (c + delta) & 0xffff])
  }
  return mapping
}

// ------------------------------------------------------------- checksums --

describe('ttf checksum correctness', () => {
  // Fixtures: calcChecksum over ASCII byte strings — expected values were
  // computed with fontTools 4.68.0 (fontTools.ttLib.sfnt.calcChecksum); see
  // test/__w2-ttf-logs.md. The second fixture is 26 bytes (%4 == 2) so both
  // the exact-word and zero-padding branches are exercised.
  it('matches fontTools recalculation over synthetic tables', () => {
    const bytesOf = (text: string) => Uint8Array.from([...text].map((c) => c.charCodeAt(0)))
    expect(calculateTableChecksum(bytesOf('TTF fixture bytes 0123456789'))).toBe(1848915128)
    expect(calculateTableChecksum(bytesOf('checksum fixture pelounge!'))).toBe(1488882304)
  })

  it('whole-file checkSumAdjustment invariant holds (sum == 0xB1B0AFBA)', () => {
    const glyphs = [
      glyphEntry('a', 97, bitmapFrom(40, 52, circleInk(19.5, 19.5, 9))),
      glyphEntry('o', 111, bitmapFrom(40, 52, ringInk(19.5, 19.5, 12, 5))),
    ]
    const built = buildHandwritingFontTtf(makeProject('Checksum', glyphs))
    const { wholeChecksum } = readSfnt(built.bytes)
    expect(wholeChecksum).toBe(0xb1b0afba)
  })
})

// -------------------------------------------------------- table assembly --

describe('ttf table assembly', () => {
  const glyphs = [
    glyphEntry('o', 111, bitmapFrom(40, 52, ringInk(19.5, 19.5, 12, 5))),
    glyphEntry('a', 97, bitmapFrom(40, 52, circleInk(19.5, 19.5, 9))),
    glyphEntry('.', 46, bitmapFrom(40, 52, (x, y) => x >= 18 && x <= 21 && y >= 37 && y <= 43)),
    glyphEntry('!', 33, { width: 40, height: 52, data: new Uint8ClampedArray(40 * 52) }),
  ]
  const project = makeProject('Assembly', glyphs)
  const built = buildHandwritingFontTtf(project)

  it('produces a TrueType sfnt (0x00010000) with the ten required tables', () => {
    const { sfntVersion, tables } = readSfnt(built.bytes)
    expect(sfntVersion).toBe(0x00010000)
    for (const tag of ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post']) {
      expect(tables.has(tag)).toBe(true)
    }
  })

  it('loca/glyf offsets are consistent, even, and cover the glyph set', () => {
    const { tables } = readSfnt(built.bytes)
    const glyf = tables.get('glyf')!
    const loca = tables.get('loca')!
    const raw = new Uint8Array(built.bytes)
    const numGlyphs = u16(raw, tables.get('maxp')!.offset + 4)
    const locaEntries: number[] = []
    for (let i = 0; i <= numGlyphs; i += 1) locaEntries.push(u16(raw, loca.offset + 2 * i) * 2)
    // short loca: every offset even
    for (const offset of locaEntries) expect(offset % 2).toBe(0)
    // monotonic, ends at the glyf table's data length
    for (let i = 0; i < locaEntries.length - 1; i += 1) {
      expect(locaEntries[i + 1]).toBeGreaterThanOrEqual(locaEntries[i]!)
    }
    expect(locaEntries[locaEntries.length - 1]).toBe(glyf.length)
    // each non-empty record decodes with a sane contour count and integral bbox
    for (let g = 0; g < numGlyphs; g += 1) {
      const start = locaEntries[g]!
      const end = locaEntries[g + 1]!
      if (end === start) continue
      const rec = raw.subarray(glyf.offset + start, glyf.offset + end)
      const nContours = i16(rec, 0)
      expect(nContours).toBeGreaterThan(0)
      const xMin = i16(rec, 2)
      const yMin = i16(rec, 4)
      const xMax = i16(rec, 6)
      const yMax = i16(rec, 8)
      expect(xMax).toBeGreaterThan(xMin)
      expect(yMax).toBeGreaterThan(yMin)
    }
  })

  it('hmtx advances match the shared prep exactly (inked + empty failsafe)', () => {
    const prepared = prepareGlyphOutlines(project.glyphs, DEFAULT_OUTLINE_PREP)
    const { tables } = readSfnt(built.bytes)
    const raw = new Uint8Array(built.bytes)
    const hmtx = tables.get('hmtx')!
    // gid 0 is .notdef with advance 0; then one pair per mapped char
    expect(u16(raw, hmtx.offset)).toBe(0)
    prepared.forEach((entry, i) => {
      expect(u16(raw, hmtx.offset + 4 * (i + 1))).toBe(entry.advanceWidthUnits)
      expect(i16(raw, hmtx.offset + 4 * (i + 1) + 2)).toBe(entry.leftSideBearingUnits)
    })
    // empty glyph keeps the advance-0 failsafe
    const bang = prepared.find((entry) => !entry.hasInk)!
    expect(bang.advanceWidthUnits).toBe(0)
  })

  it('cmap format 4 covers every mapped char (incl. the empty failsafe) and nothing maps to .notdef', () => {
    const { tables } = readSfnt(built.bytes)
    const raw = new Uint8Array(built.bytes)
    const mapping = readCmapBmpFormat4(raw, tables.get('cmap')!)
    expect(mapping.filter(([code]) => code === 0)).toHaveLength(0) // .notdef (gid 0) is never a cmap target
    expect(mapping.map(([code]) => code).sort((a, b) => a - b)).toEqual([33, 46, 97, 111])
    // all mapped gids are positive (nothing collapses onto .notdef)
    expect(mapping.every(([, gid]) => gid > 0)).toBe(true)
  })

  it('empty glyph still maps in cmap (failsafe contract)', () => {
    const { tables } = readSfnt(built.bytes)
    const raw = new Uint8Array(built.bytes)
    const mapping = readCmapBmpFormat4(raw, tables.get('cmap')!)
    const bang = mapping.find(([code]) => code === 33)
    expect(bang).toBeDefined()
    expect(bang![1]).toBeGreaterThan(0)
  })
})

// ------------------------------------------------------ golden round-trip --

describe('ttf golden round-trip vs the OTF path', () => {
  // 4+ char fixture: ring (2 contours), circle (1), below-baseline dot,
  // empty failsafe — built through the same prep both serializers consume.
  const glyphs = [
    glyphEntry('o', 111, bitmapFrom(40, 52, ringInk(19.5, 19.5, 12, 5))),
    glyphEntry('a', 97, bitmapFrom(40, 52, circleInk(19.5, 19.5, 9))),
    glyphEntry('.', 46, bitmapFrom(40, 52, (x, y) => x >= 18 && x <= 21 && y >= 37 && y <= 43)),
    glyphEntry('H', 72, bitmapFrom(60, 1000, ellipseInk({ top: 0.15 * 1000, bottom: 0.67 * 1000 - 1 }))),
    glyphEntry('!', 33, { width: 40, height: 52, data: new Uint8ClampedArray(40 * 52) }),
  ]
  const project = makeProject('Golden', glyphs)
  const otf = buildHandwritingFont(project)
  const ttf = buildHandwritingFontTtf(project)

  it('head.unitsPerEm and hhea ascender/descent equal the OTF font exactly', () => {
    const parsedOtf = opentype.parse(otf.bytes)
    const parsedTtf = opentype.parse(ttf.bytes)
    expect(parsedTtf.unitsPerEm).toBe(parsedOtf.unitsPerEm)
    expect(parsedTtf.ascender).toBe(parsedOtf.ascender)
    expect(parsedTtf.descender).toBe(parsedOtf.descender)
    expect(parsedTtf.tables.hhea.ascender).toBe(520)
    expect(parsedTtf.tables.hhea.descender).toBe(-180)
    // OS/2 v4 numeric metrics match too
    expect(parsedTtf.tables.os2.sTypoAscender).toBe(parsedOtf.tables.os2.sTypoAscender)
    expect(parsedTtf.tables.os2.sTypoDescender).toBe(parsedOtf.tables.os2.sTypoDescender)
  })

  it('per-glyph glyf bboxes stay inside the SHARED prep control hull (+-1 lattice unit)', () => {
    const prepared = prepareGlyphOutlines(project.glyphs, DEFAULT_OUTLINE_PREP)
    const parsed = opentype.parse(ttf.bytes)
    for (const entry of prepared) {
      if (!entry.hasInk) continue
      const gid = parsed.charToGlyphIndex(entry.char)
      const bb = parsed.glyphs.get(gid)!.getBoundingBox()
      // A Bezier curve lies inside its control-point hull, and the error-
      // bounded cubic->quad chain stays within 0.25 + 0.5 (rounding) of it,
      // so the glyf bbox must be CONTAINED in the prep control box with a
      // 1-unit lattice slack on each face. (It is usually TIGHTER: converted
      // quad controls do not reproduce Catmull control overshoot, e.g. the
      // sharp-cornered '.'.)
      expect(bb.x1).toBeGreaterThanOrEqual(entry.inkBoxUnits!.xMin - 1)
      expect(bb.y1).toBeGreaterThanOrEqual(entry.inkBoxUnits!.yMin - 1)
      expect(bb.x2).toBeLessThanOrEqual(entry.inkBoxUnits!.xMax + 1)
      expect(bb.y2).toBeLessThanOrEqual(entry.inkBoxUnits!.yMax + 1)
    }
  })

  it('per-glyph glyf bboxes stay within 5 units of the reparsed OTF path', () => {
    const parsedOtf = opentype.parse(otf.bytes)
    const parsedTtf = opentype.parse(ttf.bytes)
    for (const char of ['o', 'a', '.', 'H']) {
      const bbO = parsedOtf.glyphs.get(parsedOtf.charToGlyphIndex(char))!.getBoundingBox()
      const bbT = parsedTtf.glyphs.get(parsedTtf.charToGlyphIndex(char))!.getBoundingBox()
      // measured worst: 4.75 units ('H': flat tangent + opentype.js's CFF
      // writer rounds every charstring coordinate to an integer, moving the
      // curve-extremum math by several units; the TTF glyf lattice is closer
      // to the shared geometry than the reparsed OTF path is)
      expect(Math.abs(bbO.x1 - bbT.x1)).toBeLessThanOrEqual(5)
      expect(Math.abs(bbO.y1 - bbT.y1)).toBeLessThanOrEqual(5)
      expect(Math.abs(bbO.x2 - bbT.x2)).toBeLessThanOrEqual(5)
      expect(Math.abs(bbO.y2 - bbT.y2)).toBeLessThanOrEqual(5)
    }
  })

  it('advances are identical between the two flavors', () => {
    const parsedOtf = opentype.parse(otf.bytes)
    const parsedTtf = opentype.parse(ttf.bytes)
    for (const char of ['o', 'a', '.', 'H', '!']) {
      const gidO = parsedOtf.charToGlyphIndex(char)
      const gidT = parsedTtf.charToGlyphIndex(char)
      expect(gidO).toBe(gidT)
      expect(parsedTtf.glyphs.get(gidT)!.advanceWidth)
        .toBe(parsedOtf.glyphs.get(gidO)!.advanceWidth)
    }
  })

  it('glyph names round-trip through post v2.0', () => {
    const parsed = opentype.parse(ttf.bytes)
    expect(parsed.tables.post.version).toBe(2.0)
    const names: string[] = []
    for (let i = 0; i < parsed.glyphs.length; i += 1) {
      names.push((parsed.glyphs.get(i) as unknown as { name: string }).name)
    }
    expect(names[0]).toBe('.notdef')
    for (const expected of ['uni0021', 'uni002E', 'uni0048', 'uni0061', 'uni006F']) {
      expect(names).toContain(expected)
    }
  })
})

// ------------------------------------------------------------ frame probe --

describe('ttf baseline frame regression (baseline row == font y 0)', () => {
  const glyphs = [
    glyphEntry('H', 0x48, bitmapFrom(60, 1000, ellipseInk({ top: 0.15 * 1000, bottom: 0.67 * 1000 - 1 }))),
    glyphEntry('p', 0x70, bitmapFrom(60, 1000, ellipseInk({ top: 0.67 * 1000 + 1, bottom: 0.85 * 1000 - 1 }))),
  ]
  const project = makeProject('Frame', glyphs)

  it('H-span probe: ink bottom ON the baseline row maps to yMin == 0 (+-2 units)', () => {
    const parsed = opentype.parse(buildHandwritingFontTtf(project).bytes)
    const bb = parsed.glyphs.get(parsed.charToGlyphIndex('H'))!.getBoundingBox()
    expect(bb.y1).toBeGreaterThanOrEqual(-2)
    expect(bb.y1).toBeLessThanOrEqual(2)
    const yMaxExpected = (0.67 - 0.15) * 1000
    expect(Math.abs(bb.y2 - yMaxExpected)).toBeLessThanOrEqual(0.02 * yMaxExpected)
  })

  it('descender probe: ink below the baseline maps negative, ink top == 0', () => {
    const parsed = opentype.parse(buildHandwritingFontTtf(project).bytes)
    const bb = parsed.glyphs.get(parsed.charToGlyphIndex('p'))!.getBoundingBox()
    const yMinExpected = (0.67 - 0.85) * 1000
    expect(Math.abs(bb.y1 - yMinExpected)).toBeLessThanOrEqual(0.02 * Math.abs(yMinExpected))
    expect(bb.y2).toBeGreaterThanOrEqual(-2)
    expect(bb.y2).toBeLessThanOrEqual(2)
  })

  it('hhea and OS/2 vertical metrics agree with the frame constants', () => {
    const parsed = opentype.parse(buildHandwritingFontTtf(project).bytes)
    expect(parsed.tables.hhea.ascender).toBe(520)
    expect(parsed.tables.hhea.descender).toBe(-180)
    expect(parsed.tables.os2.sTypoAscender).toBe(520)
    expect(parsed.tables.os2.sTypoDescender).toBe(-180)
  })
})

// ------------------------------------------------------------ determinism --

describe('ttf build determinism and typed errors', () => {
  it('deterministic builds (same project -> same bytes)', () => {
    const glyphs = [glyphEntry('a', 97, bitmapFrom(40, 52, circleInk(19.5, 19.5, 9)))]
    const a = buildHandwritingFontTtf(makeProject('Det', glyphs))
    const b = buildHandwritingFontTtf(makeProject('Det', glyphs))
    expect(Buffer.from(a.bytes).toString('hex')).toBe(Buffer.from(b.bytes).toString('hex'))
  })

  it('empty project -> typed FontBuildError, no bytes produced', () => {
    expect(() => buildHandwritingFontTtf(makeProject('Empty', []))).toThrow(FontBuildError)
    try {
      buildHandwritingFontTtf(makeProject('Empty', []))
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(FontBuildError)
      expect((error as FontBuildError).name).toBe('FontBuildError')
      expect((error as Error).message).toContain('no mappable characters')
    }
  })

  it('a project with only unmappable control chars is an error too', () => {
    const ctrl = glyphEntry('\u0001', 1, { width: 10, height: 10, data: new Uint8ClampedArray(100) }, 0.67)
    expect(() => buildHandwritingFontTtf(makeProject('Ctrl', [ctrl]))).toThrow(FontBuildError)
  })

  it('control chars below 0x20 are skipped by the prep (no crash)', () => {
    const ctrl = glyphEntry('\u0001', 1, { width: 10, height: 10, data: new Uint8ClampedArray(100) }, 0.67)
    const prepared = prepareGlyphOutlines([glyphEntry('a', 97, bitmapFrom(20, 20, circleInk(9, 9, 5))), ctrl])
    expect(prepared.map((entry) => entry.char)).toEqual(['a'])
  })
})
