// W2-RAND gate tests: deterministic BMP-PUA allocator, buildFont embedding
// of every scanned variant at its dangling-free PUA slot, the glyphMap
// sidecar contract, and the localStorage persistence helpers.
// All headless (no canvas): synthetic bitmaps only.
import { beforeEach, describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import {
  buildGlyphMapSidecar,
  collectPrimaryCodepoints,
  glyphMapSidecarKey,
  glyphMapHasMultiVariants,
  hashGlyphPosition,
  loadGlyphMapSidecar,
  mulberry32,
  pickVariantByPosition,
  PUA_ZONE_END,
  PUA_ZONE_SIZE,
  allocateGlyphMapSlots,
  PuaCapacityError,
  removeGlyphMapSidecar,
  saveGlyphMapSidecar,
  sidecarHasMultiVariants,
  variantPuaKey,
} from '../lib/fontmaker/pua'
import { buildHandwritingFont } from '../lib/fontmaker/buildFont'
import type { FontMakerProject, ScannedGlyph } from '../lib/fontmaker/types'

// ---------------------------------------------------------------- helpers --

function bitmap(width: number, height: number): ScannedGlyph['bitmap'] {
  return { width, height, data: new Uint8ClampedArray(width * height) }
}

function bitmapWith(width: number, height: number, fill: (x: number, y: number) => boolean): ScannedGlyph['bitmap'] {
  const data = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = fill(x, y) ? 255 : 0
    }
  }
  return { width, height, data }
}

function record(
  char: string,
  codepoint: number,
  variantIndex: number,
  primary: boolean,
  bitmapValue: ScannedGlyph['bitmap'] = bitmap(2, 2),
): ScannedGlyph {
  return {
    id: `glyph-${char}-${variantIndex}`,
    char,
    unicodePoint: codepoint,
    variantIndex,
    primary,
    bitmap: bitmapValue,
    cell: { page: 0, row: 0, col: 0 },
    baselineFrac: 0.67,
    xHeightFrac: 0.35,
    quality: { inkBytes: 4, flags: [] },
  }
}

function makeProject(name: string, glyphs: ScannedGlyph[]): FontMakerProject {
  return {
    id: 'fm-pua-test',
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
  }
}

const INK = bitmapWith(4, 4, (x, y) => x > 0 && y > 0)

type GlyphMapLike = import('../../types').GlyphMapInfo

// ---------------------------------------------------------------- allocator --

