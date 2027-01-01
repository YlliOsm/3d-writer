// W2-LIGA engine gate tests: plot-time ligature substitution inside the
// plotter engine mirrors. Uses a synthetic opentype.js font whose ligature
// glyphs sit at PUA slots (0xE002 th / 0xE003 tth / 0xE004 ffi), so gcode
// equality against a project PLOTTING THE SUBSTITUTED TEXT DIRECTLY settles
// exactly which codepoints were shaped.
//
// Gate contract:
// - substitution runs on shapeLine's INPUT text, BEFORE normal shaping
// - sidecar absent or ligaturePua empty => no substitution, byte-equal
//   to the pre-liga engine (no behavior drift)
// - TextBlock.liga === false (the OFF toggle) => byte-equal to pre-liga
// - sidecar key order never matters; rebuilds are byte-identical
import { beforeEach, describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import { createStarterProject } from '../defaults'
import { createPlotterEngine } from '../core/plotter'
import { normalizeProject } from '../lib/project'
import type { GlyphMapInfo, MachineProfile, TextBlock, WorkerSyncFontPayload } from '../types'

const FONT_ID = 'font-liga-probe'
const PUA_TH = 0xe002
const PUA_TTH = 0xe003
const PUA_FFI = 0xe004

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

function buildLigaFontBytes(): ArrayBuffer {
  const glyph = (name: string, unicode: number, commands: opentype.PathCommand[]): opentype.Glyph => {
    const path = new opentype.Path()
    path.commands = commands
    return new opentype.Glyph({ name, unicode, unicodes: [unicode], path, advanceWidth: 300 })
  }

  const font = new opentype.Font({
    familyName: 'Liga Probe',
    styleName: 'Regular',
    unitsPerEm: 1000,
    ascender: 700,
    descender: -300,
    glyphs: [
      new opentype.Glyph({ name: '.notdef', path: new opentype.Path(), advanceWidth: 0 }),
      glyph('t', 0x74, square(150, 100, 100)),
      glyph('h', 0x68, square(150, 100, 80)),
      glyph('f', 0x66, square(150, 100, 60)),
      glyph(`uni${PUA_TH.toString(16)}`, PUA_TH, triangle()), // ligature 'th'
      glyph(`uni${PUA_TTH.toString(16)}`, PUA_TTH, square(150, 100, 50)), // ligature 'tth'
      glyph(`uni${PUA_FFI.toString(16)}`, PUA_FFI, square(150, 100, 30)), // ligature 'ffi'
    ],
  })
  return font.toArrayBuffer()
}

function ligatureGlyphMap(ligaturePua: GlyphMapInfo['ligaturePua'], reverseKeys = false): GlyphMapInfo {
  const ordered = Object.keys(ligaturePua).sort()
  const keys = reverseKeys ? ordered.reverse() : ordered
  const ligatures: GlyphMapInfo['ligaturePua'] = {}
  for (const key of keys) {
    ligatures[key] = ligaturePua[key]!
  }
  return {
    family: 'Liga Probe',
    familyId: FONT_ID,
    variants: {},
    ligaturePua: ligatures,
    format: 1,
  }
}

function projectWithBlock(
  blockOverrides: Partial<TextBlock>,
  { text }: { text?: string } = {},
): ReturnType<typeof createStarterProject> {
  const project = createStarterProject()
  project.optimizeTravel = false
  const base = project.blocks[0]!
  project.blocks = [
    {
      ...base,
      fontId: FONT_ID,
      text: text ?? 'th',
      ...blockOverrides,
    },
  ]
  return project
}

const FULL_LIGA_MAP = { th: [PUA_TH], tth: [PUA_TTH], ffi: [PUA_FFI] }

function engineWithLigaMap(ligaturePua?: GlyphMapInfo['ligaturePua'], reverseKeys = false) {
  const payload: WorkerSyncFontPayload = { id: FONT_ID, bytes: buildLigaFontBytes() }
  if (ligaturePua) {
    payload.glyphMap = ligatureGlyphMap(ligaturePua, reverseKeys)
  }
  return createPlotterEngine([payload])
}

beforeEach(() => {
  // keep the localStorage sidecar empty: these tests inject glyphMaps via
  // the sync-fonts payload only
  window.localStorage.clear()
})

describe('plot engine ligature substitution gate (W2-LIGA)', () => {
  it('sidecar absent => substitution skipped entirely: byte-equal pre-liga output', () => {
    const project = projectWithBlock({}, { text: 'that' })
    const plain = engineWithLigaMap().buildPlot(project)
    // same glyphs, no sidecar: deterministic reference
    expect(plain.gcode.length).toBeGreaterThan(0)
    const again = engineWithLigaMap().buildPlot(project)
    expect(plain.gcode).toBe(again.gcode)
  })

  it('ligaturePua empty in the sidecar => zero behavior drift vs no sidecar', () => {
    const project = projectWithBlock({}, { text: 'that' })
    const baseline = engineWithLigaMap(undefined).buildPlot(project)
    const emptyLigatures = engineWithLigaMap({}).buildPlot(project)
    expect(emptyLigatures.gcode).toBe(baseline.gcode)
    expect(emptyLigatures.drawPaths).toEqual(baseline.drawPaths)
  })

  it('substitutes ON by default: text sidecar-wrapped ligature shapes replace the sequences', () => {
    // 'that' becomes <PUA-th> + 'at': the exact same output a block WITHOUT a
    // sidecar produces when its text is already the substituted string.
    const project = projectWithBlock({}, { text: 'that' })
    const substituted = engineWithLigaMap(FULL_LIGA_MAP).buildPlot(project)
    const direct = engineWithLigaMap().buildPlot(
      projectWithBlock({}, { text: String.fromCodePoint(PUA_TH) + 'at' }),
    )
    expect(substituted.gcode).toBe(direct.gcode)
    expect(substituted.drawPaths).toEqual(direct.drawPaths)
    // and substitution visibly changed the geometry vs the plain path
    expect(substituted.drawPaths).not.toEqual(engineWithLigaMap(undefined).buildPlot(project).drawPaths)
  })

  it('OFF toggle (liga: false) returns to the pre-liga gcode byte-identically', () => {
    const offProject = projectWithBlock({ liga: false }, { text: 'that' })
    const baseline = engineWithLigaMap(undefined).buildPlot(projectWithBlock({}, { text: 'that' }))
    const offResult = engineWithLigaMap(FULL_LIGA_MAP).buildPlot(offProject)
    expect(offResult.gcode).toBe(baseline.gcode)
    expect(offResult.drawPaths).toEqual(baseline.drawPaths)
  })

  it('tth with ligature th -> only the first th matches (position-stable, no rescan)', () => {
    const project = projectWithBlock({}, { text: 'tth' })
    // 'tth' scans: no match at 0, 'th' matches at 1 -> 't' + <PUA th>
    const substituted = engineWithLigaMap({ th: [PUA_TH] }).buildPlot(project)
    const direct = engineWithLigaMap().buildPlot(
      projectWithBlock({}, { text: 't' + String.fromCodePoint(PUA_TH) }),
    )
    expect(substituted.gcode).toBe(direct.gcode)
    expect(substituted.drawPaths).toEqual(direct.drawPaths)
  })

  it('longest-match-first: tth ligature beats the th ligature; key order never matters', () => {
    const project = projectWithBlock({}, { text: 'ttha' })
    // full ligatures: 'tth' wins over 'th' at index 0 -> <PUA-tth> + 'a'
    const longestFull = engineWithLigaMap(FULL_LIGA_MAP).buildPlot(project)
    const longestReverse = engineWithLigaMap(FULL_LIGA_MAP, true).buildPlot(project)
    const direct = engineWithLigaMap().buildPlot(
      projectWithBlock({}, { text: String.fromCodePoint(PUA_TTH) + 'a' }),
    )
    expect(longestFull.gcode).toBe(direct.gcode)
    expect(longestFull.gcode).toBe(longestReverse.gcode)

    // th-only ligature set: 'tt' can't match, 'th' matches at index 1
    // -> plain 't' + <PUA-th> + 'a'
    const thOnly = engineWithLigaMap({ th: [PUA_TH] }).buildPlot(project)
    expect(thOnly.gcode).toBe(
      engineWithLigaMap().buildPlot(
        projectWithBlock({}, { text: 't' + String.fromCodePoint(PUA_TH) + 'a' }),
      ).gcode,
    )
    expect(thOnly.drawPaths).toEqual(
      engineWithLigaMap().buildPlot(
        projectWithBlock({}, { text: 't' + String.fromCodePoint(PUA_TH) + 'a' }),
      ).drawPaths,
    )
  })

  it('overlap sequences: first-longest wins, the scan continues after the span', () => {
    // 'ab' -> the PUA-th glyph, 'bc' -> the PUA-tth glyph
    const overlapMap = { ab: [PUA_TH], bc: [PUA_TTH] }
    // 'abc': 'ab' matches at index 0 (longest-match-first), then 'c'
    // scans plain -> <PUA-th> + 'c', byte-equal to plotting that text directly
    const substituted = engineWithLigaMap(overlapMap).buildPlot(
      projectWithBlock({}, { text: 'abc' }),
    )
    const direct = engineWithLigaMap().buildPlot(
      projectWithBlock({}, { text: String.fromCodePoint(PUA_TH) + 'c' }),
    )
    expect(substituted.gcode).toBe(direct.gcode)
    expect(substituted.drawPaths).toEqual(direct.drawPaths)
    // 'bbc': 'ab' cannot match before index 1, where 'bc' does -> 'b' + <PUA-tth>
    const shifted = engineWithLigaMap(overlapMap).buildPlot(
      projectWithBlock({}, { text: 'bbc' }),
    )
    const directShifted = engineWithLigaMap().buildPlot(
      projectWithBlock({}, { text: 'b' + String.fromCodePoint(PUA_TTH) }),
    )
    expect(shifted.gcode).toBe(directShifted.gcode)
    expect(shifted.drawPaths).toEqual(directShifted.drawPaths)
  })

  it('determinism: rebuilds and rotating key orders produce byte-identical gcode', () => {
    const project = projectWithBlock({}, { text: 'thi that ffi' })
    const first = engineWithLigaMap(FULL_LIGA_MAP).buildPlot(project)
    const second = engineWithLigaMap(FULL_LIGA_MAP, true).buildPlot(project)
    const third = engineWithLigaMap(FULL_LIGA_MAP).buildPlot(project)
    expect(first.gcode).toBe(second.gcode)
    expect(first.gcode).toBe(third.gcode)
  })

  it('stale sidecar entry (PUA glyph missing from the font) never degrades the plot', () => {
    // a ligature whose PUA codepoint is NOT in this font's cmap: the engine
    // drops it and keeps the plain output instead of plotting .notdef noise
    const staleMap = { xy: [0xe030] } // no 0xE030 glyph in the probe font
    const project = projectWithBlock({}, { text: 'xy that' })
    const baseline = engineWithLigaMap(undefined).buildPlot(project)
    const result = engineWithLigaMap(staleMap).buildPlot(project)
    expect(result.gcode).toBe(baseline.gcode)
    expect(result.drawPaths).toEqual(baseline.drawPaths)
  })

  it('TextBlock.liga survives serialize/normalize round-trips (per-brief project round-trip)', () => {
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
    const docProject = {
      title: 'T',
      optimizeTravel: false,
      showTravelPreview: false,
      machineProfileId: 'probe',
      materialPresetId: null,
      machine: createStarterProject().machine,
      batchFill: { token: '@', valuesText: '', spacingY: 10 },
      blocks: [
        JSON.parse(JSON.stringify({ ...projectWithBlock({}, { text: 'th' }).blocks[0]!, liga: false })),
        JSON.parse(JSON.stringify({ ...projectWithBlock({}, { text: 'th' }).blocks[0]!, liga: true })),
        JSON.parse(JSON.stringify(projectWithBlock({}, { text: 'th' }).blocks[0]!)),
      ],
    }

    const result = normalizeProject(docProject, [], profiles)
    expect(result.project.blocks[0]!.liga).toBe(false) // OFF stays OFF
    expect(result.project.blocks[1]!.liga).toBe(true)
    expect(result.project.blocks[2]!.liga).toBeUndefined() // absent reads as default-ON

    const garbage = normalizeProject(
      { ...docProject, blocks: [{ ...docProject.blocks[0]!, liga: 'nonsense' }] },
      [],
      profiles,
    )
    expect(garbage.project.blocks[0]!.liga).toBeUndefined()
  })
})

// W3-HARD: malformed ligaturePua riding WorkerSyncFontPayload.glyphMap must
// DROP the sequence and keep plotting (never throw at plot time). Byte-compared
// against a payload with the same keys PUA-stripped and, where every ligature
// is malformed, against the no-sidecar baseline.
describe('W3-HARD malformed ligaturePua payloads drop the sequence, never throw', () => {
  function engineWithRawLigaturePua(ligaturePua: unknown) {
    const payload: WorkerSyncFontPayload = { id: FONT_ID, bytes: buildLigaFontBytes() }
    payload.glyphMap = {
      family: 'Liga Probe',
      familyId: FONT_ID,
      variants: {},
      ligaturePua: ligaturePua as GlyphMapInfo['ligaturePua'],
      format: 1,
    }
    return createPlotterEngine([payload])
  }

  it('string / non-array / out-of-range values lose their sequences: byte-equal to the stripped payload', () => {
    const project = projectWithBlock({}, { text: 'that' })
    const allMalformed = { th: '123', tth: { nested: [] }, ffi: [0x110000] }
    const strippedMap = engineWithLigaMap({}).buildPlot(project)
    const baseline = engineWithLigaMap(undefined).buildPlot(project)
    expect(strippedMap.gcode).toBe(baseline.gcode)

    const malformedPlot = engineWithRawLigaturePua(allMalformed).buildPlot(project)
    expect(malformedPlot.gcode).toBe(strippedMap.gcode)
    expect(malformedPlot.drawPaths).toEqual(strippedMap.drawPaths)
  })

  it('valid sequences still substitute while malformed siblings are dropped', () => {
    const project = projectWithBlock({}, { text: 'that tth' })
    const mixedPlot = engineWithRawLigaturePua({ th: '123', tth: [PUA_TTH] }).buildPlot(project)
    // 'th' is malformed -> dropped; 'tth' still substitutes to its PUA glyph
    // ('that' stays unshaped, 'tth' encodes), byte-equal to a tth-only sidecar.
    const direct = engineWithLigaMap({ tth: [PUA_TTH] }).buildPlot(project)
    expect(mixedPlot.gcode).toBe(direct.gcode)
    expect(mixedPlot.drawPaths).toEqual(direct.drawPaths)
    expect(mixedPlot.gcode).not.toBe(engineWithLigaMap(undefined).buildPlot(project).gcode)
  })
})
