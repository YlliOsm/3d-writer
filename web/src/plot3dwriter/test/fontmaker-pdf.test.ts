// FM-PDF gate tests: hand-rolled minimal PDF writer for the handwriting
// template. Asserts real PDF tokens on the pure synchronous content stream,
// the quad->cubic conversion table, page pagination and the byte-level xref
// integrity of a real build. opentype.js is ONLY used here (test side) where a
// richer outline feeder is handy -- pdfTemplate.ts itself never imports it.
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_TEMPLATE_CONFIG,
  MM_TO_PT,
  computeTemplateLayout,
  pageFormatSize,
  paginateCells,
  rowsPerPage,
} from '../lib/fontmaker/geometry'
import {
  fmt,
  pdfY,
  quadToCubic,
  renderContentStream,
  type GlyphOutline,
  type GlyphOutlineCommand,
} from '../lib/fontmaker/pdfTemplate'
import { buildTemplatePdf } from '../lib/fontmaker/pdfTemplate'

// Helper: square outline made of straight segments plus one quadratic, in font
// units (y up from baseline) -- exercises M/L/Q/Z conversion end to end.
function demoOutline(withQuad = true): GlyphOutline {
  const commands: GlyphOutlineCommand[] = [
    { type: 'M', x: 20, y: 0 },
    { type: 'L', x: 20, y: 40 },
    ...(withQuad
      ? [{ type: 'Q' as const, x: 60, y: 80, x1: 20, y1: 80 }]
      : [{ type: 'L' as const, x: 60, y: 40 }]),
    { type: 'L', x: 60, y: 0 },
    { type: 'Z' },
  ]
  return { commands }
}

const config = { ...DEFAULT_TEMPLATE_CONFIG }
const LAYOUT = computeTemplateLayout(config, 62)

describe('quadToCubic conversion table', () => {
  it('matches the hand-computed symmetric formula (control points at 2/3 toward Q)', () => {
    // Hand-computed: c1 = P0 + 2/3*(Q-P0), c2 = P2 + 2/3*(Q-P2).
    expect(quadToCubic(0, 0, 30, 30, 60, 0)).toEqual({
      x1c: 20,
      y1c: 20,
      x2c: 40,
      y2c: 20,
    })
    expect(quadToCubic(10, 5, 10, 5, 70, 5)).toEqual({
      x1c: 10, // degenerate quad control == start endpoint
      y1c: 5,
      x2c: 30, // 70 + (2/3)*(10-70)
      y2c: 5,
    })
  })

  it('keeps endpoints and matches 2/3 fractions numerically', () => {
    const c = quadToCubic(1, 2, 40, 80, 100, 7)
    expect(c.x1c).toBeCloseTo(1 + (2 / 3) * 39, 12)
    expect(c.y1c).toBeCloseTo(2 + (2 / 3) * 78, 12)
    expect(c.x2c).toBeCloseTo(100 + (2 / 3) * (40 - 100), 12)
    expect(c.y2c).toBeCloseTo(7 + (2 / 3) * (80 - 7), 12)
  })
})

