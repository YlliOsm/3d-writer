// FM-PDF: print-ready handwriting-template PDF writer.
//
// Hand-rolled minimal PDF 1.4 writer: header, catalog, page tree, per-page
// content streams (Flate-compressed whenever CompressionStream('deflate')
// exists, raw otherwise), xref table, trailer and a startxref pointer that
// lands at the real start of the xref table. Zero PDF dependencies.
//
// NO embedded fonts by design: every visible glyph (header title, per-cell char
// labels, footer templateId and the light hint letters) is drawn as vector
// outlines from opentype.js glyph Paths INJECTED by the caller. opentype.js is
// NEVER imported here; outlines arrive ready-made through the provider
// functions, which keeps this module headless-testable.
//
// NOTE: config.footerText is intentionally not drawn; no embedded fonts by
// design (approximating letterforms is forbidden). The footer strip renders a
// light separator line plus the templateId as outline text via the injected
// labelFontGlyphs provider.
//
// Coordinate contract: geometry.ts returns y-DOWN page points (top-left
// origin); THIS writer is the SINGLE place that converts to PDF y-UP space
// (pageTop = pageHeightPt).

import {
  computeTemplateLayout,
  HEADER_BAND_MM,
  MM_TO_PT,
  pageFormatSize,
  paginateCells,
  paginateLigatureCells,
} from './geometry'
import type { TemplateConfig, TemplateLayout } from './types'

// ------------------------------------------------------------- glyph outlines --

/**
 * Minimal structural copy of an opentype.js Path command (@types/opentype.js
 * `PathCommand`). Owned locally so this file never imports opentype.js: real
 * opentype.js Paths match this shape structurally and flow straight through.
 */
export type GlyphOutlineCommand =
  | { type: 'M'; x: number; y: number }
  | { type: 'L'; x: number; y: number }
  | { type: 'C'; x: number; y: number; x1: number; y1: number; x2: number; y2: number }
  | { type: 'Q'; x: number; y: number; x1: number; y1: number }
  | { type: 'Z' }

/** Minimal structural shape of an opentype.js Path. */
export type GlyphOutline = { commands: readonly GlyphOutlineCommand[] }

/** Outline providers injected by the caller (opentype.js lives there, not here). */
export type OutlineProviders = {
  /** Real glyph outlines for header/labels/footer; null -> fallback ticks / nothing. */
  labelFontGlyphs?: ((char: string) => GlyphOutline | null) | null
  /** Hint-letter outlines; null -> no hint letter drawn. */
  hintGlyphPaths?: ((char: string) => GlyphOutline | null) | null
  /** Header + footer title rendered as outlines via labelFontGlyphs. */
  titleText?: string
}

// ------------------------------------------------------ quadratic -> cubic -----

/**
 * Standard symmetric quadratic-to-cubic bezier conversion: each cubic control
 * point sits exactly 2/3 of the way from its endpoint toward the quad control
 * point. Returns the two control points for the replacement
 * `x1c y1c x2c y2c x y c` (segment starting on the quad's start point).
 */
export function quadToCubic(
  x0: number,
  y0: number,
  qx: number,
  qy: number,
  x1: number,
  y1: number,
): { x1c: number; y1c: number; x2c: number; y2c: number } {
  return {
    x1c: x0 + (2 / 3) * (qx - x0),
    y1c: y0 + (2 / 3) * (qy - y0),
    x2c: x1 + (2 / 3) * (qx - x1),
    y2c: y1 + (2 / 3) * (qy - y1),
  }
}

// ------------------------------------------------------------- number format ---

/**
 * Fixed 3-decimal rounding, trailing zeros dropped -> deterministic tokens like
 * '0.5' or '14.173'. Avoids '-0'.
 */
export function fmt(n: number): string {
  const rounded = Math.round(n * 1000) / 1000
  return String(rounded === 0 ? 0 : rounded)
}

const pt = fmt

// ------------------------------------------------------------ outline scaling --

/**
 * Endpoint bounding box of an outline in FONT units (y grows UP from the
 * baseline; 0 is the baseline). Only on-curve endpoints count, which matches
 * opentype.js Glyph's yMax/yMin closely enough for template scaling.
 */