describe('allocateGlyphMapSlots (deterministic BMP-PUA allocator)', () => {
  it('walks 0xE000..0xF8FF (6400 slots) in queue order: chars ascending, variants ascending', () => {
    // records intentionally out of order (input order must not matter)
    const records = [
      record('b', 0x62, 2, false, INK),
      record('a', 0x61, 1, false, INK),
      record('a', 0x61, 0, true, INK),
      record('b', 0x62, 1, false, INK),
    ]

    const allocation = allocateGlyphMapSlots(records)

    expect(allocation.variantPua.get(variantPuaKey('a', 1))).toBe(0xe000)
    expect(allocation.variantPua.get(variantPuaKey('b', 1))).toBe(0xe001)
    expect(allocation.variantPua.get(variantPuaKey('b', 2))).toBe(0xe002)
    expect(allocation.ligaturePua.size).toBe(0)
  })

  it('primary variants never receive a PUA slot', () => {
    const records = [
      record('a', 0x61, 0, true, INK),
      record('a', 0x61, 1, false, INK),
    ]
    const allocation = allocateGlyphMapSlots(records)
    expect(allocation.variantPua.size).toBe(1)
    expect(allocation.variantPua.has(variantPuaKey('a', 0))).toBe(false)
  })

  it('ligatures are allocated after variants, sequences lexicographic', () => {
    const records = [
      record('a', 0x61, 0, true, INK),
      record('a', 0x61, 1, false, INK),
    ]
    const allocation = allocateGlyphMapSlots(records, [
      { sequence: 'fi', glyphSequence: ['f', 'i'] },
      { sequence: 'aa', glyphSequence: ['a', 'a'] },
    ])
    expect(allocation.variantPua.get(variantPuaKey('a', 1))).toBe(0xe000)
    expect(allocation.ligaturePua.get('aa')).toBe(0xe001)
    expect(allocation.ligaturePua.get('fi')).toBe(0xe002)
  })

  it('is deterministic across runs and independent of input order', () => {
    const records = [
      record('z', 0x7a, 1, false, INK),
      record('m', 0x6d, 0, true, INK),
      record('m', 0x6d, 2, false, INK),
      record('m', 0x6d, 1, false, INK),
    ]
    const first = allocateGlyphMapSlots(records)
    const second = allocateGlyphMapSlots([...records].reverse())
    expect([...first.variantPua.entries()]).toEqual([...second.variantPua.entries()])
    expect([...first.ligaturePua.entries()]).toEqual([...second.ligaturePua.entries()])
  })

  it('has zero collisions: every slot unique and inside the zone', () => {
    const records: ScannedGlyph[] = []
    for (const code of [0x41, 0x42, 0x43]) {
      records.push(record(String.fromCharCode(code), code, 0, true, INK))
      for (let v = 1; v <= 5; v += 1) {
        records.push(record(String.fromCharCode(code), code, v, false, INK))
      }
    }
    const allocation = allocateGlyphMapSlots(records)
    const slots = [...allocation.variantPua.values()]
    expect(new Set(slots).size).toBe(slots.length)
    for (const slot of slots) {
      expect(slot).toBeGreaterThanOrEqual(0xe000)
      expect(slot).toBeLessThanOrEqual(0xf8ff)
    }
  })

  it('never reuses a primary codepoint, including scanned PUA primaries', () => {
    // a 'primary' scanned char at 0xE000 eats the first zone slot; the
    // allocator must skip it and continue from 0xE001.
    const records = [
      record('\uE000', 0xe000, 0, true, INK),
      record('a', 0x61, 1, false, INK),
    ]
    expect(collectPrimaryCodepoints(records).has(0xe000)).toBe(true)
    const allocation = allocateGlyphMapSlots(records)
    expect(allocation.variantPua.get(variantPuaKey('a', 1))).toBe(0xe001)
  })

  it('capacity check leaves exactly 0 free slots usable at the boundary', () => {
    // fill the entire zone with primaries, then demand one variant slot
    const records: ScannedGlyph[] = []
    for (let code = 0xe000; code <= PUA_ZONE_END; code += 1) {
      records.push(record(`u${code}`, code, 0, true, INK))
    }
    expect(PUA_ZONE_SIZE).toBe(6400)
    expect(() => allocateGlyphMapSlots(records, [{ sequence: 'ff', glyphSequence: ['f', 'f'] }]))
      .toThrow(PuaCapacityError)
    expect(() => allocateGlyphMapSlots(records)).not.toThrow()
  })

  it('over-capacity raises the typed error with counts', () => {
    const records: ScannedGlyph[] = []
    // one slot MORE than the whole zone can give
    for (let i = 0; i <= PUA_ZONE_SIZE; i += 1) {
      records.push(record('a', 0x61, i + 1, false, INK))
    }
    try {
      allocateGlyphMapSlots(records)
      expect.unreachable('expected PuaCapacityError')
    } catch (error) {
      expect(error).toBeInstanceOf(PuaCapacityError)
      expect((error as PuaCapacityError).name).toBe('PuaCapacityError')
      expect((error as PuaCapacityError).neededSlots).toBe(PUA_ZONE_SIZE + 1)
      expect((error as PuaCapacityError).message).toContain('PUA over-capacity')
    }
    // exactly filling the zone must still succeed
    expect(() => allocateGlyphMapSlots(records.slice(1))).not.toThrow()
  })
})

// ---------------------------------------------------------------- sidecar --

describe('buildGlyphMapSidecar (glyphMap format 1 contract)', () => {
  it('groups inked embedded variants under the primary codepoint with count = variants + 1', () => {
    const records = [
      record('a', 0x61, 0, true, INK),
      record('a', 0x61, 1, false, INK),
      record('a', 0x61, 2, false, INK),
      // uninked variant still allocates a slot but is excluded via `include`
      record('a', 0x61, 3, false, bitmap(4, 4)),
      record('b', 0x62, 0, true, INK), // single-variant char: no entry
    ]
    const allocation = allocateGlyphMapSlots(records)
    const sidecar = buildGlyphMapSidecar('My Font', 'fm-project-1', records, allocation, (r) => r.bitmap.data.some((v) => v >= 128))

    expect(sidecar.format).toBe(1)
    expect(sidecar.family).toBe('My Font')
    expect(sidecar.familyId).toBe('fm-project-1')
    expect(Object.keys(sidecar.variants)).toEqual(['97'])
    expect(sidecar.variants['97']).toEqual({
      pua: [allocation.variantPua.get(variantPuaKey('a', 1))!, allocation.variantPua.get(variantPuaKey('a', 2))!],
      count: 3,
    })
    expect(sidecar.variants['98']).toBeUndefined()
    expect(sidecar.ligaturePua).toEqual({})
    expect(glyphMapHasMultiVariants(sidecar)).toBe(true)
    expect(glyphMapHasMultiVariants({ ...sidecar, variants: {} })).toBe(false)
  })

  it('determinism: hash + generator are stable per position', () => {
    for (const [seed, line, glyph] of [[0, 0, 0], [7, 3, 12], [12345, 9, 2]]) {
      const h1 = hashGlyphPosition(seed!, line!, glyph!)
      const h2 = hashGlyphPosition(seed!, line!, glyph!)
      expect(h1).toBe(h2)
      // the pick must be a regeneration from the SAME hash, and follow the contract
      const roll = mulberry32(h1)()
      expect(pickVariantByPosition(3, seed!, line!, glyph!)).toBe(Math.min(2, Math.floor(roll * 3)))
    }
    expect(pickVariantByPosition(1, 7, 0, 0)).toBe(0) // single variant can never leave the primary
  })
})

