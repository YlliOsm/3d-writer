// W3-LIGA-KIT gate tests: ligature cells in the custom template kit +
// scan-flow auto ligature creation.
//  - data model: pendingLigaturesOf (undefined reads as []), the 2-5-char /
//    unique / printable-BMP acceptance idiom, template-born staleness carve-out
//  - geometry: ligature cells AFTER character cells, char-cell positions
//    UNCHANGED, width = length * cellWidthMm capped at the usable width,
//    own row / next page when a sequence does not fit, no overlap
//  - pdfTemplate: ligature sequence labels + left-aligned sequence hints in
//    the content stream, page composition, and the character-only template
//    PDF BYTE-IDENTICAL to the committed pre-lane fixture
//  - scan ingest: runScanStages worker path + stageUtils.ingestScannedLigatures
//    on a synthetic template carrying th/ffl ligature cells -> 2 liga
//    glyphRecords + 2 defs, normal chars unaffected; allocator/sidecar/
//    serializer reuse (both containers) and the plot-engine substitution
//    gcode byte-compare in the W2-LIGA style
// All headless (no canvas, no worker spawn): synthetic bitmaps + page images.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { inflateSync } from 'node:zlib'

import { describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import {
  DEFAULT_TEMPLATE_CONFIG,
  HEADER_BAND_MM,
  MM_TO_PT,
  computeTemplateLayout,
  ligatureCellWidthPt,
  pageFormatSize,
  paginateCells,
  paginateLigatureCells,
  rowsPerPage,
} from '../lib/fontmaker/geometry'
import {
  buildTemplatePdf,
  fmt,
  pdfY,
  renderLigatureCellsStream,
  type GlyphOutline,
  type GlyphOutlineCommand,
} from '../lib/fontmaker/pdfTemplate'
import { runScanStages } from '../lib/fontmaker/imageProc'
import type { ScanPageCell } from '../lib/fontmaker/imageProc'
import {
  isLigatureGlyphRecord,
  isStaleLigature,
  ligatureSequenceError,
  pendingLigaturesOf,
  LIGA_GLYPH_CHAR,
} from '../lib/fontmaker/types'
import type { FontMakerProject, LigatureDef, ScannedGlyph, TemplateConfig } from '../lib/fontmaker/types'
import { buildHandwritingFont, buildHandwritingFontTtf, summarizeGlyphReadiness } from '../lib/fontmaker/buildFont'
import { ingestScannedLigatures, mergeScannedGlyphs } from '../pages/fontmaker/stageUtils'
import { createStarterProject } from '../defaults'
import { createPlotterEngine } from '../core/plotter'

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

const INK = bitmapWith(6, 6, (x, y) => x > 0 && y > 0)

function record(char: string, codepoint: number, variantIndex: number, primary: boolean): ScannedGlyph {
  return {
    id: `glyph-${char}-${variantIndex}`,
    char,
    unicodePoint: codepoint,
    variantIndex,
    primary,
    bitmap: INK,
    cell: { page: 0, row: 0, col: variantIndex },
    baselineFrac: 0.67,
    xHeightFrac: 0.35,
    quality: { inkBytes: 30, flags: [] },
  }
}

function makeProject(
  name: string,
  glyphs: ScannedGlyph[],
  ligatures?: LigatureDef[],
  extra: Partial<FontMakerProject> = {},
): FontMakerProject {
  return {
    id: 'fm-liga-kit-test',
    name,
    createdAt: 1,
    updatedAt: 1_700_000_000_000,
    kitIds: [],
    extraChars: [],
    templateConfig: { ...DEFAULT_TEMPLATE_CONFIG },
    glyphPages: 1,
    glyphs,
    ligatures,
    ...extra,
  }
}

// Square outline in font units (y up), shared by labels + hint draws.
function demoOutline(): GlyphOutline {
  const commands: GlyphOutlineCommand[] = [
    { type: 'M', x: 20, y: 0 },
    { type: 'L', x: 20, y: 40 },
    { type: 'L', x: 60, y: 40 },
    { type: 'L', x: 60, y: 0 },
    { type: 'Z' },
  ]
  return { commands }
}

const outlineProvider = (): GlyphOutline | null => demoOutline()

// ------------------------------------------------------- data model (item 1) --

describe('pendingLigatures data model (W3-LIGA-KIT)', () => {
  it('undefined pendingLigatures reads as [] (same convention as ligaturesOf)', () => {
    const project = makeProject('Old Project', [])
    expect(project.pendingLigatures).toBeUndefined()
    expect(pendingLigaturesOf(project)).toEqual([])
    expect(pendingLigaturesOf({ ...project, pendingLigatures: ['th', 'ffl'] })).toEqual(['th', 'ffl'])
  })

  it('accepts 2-5 printable unique BMP sequences and rejects everything else (extraChars acceptance idiom)', () => {
    expect(ligatureSequenceError('th')).toBeNull()
    expect(ligatureSequenceError('ffl')).toBeNull()
    expect(ligatureSequenceError('thxqz')).toBeNull()
    expect(ligatureSequenceError('TH')).toBeNull() // case-SENSITIVE: distinct from 'th'
    // single char = normal glyph (owner contract)
    expect(ligatureSequenceError('t')).toMatch(/single character is a normal glyph/i)
    // longer than 5 chars rejects with a message
    expect(ligatureSequenceError('tuvwxyz')).toMatch(/at most 5/i)
    // empty / whitespace-only input
    expect(ligatureSequenceError('')).toMatch(/Type a ligature sequence/)
    expect(ligatureSequenceError('   ')).toMatch(/Type a ligature sequence/)
    // control chars / DEL / whitespace / non-BMP
    expect(ligatureSequenceError('t\th')).toMatch(/control characters or spaces/i)
    expect(ligatureSequenceError('t\u0001h')).toMatch(/control characters or spaces/i)
    expect(ligatureSequenceError('t\u007fh')).toMatch(/DEL/i)
    expect(ligatureSequenceError('t h')).toMatch(/spaces/i)
    expect(ligatureSequenceError('t\u0071h')).toBeNull() // 'q' is fine
    expect(ligatureSequenceError('t!h')).toBeNull() // '!' is printable
    expect(ligatureSequenceError('t\uD835h')).toMatch(/BMP/i) // unpaired surrogate
    expect(ligatureSequenceError('t\u{1F600}h')).toMatch(/BMP/i) // astral char
    // uniqueness per project, case-sensitive
    expect(ligatureSequenceError('th', ['th'])).toMatch(/already in the ligature list/)
    expect(ligatureSequenceError('th', ['TH'])).toBeNull()
    // non-string guards against a corrupted store shape
    expect(ligatureSequenceError(42)).toMatch(/Type a ligature sequence/)
  })

  it('template-born ligature records NEVER fire the stale card; W2-LIGA clone rules stay intact', () => {
    const templateBorn: ScannedGlyph = {
      id: 'fm-glyph-t1',
      char: LIGA_GLYPH_CHAR,
      unicodePoint: 0,
      variantIndex: 1,
      primary: false,
      ligatureSequence: 'th',
      bitmap: INK,
      cell: { page: 1, row: 0, col: 0 }, // the LIGATURE cell: no original char cell anywhere
      baselineFrac: 0.67,
      xHeightFrac: 0.35,
      quality: { inkBytes: 30, flags: [] },
    }
    const def: LigatureDef = { sequence: 'th', fromGlyphRecordId: 'fm-glyph-t1' }
    expect(isStaleLigature(def, [templateBorn])).toBe(false)
    // deleted template record -> stale exactly as for clone-based defs
    expect(isStaleLigature(def, [])).toBe(true)

    // W2-LIGA semantics untouched: original variant deleted -> stale
    const source = record('a', 0x61, 0, true)
    source.cell = { page: 0, row: 0, col: 0 }
    const clone: ScannedGlyph = { ...templateBorn, id: 'fm-glyph-c1', ligatureSequence: undefined, cell: { ...source.cell } }
    const w2Def: LigatureDef = { sequence: 'th', fromGlyphRecordId: 'fm-glyph-c1' }
    expect(isLigatureGlyphRecord(clone)).toBe(true)
    expect(isStaleLigature(w2Def, [source, clone])).toBe(false)
    expect(isStaleLigature(w2Def, [clone])).toBe(true)
  })
})

// ---------------------------------------------------------- geometry (item 3) --

describe('ligature cell geometry (after character cells, char cells unchanged)', () => {
  const config = DEFAULT_TEMPLATE_CONFIG
  const chars = 'abcdefg'.split('')
  const sequences = ['th', 'ffl', 'wx'] // widths 2 / 3 / 2 cells wide

  it('char cells keep their exact positions (computeTemplateLayout never sees the sequences)', () => {
    const charsOnly = computeTemplateLayout(config, chars.length)
    const charGroups = paginateCells(config, chars)
    charGroups[0]!.forEach((entry, index) => {
      expect(entry.cell).toEqual(charsOnly.cells[index])
    })
    // identical inputs are identical outputs (no ligature drift possible)
    expect(computeTemplateLayout(config, chars.length)).toEqual(charsOnly)
  })

  it('ligature cells land after the last character row, widths = length * cellWidthMm, no overlap', () => {
    const groups = paginateLigatureCells(config, sequences, chars.length)
    expect(groups).toHaveLength(1)
    const entries = groups[0]!
    expect(entries.map((entry) => entry.sequence)).toEqual(sequences)
    const cellH = config.cellHeightMm * MM_TO_PT
    const gridTop = (config.marginMm + HEADER_BAND_MM) * MM_TO_PT
    entries.forEach((entry, index) => {
      // 7 chars fill page 0 row 0 at 8 columns -> ligatures stack on row 1
      expect(entry.cell.page).toBe(0)
      expect(entry.cell.row).toBe(1)
      expect(entry.cell.col).toBe(index)
      expect(entry.cell.h).toBeCloseTo(cellH, 9)
      expect(entry.cell.y).toBeCloseTo(gridTop + (cellH + config.gapMm * MM_TO_PT), 9)
      expect(entry.cell.w).toBeCloseTo(entry.sequence.length * config.cellWidthMm * MM_TO_PT, 9)
      expect(ligatureCellWidthPt(config, entry.sequence)).toBeCloseTo(entry.cell.w, 9)
    })

    // no cell overlaps any other, everything inside the margins
    const all = [...computeTemplateLayout(config, chars.length).cells, ...entries.map((e) => e.cell)]
    for (let i = 0; i < all.length; i += 1) {
      for (let j = i + 1; j < all.length; j += 1) {
        const a = all[i]!
        const b = all[j]!
        const separated =
          a.x + a.w <= b.x + 1e-9 || b.x + b.w <= a.x + 1e-9 ||
          a.y + a.h <= b.y + 1e-9 || b.y + b.h <= a.y + 1e-9
        expect(separated, `cells ${i} and ${j} overlap in ${JSON.stringify([a, b])}`).toBe(true)
      }
    }
    const rightLimit = pageFormatSize('a4').width - config.marginMm * MM_TO_PT
    for (const entry of entries) {
      expect(entry.cell.x).toBeGreaterThanOrEqual(config.marginMm * MM_TO_PT - 1e-9)
      expect(entry.cell.x + entry.cell.w).toBeLessThanOrEqual(rightLimit + 1e-9)
    }
  })

  it('long sequences cap at the page usable width; a sequence that does not fit a row takes the next row', () => {
    const wide = { ...config, cellWidthMm: 100, columns: 8 }
    const available = pageFormatSize('a4').width - 2 * wide.marginMm * MM_TO_PT
    expect(available).toBeLessThan(3 * 100 * MM_TO_PT) // cap actually engages for 3-char
    const groups = paginateLigatureCells(wide, ['thx', 'thxq'], 0)
    expect(groups[0]).toHaveLength(2)
    for (const entry of groups[0]!) {
      expect(entry.cell.w).toBeCloseTo(available, 9) // capped, never truncated past the page
      expect(entry.cell.x).toBeGreaterThanOrEqual(wide.marginMm * MM_TO_PT - 1e-9)
      expect(entry.cell.x + entry.cell.w).toBeLessThanOrEqual(available + wide.marginMm * MM_TO_PT + 1e-9)
    }
    // two capped cells fill full rows: the second takes the NEXT ROW
    expect(groups[0]![0]!.cell.row).toBe(0)
    expect(groups[0]![1]!.cell.row).toBe(1)
  })

  it('page breaks: when a page runs out of rows the next ligature cell starts the next page', () => {
    const wide = { ...config, cellWidthMm: 100, columns: 8 }
    const rows = rowsPerPage(wide)
    const many = Array.from({ length: rows + 3 }, (_, i) => `s${i + 1}x`)
    const all = paginateLigatureCells(wide, many, 0).flatMap((entries) => entries)
    expect(all).toHaveLength(rows + 3)
    const maxPage = Math.max(...all.map((entry) => entry.cell.page))
    expect(maxPage).toBeGreaterThanOrEqual(1)
    // global order preserved across page breaks
    for (let i = 1; i < all.length; i += 1) {
      const prev = all[i - 1]!
      const cur = all[i]!
      const after =
        prev.cell.page < cur.cell.page ||
        (prev.cell.page === cur.cell.page && prev.cell.row < cur.cell.row) ||
        (prev.cell.page === cur.cell.page && prev.cell.row === cur.cell.row && prev.cell.x < cur.cell.x)
      expect(after).toBe(true)
    }
  })

  it('no sequences -> empty grouping (callers add nothing)', () => {
    expect(paginateLigatureCells(config, [], chars.length)).toEqual([])
  })

  it('is deterministic for identical inputs', () => {
    const first = paginateLigatureCells(config, sequences, chars.length)
    const second = paginateLigatureCells(config, [...sequences], chars.length)
    expect(first).toEqual(second)
  })
})

// -------------------------------------------------- pdfTemplate writer (item 3) --

describe('template PDF ligature cells (writer)', () => {
  const config = DEFAULT_TEMPLATE_CONFIG
  const chars = 'abcdefgh'.split('')
  const sequences = ['th', 'ffl', 'thxqz']
  const layout = computeTemplateLayout(config, chars.length)
  const ligaGroups = paginateLigatureCells(config, sequences, chars.length)

  it('ligature stream: border + SAME guide furniture + sequence label + LEFT-ALIGNED sequence hint', () => {
    const stream = renderLigatureCellsStream(config, ligaGroups[0]!, 0, {
      labelFontGlyphs: outlineProvider,
      hintGlyphPaths: outlineProvider,
    })
    const cell = ligaGroups[0]![0]!.cell // 'th'
    // border rect at the WIDE cell geometry (0.5pt medium-gray border rect)
    expect(stream).toContain(
      `0.5 w\n0.5 0.5 0.5 RG\n${fmt(cell.x)} ${fmt(pdfY(layout.pageHeightPt, cell.y + cell.h))} ${fmt(cell.w)} ${fmt(cell.h)} re S`,
    )
    // baseline guide identical to character cells (solid darker line)
    const baseline = pdfY(layout.pageHeightPt, cell.y + config.guides.baseline * cell.h)
    expect(stream).toContain(`${fmt(cell.x)} ${fmt(baseline)} m ${fmt(cell.x + cell.w)} ${fmt(baseline)} l S`)
    // LEFT-ALIGNED hint: the hint outline's bbox LEFT edge sits exactly at the
    // label inset (cell.x + 2) on the baseline, unlike centered char hints.
    expect(stream).toContain(`${fmt(cell.x + 2)} ${fmt(baseline)} m`)
  })

  it('every ligature cell gets a sequence hint; the light-gray fill style matches char hints', () => {
    const stream = renderLigatureCellsStream(config, ligaGroups[0]!, 0, {
      labelFontGlyphs: outlineProvider,
      hintGlyphPaths: outlineProvider,
    })
    // each ligature cell gets a display threshold-independent light fill like char hints:
    // fill gray = 1 - hint gray (default 0.15)
    expect(stream).toContain('0.85 0.85 0.85 rg')
    // demoOutline emits exactly one M per outline draw; label + per-sequence-char hints
    const perLigatureM = stream.match(/ m\n/g)?.length ?? 0
    expect(perLigatureM).toBeGreaterThan(0)
    const hintDraws = sequences.reduce((sum, sequence) => sum + sequence.length, 0)
    // 3 labels + 10 hint draws at minimum
    expect(perLigatureM).toBeGreaterThanOrEqual(sequences.length + hintDraws)
  })

  it('ligature stream carries NO char-page furniture (it appends after renderContentStream)', () => {
    const stream = renderLigatureCellsStream(config, ligaGroups[0]!, 0, {
      labelFontGlyphs: outlineProvider,
      hintGlyphPaths: outlineProvider,
    })
    expect(stream).not.toContain('0 0 0 RG') // no fiducials (content stream owns furniture)
    expect(stream).not.toContain('0.2 0.2 0.2 rg') // no header title
    expect(stream).not.toContain('0.85 0.85 0.85 RG') // no footer separator
  })

  it('buildTemplatePdf with ligatures: Flate-decompressed page stream carries the hints, pages extend as needed', async () => {
    const { bytes, pages } = await buildTemplatePdf({
      config,
      chars,
      templateId: 'fm-w3-kit',
      ligatures: sequences,
      labelFontGlyphs: outlineProvider,
      hintGlyphPaths: outlineProvider,
    })
    expect(pages).toBeGreaterThanOrEqual(paginateCells(config, chars).length)
    // byte-exact latin1 view of the BYTES (Buffer, not TextDecoder: 'latin1'
    // TextDecoder maps 0x80..0x9F via windows-1252 and would corrupt bytes)
    const text = Buffer.from(bytes).toString('latin1')
    // decompress the first page's Flate stream and assert real tokens
    const match = /<< \/Length \d+ \/Filter \/FlateDecode >>\nstream\n/.exec(text)
    expect(match).not.toBeNull()
    const start = match!.index + match![0].length
    const end = text.indexOf('\nendstream', start)
    const inflated = inflateSync(Buffer.from(text.slice(start, end), 'latin1')).toString('latin1')
    // sequence HINT outlines: light-gray fill group, one square demo outline per
    // sequence char (the provider draws OUTLINE SHAPES, not literal sequence strings)
    expect(inflated).toContain('0.85 0.85 0.85 rg')
    expect(inflated).not.toContain(' ligature') // no text shows, only outline draws
    // sequence LABEL outline: one 7pt tall draw at the cell inset on its label baseline
    for (const entry of ligaGroups[0]!) {
      const labelBaseline = pdfY(layout.pageHeightPt, entry.cell.y + 2 + 7) // LABEL_PT = 7
      expect(inflated).toContain(`${fmt(entry.cell.x + 2)} ${fmt(labelBaseline)} m`)
    }
    // the wide ligature border rects follow the char cells in the same stream
    for (const entry of ligaGroups[0]!) {
      expect(inflated).toContain(
        `${fmt(entry.cell.x)} ${fmt(pdfY(layout.pageHeightPt, entry.cell.y + entry.cell.h))} ${fmt(entry.cell.w)} ${fmt(entry.cell.h)} re S`,
      )
    }
  })

  it('ligature-only page counting: trailing ligature-only pages are added when ligatures need more room', async () => {
    const wide = { ...config, cellWidthMm: 100, columns: 8 }
    const rows = rowsPerPage(wide)
    const many = Array.from({ length: rows + 3 }, (_, i) => `s${i + 1}x`) // needs >= 2 pages
    const { pages } = await buildTemplatePdf({
      config: wide,
      chars: [],
      templateId: 'fm-w3-kit',
      ligatures: many,
    })
    const ligaturePageCount = paginateLigatureCells(wide, many, 0).length
    expect(pages).toBe(ligaturePageCount)
    expect(pages).toBeGreaterThanOrEqual(2)
  })

  it('character-only template PDF is byte-identical to the committed PRE-LANE fixture', async () => {
    const fixture = JSON.parse(
      readFileSync(resolve(__dirname, 'fixtures', 'fontmaker-pdf-charcells-prew3.json'), 'utf8'),
    ) as { config: TemplateConfig; charsCount: number; templateId: string; pages: number; bytesHex: string }
    const fixtureChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
    expect(fixtureChars).toHaveLength(fixture.charsCount)
    const built = await buildTemplatePdf({
      config: fixture.config,
      chars: fixtureChars,
      templateId: fixture.templateId,
    })
    expect(built.pages).toBe(fixture.pages)
    expect(Buffer.from(built.bytes).toString('hex')).toBe(fixture.bytesHex)
  })

  it('buildTemplatePdf stays deterministic with ligatures', async () => {
    const options = {
      config,
      chars,
      templateId: 'fm-w3-kit',
      ligatures: sequences,
    }
    const first = await buildTemplatePdf(options)
    const second = await buildTemplatePdf(options)
    expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true)
  })
})

