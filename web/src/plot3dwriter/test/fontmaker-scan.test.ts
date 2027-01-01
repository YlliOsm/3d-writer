// FM-SCAN gate tests: pure imageProc transforms + the geometry cooperation
// through runScanStages. Headless only (vitest runs in node; web workers are
// NOT spawnable here) - the worker file just composes these pure helpers with
// the scanApi wrapper, so per the lane brief we test imageProc + the
// geometry-coop ONLY and leave canvas/worker glue untested in node.
import { describe, expect, it } from 'vitest'

import {
  NEED_FIDUCIALS_ERROR,
  SCAN_EMPTY_CELL_INK_PX,
  detectFiducials,
  extractCellInk,
  fiducialCenterTargets,
  otsuThreshold,
  runScanStages,
  thresholdAdaptive,
  toGray,
  warpToPage,
  warpedPageScale,
  warpedPageSize,
} from '../lib/fontmaker/imageProc'
import {
  computeTemplateLayout,
  paginateCells,
  pageFormatSize,
} from '../lib/fontmaker/geometry'
import type { ScanPageCell } from '../lib/fontmaker/imageProc'
import type { ScanProgressMessage } from '../lib/fontmaker/imageProc'
import type { TemplateConfig } from '../lib/fontmaker/types'

// ------------------------------------------------------------- fixtures ---

function blankGray(width: number, height: number, value = 245): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height).fill(value)
}

/** Binary 0/1 Otsu mask (0 = paper, 1 = ink) as consumed by extractCellInk. */
function blankMask(width: number, height: number): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height)
}

/** Fill an inclusive rect in a flat gray buffer. */
function fillRect(
  gray: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  value: number,
): void {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) gray[y * width + x] = value
  }
}

function meanRegion(
  gray: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let total = 0
  let count = 0
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      total += gray[y * width + x]!
      count += 1
    }
  }
  return total / count
}

/** Expand a gray buffer to RGBA (opaque) for runScanStages' image payload. */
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

/** Mean brightness of an ink mask region (mask values 0/1). */
function inkRatio(mask: Uint8ClampedArray): number {
  let ink = 0
  for (let i = 0; i < mask.length; i += 1) if (mask[i]) ink += 1
  return ink / mask.length
}

// ---------------------------------------------------------------- fiducials

