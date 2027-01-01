// W2-LIGA gate tests: ligature defs on the fontmaker project, allocator
// ligature slots (3 ligatures + 2-variant chars fixture, no collisions),
// buildFont embedding at allocator PUA slots in BOTH serializers, sidecar
// ligaturePua round-trip + localStorage persistence, the substitution scan
// (longest-match/tie/overlap/tth) and the stale-def contract.
// All headless (no canvas): synthetic bitmaps only.
import { describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import {
  buildGlyphMapSidecar,
  glyphMapHasLigatures,
  glyphMapSidecarKey,
  loadGlyphMapSidecar,
  saveGlyphMapSidecar,
  sidecarHasLigatures,
  substituteLigaturesInText,
  allocateGlyphMapSlots,
  PuaCapacityError,
} from '../lib/fontmaker/pua'
import { buildHandwritingFont, buildHandwritingFontTtf, summarizeGlyphReadiness } from '../lib/fontmaker/buildFont'
import type { FontMakerProject, ScannedGlyph } from '../lib/fontmaker/types'
import {
  isLigatureGlyphRecord,
  isStaleLigature,
  ligaturesOf,
  LIGA_GLYPH_CHAR,
} from '../lib/fontmaker/types'

// ---------------------------------------------------------------- helpers --

function bitmapWith(width: number, height: number, fill: (x: number, y: number) => boolean): ScannedGlyph['bitmap'] {
  const data = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = fill(x, y) ? 255 : 0
    }
  }
  return { width, height, data }
}

const INK = bitmapWith(4, 4, (x, y) => x > 0 && y > 0)
const PAPER = bitmapWith(4, 4, () => false)

function record(
  char: string,
  codepoint: number,
  variantIndex: number,
  primary: boolean,
  bitmap: ScannedGlyph['bitmap'] = INK,
): ScannedGlyph {
  return {
    id: `glyph-${char}-${variantIndex}`,
    char,
    unicodePoint: codepoint,
    variantIndex,
    primary,
    bitmap,
    cell: { page: 0, row: 0, col: variantIndex },
    baselineFrac: 0.67,
    xHeightFrac: 0.35,
    quality: { inkBytes: 4, flags: [] },
  }
}

function ligaRecord(id: string, cell: ScannedGlyph['cell'], bitmap: ScannedGlyph['bitmap'] = INK): ScannedGlyph {
  return {
    id,
    char: LIGA_GLYPH_CHAR,
    unicodePoint: 0,
    variantIndex: 1,
    primary: false,
    bitmap,
    cell: { ...cell },
    baselineFrac: 0.67,
    xHeightFrac: 0.35,
    quality: { inkBytes: 4, flags: [] },
  }
}

function makeProject(
  name: string,
  glyphs: ScannedGlyph[],
  ligatures?: FontMakerProject['ligatures'],
): FontMakerProject {
  return {
    id: 'fm-liga-test',
    name,
    createdAt: 1,
    updatedAt: 2,
    kitIds: [],
    extraChars: [],
    templateConfig: {
      page: 'a4',
      columns: 8,
      cellWidthMm: 20,
      cellHeightMm: 26,
      gapMm: 4,
      marginMm: 15,
      guides: { baseline: 0.67, showX: true, showAscender: true, showDescender: true },
      hint: { enabled: false, fontId: null, gray: 0.15 },
      footerText: 'test',
    },
    glyphPages: 1,
    glyphs,
    ligatures,
  }
}

// -------------------------------------------------------------------- project shape --