function outlineBox(outline: GlyphOutline): {
  minX: number
  minY: number
  maxX: number
  maxY: number
} {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const cmd of outline.commands) {
    if (cmd.type === 'Z') continue
    const points: Array<[number, number]> = [[cmd.x, cmd.y]]
    if (cmd.type === 'C') {
      points.push([cmd.x1, cmd.y1], [cmd.x2, cmd.y2])
    } else if (cmd.type === 'Q') {
      points.push([cmd.x1, cmd.y1])
    }
    for (const [px, py] of points) {
      if (px < minX) minX = px
      if (py < minY) minY = py
      if (px > maxX) maxX = px
      if (py > maxY) maxY = py
    }
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 }
  return { minX, minY, maxX, maxY }
}

/**
 * Emit PDF path operators for `outline` mapped into page space. Outline coords
 * are font units with y UP from the baseline, so:
 *   pageX  = originX      + ux * scale
 *   pageY(up) = baselineYPdf + uy * scale
 * Quadratic segments are converted to cubic beziers with the standard
 * symmetric formula (each endpoint -> control distance scaled by 2/3).
 * Fill applies the nonzero winding rule (`f`), which is what opentype.js
 * TrueType outlines are wound for; even-odd clips (`W*`) are intentionally not
 * used for fills. Dash patterns never appear here (only guide lines use them).
 */
function outlineOps(
  outline: GlyphOutline,
  originX: number,
  baselineYPdf: number,
  scale: number,
): string {
  const ops: string[] = []
  // Current on-curve point IN PAGE coordinates; needed for Q -> C conversion.
  let curX = originX
  let curY = baselineYPdf
  const toPage = (ux: number, uy: number): [number, number] => [
    originX + ux * scale,
    baselineYPdf + uy * scale,
  ]
  for (const cmd of outline.commands) {
    switch (cmd.type) {
      case 'M': {
        const [px, py] = toPage(cmd.x, cmd.y)
        ops.push(`${pt(px)} ${pt(py)} m`)
        curX = px
        curY = py
        break
      }
      case 'L': {
        const [px, py] = toPage(cmd.x, cmd.y)
        ops.push(`${pt(px)} ${pt(py)} l`)
        curX = px
        curY = py
        break
      }
      case 'C': {
        const [p1x, p1y] = toPage(cmd.x1, cmd.y1)
        const [p2x, p2y] = toPage(cmd.x2, cmd.y2)
        const [px, py] = toPage(cmd.x, cmd.y)
        ops.push(`${pt(p1x)} ${pt(p1y)} ${pt(p2x)} ${pt(p2y)} ${pt(px)} ${pt(py)} c`)
        curX = px
        curY = py
        break
      }
      case 'Q': {
        const c = quadToCubic(
          curX,
          curY,
          originX + cmd.x1 * scale,
          baselineYPdf + cmd.y1 * scale,
          originX + cmd.x * scale,
          baselineYPdf + cmd.y * scale,
        )
        const [px, py] = toPage(cmd.x, cmd.y)
        ops.push(`${pt(c.x1c)} ${pt(c.y1c)} ${pt(c.x2c)} ${pt(c.y2c)} ${pt(px)} ${pt(py)} c`)
        curX = px
        curY = py
        break
      }
      case 'Z':
        ops.push('h')
        break
    }
  }
  return ops.join('\n')
}

/**
 * Render a whole outline scaled so its bbox height maps onto
 * `targetHeightPt`, bottom of the box sitting on `baselineYPdf` (PDF y-up),
 * left of the box at `originX`. Degenerate (zero-height) outlines scale on
 * width instead.
 */
export function renderOutline(
  outline: GlyphOutline,
  originX: number,
  baselineYPdf: number,
  targetHeightPt: number,
): string {
  const box = outlineBox(outline)
  const rawHeight = box.maxY - box.minY
  const rawWidth = box.maxX - box.minX
  const scale =
    rawHeight > 0 ? targetHeightPt / rawHeight : rawWidth > 0 ? targetHeightPt / rawWidth : 0
  return outlineOps(
    outline,
    originX - box.minX * scale,
    baselineYPdf - box.minY * scale,
    scale,
  )
}

/** Width the outline occupies when scaled to `targetHeightPt` bbox height. */
export function outlineWidthPt(outline: GlyphOutline, targetHeightPt: number): number {
  const box = outlineBox(outline)
  const rawHeight = box.maxY - box.minY
  const rawWidth = box.maxX - box.minX
  const scale =
    rawHeight > 0 ? targetHeightPt / rawHeight : rawWidth > 0 ? targetHeightPt / rawWidth : 0
  return rawWidth * scale
}

