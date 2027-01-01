// Pure template-page geometry shared by the PDF writer (FM-PDF), the scan
// worker (FM-SCAN) and tests. All coordinates are page POINTS with a top-left
// origin and y growing DOWNWARD (screen/pdf top-left orientation); converting
// to PDF y-up space happens in the PDF writer only. No browser APIs here.
import type { PageFormat, TemplateConfig, TemplateLayout } from './types'

export const MM_TO_PT = 72 / 25.4

/** Portrait page sizes in points, measured off Calligraphr's real A4 template. */
export function pageFormatSize(format: PageFormat): { width: number; height: number } {
  if (format === 'a4') return { width: 595.28, height: 841.89 }
  return { width: 612, height: 792 }
}

// Namespaced template furniture (mm), measured from the Calligraphr template:
// header band under the top margin, footer strip reserved above the bottom
// margin, and ~10mm black fiducial squares in the page corners.
export const HEADER_BAND_MM = 14
export const FOOTER_STRIP_MM = 16
export const FIDUCIAL_SIZE_MM = 10
export const FIDUCIAL_INSET_MM = 5

/** Owner-agreed defaults: A4, Calligraphr's 8-column default, guide fractions from helplines_top. */
export const DEFAULT_TEMPLATE_CONFIG: TemplateConfig = {
  page: 'a4',
  columns: 8,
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
  footerText: 'Write every marked character. Keep all four corner markers untrimmed.',
  writingMode: 'outline', // W2-STROKE (older stored templates may omit it: reads as outline)
}

/** Full rows of cells that fit between the header band and the footer strip. */
export function rowsPerPage(config: TemplateConfig): number {
  const { height } = pageFormatSize(config.page)
  const reserved =
    (config.marginMm + HEADER_BAND_MM + config.marginMm + FOOTER_STRIP_MM) * MM_TO_PT
  const pitchY = (config.cellHeightMm + config.gapMm) * MM_TO_PT
  return Math.max(1, Math.floor((height - reserved) / pitchY))
}

function fiducialSquares(pageWidthPt: number, pageHeightPt: number): TemplateLayout['fiducials'] {
  const size = FIDUCIAL_SIZE_MM * MM_TO_PT
  const inset = FIDUCIAL_INSET_MM * MM_TO_PT
  const leftX = inset
  const rightX = pageWidthPt - inset - size
  const topY = inset
  const bottomY = pageHeightPt - inset - size
  // One set per page; every page mirrors the same 4 corners.
  return [
    { x: leftX, y: topY, size },
    { x: rightX, y: topY, size },
    { x: leftX, y: bottomY, size },
    { x: rightX, y: bottomY, size },
  ]
}

/**
 * Layout of the template grid across pages. `charCount` (total catalog-filtered
 * characters to write) determines the page count; pass 0 for a single page of
 * empty slot geometry. Deterministic: no randomness, no browser APIs.
 */
export function computeTemplateLayout(
  config: TemplateConfig,
  charCount = 0,
): TemplateLayout {
  const { width: pageWidthPt, height: pageHeightPt } = pageFormatSize(config.page)
  const cellWPt = config.cellWidthMm * MM_TO_PT
  const cellHPt = config.cellHeightMm * MM_TO_PT
  const gapPt = config.gapMm * MM_TO_PT
  const marginPt = config.marginMm * MM_TO_PT

  const rows = rowsPerPage(config)
  const perPage = config.columns * rows
  const pages = charCount > 0 ? Math.max(1, Math.ceil(charCount / perPage)) : 1

  // Horizontal pitch: the natural cell+gap pitch when it fits the content box,
  // otherwise a fitted pitch so the row always stays inside the margins.
  const availableWPt = pageWidthPt - 2 * marginPt
  const naturalPitchXPt = cellWPt + gapPt
  const fittingPitchXPt =
    config.columns > 1 ? (availableWPt - cellWPt) / (config.columns - 1) : naturalPitchXPt
  const pitchXPt = Math.min(naturalPitchXPt, fittingPitchXPt)
  const pitchYPt = cellHPt + gapPt

  const gridTopPt = marginPt + HEADER_BAND_MM * MM_TO_PT
  const cells: TemplateLayout['cells'] = []
  let emitted = 0
  for (let page = 0; page < pages; page += 1) {
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < config.columns; col += 1) {
        if (charCount > 0 && emitted >= charCount) break
        cells.push({
          x: marginPt + col * pitchXPt,
          y: gridTopPt + row * pitchYPt,
          w: cellWPt,
          h: cellHPt,
          page,
          row,
          col,
        })
        emitted += 1
      }
      if (charCount > 0 && emitted >= charCount) break
    }
  }

  const footerY = pageHeightPt - (config.marginMm + FOOTER_STRIP_MM / 2) * MM_TO_PT
  return {
    pageWidthPt,
    pageHeightPt,
    fiducials: fiducialSquares(pageWidthPt, pageHeightPt),
    cells,
    footer: { x: marginPt, y: footerY },
  }
}

/**
 * Assign characters to template cells page by page, top-left first.
 * Returns one entry per PAGE; every cell in the result is complete (never
 * truncated by a page boundary) and carries its assigned character.
 */