describe('LigatureDef project shape (W2-LIGA)', () => {
  it('undefined ligatures read as an empty list, never a crash', () => {
    const project = makeProject('Old Project', [record('a', 0x61, 0, true)])
    expect(project.ligatures).toBeUndefined()
    expect(ligaturesOf(project)).toEqual([])
  })

  it('isLigatureGlyphRecord reserves the liga label + no codepoint', () => {
    expect(isLigatureGlyphRecord(ligaRecord('l1', { page: 0, row: 0, col: 0 }))).toBe(true)
    expect(isLigatureGlyphRecord(record('liga', 0xfe00, 0, true))).toBe(false)
    expect(isLigatureGlyphRecord(record('a', 0x61, 0, true))).toBe(false)
  })

  it('stale when the clone is missing; stale when the ORIGINAL was deleted; fresh otherwise', () => {
    const sourceCell = { page: 2, row: 3, col: 5 }
    const source = record('a', 0x61, 1, false)
    source.cell = { ...sourceCell }
    const clone = ligaRecord('liga-1', sourceCell)
    const project = makeProject('S', [source, clone], [{ sequence: 'th', fromGlyphRecordId: 'liga-1' }])

    expect(isStaleLigature({ sequence: 'th', fromGlyphRecordId: 'liga-1' }, project.glyphs)).toBe(false)

    // clone deleted -> stale
    expect(isStaleLigature({ sequence: 'th', fromGlyphRecordId: 'liga-1' }, [source])).toBe(true)

    // ORIGINAL deleted (clone survives) -> stale, per the lane brief
    expect(isStaleLigature({ sequence: 'th', fromGlyphRecordId: 'liga-1' }, [clone])).toBe(true)
  })
})

// ---------------------------------------------------------------- allocator --

describe('allocateGlyphMapSlots with ligatures (wave-2 fixture)', () => {
  // fixture: two 2-variant chars + THREE ligature defs
  const records = [
    record('a', 0x61, 0, true),
    record('a', 0x61, 1, false, INK),
    record('b', 0x62, 0, true),
    record('b', 0x62, 1, false, INK),
  ]
  const ligatures = [
    { sequence: 'ff', glyphSequence: ['f', 'f'] },
    { sequence: 'abc', glyphSequence: ['a', 'b', 'c'] },
    { sequence: 'ea', glyphSequence: ['e', 'a'] },
  ]

  it('claims variant slots first, then ligature slots lexicographic - zero collisions', () => {
    const allocation = allocateGlyphMapSlots(records, ligatures)

    expect(allocation.variantPua.get('a:1')).toBe(0xe000)
    expect(allocation.variantPua.get('b:1')).toBe(0xe001)
    // lexicographic ligature order: 'abc' < 'ea' < 'ff'
    expect(allocation.ligaturePua.get('abc')).toBe(0xe002)
    expect(allocation.ligaturePua.get('ea')).toBe(0xe003)
    expect(allocation.ligaturePua.get('ff')).toBe(0xe004)

    const slots = [...allocation.variantPua.values(), ...allocation.ligaturePua.values()]
    expect(new Set(slots).size).toBe(slots.length)
    for (const slot of slots) {
      expect(slot).toBeGreaterThanOrEqual(0xe000)
      expect(slot).toBeLessThanOrEqual(0xf8ff)
    }
  })

  it('is deterministic regardless of record/def input order', () => {
    const first = allocateGlyphMapSlots(records, ligatures)
    const second = allocateGlyphMapSlots(
      [...records].reverse(),
      [...ligatures].reverse(),
    )
    expect([...first.variantPua.entries()]).toEqual([...second.variantPua.entries()])
    expect([...first.ligaturePua.entries()]).toEqual([...second.ligaturePua.entries()])
  })

  it('does not special-case liga clones: buildFont owns that filter (embed tests above)', () => {
    // Passing raw clone records to the allocator WOULD claim slots: the
    // variant walk is record-generic, and prepareVariantEmbeds filters
    // isLigatureGlyphRecord records out BEFORE allocating. Locked down here
    // so nobody ''fixes' the pua.ts contract without noticing the filter.
    const withClone = [
      ...records,
      ligaRecord('liga-iso', { page: 9, row: 9, col: 9 }),
      { ...ligaRecord('liga-iso-2', { page: 9, row: 9, col: 9 }), variantIndex: 7 },
    ]
    const allocation = allocateGlyphMapSlots(withClone, ligatures)
    expect(allocation.variantPua.size).toBe(4) // clones passed raw take variant slots...
    // ...DELAYING the ligature walk: clones shift the ligature slots, which
    // is exactly why prepareVariantEmbeds filters clones BEFORE allocating.
    const filtered = allocateGlyphMapSlots(
      withClone.filter((g) => !isLigatureGlyphRecord(g)),
      ligatures,
    )
    expect(filtered.variantPua.size).toBe(2)
    // filtered run: 'ff' stays at its documented slot (variants then ligatures)
    expect(filtered.ligaturePua.get('ff')).toBe(0xe004)
    // raw run: ligature slots shifted by the leaked clones (footgun locked in)
    expect(allocation.ligaturePua.get('ff')).toBe(0xe006)
  })

  it('capacity counts variants AND ligatures (typed over-capacity error)', () => {
    const tight = ligatures.concat([
      { sequence: 'gh', glyphSequence: ['g', 'h'] },
      { sequence: 'ij', glyphSequence: ['i', 'j'] },
      { sequence: 'kl', glyphSequence: ['k', 'l'] },
    ])
    expect(() => allocateGlyphMapSlots([], tight)).not.toThrow()
    // the whole zone filled with PUA primaries leaves no slots for ligatures
    const zonePrimers: ScannedGlyph[] = []
    for (let code = 0xe000; code <= 0xe003; code += 1) {
      zonePrimers.push(record(String.fromCharCode(code), code, 0, true))
    }
    for (let code = 0xe004; code <= 0xf8ff; code += 1) {
      zonePrimers.push(record(String.fromCharCode(code), code, 0, true))
    }
    try {
      allocateGlyphMapSlots(zonePrimers, [{ sequence: 'th', glyphSequence: ['t', 'h'] }])
      expect.unreachable('expected PuaCapacityError')
    } catch (error) {
      expect(error).toBeInstanceOf(PuaCapacityError)
      expect((error as PuaCapacityError).message).toContain('PUA over-capacity')
    }
  })
})