describe('renderContentStream (pure, synchronous tokens)', () => {
  it('draws each a4 fiducial as a filled black rect at the y-flipped top-left coords', () => {
    const stream = renderContentStream(config, ['A'], LAYOUT, 0)
    expect(stream).toContain('0 0 0 RG 0 0 0 rg')
    for (const fid of LAYOUT.fiducials) {
      const expectedRect =
        `${fmt(fid.x)} ${fmt(pdfY(LAYOUT.pageHeightPt, fid.y + fid.size))} ` +
        `${fmt(fid.size)} ${fmt(fid.size)} re f`
      expect(stream).toContain(expectedRect)
    }
  })

  it('emits the 0.5pt medium-gray border rect for every cell on the page (row 0..N)', () => {
    const stream = renderContentStream(config, ['A'], LAYOUT, 0)
    const pageCells = LAYOUT.cells.filter((cell) => cell.page === 0)
    expect(pageCells).toHaveLength(config.columns * rowsPerPage(config))
    for (const cell of pageCells) {
      const expected =
        `0.5 w\n0.5 0.5 0.5 RG\n` +
        `${fmt(cell.x)} ${fmt(pdfY(LAYOUT.pageHeightPt, cell.y + cell.h))} ` +
        `${fmt(cell.w)} ${fmt(cell.h)} re S`
      expect(stream).toContain(expected)
    }
  })

  it('draws baseline solid+darker and optional thin dashed guides inside each cell', () => {
    const stream = renderContentStream(config, ['A'], LAYOUT, 0)
    const cell = LAYOUT.cells[0]!
    const baseY = fmt(pdfY(LAYOUT.pageHeightPt, cell.y + config.guides.baseline * cell.h))
    expect(stream).toContain(`0.75 w\n0.25 0.25 0.25 RG`)
    expect(stream).toContain(`${fmt(cell.x)} ${baseY} m ${fmt(cell.x + cell.w)} ${baseY} l S`)
    const xGuideY = pdfY(LAYOUT.pageHeightPt, cell.y + (config.guides.xHeight as number) * cell.h)
    expect(stream).toContain(
      `0.25 w\n0.65 0.65 0.65 RG\n[2 2] 0 d\n${fmt(cell.x)} ${fmt(xGuideY)} m`,
    )
    expect(stream).toContain('[] 0 d') // dash reset (dash ONLY for guide lines)

    const noX = renderContentStream(
      { ...config, guides: { ...config.guides, showX: false } },
      ['A'],
      LAYOUT,
      0,
    )
    expect(noX).not.toContain(`0.65 0.65 0.65 RG\n[2 2] 0 d\n${fmt(cell.x)} ${fmt(xGuideY)} m`)
  })

  it('falls back to index tick marks when no label outline provider is given', () => {
    const stream = renderContentStream(config, ['A'], LAYOUT, 0)
    // Cell global index 5 (row 0, col 5): units=5, no tens bar -> 5 unit ticks.
    const cell = LAYOUT.cells[5]!
    const labelYPdf = pdfY(LAYOUT.pageHeightPt, cell.y + 2 + 7)
    expect(stream).toContain(
      `${fmt(cell.x + 2)} ${fmt(labelYPdf + 2)} m ${fmt(cell.x + 2)} ${fmt(labelYPdf - 2)} l S`,
    )
  })

  it('renders label char outlines when labelFontGlyphs is provided', () => {
    // Single-column config: exactly one cell on page 0, index 0.
    const config1 = { ...config, columns: 1 }
    const layout1 = computeTemplateLayout(config1, 1)
    const plain = renderContentStream(config1, ['A'], layout1, 0)
    const outlined = renderContentStream(config1, ['A'], layout1, 0, {
      labelFontGlyphs: () => demoOutline(true),
    })
    // The outline adds bezier ops; the tick fallback for index 0 could not.
    expect(outlined.length).toBeGreaterThan(plain.length)
    expect(outlined).toContain(' c\n') // quadratic-free cubic from demoOutline(true)
    expect(plain).not.toContain(' c\n')
  })

  it('converts quadratic glyph segments to cubic tokens', () => {
    const stream = renderContentStream(config, ['A'], LAYOUT, 0, {
      labelFontGlyphs: () => demoOutline(true),
    })
    // Quad control font-unit (20,80): start page-point (cell.x+2 - minX*scale,
    // ...) -> precomputed here using fmt/quadToCubic on raw numbers instead of
    // trusting opentype: the first cubic control must equal quadToCubic output.
    const cell = LAYOUT.cells[0]!
    const LABEL_PT = 7
    const box = { minX: 20, minY: 0, maxX: 60, maxY: 80 }
    const scale = LABEL_PT / (box.maxY - box.minY)
    const originX = cell.x + 2 - box.minX * scale
    const baseline = pdfY(LAYOUT.pageHeightPt, cell.y + 2 + LABEL_PT)
    // The quad runs from the previous on-curve point (20,40) to (60,80).
    const c = quadToCubic(
      originX + 20 * scale,
      baseline + 40 * scale,
      originX + 20 * scale,
      baseline + 80 * scale,
      originX + 60 * scale,
      baseline + 80 * scale,
    )
    const token = `${fmt(c.x1c)} ${fmt(c.y1c)} ${fmt(c.x2c)} ${fmt(c.y2c)}`
    expect(stream).toContain(
      token + ` ${fmt(originX + 60 * scale)} ${fmt(baseline + 80 * scale)} c`,
    )
  })

  it('hint letters: light gray filled outlines scaled to the x-height band when enabled', () => {
    const hintConfig = {
      ...config,
      hint: { ...config.hint, enabled: true, gray: 0.15 },
    }
    const cell = LAYOUT.cells[0]!
    const xHeightFrac = config.guides.xHeight as number
    const xHeightPt = (config.guides.baseline - xHeightFrac) * cell.h
    const stream = renderContentStream(hintConfig, ['A'], LAYOUT, 0, {
      hintGlyphPaths: (ch) => (ch === 'A' ? demoOutline(true) : null),
    })
    // Baseline is unchanged; the glyph box (font units x:20..60, y:0..80) is
    // centered horizontally on the cell width, scaled to the x-height band.
    const baseline = fmt(pdfY(LAYOUT.pageHeightPt, cell.y + config.guides.baseline * cell.h))
    const scale = xHeightPt / 80 // bbox height in font units (control point at y=80)
    const hintX = cell.x + (cell.w - 40 * scale) / 2
    expect(stream).toContain(`${fmt(hintX)} ${baseline} m`)
    // Fill color from config.hint.gray: 1-0.15 = 0.85, nonzero winding fill.
    expect(stream).toContain('0.85 0.85 0.85 rg')
    expect(stream).toContain('\nf\nQ')
    // Disabled by default -> no light fill at all.
    expect(
      renderContentStream(config, ['A'], LAYOUT, 0, { hintGlyphPaths: () => demoOutline(true) }),
    ).not.toContain('0.85 0.85 0.85 rg')
  })

  it('draws the footer separator line and the templateId outlines, never footerText glyphs', () => {
    const layouts = computeTemplateLayout(config, 62)
    const stream = renderContentStream(config, ['A'], layouts, 0, {
      labelFontGlyphs: () => demoOutline(false),
      titleText: 'fm-basic-1',
    })
    const y = fmt(pdfY(layouts.pageHeightPt, layouts.footer.y))
    const right = fmt(layouts.pageWidthPt - config.marginMm * MM_TO_PT)
    expect(stream).toContain(
      `0.85 0.85 0.85 RG\n0.5 w\n${fmt(layouts.footer.x)} ${y} m ${right} ${y} l S`,
    )
    // Header + footer title outlines render (10pt + 6pt targets):
    expect(stream).toContain('q\n0.2 0.2 0.2 rg')
    expect(stream).toContain('q\n0.3 0.3 0.3 rg')
  })
})