export function paginateCells(
  config: TemplateConfig,
  chars: string[],
): Array<Array<{ cell: TemplateLayout['cells'][number]; char: string }>> {
  const layout = computeTemplateLayout(config, chars.length)
  const perPage = config.columns * rowsPerPage(config)
  const pages: Array<Array<{ cell: TemplateLayout['cells'][number]; char: string }>> = []
  layout.cells.forEach((cell, index) => {
    const pageIndex = Math.floor(index / perPage)
    while (pages.length <= pageIndex) pages.push([])
    pages[pageIndex]!.push({ cell, char: chars[index] ?? '' })
  })
  return pages
}

// ------------------------------------------------------------ W3-LIGA-KIT ----
//
// Ligature cells: the template sequence continues with EXTRA WIDE cells, one
// per pending ligature sequence, rendered EXACTLY AFTER the character cells.
// A ligature cell is a character-cell-like box whose WIDTH is
// sequence.length * cellWidthMm capped at the page usable width (so a long
// sequence never truncates: a capped cell always fits an empty row), the
// HEIGHT/guides/borders/fiducial furniture stay identical to character cells,
// and the scan worker identifies them through the sequence the caller passes
// along (ScanPageCell.ligatureSequence + rect).
//
// `computeTemplateLayout` / `paginateCells` above are intentionally UNCHANGED
// (same signature, same output): character cells keep their byte-identical
// geometry for identical inputs. Ligature cells get their own parallel
// pagination here (the second option of LANE-W3-LIGA-KIT item 3).

/** One wide ligature cell laid out on a template page (points, y-down). */
export type LigatureCellEntry = {
  cell: { x: number; y: number; w: number; h: number; page: number; row: number; col: number }
  sequence: string
}

/**
 * Width of one ligature cell in page points: sequence.length * cellWidthMm,
 * capped at the page's usable width (inside both margins). Capped cells fill
 * whole rows, so a sequence is never truncated horizontally.
 */
export function ligatureCellWidthPt(config: TemplateConfig, sequence: string): number {
  const { width: pageWidthPt } = pageFormatSize(config.page)
  const availableWPt = pageWidthPt - 2 * config.marginMm * MM_TO_PT
  return Math.min(sequence.length * config.cellWidthMm * MM_TO_PT, availableWPt)
}

/**
 * Lay the ligature cells out page by page, starting on the ROW AFTER the last
 * character row (character cells keep their positions untouched; no overlap
 * by construction). Inside a ligature row cells stack left to right;
 * a sequence that does not fit the remaining row width takes the next row,
 * and when a page's rows run out, the next page. Empty rows/pages that carry
 * no ligature cell return empty groups so callers can merge by page index
 * with paginateCells. Deterministic: no randomness, no browser APIs.
 */
export function paginateLigatureCells(
  config: TemplateConfig,
  sequences: string[],
  charCount: number,
): Array<Array<LigatureCellEntry>> {
  if (sequences.length === 0) return []

  const { width: pageWidthPt } = pageFormatSize(config.page)
  const cellHPt = config.cellHeightMm * MM_TO_PT
  const gapPt = config.gapMm * MM_TO_PT
  const marginPt = config.marginMm * MM_TO_PT
  const rows = rowsPerPage(config)
  const gridTopPt = marginPt + HEADER_BAND_MM * MM_TO_PT
  const pitchYPt = cellHPt + gapPt

  // Start AFTER the last character row (same page when it still has rows).
  // charCount == 0 means "no character cells at all" (computeTemplateLayout
  // renders a full empty slot grid for 0 - it must not move ligature cells
  // past a phantom last row).
  const charLayout = charCount > 0 ? computeTemplateLayout(config, charCount) : null
  let page = 0
  let row = 0
  const lastCharCell = charLayout && charLayout.cells.length > 0
    ? charLayout.cells[charLayout.cells.length - 1]
    : null
  if (lastCharCell) {
    if (lastCharCell.row + 1 < rows) {
      page = lastCharCell.page
      row = lastCharCell.row + 1
    } else {
      page = lastCharCell.page + 1
      row = 0
    }
  }

  const placements: LigatureCellEntry[] = []
  for (const sequence of sequences) {
    const w = ligatureCellWidthPt(config, sequence)
    // The cap above guarantees an EMPTY row always fits the cell (no
    // truncation, never wider than the content box), so the row advance here
    // can never loop forever.
    if (!(row < rows)) {
      page += 1
      row = 0
    }
    // Width consumed in this row so far (left margin when the row is fresh).
    const rowCells = placements.filter((other) => other.cell.page === page && other.cell.row === row)
    let consumed =
      rowCells.length === 0
        ? marginPt
        : Math.max(...rowCells.map((other) => other.cell.x + other.cell.w)) + gapPt
    if (consumed + w > pageWidthPt - marginPt) {
      // Does not fit this row: its own row / next page as needed.
      row += 1
      if (row >= rows) {
        page += 1
        row = 0
      }
      consumed = marginPt
    }
    placements.push({
      cell: {
        x: consumed,
        y: gridTopPt + row * pitchYPt,
        w,
        h: cellHPt,
        page,
        row,
        col: rowCells.length,
      },
      sequence,
    })
  }

  // Group by page, spanning page 0..lastLigaturePage (empty groups for pages
  // without ligature cells keep the caller's per-page merge simple).
  const lastPage = Math.max(...placements.map((entry) => entry.cell.page))
  const pages: Array<Array<LigatureCellEntry>> = []
  for (let p = 0; p <= lastPage; p += 1) pages.push([])
  for (const { cell, sequence } of placements) {
    pages[cell.page]!.push({ cell, sequence })
  }
  return pages
}