// ------------------------------------------------------------------ y flip -----

/** The SINGLE y-up conversion place: top-down page pts -> PDF pts. */
export function pdfY(pageHeightPt: number, yDownPt: number): number {
  return pageHeightPt - yDownPt
}

// -------------------------------------------------------- content stream ops ---

// Style tokens (gray levels): fiducials black, cell borders medium gray, guides
// light gray, baseline darker, hints very light.
const FIDUCIAL_COLOR = '0 0 0 RG 0 0 0 rg'
const BORDER_COLOR = '0.5 0.5 0.5 RG'
const BASELINE_COLOR = '0.25 0.25 0.25 RG'
const GUIDE_COLOR = '0.65 0.65 0.65 RG'
const GUIDE_DASH = '[2 2] 0 d'
const DASH_RESET = '[] 0 d' // dash patterns ONLY for guide lines

const HEADER_TITLE_PT = 10
const FOOTER_TITLE_PT = 6
const LABEL_PT = 7
const LABEL_INSET_PT = 2

/** One filled black fiducial square, y-down rect converted into PDF space. */
function fiducialOp(fid: TemplateLayout['fiducials'][number], pageHeightPt: number): string {
  return `${pt(fid.x)} ${pt(pdfY(pageHeightPt, fid.y + fid.size))} ${pt(fid.size)} ${pt(fid.size)} re f`
}

/**
 * Per-cell char label: small outline from labelFontGlyphs at the cell's
 * top-left, or (glyph null) a small index number encoded as tick marks:
 * `Math.floor(index/10)`-wide tens bar on top, `index % 10` unit ticks below,
 * 2pt pitch. Filled/stroked gray; never empty.
 */
function labelOps(
  char: string,
  index: number,
  cell: TemplateLayout['cells'][number],
  pageHeightPt: number,
  providers: OutlineProviders,
): string {
  const x = cell.x + LABEL_INSET_PT
  // Baseline y-up: label top edge is cell top + inset, glyph box is LABEL_PT tall.
  const baselineYPdf = pdfY(pageHeightPt, cell.y + LABEL_INSET_PT + LABEL_PT)
  const outline = providers.labelFontGlyphs ? providers.labelFontGlyphs(char) : null
  if (outline) return `q\n${renderOutline(outline, x, baselineYPdf, LABEL_PT)}\nQ`

  const ops = ['0.5 0.5 0.5 RG', '0.75 w']
  const tens = Math.floor(index / 10)
  const units = index % 10
  if (tens > 0) {
    ops.push(
      `${pt(x)} ${pt(baselineYPdf + 4)} m ${pt(x + tens * 2)} ${pt(baselineYPdf + 4)} l S`,
    )
  }
  for (let t = 0; t < units; t += 1) {
    const ux = x + tens * 2 + t * 2
    ops.push(`${pt(ux)} ${pt(baselineYPdf + 2)} m ${pt(ux)} ${pt(baselineYPdf - 2)} l S`)
  }
  return ops.join('\n')
}

/**
 * Header band: the title as vector outlines from labelFontGlyphs (NOT text, no
 * embedded fonts); chars without an outline are skipped; with no provider at
 * all, nothing is drawn.
 */
function headerOps(
  config: TemplateConfig,
  layout: TemplateLayout,
  providers: OutlineProviders,
): string {
  const title = providers.titleText ?? ''
  if (!title || !providers.labelFontGlyphs) return ''
  // Title lives inside the header band, just above the first cell row.
  const gridTopPt = (config.marginMm + HEADER_BAND_MM) * MM_TO_PT
  const baselineYPdf = pdfY(layout.pageHeightPt, gridTopPt - 4)
  const ops = ['q', '0.2 0.2 0.2 rg']
  let x = layout.footer.x
  for (const ch of title) {
    const outline = providers.labelFontGlyphs(ch)
    if (!outline) continue
    const width = outlineWidthPt(outline, HEADER_TITLE_PT)
    ops.push(renderOutline(outline, x, baselineYPdf, HEADER_TITLE_PT))
    x += width <= 0 ? HEADER_TITLE_PT * 0.6 : width + HEADER_TITLE_PT * 0.2
  }
  ops.push('Q')
  return ops.join('\n')
}