describe('detectFiducials', () => {
  // synthetic 400x560 "a4-aspect" page with 4 dark corner squares of side 14
  const FID_W = 400
  const FID_H = 560
  const SIDE = 14

  function fixture(squares: Array<'nw' | 'ne' | 'sw' | 'se'>, withDecoys = true): {
    gray: Uint8ClampedArray
    centers: Record<string, { x: number; y: number }>
  } {
    const gray = blankGray(FID_W, FID_H)
    const centers: Record<string, { x: number; y: number }> = {}
    const place = (key: 'nw' | 'ne' | 'sw' | 'se', x: number, y: number): void => {
      if (!squares.includes(key)) return
      fillRect(gray, FID_W, x, y, x + SIDE - 1, y + SIDE - 1, 25)
      centers[key] = { x: x + SIDE / 2, y: y + SIDE / 2 }
    }
    place('nw', 10, 10)
    place('ne', FID_W - 10 - SIDE, 10)
    place('sw', 10, FID_H - 10 - SIDE)
    place('se', FID_W - 10 - SIDE, FID_H - 10 - SIDE)
    if (withDecoys && squares.length > 0) {
      // decoys a detector must reject: a thin full-width line (printed guide
      // or rule) and an oversized dark block
      fillRect(gray, FID_W, 0, 280, FID_W - 1, 282, 40)
      fillRect(gray, FID_W, 150, 120, 260, 210, 30)
    }
    return { gray, centers }
  }

  it('detects 4 corner squares in canonical [NW, NE, SW, SE] order and rejects decoys', () => {
    const { gray, centers } = fixture(['nw', 'ne', 'sw', 'se'])
    const points = detectFiducials(gray, FID_W, FID_H, SIDE)
    expect(points).toHaveLength(4)
    const expected = [centers.nw, centers.ne, centers.sw, centers.se]
    points.forEach((point, index) => {
      expect(Math.abs(point.x - expected[index]!.x)).toBeLessThanOrEqual(2)
      expect(Math.abs(point.y - expected[index]!.y)).toBeLessThanOrEqual(2)
    })
    // quadrant assignment: reading order NW NE SW SE
    expect(points[0]!.x).toBeLessThan(FID_W / 2)
    expect(points[0]!.y).toBeLessThan(FID_H / 2)
    expect(points[1]!.x).toBeGreaterThan(FID_W / 2)
    expect(points[1]!.y).toBeLessThan(FID_H / 2)
    expect(points[2]!.x).toBeLessThan(FID_W / 2)
    expect(points[2]!.y).toBeGreaterThan(FID_H / 2)
    expect(points[3]!.x).toBeGreaterThan(FID_W / 2)
    expect(points[3]!.y).toBeGreaterThan(FID_H / 2)
  })

  it('works with exactly 3 corners present (one dropped)', () => {
    for (const dropped of ['nw', 'ne', 'sw', 'se'] as const) {
      const keys = (['nw', 'ne', 'sw', 'se'] as const).filter((key) => key !== dropped)
      const { gray, centers } = fixture(keys)
      const points = detectFiducials(gray, FID_W, FID_H, SIDE)
      expect(points).toHaveLength(3)
      const expected = keys.map((key) => centers[key])
      points.forEach((point, index) => {
        const target = expected[index]!
        expect(Math.abs(point.x - target.x)).toBeLessThanOrEqual(2)
        expect(Math.abs(point.y - target.y)).toBeLessThanOrEqual(2)
      })
    }
  })

  it('rejects a page without corner markers with the exact spec error', () => {
    const gray = blankGray(FID_W, FID_H)
    try {
      detectFiducials(gray, FID_W, FID_H, SIDE)
      expect.unreachable('expected the fiducial scan to throw')
    } catch (error) {
      expect((error as Error).message).toBe(NEED_FIDUCIALS_ERROR)
    }
  })

  it('rejects a single stray square (below the 3-corner minimum)', () => {
    const { gray } = fixture(['nw'])
    try {
      detectFiducials(gray, FID_W, FID_H, SIDE)
      expect.unreachable('expected the fiducial scan to throw')
    } catch (error) {
      expect((error as Error).message).toBe(NEED_FIDUCIALS_ERROR)
    }
  })
})

// -------------------------------------------------------------------- warp