describe('pagination across pages', () => {
  it('latin-basic 62 chars, 8-col a4: pages = ceil(62/cellsPerPage)', () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.split('')
    expect(chars).toHaveLength(62)
    const pagesOfCells = paginateCells(config, chars)
    const perPage = config.columns * rowsPerPage(config)
    expect(perPage).toBe(56)
    expect(pagesOfCells).toHaveLength(Math.ceil(62 / perPage))
    expect(pagesOfCells[0]).toHaveLength(56)
    expect(pagesOfCells[1]).toHaveLength(6)
  })

  it("the LAST page's stream contains cells only for the 6 remaining chars", () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.split('')
    const stream = renderContentStream(config, chars, LAYOUT, 1)
    // 6 border rects (re S) for 6 remaining chars.
    const borderRects = stream.match(/re S/g) ?? []
    expect(borderRects).toHaveLength(6)
    // Last page holds chars '4'..'9' at global indices 56..61 -> tick fallback.
    const ongoing = stream.split('\nre f')[0]
    void ongoing
    // First cell of page 2 is global index 56: units=6 -> 6 unit ticks.
    const tick = '\n0.5 0.5 0.5 RG\n0.75 w\n'
    expect(stream.split(tick).length - 1).toBe(6)
  })

  it('boundary chars map to their cell', () => {
    const pagesOfCells = paginateCells(config, ['A', 'B', 'C'])
    expect(pagesOfCells).toHaveLength(1)
    expect(pagesOfCells[0]!.map((entry) => entry.char)).toEqual(['A', 'B', 'C'])
  })
})