/**
 * Footer strip: light separator line across the content width plus the
 * templateId as outline text (labelFontGlyphs). config.footerText is
 * intentionally not drawn; no embedded fonts by design.
 */
function footerOps(
  config: TemplateConfig,
  layout: TemplateLayout,
  providers: OutlineProviders,
): string {
  const yPdf = pdfY(layout.pageHeightPt, layout.footer.y)
  const rightPt = layout.pageWidthPt - config.marginMm * MM_TO_PT
  const ops = [
    '0.85 0.85 0.85 RG',
    '0.5 w',
    `${pt(layout.footer.x)} ${pt(yPdf)} m ${pt(rightPt)} ${pt(yPdf)} l S`,
  ]
  const title = providers.titleText ?? ''
  if (title && providers.labelFontGlyphs) {
    ops.push('q', '0.3 0.3 0.3 rg')
    let x = layout.footer.x
    for (const ch of title) {
      const outline = providers.labelFontGlyphs(ch)
      if (!outline) continue
      const width = outlineWidthPt(outline, FOOTER_TITLE_PT)
      ops.push(renderOutline(outline, x, pdfY(layout.pageHeightPt, layout.footer.y + 2), FOOTER_TITLE_PT))
      x += width <= 0 ? FOOTER_TITLE_PT * 0.6 : width + FOOTER_TITLE_PT * 0.2
    }
    ops.push('Q')
  }
  return ops.join('\n')
}

/**
 * Guide lines inside a cell; baseline solid + darker, thinner lighter dashed
 * siblings for x-height/ascender/descender (only when shown). Shared by
 * character cells and W3-LIGA-KIT ligature cells so both draw the exact same
 * furniture (the scan worker relies on this geometry).
 */
function guideOps(
  config: TemplateConfig,
  cell: { x: number; y: number; w: number; h: number },
  pageHeightPt: number,
): string {
  const { x, y, w, h } = cell
  const baselineYPdf = pdfY(pageHeightPt, y + config.guides.baseline * h)
  const ops = ['0.75 w', BASELINE_COLOR]
  ops.push(`${pt(x)} ${pt(baselineYPdf)} m ${pt(x + w)} ${pt(baselineYPdf)} l S`)
  const thin: Array<{ frac: number | undefined; show: boolean }> = [
    { frac: config.guides.xHeight, show: config.guides.showX },
    { frac: config.guides.ascender, show: config.guides.showAscender },
    { frac: config.guides.descender, show: config.guides.showDescender },
  ]
  for (const line of thin) {
    if (!line.show || line.frac === undefined) continue
    const yPdf = pdfY(pageHeightPt, y + line.frac * h)
    ops.push('0.25 w', GUIDE_COLOR, GUIDE_DASH)
    ops.push(`${pt(x)} ${pt(yPdf)} m ${pt(x + w)} ${pt(yPdf)} l S`)
    ops.push(DASH_RESET)
  }
  return ops.join('\n')
}

/** Hint fill gray token: 1 - config.hint.gray (same light style as chars). */
function hintFillGray(config: TemplateConfig): string {
  const gray = fmt(1 - config.hint.gray)
  return `${gray} ${gray} ${gray} rg`
}

/**
 * One hint outline drawn inside a cell on the baseline, scaled to the cell's
 * x-height band and laid out either centered (`center`, character-cell style)
 * or LEFT-ALIGNED on the inset (`left`, W3-LIGA-KIT ligature-sequence hint).
 * Returns the outline path operators (caller wraps in q/Q + fill token).
 */
function hintOutlineOps(
  outline: GlyphOutline,
  cell: { x: number; y: number; w: number; h: number },
  baselineYPdf: number,
  xHeightFrac: number,
  align: 'center' | 'left',
): string {
  const box = outlineBox(outline)
  const rawHeight = box.maxY - box.minY
  const rawWidth = box.maxX - box.minX
  const xHeightBandPt = Math.max(0, xHeightFrac * cell.h)
  const scale =
    rawHeight > 0 ? xHeightBandPt / rawHeight : rawWidth > 0 ? xHeightBandPt / rawWidth : 0
  const widthPt = rawWidth * scale
  const hintX = align === 'center' ? cell.x + (cell.w - widthPt) / 2 : cell.x + LABEL_INSET_PT
  return outlineOps(
    outline,
    hintX - box.minX * scale,
    baselineYPdf - box.minY * scale,
    scale,
  )
}