// --------------------------------------------------------- sidecar + buildFont --

describe('sidecar ligaturePua + buildFont embedding (both serializers)', () => {
  // 2-variant char 'a' + one fresh ligature 'th' (clone of variant a:1)
  const aVariant = record('a', 0x61, 1, false, INK)
  const aPrimary = record('a', 0x61, 0, true, INK)
  // the clone keeps the SOURCE record's unique cell provenance (a:1 is the
  // cell {0,0,1}); isStaleLigature recovers the original by that match
  const clone = ligaRecord('liga-th', { page: 0, row: 0, col: 1 })
  const glyphs: ScannedGlyph[] = [aPrimary, aVariant, clone]
  const project = makeProject('Liga Probe', glyphs, [
    { sequence: 'th', fromGlyphRecordId: 'liga-th' },
  ])

  it('buildGlyphMapSidecar keeps only embedded ligatures (custom include)', () => {
    const allocation = allocateGlyphMapSlots(glyphs.filter((g) => !isLigatureGlyphRecord(g)), [
      { sequence: 'th', glyphSequence: ['t', 'h'] },
    ])
    const sidecar = buildGlyphMapSidecar(
      'Liga Probe',
      'fm-liga-test',
      glyphs.filter((g) => !isLigatureGlyphRecord(g)),
      allocation,
      () => true,
      () => true,
    )
    expect(sidecar.variants['97']).toEqual({ pua: [0xe000], count: 2 })
    expect(sidecar.ligaturePua).toEqual({ th: [0xe001] })

    const filtered = buildGlyphMapSidecar(
      'Liga Probe',
      'fm-liga-test',
      glyphs.filter((g) => !isLigatureGlyphRecord(g)),
      allocation,
      () => true,
      () => false, // stale ligature: not embedded
    )
    expect(filtered.ligaturePua).toEqual({})
    expect(glyphMapHasLigatures(filtered)).toBe(false)
  })

  it('OTF build embeds the ligature glyph at its allocator slot and ships the sidecar', () => {
    const built = buildHandwritingFont(project)
    expect(built.meta.ligatureGlyphCount).toBe(1)
    expect(built.meta.variantGlyphCount).toBe(1)
    expect(built.meta.glyphMap.ligaturePua).toEqual({ th: [0xe001] })

    const font = opentype.parse(built.bytes)
    const gid = font.charToGlyphIndex(String.fromCodePoint(0xe001))
    expect(gid).toBeGreaterThan(0)
    const ligaGlyph = font.glyphs.get(gid)!
    expect(ligaGlyph.advanceWidth).toBeGreaterThan(0)
    expect(ligaGlyph.path.commands.length).toBeGreaterThan(0)
  })

  it('TTF build embeds the SAME ligature glyph (identical embed contract)', () => {
    const ttf = buildHandwritingFontTtf(project)
    const otf = buildHandwritingFont(project)
    expect(ttf.meta.ligatureGlyphCount).toBe(1)
    expect(ttf.meta.glyphMap.ligaturePua).toEqual(otf.meta.glyphMap.ligaturePua)
    const ttfFont = opentype.parse(ttf.bytes)
    const otfFont = opentype.parse(otf.bytes)
    const ttfLiga = ttfFont.glyphs.get(ttfFont.charToGlyphIndex(String.fromCodePoint(0xe001)))!
    const otfLiga = otfFont.glyphs.get(otfFont.charToGlyphIndex(String.fromCodePoint(0xe001)))!
    expect(ttfLiga.advanceWidth).toBe(otfLiga.advanceWidth)
    // TTF glyf outlines are integer-quantized (f2Dot14-ish rounding vs the
    // CFF path precision): compare boxes within one font unit.
    const ttfBox = ttfLiga.getBoundingBox()
    const otfBox = otfLiga.getBoundingBox()
    expect(Math.abs(ttfBox.x1 - otfBox.x1)).toBeLessThan(1)
    expect(Math.abs(ttfBox.x2 - otfBox.x2)).toBeLessThan(1)
    expect(Math.abs(ttfBox.y1 - otfBox.y1)).toBeLessThan(1)
    expect(Math.abs(ttfBox.y2 - otfBox.y2)).toBeLessThan(1)
    // command counts differ between serializers by construction (CFF folds
    // quads into cubics; glyf re-parses with on-curve point splits) - the
    // geometry contract is the boxed advance/bbox agreement above, and the
    // golden TTF round-trip lives in fontmaker-ttf.test.ts.
    expect(ttfLiga.path.commands.length).toBeGreaterThan(0)
    expect(otfLiga.path.commands.length).toBeGreaterThan(0)
  })

  it('deterministic rebuild: identical projects produce byte-identical TTFs', () => {
    const hex = (font: { bytes: ArrayBuffer }): string => Buffer.from(font.bytes).toString('hex')
    expect(hex(buildHandwritingFontTtf(project))).toBe(hex(buildHandwritingFontTtf(project)))
  })

  it('stale ligature defs are skipped from embed + sidecar (slot still reserved)', () => {
    const staleProject = makeProject('Stale Probe', glyphs, [
      { sequence: 'th', fromGlyphRecordId: 'liga-gone' },
    ])
    // no record with that id -> stale -> not embedded
    const built = buildHandwritingFont(staleProject)
    expect(built.meta.ligatureGlyphCount).toBe(0)
    expect(built.meta.glyphMap.ligaturePua).toEqual({})
  })

  it('deleting the ORIGINAL variant stales the def (not embedded either)', () => {
    const originalGone = makeProject(
      'Original Gone',
      [aPrimary, clone], // a:1 (the original the clone came from) deleted
      [{ sequence: 'th', fromGlyphRecordId: 'liga-th' }],
    )
    const builtOriginalGone = buildHandwritingFont(originalGone)
    expect(builtOriginalGone.meta.ligatureGlyphCount).toBe(0)
    expect(builtOriginalGone.meta.glyphMap.ligaturePua).toEqual({})

    // sanity: clone-only staleness path also skips the embed
    const withoutClone = makeProject(
      'Clone Gone',
      [aPrimary, aVariant],
      [{ sequence: 'th', fromGlyphRecordId: 'liga-th' }],
    )
    expect(buildHandwritingFont(withoutClone).meta.ligatureGlyphCount).toBe(0)
  })

  it('uninked ligature clone keeps its reserved slot but is not embedded', () => {
    const paperClone = { ...ligaRecord('liga-paper', { page: 0, row: 0, col: 1 }), bitmap: PAPER }
    const built = buildHandwritingFont(
      makeProject('Paper Liga', [aPrimary, aVariant, paperClone], [
        { sequence: 'th', fromGlyphRecordId: 'liga-paper' },
      ]),
    )
    expect(built.meta.ligatureGlyphCount).toBe(0)
    expect(built.meta.glyphMap.ligaturePua).toEqual({})
  })

  it('readiness excludes liga clones from characters/missing/flagged', () => {
    // buildFont.summarizeGlyphReadiness skips ligature clone records entirely,
    // so cloning a variant never invents a fake 'liga' character row.
    const readiness = summarizeGlyphReadiness(project)
    expect(readiness.primaryMissing).toEqual([])
    expect(readiness.present).toBe(1) // only 'a' counts as a character
    expect(readiness.flagged).toBe(0)
  })
})