describe('bytes-level xref integrity (real build)', () => {
  it('buildTemplatePdf a4/62-chars: >= 400 bytes, xref startxref lands EXACTLY on the xref table, every object offset valid', async () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.split('')
    const outline: GlyphOutline = demoOutline(false)
    const { bytes, pages } = await buildTemplatePdf({
      config,
      chars,
      templateId: 'fm-basic-1',
      labelFontGlyphs: () => outline,
      hintGlyphPaths: (ch) => (ch === 'A' ? outline : null),
    })
    expect(bytes).toBeInstanceOf(ArrayBuffer)
    expect(bytes.byteLength).toBeGreaterThanOrEqual(400)
    expect(pages).toBe(2)

    const text = new TextDecoder('latin1').decode(bytes)
    expect(text.startsWith('%PDF-1.4')).toBe(true)
    expect(text.endsWith('%%EOF\n')).toBe(true)

    const startxrefMatch = /startxref\n(\d+)\n%%EOF/.exec(text)
    expect(startxrefMatch).not.toBeNull()
    const startxref = Number(startxrefMatch![1])
    expect(text.slice(startxref, startxref + 5)).toBe('xref\n') // pointer lands at REAL xref start

    // Each xref entry offset points exactly at its object header.
    const xrefSection = /xref\n0 \d+\n((?:\d{10} \d{5} [nf] \n)+)trailer\n/s.exec(text)
    expect(xrefSection).not.toBeNull()
    const xrefLines = xrefSection![1].split('\n').filter(Boolean)
    xrefLines.forEach((entry, index) => {
      // entry 0 is the free object (0000000000 65535 f); index == object id.
      const [offsetStr, , kindStr] = entry.split(' ')
      if (kindStr === 'f') return
      const offset = Number(offsetStr)
      const expected = `${index} 0 obj\n`
      expect(text.slice(offset, offset + expected.length)).toBe(expected)
    })

    // Header + catalog + pages, then per-page pairs.
    expect(text).toContain('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>')
    expect(text).toContain(
      `/MediaBox [0 0 ${fmt(pageFormatSize('a4').width)} ${fmt(pageFormatSize('a4').height)}]`,
    )
    // Flate-compressed content streams with valid zlib magic bytes.
    const headerLines = [...text.matchAll(/\d+ 0 obj\n<< \/Length \d+ \/Filter \/FlateDecode >>\nstream\n/g)]
    expect(headerLines.length).toBe(pages)
    for (const match of headerLines) {
      const streamStart = match.index! + match[0].length
      const magic = new Uint8Array(bytes)[streamStart]
      expect(magic).toBe(0x78) // zlib CMF header for deflate windowsize
    }
  })

  it('is deterministic: two identical builds produce identical bytes', async () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
    const options = {
      config,
      chars,
      templateId: 'fm-basic-1',
      labelFontGlyphs: () => demoOutline(false),
    }
    const first = await buildTemplatePdf(options)
    const second = await buildTemplatePdf(options)
    expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true)
  })
})