// --------------------------------------------------- scan-flow ingest (item 4) --

// SYNTHETIC TEMPLATE page (headless, scan-test style): paper + 4 corner
// fiducials + ink blobs inside given page-point rects.
const SCAN_CONFIG: TemplateConfig = {
  page: 'a4',
  columns: 2,
  cellWidthMm: 20,
  cellHeightMm: 26,
  gapMm: 4,
  marginMm: 15,
  guides: {
    ascender: 0.15,
    xHeight: 0.35,
    baseline: 0.67,
    descender: 0.85,
    showX: true,
    showAscender: true,
    showDescender: true,
  },
  hint: { enabled: false, fontId: null, gray: 0.15 },
  footerText: '',
}

const PAGE_PT = pageFormatSize('a4')
const RAW_F = 2.5
const RAW_W = Math.round(PAGE_PT.width * RAW_F)
const RAW_H = Math.round(PAGE_PT.height * RAW_F)
const FID_PT = 10 * MM_TO_PT
const INSET_PT = 5 * MM_TO_PT
const PAPER_VALUE = 240
const INK_VALUE = 30

function blankGray(width: number, height: number, value = PAPER_VALUE): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height).fill(value)
}

function grayToRgba(gray: Uint8ClampedArray): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(gray.length * 4)
  for (let i = 0; i < gray.length; i += 1) {
    rgba[i * 4] = gray[i]!
    rgba[i * 4 + 1] = gray[i]!
    rgba[i * 4 + 2] = gray[i]!
    rgba[i * 4 + 3] = 255
  }
  return rgba
}