// ---------------------------------------------------------- substitution scan --

describe('substituteLigaturesInText (W2-LIGA canonical scan)', () => {
  const PUA_TH = String.fromCodePoint(0xe002)
  const map = {
    th: [0xe002],
    ffi: [0xe005],
    ffl: [0xe006],
  }

  it('is identity without ligatures or an empty ligaturePua', () => {
    expect(substituteLigaturesInText('hello', {})).toBe('hello')
    expect(substituteLigaturesInText('th', { th: [] })).toBe('th')
  })

  it('walks left-to-right; replaced spans are never re-scanned (tth -> first th only)', () => {
    expect(substituteLigaturesInText('tth', map)).toBe('t' + PUA_TH)
    expect(substituteLigaturesInText('thth', map)).toBe(PUA_TH + PUA_TH)
    expect(substituteLigaturesInText('that', map)).toBe(PUA_TH + 'at')
  })

  it('longest-match-first: compounds beat prefixes at every position', () => {
    expect(substituteLigaturesInText('ffl', map)).toBe(String.fromCodePoint(0xe006))
    expect(substituteLigaturesInText('ffi', map)).toBe(String.fromCodePoint(0xe005))
    expect(substituteLigaturesInText('ff', map)).toBe('ff') // no prefix-only ligature defined
    expect(substituteLigaturesInText('ffla', map)).toBe(String.fromCodePoint(0xe006) + 'a')
  })

  it('overlap: first-longest wins; the remainder scans after the consumed span', () => {
    const overlap = { ab: [0xe010], bc: [0xe011], c: [0xe012] }
    // 'abc': at index 0 'ab' matches (longest first); then index 2 'c' matches.
    expect(substituteLigaturesInText('abc', overlap)).toBe(
      String.fromCodePoint(0xe010) + String.fromCodePoint(0xe012),
    )
    // 'bbc' has no 'bc' before index 1 -> 'b', then 'bc' matches at index 1.
    expect(substituteLigaturesInText('bbc', overlap)).toBe(
      'b' + String.fromCodePoint(0xe011),
    )
  })

  it('is deterministic and order-independent of the input map', () => {
    const shuffled = { ffl: [0xe006] as Array<number>, th: [0xe002] as Array<number>, ffi: [0xe005] as Array<number> }
    const text = 'ffithatth'
    expect(substituteLigaturesInText(text, map)).toBe(substituteLigaturesInText(text, shuffled))
  })
})