// ---------------------------------------------------------------- buildFont --

describe('buildFont PUA embedding (all variants, primary untouched)', () => {
  it('embeds inked variants at their PUA slots and keeps the primary at its codepoint', () => {
    const glyphs: ScannedGlyph[] = [
      record('a', 0x61, 0, true, INK),
      record('a', 0x61, 1, false, bitmapWith(4, 4, (x, y) => x > 1 && y > 1)),
      record('b', 0x62, 0, true, INK),
      record('b', 0x62, 1, false, INK),
      record('b', 0x62, 2, false, bitmap(4, 4)), // uninked: reserved slot, not embedded
    ]
    const built = buildHandwritingFont(makeProject('PUA Probe', glyphs))
    const sidecar = built.meta.glyphMap

    expect(built.meta.variantGlyphCount).toBe(2) // a:1 + b:1 embedded; b:2 uninked slot reserved but empty
    expect(Object.keys(sidecar.variants)).toEqual(['97', '98'])
    expect(sidecar.variants['97']!.count).toBe(2)
    expect(sidecar.variants['98']!.count).toBe(2)

    const font = opentype.parse(built.bytes)
    expect(font.charToGlyphIndex('a')).toBeGreaterThan(0)
    for (const pua of sidecar.variants['97']!.pua.concat(sidecar.variants['98']!.pua)) {
      expect(pua).toBeGreaterThanOrEqual(0xe000)
      const gid = font.charToGlyphIndex(String.fromCodePoint(pua))
      expect(gid).toBeGreaterThan(0)
      const variantGlyph = font.glyphs.get(gid)!
      expect(variantGlyph.advanceWidth).toBeGreaterThan(0)
      expect(variantGlyph.path.commands.length).toBeGreaterThan(0)
    }
    // the primary clone check: 'a' bbox is NOT the bbox of its PUA variant
    const primary = font.glyphs.get(font.charToGlyphIndex('a'))!
    const a01 = font.glyphs.get(font.charToGlyphIndex(String.fromCodePoint(sidecar.variants['97']!.pua[0]!)))!
    expect(primary.getBoundingBox()).not.toEqual(a01.getBoundingBox())
  })

  it('identical projects rebuild into identical bytes (sidecar fixture too)', () => {
    const glyphs: ScannedGlyph[] = [
      record('a', 0x61, 0, true, INK),
      record('a', 0x61, 1, false, INK),
      record('a', 0x61, 2, false, INK),
    ]
    const hex = (font: { bytes: ArrayBuffer }): string => Buffer.from(font.bytes).toString('hex')
    expect(hex(buildHandwritingFont(makeProject('Fixture', glyphs)))).toBe(
      hex(buildHandwritingFont(makeProject('Fixture', glyphs))),
    )
  })

  it('propagates the PuaCapacityError out of buildHandwritingFont', () => {
    const glyphs: ScannedGlyph[] = [record('a', 0x61, 0, true, INK)]
    for (let i = 0; i <= PUA_ZONE_SIZE; i += 1) {
      glyphs.push(record('a', 0x61, i + 1, false, INK))
    }
    expect(() => buildHandwritingFont(makeProject('Overflow', glyphs))).toThrow(PuaCapacityError)
  })
})

// ------------------------------------------------------------ persistence --