/** page image with 4 corner fiducials + ink blobs inside the given page-pt rects. */
function fixturePage(inkRects: Array<{ x: number; y: number; w: number; h: number }>): Uint8ClampedArray {
  const gray = blankGray(RAW_W, RAW_H)
  const fillRect = (x0: number, y0: number, x1: number, y1: number, value: number): void => {
    for (let y = Math.floor(y0 * RAW_F); y < Math.ceil(y1 * RAW_F); y += 1) {
      for (let x = Math.floor(x0 * RAW_F); x < Math.ceil(x1 * RAW_F); x += 1) {
        if (x >= 0 && x < RAW_W && y >= 0 && y < RAW_H) gray[y * RAW_W + x] = value
      }
    }
  }
  for (const [fx, fy] of [
    [INSET_PT, INSET_PT],
    [PAGE_PT.width - INSET_PT - FID_PT, INSET_PT],
    [INSET_PT, PAGE_PT.height - INSET_PT - FID_PT],
    [PAGE_PT.width - INSET_PT - FID_PT, PAGE_PT.height - INSET_PT - FID_PT],
  ] as Array<[number, number]>) {
    fillRect(fx, fy, fx + FID_PT, fy + FID_PT, INK_VALUE)
  }
  for (const rect of inkRects) {
    // interior band away from printed guide rows (fractions of the cell height)
    fillRect(rect.x + 5, rect.y + 0.3 * rect.h, rect.x + rect.w - 5, rect.y + 0.62 * rect.h, INK_VALUE)
  }
  return gray
}