/**
 * W3-LIGA-KIT: per-ligature-cell furniture - the same gray border + guide
 * lines as a character cell, a sequence label at the top-left (outline or
 * tick-mark fallback like char labels) and the sequence TEXT as a
 * LEFT-ALIGNED baseline hint in the character-hint style so the user knows
 * what to write in the wide cell. The hint renders whenever an outline
 * provider can draw it (ligature cells are meaningless without knowing the
 * sequence - LANE-W3-LIGA-KIT "Every ligature cell's hint line renders the
 * sequence TEXT"); character-cell hints remain gated on config.hint.enabled
 * and their stream is byte-unchanged.
 */
export function ligatureCellOps(
  config: TemplateConfig,
  sequence: string,
  index: number,
  cell: TemplateLayout['cells'][number],
  pageHeightPt: number,
  providers: OutlineProviders,
): string {
  const { x, y, w, h } = cell
  const ops: string[] = []
  ops.push('0.5 w', BORDER_COLOR, `${pt(x)} ${pt(pdfY(pageHeightPt, y + h))} ${pt(w)} ${pt(h)} re S`)
  ops.push(guideOps(config, cell, pageHeightPt))
  ops.push(labelOps(sequence, index, cell, pageHeightPt, providers))

  // Sequence text hint: every sequence char drawn left-aligned on the
  // baseline, scaled to the x-height band, char after char (like the char
  // hint, light gray filled).
  if (providers.hintGlyphPaths) {
    const xHeightFrac = config.guides.xHeight ?? 0.4
    const baselineYPdf = pdfY(pageHeightPt, y + config.guides.baseline * h)
    let cursorX = x
    const draws: string[] = []
    let drewAny = false
    for (const ch of sequence) {
      const outline = providers.hintGlyphPaths(ch)
      if (outline) {
        const box = outlineBox(outline)
        const rawWidth = box.maxX - box.minX
        const opsForChar = hintOutlineOps(
          outline,
          { x: cursorX, y: cell.y, w: cell.w, h: cell.h },
          baselineYPdf,
          xHeightFrac,
          'left',
        )
        draws.push(opsForChar)
        drewAny = true
        // advance by the DRAWN width plus tracking so the sequence reads as
        // separate letters (hintOutlineOps adds the label inset for 'left')
        const bandPt = Math.max(0, xHeightFrac * h)
        const scale = rawWidth > 0 ? bandPt / (box.maxY - box.minY || 1) : 0
        cursorX += Math.max(rawWidth * scale, bandPt * 0.2) + bandPt * 0.35
      }
    }
    if (drewAny) {
      ops.push('q', hintFillGray(config), ...draws, 'f', 'Q')
    }
  }
  return ops.join('\n')
}

/** Per-cell furniture: gray border, guide lines, char label, hint letter. */
function cellOps(
  config: TemplateConfig,
  char: string,
  index: number,
  cell: TemplateLayout['cells'][number],
  pageHeightPt: number,
  providers: OutlineProviders,
): string {
  const { x, y, w, h } = cell
  const ops: string[] = []

  // Light-gray rect border (~0.5pt stroke).
  ops.push('0.5 w', BORDER_COLOR, `${pt(x)} ${pt(pdfY(pageHeightPt, y + h))} ${pt(w)} ${pt(h)} re S`)

  // Guide lines inside the cell; baseline solid + darker, thinner lighter
  // dashed siblings for x-height/ascender/descender (only when shown).
  ops.push(guideOps(config, cell, pageHeightPt))

  // Char label (top-left).
  ops.push(labelOps(char, index, cell, pageHeightPt, providers))

  // Hint letter: config.hint.enabled -> hintGlyphPaths(char) outline centered
  // on the baseline across the cell width, scaled to the cell's x-height band,
  // rendered as a light gray FILLED outline, fill gray = 1 - config.hint.gray.
  if (config.hint.enabled && providers.hintGlyphPaths) {
    const outline = providers.hintGlyphPaths(char)
    if (outline) {
      const baselineYPdf = pdfY(pageHeightPt, y + config.guides.baseline * h)
      ops.push(
        'q',
        hintFillGray(config),
        hintOutlineOps(
          outline,
          cell,
          baselineYPdf,
          config.guides.baseline - (config.guides.xHeight ?? 0.4),
          'center',
        ),
        'f', // nonzero winding fill (even-odd raw fallback keeps glyph counters on TrueType outlines)
        'Q',
      )
    }
  }
  return ops.join('\n')
}