describe('glyphMap sidecar localStorage persistence', () => {
  const fixture: GlyphMapLike = {
    family: 'Fixture',
    familyId: 'will-be-replaced',
    variants: {
      '97': { pua: [0xe000, 0xe001], count: 3 },
    },
    ligaturePua: {},
    format: 1,
  }

  it('round-trips through the key 3dwriter.fontmaker.glyphmap.<familyId>', () => {
    const key = glyphMapSidecarKey('font-abc')
    expect(key).toBe('3dwriter.fontmaker.glyphmap.font-abc')
    expect(sidecarHasMultiVariants('font-abc')).toBe(false)

    expect(saveGlyphMapSidecar('font-abc', { ...fixture, familyId: 'font-abc' })).toBe(true)

    const loaded = loadGlyphMapSidecar('font-abc')
    expect(loaded).not.toBeNull()
    expect(loaded!.variants['97']).toEqual({ pua: [0xe000, 0xe001], count: 3 })
    expect(loaded!.familyId).toBe('font-abc')
    expect(sidecarHasMultiVariants('font-abc')).toBe(true)
    expect(sidecarHasMultiVariants('font-other')).toBe(false)
  })

  it('rejects malformed sidecars silently (returns null)', () => {
    window.localStorage.setItem(glyphMapSidecarKey('font-bad'), 'not-json{')
    expect(loadGlyphMapSidecar('font-bad')).toBeNull()
    window.localStorage.setItem(glyphMapSidecarKey('font-bad2'), JSON.stringify({ format: 2 }))
    expect(loadGlyphMapSidecar('font-bad2')).toBeNull()
    expect(loadGlyphMapSidecar(null)).toBeNull()
    expect(loadGlyphMapSidecar('')).toBeNull()
  })

  it('removeGlyphMapSidecar sweeps the deleted font id; sidecar-less removal is a false no-op (W3-HARD)', () => {
    const key = glyphMapSidecarKey('font-farewell')
    window.localStorage.setItem(key, JSON.stringify({ ...fixture, familyId: 'font-farewell' }))
    expect(loadGlyphMapSidecar('font-farewell')).not.toBeNull()

    expect(removeGlyphMapSidecar('font-farewell')).toBe(true)
    expect(window.localStorage.getItem(key)).toBeNull()
    expect(loadGlyphMapSidecar('font-farewell')).toBeNull()

    // A font without a sidecar: no-op returning false, no key is created.
    expect(removeGlyphMapSidecar('font-never-had-one')).toBe(false)
    expect(window.localStorage.getItem(glyphMapSidecarKey('font-never-had-one'))).toBeNull()
  })
})

// --------------------------------------- W3-HARD deep validation + sanitize --

