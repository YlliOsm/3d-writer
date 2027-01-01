// W2-RAND engine gate tests: seeded variant shuffling inside the plot engine
// mirrors. Uses a synthetic opentype.js font whose 't' primary lives at the
// real codepoint while two obviously-different variants sit at PUA slots, so
// gcode equality/difference settles the pick behaviour.
//
// Position-hash contract: mulberry32(hash(seed, lineIndex, glyphIndex)) -
// NO global sequence counter, so identical blocks get identical picks
// regardless of how many glyphs were drawn before them.
import { beforeEach, describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import { createStarterProject } from '../defaults'
import { createPlotterEngine } from '../core/plotter'
import type { GlyphMapInfo, TextBlock, WorkerSyncFontPayload } from '../types'
import { normalizeProject } from '../lib/project'
import type { MachineProfile } from '../types'

const FONT_ID = 'font-variant-probe'
const PUA_SLOT_A = 0xe000
const PUA_SLOT_B = 0xe001

function square(cx: number, cy: number, half: number): opentype.PathCommand[] {
  return [
    { type: 'M', x: cx - half, y: cy - half },
    { type: 'L', x: cx + half, y: cy - half },
    { type: 'L', x: cx + half, y: cy + half },
    { type: 'L', x: cx - half, y: cy + half },
    { type: 'Z' },
  ]
}

function triangle(): opentype.PathCommand[] {
  return [
    { type: 'M', x: 50, y: 0 },
    { type: 'L', x: 250, y: 0 },
    { type: 'L', x: 150, y: 200 },
    { type: 'Z' },
  ]
}

function buildProbeFontBytes(): ArrayBuffer {
  const glyph = (name: string, unicode: number, commands: opentype.PathCommand[]): opentype.Glyph => {
    const path = new opentype.Path()
    path.commands = commands
    return new opentype.Glyph({ name, unicode, unicodes: [unicode], path, advanceWidth: 300 })
  }

  const font = new opentype.Font({
    familyName: 'Variant Probe',
    styleName: 'Regular',
    unitsPerEm: 1000,
    ascender: 700,
    descender: -300,
    glyphs: [
      new opentype.Glyph({ name: '.notdef', path: new opentype.Path(), advanceWidth: 0 }),
      glyph('t', 0x74, square(150, 100, 100)), // primary: big square
      glyph(`uni${PUA_SLOT_A.toString(16)}`, PUA_SLOT_A, triangle()), // variant: triangle
      glyph(`uni${PUA_SLOT_B.toString(16)}`, PUA_SLOT_B, square(150, 100, 50)), // variant: small square
    ],
  })
  return font.toArrayBuffer()
}

function twoVariantGlyphMap(): GlyphMapInfo {
  return {
    family: 'Variant Probe',
    familyId: FONT_ID,
    variants: {
      // decimal primary codepoint 0x74 == 116; three selectable shapes
      '116': { pua: [PUA_SLOT_A, PUA_SLOT_B], count: 3 },
    },
    ligaturePua: {},
    format: 1,
  }
}

function singleVariantGlyphMap(): GlyphMapInfo {
  return {
    family: 'Variant Probe',
    familyId: FONT_ID,
    variants: {
      '116': { pua: [], count: 1 },
    },
    ligaturePua: {},
    format: 1,
  }
}

function projectWithBlock(
  variantRnd: TextBlock['variantRnd'],
  { text = 'tttt', optimizeTravel = false }: { text?: string; optimizeTravel?: boolean } = {},
): ReturnType<typeof createStarterProject> {
  const project = createStarterProject()
  project.optimizeTravel = optimizeTravel
  const base = project.blocks[0]!
  project.blocks = [
    {
      ...base,
      fontId: FONT_ID,
      text,
      variantRnd,
    },
  ]
  return project
}

function engineWithGlyphMap(glyphMap: GlyphMapInfo | undefined) {
  const payload: WorkerSyncFontPayload = { id: FONT_ID, bytes: buildProbeFontBytes() }
  if (glyphMap) {
    payload.glyphMap = glyphMap
  }
  return createPlotterEngine([payload])
}

function projectWithNBlocks(
  variantRnd: TextBlock['variantRnd'],
  blocks: number,
  { optimizeTravel = false, text = 'tttt' }: { optimizeTravel?: boolean; text?: string } = {},
): ReturnType<typeof createStarterProject> {
  const project = createStarterProject()
  project.optimizeTravel = optimizeTravel
  const base = project.blocks[0]!
  project.blocks = Array.from({ length: blocks }, (_, index) => ({
    ...base,
    id: `block-${index}`,
    fontId: FONT_ID,
    text,
    variantRnd,
  }))
  return project
}

beforeEach(() => {
  // keep the localStorage sidecar empty: these tests inject glyphMaps via
  // the sync-fonts payload only
  window.localStorage.clear()
})

describe('plot engine seeded variant shuffling (W2-RAND)', () => {
  it('same seed reproduces byte-identical gcode across engine instances and rebuilds', () => {
    const project = projectWithBlock({ enabled: true, seed: 7 })

    const first = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(project)
    const second = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(project)
    const sameEngineAgain = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(project)

    expect(first.gcode.length).toBeGreaterThan(0)
    expect(first.gcode).toBe(second.gcode)
    expect(first.gcode).toBe(sameEngineAgain.gcode)
    expect(first.drawPaths.length).toBeGreaterThan(0)
  })

  it('different seeds reshape the output when variants > 1', () => {
    const seedSeven = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(projectWithBlock({ enabled: true, seed: 7 }))
    const seedFive = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(projectWithBlock({ enabled: true, seed: 5 }))
    const seedEleven = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(projectWithBlock({ enabled: true, seed: 11 }))

    expect(seedFive.gcode).not.toBe(seedSeven.gcode)
    expect(seedEleven.gcode).not.toBe(seedSeven.gcode)
  })

  it('count = 1 entries are a no-op (primary stays at its codepoint)', () => {
    const project = projectWithBlock({ enabled: true, seed: 42 })
    const baseline = engineWithGlyphMap(undefined).buildPlot(project)
    const shuffled = engineWithGlyphMap(singleVariantGlyphMap()).buildPlot(project)

    expect(shuffled.gcode).toBe(baseline.gcode)
    expect(shuffled.drawPaths).toEqual(baseline.drawPaths)
  })

  it('variantRnd disabled (or absent) is prefix-identical to today: byte-equal gcode without glyphMap', () => {
    const noToggleProject = projectWithBlock(undefined)
    const offProject = projectWithBlock({ enabled: false, seed: 9 })

    const baseline = engineWithGlyphMap(undefined).buildPlot(noToggleProject)
    const withMapDisabled = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(noToggleProject)
    const withMapOff = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(offProject)

    expect(withMapDisabled.gcode).toBe(baseline.gcode)
    expect(withMapOff.gcode).toBe(baseline.gcode)
    expect(withMapDisabled.drawPaths).toEqual(baseline.drawPaths)
    expect(withMapOff.drawPaths).toEqual(baseline.drawPaths)
  })

  it('picks come from the position hash, not a global sequence counter (identical blocks reshuffle identically)', () => {
    const project = projectWithNBlocks({ enabled: true, seed: 3 }, 3)
    const result = engineWithGlyphMap(twoVariantGlyphMap()).buildPlot(project)

    // each identical block appends the same number of polylines; with a
    // position hash the three groups must be identical, while a global
    // sequence counter would give each block different shape picks.
    expect(result.drawPaths.length % 3).toBe(0)
    const thirds = result.drawPaths.length / 3
    expect(thirds).toBeGreaterThan(0)
    const group = (offset: number) => result.drawPaths.slice(offset, offset + thirds)

    expect(group(0)).toEqual(group(thirds))
    expect(group(0)).toEqual(group(2 * thirds))
    // and the picks are NOT all the primary: with 3 selectable shapes some
    // glyph position must deviate from the baseline drawing
    const noShuffle = engineWithGlyphMap(undefined).buildPlot(project)
    expect(result.drawPaths).not.toEqual(noShuffle.drawPaths)
  })

  it('variantRnd survives serialize/normalize round-trips (reload keeps the toggle)', () => {
    const enabled = projectWithBlock({ enabled: true, seed: 42 }).blocks[0]!
    const disabled = projectWithBlock({ enabled: false, seed: 42 }).blocks[0]!

    const profiles: MachineProfile[] = [
      {
        id: 'probe',
        name: 'Probe',
        description: '',
        source: 'bundled',
        trusted: true,
        machine: createStarterProject().machine,
      },
    ]

    const enabledResult = normalizeProject(
      { title: 'T', optimizeTravel: false, showTravelPreview: false, machineProfileId: 'probe', materialPresetId: null, machine: createStarterProject().machine, batchFill: { token: '@', valuesText: '', spacingY: 10 }, blocks: [JSON.parse(JSON.stringify(enabled))] },
      [],
      profiles,
    )
    expect(enabledResult.project.blocks[0]!.variantRnd).toEqual({ enabled: true, seed: 42 })

    const disabledResult = normalizeProject(
      { title: 'T', optimizeTravel: false, showTravelPreview: false, machineProfileId: 'probe', materialPresetId: null, machine: createStarterProject().machine, batchFill: { token: '@', valuesText: '', spacingY: 10 }, blocks: [JSON.parse(JSON.stringify(disabled))] },
      [],
      profiles,
    )
    expect(disabledResult.project.blocks[0]!.variantRnd).toBeUndefined()

    // broken payloads fall back to no shuffle instead of crashing
    const garbage = normalizeProject(
      { title: 'T', optimizeTravel: false, showTravelPreview: false, machineProfileId: 'probe', materialPresetId: null, machine: createStarterProject().machine, batchFill: { token: '@', valuesText: '', spacingY: 10 }, blocks: [{ ...enabled, variantRnd: 'nonsense' }] },
      [],
      profiles,
    )
    expect(garbage.project.blocks[0]!.variantRnd).toBeUndefined()
  })
})

// W3-HARD: a hand-corrupted sidecar riding WorkerSyncFontPayload.glyphMap must
// produce fallback plots (variant optimum = PRIMARY) instead of throwing at
// plot time. Byte-compared against the same payload with the malformed PUA
// keys stripped (and, where the stripped map is empty, the no-glyphMap
// baseline): every malformed entry is a no-op, never a crash.
describe('W3-HARD malformed glyphMap payloads plot with primary fallback', () => {
  it('scalar variants entry -> primary fallback, byte-equal to the PUA-stripped payload', () => {
    const project = projectWithBlock({ enabled: true, seed: 7 })
    const malformed = engineWithGlyphMap({
      ...twoVariantGlyphMap(),
      variants: { '116': 7 } as unknown as GlyphMapInfo['variants'],
    })
    const stripped = engineWithGlyphMap({ ...twoVariantGlyphMap(), variants: {} })
    const baseline = engineWithGlyphMap(undefined)

    const malformedPlot = malformed.buildPlot(project)
    expect(malformedPlot.gcode.length).toBeGreaterThan(0)
    expect(malformedPlot.gcode).toBe(stripped.buildPlot(project).gcode)
    expect(malformedPlot.gcode).toBe(baseline.buildPlot(project).gcode)
    expect(malformedPlot.drawPaths).toEqual(
      baseline.buildPlot(projectWithBlock({ enabled: true, seed: 7 })).drawPaths,
    )
  })

  it('non-array pua and out-of-range/non-integer PUA codepoints -> primary fallback, byte-equal stripped', () => {
    const project = projectWithBlock({ enabled: true, seed: 5 })
    const malformedShapes = [
      { '116': { pua: 'nonsense', count: 3 } },
      { '116': { pua: [0x110000], count: 2 } },
      { '116': { pua: [-1], count: 2 } },
      { '116': { pua: [1.5], count: 2 } },
      { '116': { pua: [Number.NaN], count: 2 } },
    ]
    const strippedPlot = engineWithGlyphMap({ ...twoVariantGlyphMap(), variants: {} }).buildPlot(project)
    const baselinePlot = engineWithGlyphMap(undefined).buildPlot(project)
    expect(strippedPlot.gcode).toBe(baselinePlot.gcode)

    for (const variants of malformedShapes) {
      const malformedPlot = engineWithGlyphMap({
        ...twoVariantGlyphMap(),
        variants: variants as unknown as GlyphMapInfo['variants'],
      }).buildPlot(project)
      expect(malformedPlot.gcode).toBe(strippedPlot.gcode)
      expect(malformedPlot.drawPaths).toEqual(strippedPlot.drawPaths)
    }
  })

  it('wrong-typed count entries still fall back cleanly (no throw, primary-safe)', () => {
    const project = projectWithBlock({ enabled: true, seed: 11 })
    const malformedPlot = engineWithGlyphMap({
      ...twoVariantGlyphMap(),
      variants: { '116': { pua: [PUA_SLOT_A], count: 'nonsense' } } as unknown as GlyphMapInfo['variants'],
    }).buildPlot(project)
    const strippedPlot = engineWithGlyphMap({ ...twoVariantGlyphMap(), variants: {} }).buildPlot(project)
    // count is unusable for the pick: every position falls back to the primary
    expect(malformedPlot.gcode).toBe(strippedPlot.gcode)
  })
})