/**
 * PURE, synchronous content stream for page `page` (uncompressed). `chars` is
 * the FULL catalog aligned by index with layout.cells (same contract as
 * paginateCells); cells for other pages are simply not drawn. Returns a plain
 * string so tests can assert real tokens without any async compression.
 */
export function renderContentStream(
  config: TemplateConfig,
  chars: string[],
  layout: TemplateLayout,
  page: number,
  providers: OutlineProviders = {},
): string {
  const ops: string[] = []
  // Fiducial squares on EVERY page: 4 filled black corner rects.
  ops.push(FIDUCIAL_COLOR)
  for (const fid of layout.fiducials) ops.push(fiducialOp(fid, layout.pageHeightPt))
  // Header title outlines.
  ops.push(headerOps(config, layout, providers))
  // Footer strip.
  ops.push(footerOps(config, layout, providers))
  layout.cells.forEach((cell, index) => {
    if (cell.page !== page) return
    ops.push(cellOps(config, chars[index] ?? '', index, cell, layout.pageHeightPt, providers))
  })
  return ops.join('\n')
}

/**
 * W3-LIGA-KIT: PURE synchronous content-stream segment for the WIDE ligature
 * cells of one template page (uncompressed; callers append it AFTER
 * renderContentStream's output so the stream order is: furniture, character
 * cells, ligature cells). `entries` is that page's slice from
 * geometry.paginateLigatureCells. Every cell carries the sequence label
 * (outline or tick fallback) plus the sequence TEXT as a left-aligned
 * baseline hint. Character-cell streams and their order are untouched.
 */
export function renderLigatureCellsStream(
  config: TemplateConfig,
  entries: ReadonlyArray<{ cell: TemplateLayout['cells'][number]; sequence: string }>,
  page: number,
  providers: OutlineProviders = {},
  indexOffset = 0,
): string {
  if (entries.length === 0) return ''
  const ops: string[] = []
  entries.forEach((entry, withinPage) => {
    if (entry.cell.page !== page) return
    ops.push(ligatureCellOps(config, entry.sequence, indexOffset + withinPage, entry.cell, pageFormatSize(config.page).height, providers))
  })
  return ops.join('\n')
}

// ----------------------------------------------------------------- compression -

/** Flate-compress via CompressionStream('deflate') when available, else raw. */
export async function deflateBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const Ctor = (globalThis as { CompressionStream?: unknown }).CompressionStream
  if (typeof Ctor !== 'function') return bytes
  try {
    const transform = new (Ctor as unknown as new (
      format: string,
    ) => TransformStream<Uint8Array, Uint8Array>)('deflate')
    // Feed the bytes through an explicit ReadableStream: Blob#stream() can be a
    // different stream implementation than CompressionStream (e.g. in test
    // environments where Blob is a DOM shim), which breaks pipeThrough.
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    const reader = source.pipeThrough(transform).getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
    const out = new Uint8Array(total)
    let cursor = 0
    for (const chunk of chunks) {
      out.set(chunk, cursor)
      cursor += chunk.byteLength
    }
    return out
  } catch {
    return bytes
  }
}

// --------------------------------------------------------------------- PdfDoc --

/**
 * Byte-exact minimal PDF 1.4 builder. Object ids: 1 = catalog, 2 = pages tree,
 * then per page a Page dict (odd ids from 3) and its Contents stream (even ids
 * from 4). Content streams are Flate-compressed when CompressionStream exists
 * (async helper), otherwise written raw (no /Filter).
 */
export class PdfDoc {
  private readonly pages: string[] = []
  private readonly pageWidthPt: number
  private readonly pageHeightPt: number

  constructor(pageWidthPt: number, pageHeightPt: number) {
    this.pageWidthPt = pageWidthPt
    this.pageHeightPt = pageHeightPt
  }

  /** Queue one page; `content` is the plain (uncompressed) stream content. */
  addPage(content: string): void {
    this.pages.push(content)
  }