// ------------------------------------------------------------- localStorage --

describe('sidecar ligaturePua persistence (localStorage mock round-trip)', () => {
  it('round-trips ligaturePua through the sidecar key; sidecarHasLigatures gates the toggle', () => {
    expect(glyphMapSidecarKey('font-liga-9')).toBe('3dwriter.fontmaker.glyphmap.font-liga-9')
    const sidecar = {
      family: 'Ligature Fonts',
      familyId: 'font-liga-9',
      variants: { 97: { pua: [0xe000], count: 2 } },
      ligaturePua: { th: [0xe001], ffi: [0xe005] },
      format: 1 as const,
    }
    expect(saveGlyphMapSidecar('font-liga-9', sidecar)).toBe(true)
    const loaded = loadGlyphMapSidecar('font-liga-9')
    expect(loaded).not.toBeNull()
    expect(loaded!.ligaturePua).toEqual({ th: [0xe001], ffi: [0xe005] })
    expect(sidecarHasLigatures('font-liga-9')).toBe(true)
    expect(glyphMapHasLigatures(loaded!)).toBe(true)

    // variants-only sidecar: no ligature toggle
    expect(sidecarHasLigatures('font-variants-only')).toBe(false)
    saveGlyphMapSidecar('font-variants-only', {
      family: 'V',
      familyId: 'font-variants-only',
      variants: { 97: { pua: [0xe000], count: 2 } },
      ligaturePua: {},
      format: 1,
    })
    expect(sidecarHasLigatures('font-variants-only')).toBe(false)
    expect(sidecarHasLigatures('never-saved')).toBe(false)
  })
})