describe('warpToPage', () => {
  // small synthetic "a4-portrait" page: page pts (0..120) x (0..170)
  const PAGE_W = 120
  const PAGE_H = 170
  const RAW_F = 2.5 // flat scan resolution: raw px per page point
  const RAW_W = PAGE_W * RAW_F // 300
  const RAW_H = PAGE_H * RAW_F // 425
  const MM = 72 / 25.4
  const FID_PT = 10 * MM // fiducial side in points (geometry constant)
  const INSET_PT = 5 * MM // fiducial inset in points
  const INK = 30
  const PAPER = 240

  /**
   * Flat (undistorted) photo of the synthetic page rendered at RAW_F px/pt:
   * 4(or fewer) fiducial squares + straight "pen strokes" whose page-space
   * geometry the warp must recover.
   */
  function flatPage(fiducialCount: 4 | 3 | 0): Uint8ClampedArray {
    const gray = blankGray(RAW_W, RAW_H, PAPER)
    const inSq = (u: number, v: number, x: number, y: number): boolean =>
      u >= x && u < x + FID_PT && v >= y && v < y + FID_PT
    const squareTopLeft = {
      nw: { x: INSET_PT, y: INSET_PT },
      ne: { x: PAGE_W - INSET_PT - FID_PT, y: INSET_PT },
      sw: { x: INSET_PT, y: PAGE_H - INSET_PT - FID_PT },
      se: { x: PAGE_W - INSET_PT - FID_PT, y: PAGE_H - INSET_PT - FID_PT },
    }
    // pen strokes: horizontal bar y [60,63]pt x [23,73]pt and vertical bar
    // x [23,26]pt y [66,117]pt ("straight lines near cell borders")
    const inStroke = (u: number, v: number): boolean =>
      (v >= 60 && v < 63 && u >= 23 && u < 73) || (u >= 23 && u < 26 && v >= 66 && v < 117)
    for (let y = 0; y < RAW_H; y += 1) {
      for (let x = 0; x < RAW_W; x += 1) {
        const u = x / RAW_F
        const v = y / RAW_F
        let value = PAPER
        if (inStroke(u, v)) value = INK
        if (fiducialCount >= 4 && inSq(u, v, squareTopLeft.nw.x, squareTopLeft.nw.y)) value = INK
        if (fiducialCount >= 1 && inSq(u, v, squareTopLeft.ne.x, squareTopLeft.ne.y)) value = INK
        if (fiducialCount >= 3 && inSq(u, v, squareTopLeft.sw.x, squareTopLeft.sw.y)) value = INK
        if (fiducialCount >= 2 && inSq(u, v, squareTopLeft.se.x, squareTopLeft.se.y)) value = INK
        gray[y * RAW_W + x] = value
      }
    }
    return gray
  }

  const s = warpedPageScale({ w: PAGE_W, h: PAGE_H })

  function assertWarpedStrokes(gray: Uint8ClampedArray): void {
    const pts = detectFiducials(gray, RAW_W, RAW_H, FID_PT * RAW_F)
    const warped = warpToPage(gray, RAW_W, RAW_H, pts, { w: PAGE_W, h: PAGE_H })
    expect(warped.width).toBe(warpedPageSize({ w: PAGE_W, h: PAGE_H }).width)
    expect(warped.height).toBe(warpedPageSize({ w: PAGE_W, h: PAGE_H }).height)
    // horizontal stroke occupies page pts y [60,63] -> dst rows [60s, 63s];
    // sample well inside it and inside paper next to both strokes
    const dark = meanRegion(warped.data, warped.width, Math.round(30 * s), Math.round(60.6 * s), Math.round(70 * s), Math.round(62.4 * s))
    const paper = meanRegion(warped.data, warped.width, Math.round(50 * s), Math.round(66 * s), Math.round(70 * s), Math.round(80 * s))
    expect(dark).toBeLessThan(100)
    expect(paper).toBeGreaterThan(200)
  }

  it('unwraps a flat 4-corner scan so straight pen strokes land dark on paper', () => {
    assertWarpedStrokes(flatPage(4))
  })

  it('falls back to the documented APPROXIMATE affine fit with 3 corners', () => {
    // on a flat photo the affine 3-point fit is exact for the strokes
    assertWarpedStrokes(flatPage(3))
  })

  it('warp destination density follows 3x page width on the long side', () => {
    // a4: long side = 3 x 595.28pt = 1785.84 -> ~1785/1786 px
    const a4 = warpedPageSize({ w: pageFormatSize('a4').width, h: pageFormatSize('a4').height })
    expect(a4.height).toBeGreaterThanOrEqual(1785)
    expect(a4.height).toBeLessThanOrEqual(1787)
    expect(a4.width / a4.height).toBeCloseTo(595.28 / 841.89, 3)
    const letter = warpedPageSize({ w: pageFormatSize('letter').width, h: pageFormatSize('letter').height })
    expect(letter.height).toBe(Math.round(3 * 612))
    // the scale factor is uniform: pt -> px identical on both axes
    expect(warpedPageScale({ w: PAGE_W, h: PAGE_H })).toBeCloseTo((3 * PAGE_W) / PAGE_H, 12)
  })

  it('maps detected fiducial centers onto the geometry fiducial centers', () => {
    // the warp counterpart targets must equal computeTemplateLayout's printed
    // square centers (y-down), scaled by warpedPageScale
    const layout = computeTemplateLayout({ ...DEFAULT_A4_CONFIG }, 0)
    const targets = fiducialCenterTargets({
      w: pageFormatSize('a4').width,
      h: pageFormatSize('a4').height,
    })
    const s4 = warpedPageScale({ w: pageFormatSize('a4').width, h: pageFormatSize('a4').height })
    const printed = layout.fiducials.map((fid) => ({
      x: (fid.x + fid.size / 2) * s4,
      y: (fid.y + fid.size / 2) * s4,
    }))
    const targetList = [targets.nw, targets.ne, targets.sw, targets.se].map((t) => ({
      x: t.x * s4,
      y: t.y * s4,
    }))
    printed.forEach((point, index) => {
      const target = targetList[index]!
      expect(Math.abs(point.x - target.x)).toBeLessThan(1e-9)
      expect(Math.abs(point.y - target.y)).toBeLessThan(1e-9)
    })
  })

  it('throws for missing corner data', () => {
    const aspect = { w: PAGE_W, h: PAGE_H }
    try {
      warpToPage(blankGray(10, 10), 10, 10, [{ x: 1, y: 1 }], aspect)
      expect.unreachable('expected warpToPage to throw')
    } catch (error) {
      expect((error as Error).message).toBe(NEED_FIDUCIALS_ERROR)
    }
  })
})