  /** Serialize the complete PDF byte sequence. */
  async finish(): Promise<Uint8Array> {
    const pageCount = this.pages.length

    const parts: Uint8Array[] = []
    const offsets: number[] = []
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
    const push = (part: string | Uint8Array): void => {
      parts.push(typeof part === 'string' ? enc(part) : part)
    }
    const lengthSoFar = (): number => parts.reduce((sum, part) => sum + part.byteLength, 0)

    push('%PDF-1.4\n%FM-PDF\n')
    push('\n')

    offsets[1] = lengthSoFar()
    push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')

    offsets[2] = lengthSoFar()
    const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i * 2} 0 R`).join(' ')
    push(`2 0 obj\n<< /Type /Pages /Count ${pageCount} /Kids [${pageCount > 0 ? ` ${kids} ` : ''}] >>\nendobj\n`)

    for (let i = 0; i < pageCount; i += 1) {
      const pageObjId = 3 + i * 2
      const contentObjId = pageObjId + 1
      const raw = new TextEncoder().encode(this.pages[i]!)
      const stream = await deflateBytes(raw)
      // deflateBytes returns the SAME buffer when compression is unavailable.
      const filterSpec = stream !== raw ? ' /Filter /FlateDecode' : ''
      offsets[pageObjId] = lengthSoFar()
      push(
        `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pt(this.pageWidthPt)} ${pt(this.pageHeightPt)}] /Resources << >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
      )
      offsets[contentObjId] = lengthSoFar()
      push(`${contentObjId} 0 obj\n<< /Length ${stream.byteLength}${filterSpec} >>\nstream\n`)
      push(stream)
      push('\nendstream\nendobj\n')
    }

    const startxref = lengthSoFar()
    push('xref\n')
    const total = 2 + pageCount * 2
    push(`0 ${total + 1}\n0000000000 65535 f \n`)
    for (let id = 1; id <= total; id += 1) {
      push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`)
    }
    push(`trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`)

    const out = new Uint8Array(lengthSoFar())
    let cursor = 0
    for (const part of parts) {
      out.set(part, cursor)
      cursor += part.byteLength
    }
    return out
  }
}

// ------------------------------------------------------------ buildTemplatePdf -

export type BuildTemplatePdfOptions = {
  config: TemplateConfig
  chars: string[]
  templateId: string
  /**
   * W3-LIGA-KIT: pending ligature sequences. When present, WIDE ligature
   * cells (one per sequence, sequence.length * cellWidthMm capped at the
   * usable page width) are appended AFTER the character cells across as many
   * pages as they need, each with its sequence label + sequence-text hint.
   */
  ligatures?: string[]
  /** opentype.js Path | null provider (structural type; NO opentype.js import here). */
  labelFontGlyphs?: (char: string) => GlyphOutline | null
  hintGlyphPaths?: (char: string) => GlyphOutline | null
}

export type BuiltTemplatePdf = { bytes: ArrayBuffer; pages: number }

/**
 * Full print-ready template PDF: every page carries fiducial squares, the
 * header template title as outlines, one gray-bordered cell per character with
 * guide lines, a char label (outline or tick-mark fallback) and (when
 * config.hint.enabled) a light hint letter, plus the footer strip with the
 * templateId. Page count follows geometry.paginateCells. With `ligatures`
 * (W3-LIGA-KIT) the wide ligature cells from geometry.paginateLigatureCells
 * follow the character cells and can extend the page count.
 */
export async function buildTemplatePdf(
  options: BuildTemplatePdfOptions,
): Promise<BuiltTemplatePdf> {
  const { config, chars, templateId, ligatures, labelFontGlyphs, hintGlyphPaths } = options
  const layout = computeTemplateLayout(config, chars.length)
  const perPageGroups = paginateCells(config, chars)
  const ligatureGroups = paginateLigatureCells(config, ligatures ?? [], chars.length)
  const providers: OutlineProviders = {
    labelFontGlyphs,
    hintGlyphPaths,
    titleText: templateId,
  }
  const doc = new PdfDoc(layout.pageWidthPt, layout.pageHeightPt)
  const pages = Math.max(perPageGroups.length, ligatureGroups.length)
  for (let page = 0; page < pages; page += 1) {
    const charStream = renderContentStream(config, chars, layout, page, providers)
    const ligatureStream = (ligatureGroups[page] ?? []).length > 0
      ? renderLigatureCellsStream(config, ligatureGroups[page]!, page, providers, chars.length)
      : ''
    doc.addPage(
      [charStream, ligatureStream].filter((part) => part.length > 0).join('\n'),
    )
  }
  const bytes = await doc.finish()
  return {
    bytes: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
    pages,
  }
}