describe('loadGlyphMapSidecar deep validation + sanitize (W3-HARD)', () => {
  const VALID_VARIANT = { pua: [0xe000], count: 2 }
  const VALID_ENTRY_KEY = '97'

  function seedRaw(raw: unknown): GlyphMapLike | null {
    window.localStorage.setItem(glyphMapSidecarKey('font-w3hard'), JSON.stringify(raw))
    return loadGlyphMapSidecar('font-w3hard')
  }

  beforeEach(() => {
    window.localStorage.clear()
  })

  it('drops a scalar variants value (entry, not sidecar): valid keys kept beside it', () => {
    // W2 crash evidence: `{"a": 7}` made the plotter mirror do `entry.pua.length`
    // on the number 7 -> TypeError. The loader now drops only the bad entry.
    const loaded = seedRaw({
      format: 1,
      family: 'F',
      familyId: 'font-w3hard',
      variants: {
        [VALID_ENTRY_KEY]: 7,
        '98': { pua: [0xe001], count: 2 },
      },
      ligaturePua: {},
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.variants).toEqual({ '98': { pua: [0xe001], count: 2 } })
    expect(loaded!.variants[VALID_ENTRY_KEY]).toBeUndefined()
  })

  it('drops scalar variants ONLY ENTRYs: the sidecar survives with an empty map', () => {
    const loaded = seedRaw({ format: 1, variants: { '97': 7 }, ligaturePua: {} })
    expect(loaded).not.toBeNull()
    expect(loaded!.variants).toEqual({})
    expect(loaded!.family).toBe('')
    expect(loaded!.familyId).toBe('')
  })

  it('drops string ligaturePua values (sequence keys, not sidecar: the crash used on strings)', () => {
    const loaded = seedRaw({
      format: 1,
      variants: { [VALID_ENTRY_KEY]: VALID_VARIANT },
      ligaturePua: { th: '123', xs: [0xe002] },
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.ligaturePua).toEqual({ xs: [0xe002] })
  })

  it('drops null values and nested no-pua objects', () => {
    const loaded = seedRaw({
      format: 1,
      variants: {
        '97': null,
        '98': { nested: [] },
        '99': { pua: [0xe001], count: 2 },
      },
      ligaturePua: { th: null, ffi: { pua: [0xe003], count: 2 } },
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.variants).toEqual({ '99': { pua: [0xe001], count: 2 } })
    expect(loaded!.ligaturePua).toEqual({})
  })

  it('drops pua arrays with NaN, negative, float and > 0x10FFFF codepoints', () => {
    // NOTE: JSON.stringify serializes NaN/Infinity and non-numeric values
    // into null, so the localStorage path exercises every non-number entry
    // shape too (all dropped). Raw NaN/Infinity JSON tokens are tested below.
    const loaded = seedRaw({
      format: 1,
      variants: {
        n1: { pua: [Number.NaN], count: 2 },
        n2: { pua: [-1], count: 2 },
        n3: { pua: [1.5], count: 2 },
        n4: { pua: [0x110000], count: 2 },
        n5: { pua: [0xe000], count: 2 },
      },
      ligaturePua: {
        badNan: [Number.NaN],
        badNeg: [-3],
        badFloat: [0.5],
        badBig: [0x110000],
        badInfinity: [1e999], // JSON.parse("1e999") is Infinity
        good: [0xe001],
      },
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.variants).toEqual({ n5: { pua: [0xe000], count: 2 } })
    expect(loaded!.ligaturePua).toEqual({ good: [0xe001] })
  })

  it('raw hand-edits: NaN token is invalid JSON -> null; 1e999 parses to Infinity -> entry dropped', () => {
    const key = glyphMapSidecarKey('font-w3hard')
    window.localStorage.setItem(key, '{"format":1,"variants":{"97":{"pua":[1e999],"count":2}}}')
    const loaded = loadGlyphMapSidecar('font-w3hard')
    expect(loaded).not.toBeNull()
    expect(loaded!.variants).toEqual({})

    window.localStorage.setItem(key, '{"format":1,"variants":{"97":{"pua":[NaN],"count":2}}}')
    expect(loadGlyphMapSidecar('font-w3hard')).toBeNull()
  })

  it('sanitizes a wrong-typed count from the invariant (count = pua.length + 1)', () => {
    const loaded = seedRaw({
      format: 1,
      variants: { '97': { pua: [0xe000, 0xe001], count: 'x' } },
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.variants['97']).toEqual({ pua: [0xe000, 0xe001], count: 3 })
  })

  it('missing ligaturePua normalizes to {}; non-object ligaturePua too', () => {
    for (const ligaturePua of [undefined, 'nonsense', [1, 2]]) {
      const loaded = seedRaw({
        format: 1,
        variants: { '97': VALID_VARIANT },
        ...(ligaturePua === undefined ? {} : { ligaturePua }),
      })
      expect(loaded).not.toBeNull()
      expect(loaded!.ligaturePua).toEqual({})
    }
  })

  it('drops empty-string ligature keys; keeps non-empty strings', () => {
    const loaded = seedRaw({
      format: 1,
      variants: { [VALID_ENTRY_KEY]: VALID_VARIANT },
      ligaturePua: { '': [0xe000], th: [0xe001] },
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.ligaturePua).toEqual({ th: [0xe001] })
  })

  it('non-string family/familyId sanitize to empty strings', () => {
    const loaded = seedRaw({
      format: 1,
      family: 42,
      familyId: { x: 1 },
      variants: { '97': VALID_VARIANT },
    })
    expect(loaded).not.toBeNull()
    expect(loaded!.family).toBe('')
    expect(loaded!.familyId).toBe('')
  })

  it('a well-formed sidecar passes through UNCHANGED (deep-equal)', () => {
    const valid: GlyphMapLike = {
      family: 'Sans',
      familyId: 'font-w3hard',
      variants: {
        '97': { pua: [0xe000, 0xe001], count: 3 },
        '55296': { pua: [0xf8ff], count: 2 },
      },
      ligaturePua: { th: [0xe002], tth: [0xe003] },
      format: 1,
    }
    const loaded = seedRaw(valid)
    expect(loaded).not.toBeNull()
    expect(JSON.parse(JSON.stringify(loaded))).toEqual(valid)
    expect(loaded!.format).toBe(1)
  })

  it('still kills the whole sidecar on format !== 1 or non-object variants', () => {
    expect(seedRaw({ format: 2, variants: {}, ligaturePua: {} })).toBeNull()
    expect(seedRaw({ format: 1, variants: null, ligaturePua: {} })).toBeNull()
    expect(seedRaw({ format: 1, variants: [], ligaturePua: {} })).toBeNull()
    expect(seedRaw({ format: 1, variants: 'nonsense', ligaturePua: {} })).toBeNull()
    expect(seedRaw(null)).toBeNull()
    expect(seedRaw([1, 2, 3])).toBeNull()
  })
})