describe('scan flow: template with th/ffl ligature cells (runScanStages + ingest)', () => {
  // 14 lowercase chars fill page 0 exactly (2 cols x 7 rows on this config)
  const sequenceChars = 'abcdefghijklmno'.slice(0, 14).split('')
  const ligatureSequences = ['ffl', 'th']
  const charPage = paginateCells(SCAN_CONFIG, sequenceChars)[0]!
  const ligatureEntries = paginateLigatureCells(SCAN_CONFIG, ligatureSequences, sequenceChars.length)[1]!

  it('worker path: ligature cells emit liga glyphRecords with sequence provenance', () => {
    expect(ligatureEntries.map((entry) => entry.sequence)).toEqual(['ffl', 'th'])
    expect(ligatureEntries.every((entry) => entry.cell.page === 1)).toBe(true)
    const pageCells: ScanPageCell[] = ligatureEntries.map((entry) => ({
      cell: { ...entry.cell },
      char: LIGA_GLYPH_CHAR,
      unicodePoint: 0,
      ligatureSequence: entry.sequence,
      rect: { x: entry.cell.x, y: entry.cell.y, w: entry.cell.w, h: entry.cell.h },
    }))
    const outcome = runScanStages(
      {
        requestId: 'req-liga-1',
        templateId: 'tpl-liga',
        templateConfig: SCAN_CONFIG,
        page: 1,
        image: { width: RAW_W, height: RAW_H, data: grayToRgba(fixturePage(ligatureEntries.map((e) => e.cell))) },
        pageCells,
      },
    )
    expect(outcome.glyphs).toHaveLength(2)
    const [ffl, th] = outcome.glyphs
    expect(ffl!.char).toBe(LIGA_GLYPH_CHAR)
    expect(ffl!.unicodePoint).toBe(0) // W2-LIGA clone convention (< 0x20)
    expect(ffl!.ligatureSequence).toBe('ffl')
    expect(isLigatureGlyphRecord(ffl!)).toBe(true)
    expect(ffl!.cell).toEqual({ page: 1, row: 0, col: 0 })
    expect(ffl!.quality.inkBytes).toBeGreaterThan(0)
    expect(ffl!.quality.flags).not.toContain('empty') // ink written into the cell
    expect(ffl!.bitmap.width).toBeGreaterThan(0)
    expect(th!.ligatureSequence).toBe('th')
  })

  it('full ingest fixture: 14 char cells + th/ffl scans -> 14 unaffected char merges + 2 liga records + 2 defs', () => {
    // page 0: char cells (fiducials + ink in the FIRST cell only, like the FM-SCAN suite)
    const charCell0 = charPage[0]!.cell
    const charOutcome = runScanStages({
      requestId: 'req-liga-2',
      templateId: 'tpl-liga',
      templateConfig: SCAN_CONFIG,
      page: 0,
      image: {
        width: RAW_W,
        height: RAW_H,
        data: grayToRgba(fixturePage([
          { x: charCell0.x, y: charCell0.y, w: charCell0.w, h: charCell0.h },
        ])),
      },
      pageCells: charPage.map((entry) => ({
        cell: { ...entry.cell },
        char: entry.char,
        unicodePoint: entry.char.codePointAt(0)!,
      })),
    })
    expect(charOutcome.glyphs).toHaveLength(14)
    // 13 empty 'guide lines only' cells + one inked char -> the merge is unaffected
    const mergedChars = mergeScannedGlyphs([], charOutcome.glyphs).glyphs
    expect(mergedChars).toHaveLength(14)
    expect(mergedChars.filter((glyph) => glyph.char === 'a')).toHaveLength(1)
    expect(mergedChars.every((glyph) => isLigatureGlyphRecord(glyph) === false)).toBe(true)

    // page 1: the two ligature cells
    const ligatureOutcome = runScanStages({
      requestId: 'req-liga-3',
      templateId: 'tpl-liga',
      templateConfig: SCAN_CONFIG,
      page: 1,
      image: {
        width: RAW_W,
        height: RAW_H,
        data: grayToRgba(fixturePage(ligatureEntries.map((entry) => entry.cell))),
      },
      pageCells: ligatureEntries.map((entry) => ({
        cell: { ...entry.cell },
        char: LIGA_GLYPH_CHAR,
        unicodePoint: 0,
        ligatureSequence: entry.sequence,
        rect: { x: entry.cell.x, y: entry.cell.y, w: entry.cell.w, h: entry.cell.h },
      })),
    })
    const ligaGlyphs = ligatureOutcome.glyphs

    // INGEST: records + defs, deterministic ids, clone convention, ink stats recomputed
    const ingest = ingestScannedLigatures(
      { glyphs: mergedChars, ligatures: undefined },
      ligaGlyphs,
    )
    expect(ingest.records).toHaveLength(2)
    expect(ingest.ligatures).toHaveLength(2)
    expect(ingest.skipped).toEqual([])
    expect(ingest.ligatures.map((def) => def.sequence)).toEqual(['ffl', 'th'])
    expect(new Set(ingest.records.map((rec) => rec.id)).size).toBe(2)
    for (const [index, def] of ingest.ligatures.entries()) {
      const rec = ingest.records[index]! // same order as the defs
      expect(def.fromGlyphRecordId).toBe(rec.id)
      expect(rec.char).toBe(LIGA_GLYPH_CHAR)
      expect(rec.unicodePoint).toBe(0)
      expect(isLigatureGlyphRecord(rec)).toBe(true)
      expect(rec.ligatureSequence).toBe(def.sequence)
      expect(rec.cell).toEqual({ page: 1, row: 0, col: index })
      expect(rec.variantIndex).toBe(index + 1) // continues the project's liga numbering
      expect(rec.primary).toBe(false) // exactly the S4 clone convention
      // recomputeInkStats: inkBytes == count of >= 1 pixels
      let count = 0
      for (const value of rec.bitmap.data) if (value >= 1) count += 1
      expect(rec.quality.inkBytes).toBe(count)
      expect(rec.quality.inkBytes).toBeGreaterThan(0)
    }
    // ligature glyphs never become char variants: the merged char list is unchanged
    expect(mergedChars.every((glyph) => glyph.char !== LIGA_GLYPH_CHAR)).toBe(true)

    // S4 stale-card contract: freshly ingested defs are NEVER stale
    for (const def of ingest.ligatures) {
      expect(isStaleLigature(def, [...mergedChars, ...ingest.records])).toBe(false)
    }

    // serializers accept the template-born records exactly like ingest results
    const project = makeProject('Kit Probe', [...mergedChars, ...ingest.records], ingest.ligatures)
    expect(buildHandwritingFont(project).meta.ligatureGlyphCount).toBe(2)
  })

  it('ingest skips duplicate sequences and empty scans, keeps the def list unique per project', () => {
    const scanned: ScannedGlyph[] = [
      {
        id: 'w1', char: LIGA_GLYPH_CHAR, unicodePoint: 0, variantIndex: 0, primary: true,
        ligatureSequence: 'th',
        bitmap: INK, cell: { page: 1, row: 0, col: 0 }, baselineFrac: 0.67, xHeightFrac: 0.35,
        quality: { inkBytes: 30, flags: [] },
      },
      {
        id: 'w2', char: LIGA_GLYPH_CHAR, unicodePoint: 0, variantIndex: 0, primary: true,
        ligatureSequence: 'ffl',
        bitmap: { width: 0, height: 0, data: new Uint8ClampedArray(0) },
        cell: { page: 1, row: 0, col: 1 }, baselineFrac: 0, xHeightFrac: 0,
        quality: { inkBytes: 0, flags: ['empty'] },
      },
    ]
    const first = ingestScannedLigatures({ glyphs: [], ligatures: undefined }, scanned)
    expect(first.records).toHaveLength(1)
    expect(first.ligatures).toEqual([{ sequence: 'th', fromGlyphRecordId: first.records[0]!.id }])
    expect(first.skipped).toEqual([{ sequence: 'ffl', reason: 'empty' }])
    // re-scan the same template: duplicate sequence -> skipped, def list unchanged
    const project = makeProject('Dup', first.records, first.ligatures)
    const second = ingestScannedLigatures(project, scanned)
    expect(second.records).toEqual([])
    expect(second.ligatures).toEqual([])
    expect(second.skipped).toEqual([
      { sequence: 'th', reason: 'duplicate' },
      { sequence: 'ffl', reason: 'empty' },
    ])
    // batch-level dedupe: two scans of 'th' in ONE ingest call keep ONE def
    const batch = ingestScannedLigatures({ glyphs: [], ligatures: undefined }, scanned)
    const again = ingestScannedLigatures({ glyphs: batch.records, ligatures: batch.ligatures }, [scanned[0]!])
    expect(again.records).toEqual([])
    expect(again.skipped).toEqual([{ sequence: 'th', reason: 'duplicate' }])
  })

  // ------------------------------------------- end-to-end reuse (item 4 + 6) --
  // W2-LIGA expectations: allocator slots, sidecar counts, BOTH serializers,
  // plot substitution via the engine (gcode byte-compare).

  const PUA_FFL = 0xe000 // lexicographic: 'ffl' < 'th'
  const PUA_TH = 0xe001

  function endToEndProject(): { project: FontMakerProject } {
    // a project exactly like the ingest leaves it: 3 chars (t, h, a) + two
    // template-scanned liga records (th, ffl) + the defs from ingestScannedLigatures
    const glyphs = [
      record('t', 0x74, 0, true),
      record('h', 0x68, 0, true),
      record('a', 0x61, 0, true),
    ]
    const scanned: ScannedGlyph[] = [
      {
        id: 'w-th', char: LIGA_GLYPH_CHAR, unicodePoint: 0, variantIndex: 0, primary: true,
        ligatureSequence: 'th', bitmap: INK, cell: { page: 1, row: 0, col: 1 },
        baselineFrac: 0.67, xHeightFrac: 0.35, quality: { inkBytes: 30, flags: [] },
      },
      {
        id: 'w-ffl', char: LIGA_GLYPH_CHAR, unicodePoint: 0, variantIndex: 0, primary: true,
        ligatureSequence: 'ffl', bitmap: INK, cell: { page: 1, row: 0, col: 0 },
        baselineFrac: 0.67, xHeightFrac: 0.35, quality: { inkBytes: 30, flags: [] },
      },
    ]
    const ingest = ingestScannedLigatures({ glyphs, ligatures: undefined }, scanned)
    expect(ingest.records).toHaveLength(2)
    expect(ingest.records.every((rec) => isLigatureGlyphRecord(rec))).toBe(true)
    const project = makeProject('Liga Kit', [...glyphs, ...ingest.records], ingest.ligatures)
    return { project }
  }

  function buildEndToEnd(project: FontMakerProject): void {
    // serializer + sidecar reuse: both containers carry the ligature embeds
    const otf = buildHandwritingFont(project)
    const ttf = buildHandwritingFontTtf(project)
    expect(otf.meta.ligatureGlyphCount).toBe(2)
    expect(ttf.meta.ligatureGlyphCount).toBe(2)
    expect(otf.meta.glyphMap.ligaturePua).toEqual({ ffl: [PUA_FFL], th: [PUA_TH] })
    expect(ttf.meta.glyphMap.ligaturePua).toEqual(otf.meta.glyphMap.ligaturePua)
    const otfFont = opentype.parse(otf.bytes)
    expect(otfFont.charToGlyphIndex(String.fromCodePoint(PUA_TH))).toBeGreaterThan(0)
    expect(otfFont.charToGlyphIndex(String.fromCodePoint(PUA_FFL))).toBeGreaterThan(0)

    // readiness unaffected: ligature records never count as characters
    const readiness = summarizeGlyphReadiness(project)
    expect(readiness.primaryMissing).toEqual([])
    expect(readiness.present).toBe(3) // t, h, a
    expect(readiness.flagged).toBe(0)
  }

  it('allocator => sidecar => BOTH serializers embed the scanned ligatures (W2-LIGA expectations unchanged)', () => {
    const { project } = endToEndProject()
    buildEndToEnd(project)
  })

  it('plot engine substitution picks the scanned ligature: gcode byte-compare in the W2-LIGA style', () => {
    const { project } = endToEndProject()
    const built = buildHandwritingFont(project)
    const engine = createPlotterEngine([])

    const plot = (
      text: string,
      glyphMap?: typeof built.meta.glyphMap,
      liga?: boolean,
    ) => {
      // mirrors WorkspacePage: fonts sync with their sidecar; a sidecar absent =>
      // substitution skipped entirely (no behavior drift)
      engine.syncFonts([{ id: project.id, bytes: built.bytes, glyphMap }])
      const base = createStarterProject()
      base.blocks = [base.blocks[0]!]
      base.blocks[0].fontId = project.id
      base.blocks[0].text = text
      base.blocks[0].plotMode = 'outline'
      base.blocks[0].liga = liga
      base.optimizeTravel = false
      return engine.buildPlot(base)
    }

    const withSubstitution = plot('that', built.meta.glyphMap)
    const withPuaSpelled = plot(String.fromCodePoint(PUA_TH) + 'at', built.meta.glyphMap)
    // substitution is textual: embedding the PUA char directly gives BYTE-IDENTICAL gcode
    expect(withSubstitution.gcode).toBe(withPuaSpelled.gcode)
    const fflGcode = plot('ffl', built.meta.glyphMap)
    const fflPuaGcode = plot(String.fromCodePoint(PUA_FFL), built.meta.glyphMap)
    expect(fflGcode.gcode).toBe(fflPuaGcode.gcode)
    // OFF toggle / sidecar absent => substitution skipped entirely, plain letters
    const off = plot('that', built.meta.glyphMap, false)
    const withoutSidecar = plot('that')
    expect(withoutSidecar.gcode).toBe(off.gcode)
    expect(withoutSidecar.gcode === withSubstitution.gcode).toBe(false)
  })
})