// -------------------------------------------------------------------- otsu

describe('otsu + adaptive thresholding', () => {
  it('bimodal histogram: otsu splits the two modes and the mask marks ink', () => {
    const gray = blankGray(64, 64, 230)
    fillRect(gray, 64, 10, 20, 50, 44, 27) // ~25% ink block
    const t = otsuThreshold(gray)
    expect(t).toBeGreaterThan(27)
    expect(t).toBeLessThan(230)
    const mask = thresholdAdaptive(gray)
    expect(inkRatio(mask)).toBeCloseTo(41 * 25 / (64 * 64), 3)
    // every block pixel is ink, every paper pixel is not
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const inside = x >= 10 && x <= 50 && y >= 20 && y <= 44
        expect(mask[y * 64 + x] === 1).toBe(inside)
      }
    }
  })

  it('flat histogram: documented safe failing threshold 0 and a blank mask', () => {
    const gray = blankGray(40, 40, 200)
    expect(otsuThreshold(gray)).toBe(0)
    const mask = thresholdAdaptive(gray)
    expect(inkRatio(mask)).toBe(0)
  })

  it('adaptive local mean recovers a rare dark blob that otsu cannot split', () => {
    // 25 dark pixels in 10000 (dominant bin = 99.75% > fallback) exercise the
    // window-31 adaptive branch while uniform paper stays blank
    const gray = blankGray(100, 100, 240)
    fillRect(gray, 100, 35, 35, 39, 39, 30)
    const mask = thresholdAdaptive(gray)
    for (let y = 0; y < 100; y += 1) {
      for (let x = 0; x < 100; x += 1) {
        const inside = x >= 35 && x <= 39 && y >= 35 && y <= 39
        expect(mask[y * 100 + x] === 1).toBe(inside)
      }
    }
  })
})

// ---------------------------------------------------------------- extract

describe('extractCellInk', () => {
  const MASK_W = 320
  const MASK_H = 400
  const CELL: { x: number; y: number; w: number; h: number } = { x: 100, y: 80, w: 120, h: 160 }
  const GUIDES = { xHeight: 0.5, baseline: 0.8, descender: 0.9 }
  const threshold = SCAN_EMPTY_CELL_INK_PX

  const guideRows = (frac: number): number[] => {
    const gy = CELL.y + frac * CELL.h
    const rows: number[] = []
    for (let r = Math.floor(gy - 2); r <= Math.ceil(gy + 2); r += 1) rows.push(r)
    return rows
  }

  function drawGuideLines(gray: Uint8ClampedArray): void {
    for (const frac of [GUIDES.xHeight!, GUIDES.baseline, GUIDES.descender]) {
      for (const r of guideRows(frac)) {
        if (Math.abs(r - (CELL.y + frac * CELL.h)) <= 1) {
          fillRect(gray, MASK_W, CELL.x, r, CELL.x + CELL.w - 1, r, 1)
        }
      }
    }
  }

  it('excludes printed full-width guide-line rows from the letter ink', () => {
    const gray = blankMask(MASK_W, MASK_H)
    drawGuideLines(gray)
    const result = extractCellInk(gray, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(result.inkBytes).toBe(0)
    expect(result.flags).toEqual(['empty'])
    expect(result.baselineFrac).toBe(0)
    expect(result.bbox).toEqual({ x: 0, y: 0, w: 0, h: 0 })
    expect(inkRatio(result.mask.data)).toBe(0)
  })

  it('returns the tight bbox, ink stats and exact fracs for a drawn glyph', () => {
    const gray = blankMask(MASK_W, MASK_H)
    drawGuideLines(gray)
    // hand-drawn stroke: stem + foot, bottom edge 3 rows below the baseline
    // guide band so its lowest ink row is never inside the exclusion band
    const stemX0 = 130
    const stemX1 = 140
    const top = 128 // xHeightFrac truth (top ink edge): (128 - 80) / 160 = 0.30
    const bottom = 212 // baselineFrac truth (bottom ink edge): (213 - 80) / 160
    fillRect(gray, MASK_W, stemX0, top, stemX1, 158, 1)
    fillRect(gray, MASK_W, stemX0, 163, stemX1, bottom, 1)
    fillRect(gray, MASK_W, 142, 140, 160, 175, 1) // bowl attached to the stem
    const result = extractCellInk(gray, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(result.flags).toEqual([])
    expect(result.inkBytes).toBeGreaterThan(0)
    expect(result.baselineFrac).toBeCloseTo((bottom + 1 - CELL.y) / CELL.h, 6)
    expect(result.xHeightFrac).toBeCloseTo((top - CELL.y) / CELL.h, 6)
    // nothing flagged: single blob, no border touch, plenty of ink
    expect(result.flags.includes('multiBlob')).toBe(false)
    expect(result.flags.includes('touchingBorder')).toBe(false)
    expect(result.flags.includes('faint')).toBe(false)
    // tight bbox counted from the guide-exclusive ink
    expect(result.bbox.x).toBe(30) // 130 - 100
    expect(result.bbox.y).toBe(48) // 128 - 80
    expect(result.bbox.w).toBeGreaterThan(0)
    expect(result.bbox.h).toBe(85) // 212 - 128 + 1
    expect(result.mask.width).toBe(CELL.w)
    expect(result.mask.height).toBe(CELL.h)
  })

  it('flags multiBlob for 3+ separate blobs but not for 2', () => {
    const three = blankMask(MASK_W, MASK_H)
    fillRect(three, MASK_W, 105, 120, 125, 140, 1)
    fillRect(three, MASK_W, 150, 150, 175, 165, 1)
    fillRect(three, MASK_W, 110, 211, 130, 228, 1)
    const res3 = extractCellInk(three, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(res3.flags.includes('multiBlob')).toBe(true)
    expect(res3.flags.includes('empty')).toBe(false)

    const two = blankMask(MASK_W, MASK_H)
    fillRect(two, MASK_W, 105, 120, 125, 140, 1)
    fillRect(two, MASK_W, 150, 150, 175, 165, 1)
    const res2 = extractCellInk(two, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(res2.flags.includes('multiBlob')).toBe(false)
  })

  it('flags touchingBorder for ink near the cell edge but not for ink at a guide row', () => {
    const touching = blankMask(MASK_W, MASK_H)
    fillRect(touching, MASK_W, 100, 100, 110, 130, 1) // left crop edge, mid-cell
    const res = extractCellInk(touching, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(res.flags.includes('touchingBorder')).toBe(true)
    expect(res.flags.includes('empty')).toBe(false)

    const onlyAtGuide = blankMask(MASK_W, MASK_H)
    for (const r of guideRows(GUIDES.baseline)) fillRect(onlyAtGuide, MASK_W, 100, r, 115, r, 1)
    const resGuide = extractCellInk(onlyAtGuide, MASK_W, MASK_H, CELL, GUIDES, threshold)
    // all of that ink sits in excluded guide rows: never counted, never flagged
    expect(resGuide.inkBytes).toBe(0)
    expect(resGuide.flags).toEqual(['empty'])
    expect(resGuide.flags.includes('touchingBorder')).toBe(false)
  })

  it('flags very sparse cells as faint (documented 0/1-mask intensity proxy)', () => {
    const gray = blankMask(MASK_W, MASK_H)
    fillRect(gray, MASK_W, 150, 150, 154, 153, 1) // 5x4 = 20 px >= threshold
    const result = extractCellInk(gray, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(result.inkBytes).toBe(20)
    expect(result.flags).toEqual(['faint'])
  })

  it('reports a bare empty cell before any extraction', () => {
    const gray = blankMask(MASK_W, MASK_H)
    const result = extractCellInk(gray, MASK_W, MASK_H, CELL, GUIDES, threshold)
    expect(result.flags).toEqual(['empty'])
    expect(result.inkBytes).toBe(0)
    expect(inkRatio(result.mask.data)).toBe(0)
  })
})

// --------------------------------------------------- scan pipeline staging

// integration scenario template config (deterministic, off-spec defaults)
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

const DEFAULT_A4_CONFIG = { ...SCAN_CONFIG, columns: 8 }

describe('runScanStages (pure staging helper = worker composition)', () => {
  const PAGE_PT = pageFormatSize('a4')
  const RAW_F = 2.5
  const RAW_W = Math.round(PAGE_PT.width * RAW_F)
  const RAW_H = Math.round(PAGE_PT.height * RAW_F)
  const MM = 72 / 25.4
  const FID_PT = 10 * MM
  const INSET_PT = 5 * MM
  const PAPER = 240
  const INK = 30
  const GUIDES_PRINT = 40

  const layout = computeTemplateLayout(SCAN_CONFIG, 0)
  const chars = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N']
  const pages = paginateCells(SCAN_CONFIG, chars)
  const pageCells: ScanPageCell[] = pages[0]!.map((entry) => ({
    cell: entry.cell,
    char: entry.char,
    unicodePoint: entry.char.codePointAt(0)!,
  }))

  function fixturePage(): Uint8ClampedArray {
    const gray = blankGray(RAW_W, RAW_H, PAPER)
    const inRect = (
      u: number,
      v: number,
      x: number,
      y: number,
      w: number,
      h: number,
    ): boolean => u >= x && u < x + w && v >= y && v < y + h
    const fidPt = [
      [INSET_PT, INSET_PT],
      [PAGE_PT.width - INSET_PT - FID_PT, INSET_PT],
      [INSET_PT, PAGE_PT.height - INSET_PT - FID_PT],
      [PAGE_PT.width - INSET_PT - FID_PT, PAGE_PT.height - INSET_PT - FID_PT],
    ]
    // a stem-only written glyph in cell (0,0) ('l'-like): tall + thin so the
    // fiducial squareness gate can never mistake it for a corner marker.
    // bottom inset from the baseline guide (0.67) by > 2px/scale, top below
    // the ascender guide (0.15) by the same margin.
    const cell0 = layout.cells[0]!
    const stemX = cell0.x + 18
    const stemW = 6
    const stemTop = cell0.y + 0.28 * cell0.h
    const stemBottom = cell0.y + 0.76 * cell0.h
    for (let y = 0; y < RAW_H; y += 1) {
      for (let x = 0; x < RAW_W; x += 1) {
        const u = x / RAW_F
        const v = y / RAW_F
        let value = PAPER
        if (inRect(u, v, stemX, stemTop, stemW, stemBottom - stemTop)) value = INK
        for (const [fx, fy] of fidPt) {
          if (inRect(u, v, fx, fy, FID_PT, FID_PT)) value = INK
        }
        // 1pt-thick printed guide lines across every template cell (light gray)
        for (const geo of layout.cells) {
          for (const frac of [0.15, 0.35, 0.67, 0.85]) {
            if (Math.abs(v - (geo.y + frac * geo.h)) <= 0.5 && u >= geo.x && u < geo.x + geo.w) {
              value = GUIDES_PRINT
            }
          }
        }
        gray[y * RAW_W + x] = value
      }
    }
    return gray
  }

  it('runs warp + extract stages, reports progress and per-cell glyphs', () => {
    const progress: ScanProgressMessage[] = []
    const outcome = runScanStages(
      {
        requestId: 'req-int-1',
        templateId: 'tpl-fix',
        templateConfig: SCAN_CONFIG,
        page: 0,
        image: { width: RAW_W, height: RAW_H, data: grayToRgba(fixturePage()) },
        pageCells,
      },
      (message) => progress.push(message),
    )

    // progress: one 'warp' message then one 'extract' per cell, requestId passed through
    expect(progress).toHaveLength(1 + pageCells.length)
    expect(progress[0]).toEqual({
      type: 'scan-progress',
      requestId: 'req-int-1',
      stage: 'warp',
      cellIndex: 0,
      cellCount: pageCells.length,
    })
    for (let i = 0; i < pageCells.length; i += 1) {
      expect(progress[i + 1]).toEqual({
        type: 'scan-progress',
        requestId: 'req-int-1',
        stage: 'extract',
        cellIndex: i,
        cellCount: pageCells.length,
      })
    }

    expect(outcome.debug.fiducialDetections).toBe(4)
    expect(outcome.debug.page).toBe(0)
    expect(outcome.debug.meanInkRatio).toBeGreaterThan(0.01)
    expect(outcome.debug.meanInkRatio).toBeLessThan(0.6)

    expect(outcome.glyphs).toHaveLength(pageCells.length)
    const first = outcome.glyphs[0]!
    expect(first.char).toBe('A')
    expect(first.unicodePoint).toBe(65)
    expect(first.cell).toEqual({ page: 0, row: 0, col: 0 })
    expect(first.variantIndex).toBe(0)
    expect(first.primary).toBe(true)
    expect(first.quality.flags).toEqual([])
    expect(first.quality.inkBytes).toBeGreaterThan(0)
    // bitmap: 255-ink sub-bitmap sized to the warped cell
    expect(first.bitmap.width).toBeGreaterThan(0)
    expect(first.bitmap.height).toBeGreaterThan(0)
    let maskInk = 0
    for (const value of first.bitmap.data) if (value === 255) maskInk += 1
    expect(maskInk).toBe(first.quality.inkBytes)

    // drawn glyph fracs recovered within 2% of truth (video pipeline rounding)
    const s = warpedPageScale({ w: PAGE_PT.width, h: PAGE_PT.height })
    const rectY = cell0Row0().y * s
    const rectH = cell0Row0().h * s
    const topPt = cell0Row0().y + 0.28 * cell0Row0().h
    const bottomPt = cell0Row0().y + 0.76 * cell0Row0().h
    const expectedBaseline = (Math.floor(bottomPt * s) + 1 - rectY) / rectH
    const expectedXHeight = (Math.ceil(topPt * s) - 1 - rectY) / rectH
    expect(Math.abs(first.baselineFrac - expectedBaseline)).toBeLessThan(0.02)
    expect(Math.abs(first.xHeightFrac - expectedXHeight)).toBeLessThan(0.02)

    // a cells whose only dark rows are the printed guide lines stays empty:
    // the guide rows are excluded from every count
    const second = outcome.glyphs[1]!
    expect(second.char).toBe('B')
    expect(second.quality.inkBytes).toBe(0)
    expect(second.quality.flags).toEqual(['empty'])
    expect(second.baselineFrac).toBe(0)
  })

  it('rejects a page without corner markers with the exact error', () => {
    const gray = blankGray(200, 280)
    try {
      runScanStages({
        requestId: 'req-int-2',
        templateId: 'tpl-fix',
        templateConfig: SCAN_CONFIG,
        page: 0,
        image: { width: 200, height: 280, data: grayToRgba(gray) },
        pageCells: pageCells.slice(0, 2),
      })
      expect.unreachable('expected the scan staging to throw')
    } catch (error) {
      expect((error as Error).message).toBe(NEED_FIDUCIALS_ERROR)
    }
  })

  it('validates pageCells entries and page consistency', () => {
    const image = { width: 8, height: 8, data: grayToRgba(blankGray(8, 8)) }
    const bad = { ...pageCells[0]!, cell: { page: 3, row: 0, col: 0 } }
    try {
      runScanStages({
        requestId: 'r3',
        templateId: 'tpl',
        templateConfig: SCAN_CONFIG,
        page: 0,
        image,
        pageCells: [bad],
      })
      expect.unreachable('expected page mismatch rejection')
    } catch (error) {
      expect((error as Error).message).toContain('targets page 3')
    }
    const broken = { ...pageCells[0]! as unknown as Record<string, unknown>, char: 42 }
    try {
      runScanStages({
        requestId: 'r4',
        templateId: 'tpl',
        templateConfig: SCAN_CONFIG,
        page: 0,
        image,
        pageCells: [broken as unknown as ScanPageCell],
      })
      expect.unreachable('expected pageCells validation rejection')
    } catch (error) {
      expect((error as Error).message).toContain('invalid pageCells entry at index 0')
    }
    try {
      runScanStages({
        requestId: 'r5',
        templateId: 'tpl',
        templateConfig: SCAN_CONFIG,
        page: 0,
        image,
        pageCells: [],
      })
      expect.unreachable('expected empty pageCells rejection')
    } catch (error) {
      expect((error as Error).message).toContain('at least one cell')
    }
  })

  function cell0Row0(): { y: number; h: number; x: number; w: number } {
    return layout.cells[0]!
  }
})

// ------------------------------------------------------------ toGray sanity

describe('toGray', () => {
  it('computes the 0.299/0.587/0.114 luma and validates the data size', () => {
    const rgba = new Uint8ClampedArray(2 * 1 * 4)
    rgba.set([255, 0, 0, 255, 0, 255, 0, 255], 0)
    const gray = toGray(rgba, 2, 1)
    expect(gray[0]).toBe(Math.round(0.299 * 255)) // 76
    expect(gray[1]).toBe(Math.round(0.587 * 255)) // 150 (rounded)
    expect(() => toGray(new Uint8ClampedArray(3), 2, 1)).toThrowError(/size mismatch/)
  })
})
