// FM-SCAN pure image pipeline: grayscaling, fiducial detection, perspective
// warp, thresholding and per-cell ink extraction. No browser APIs here and no
// Math.random anywhere: every function is deterministic and headless-testable
// on synthetic Uint8ClampedArrays. The web worker (glyphScan.worker.ts) just
// composes these with the geometry helpers from fontmaker/geometry.ts.
//
// All image data uses top-left origin with y growing DOWNWARD, matching
// geometry.ts page points and canvas.getImageData.

import {
  FIDUCIAL_INSET_MM,
  FIDUCIAL_SIZE_MM,
  MM_TO_PT,
  computeTemplateLayout,
  pageFormatSize,
} from './geometry'
import type { ScannedGlyph, TemplateConfig } from './types'
import { LIGA_GLYPH_CHAR, ligatureSequenceError } from './types'

// ---------------------------------------------------------------- constants --

/**
 * Exact error message mandated by docs/LANE-FM-SCAN.md when fewer than three
 * corner markers are found on a scanned page.
 */
export const NEED_FIDUCIALS_ERROR = 'need at least 3 corner markers'

/**
 * Cells with fewer ink pixels than this are flagged 'empty'
 * (fm-scan spec: "'empty' (<15 ink px)"); the worker passes this as the
 * extractCellInk threshold argument.
 */
export const SCAN_EMPTY_CELL_INK_PX = 15

// +-2px band excluded around each printed guide-line row (scan spec).
const GUIDE_ROW_TOLERANCE_PX = 2
// Ink within this many pixels of the cell rect edge flags 'touchingBorder'
// ("and not at a guide-row y": guide rows are excluded before this check).
const TOUCHING_BORDER_PX = 2
// 'faint' proxy: a 0/1 Otsu mask carries no gray levels, so the spec's "mean
// intensity ratio" degrades to ink density inside the cell body below this
// ratio of the inner crop area (see extractCellInk).
const FAINT_INK_RATIO = 0.02
// Adaptive threshold window (odd) from the scan spec.
const ADAPTIVE_WINDOW = 31
// Adaptive ink factor: ink when gray < factor * local mean. On a perfectly
// flat image the local mean equals the pixel value, so uniform paper stays
// blank while a genuinely darker local blob survives.
const ADAPTIVE_FACTOR = 0.85
// A histogram whose dominant bin holds more than this fraction of pixels is
// treated as "globally failed" (an Otsu split there is unstable), falling back
// to the adaptive local mean.
const DOMINANT_BINS_FALLBACK = 0.995

// -------------------------------------------------------------------- types --

export type Point = { x: number; y: number }
export type GrayBitmap = { width: number; height: number; data: Uint8ClampedArray }
export type CellRect = { x: number; y: number; w: number; h: number }
export type ExtractGuides = { xHeight?: number; baseline: number; ascender?: number; descender?: number }
export type CellFlag = ScannedGlyph['quality']['flags'][number]

export type ExtractResult = {
  mask: GrayBitmap // 0..255, 255 = ink
  bbox: { x: number; y: number; w: number; h: number } // relative to mask
  baselineFrac: number
  xHeightFrac: number
  inkBytes: number
  flags: CellFlag[]
}

// Stage messages produced by runScanStages; the worker posts them verbatim.
export type ScanProgressMessage = {
  type: 'scan-progress'
  requestId: string
  stage: 'warp' | 'extract'
  cellIndex: number
  cellCount: number
}

export type ScanStageRequest = {
  requestId: string
  templateId: string
  templateConfig: TemplateConfig
  page: number
  image: { width: number; height: number; data: Uint8ClampedArray } // RGBA
  pageCells: ScanPageCell[]
}

export type ScanPageCell = {
  cell: { page: number; row: number; col: number }
  char: string
  unicodePoint: number
  /**
   * W3-LIGA-KIT: set ONLY for template ligature cells (additive; undefined
   * for normal character cells). Such cells carry:
   * - `char` = LIGA_GLYPH_CHAR ('liga') and `unicodePoint` = 0 (the W2-LIGA
   *   clone convention; every normal cell keeps its real codepoint > 0)
   * - `rect` = the ligature cell's OWN geometry in page points (y-down),
   *   because ligature cells are wider than the character grid slots.
   */
  ligatureSequence?: string
  /** W3-LIGA-KIT ligature-cell geometry in page points y-down (rect.w covers sequence.length * cellWidthMm, capped). */
  rect?: { x: number; y: number; w: number; h: number }
}

export type ScanDebug = { fiducialDetections: number; meanInkRatio: number; page: number }

export type ScanStageOutcome = { glyphs: ScannedGlyph[]; debug: ScanDebug }

// ---------------------------------------------------------------- grayscale --

/** Luma grayscale (0.299R + 0.587G + 0.114B) of an RGBA buffer. */
export function toGray(rgba: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  if (width <= 0 || height <= 0 || rgba.length !== width * height * 4) {
    throw new Error('image data size mismatch')
  }
  const out = new Uint8ClampedArray(width * height)
  for (let i = 0; i < out.length; i += 1) {
    const o = i * 4
    out[i] = Math.round(0.299 * rgba[o]! + 0.587 * rgba[o + 1]! + 0.114 * rgba[o + 2]!)
  }
  return out
}

// --------------------------------------------------------- fiducial detect --

/**
 * Detect the corner fiducial squares of a scanned page photo.
 *
 * `size` is the expected fiducial side length in PIXELS (the caller scales the
 * template's fiducial size in points by imageWidth/pageWidthPt). Returns up to
 * 4 corner points ordered canonical [NW, NE, SW, SE]; roles are re-inferred
 * geometrically in warpToPage, so a missing corner simply shortens the list.
 * Throws NEED_FIDUCIALS_ERROR when fewer than 3 usable corners are found.
 *
 * Algorithm (deterministic, no deps): threshold dark pixels against 0.8x the
 * page mean, flood-fill dark blobs on a decimated grid, then rank blob
 * candidates by squareness (bbox aspect + fill ratio), how close their side is
 * to the expected size, and quadrant distinctness. Rectangles that fail the
 * aspect or size gate (printed guide lines, letter ink, large shadows) never
 * become candidates.
 */
export function detectFiducials(
  gray: Uint8ClampedArray,
  width: number,
  height: number,
  size: number,
): Point[] {
  if (!(size > 0) || width <= 0 || height <= 0 || gray.length !== width * height) {
    throw new Error('invalid fiducial scan input')
  }
  const mean = meanOf(gray)
  const darkLimit = 0.8 * mean
  const step = Math.max(2, Math.round(size / 6))
  const gw = Math.floor(width / step)
  const gh = Math.floor(height / step)
  const visited = new Uint8Array(gw * gh)
  const half = Math.floor(step / 2)
  const isDark = (gx: number, gy: number): boolean => {
    const px = gx * step + half
    const py = gy * step + half
    return gray[Math.min(py, height - 1) * width + Math.min(px, width - 1)]! < darkLimit
  }

  type Candidate = { x: number; y: number; w: number; h: number; score: number }
  const candidates: Candidate[] = []

  for (let gy = 0; gy < gh; gy += 1) {
    for (let gx = 0; gx < gw; gx += 1) {
      const start = gy * gw + gx
      if (visited[start] || !isDark(gx, gy)) continue
      // flood fill (4-connectivity, iterative stack)
      const stack: number[] = [start]
      visited[start] = 1
      let count = 0
      let minX = gx
      let maxX = gx
      let minY = gy
      let maxY = gy
      while (stack.length > 0) {
        const idx = stack.pop()!
        const cx = idx % gw
        const cy = (idx - cx) / gw
        count += 1
        if (cx < minX) minX = cx
        if (cx > maxX) maxX = cx
        if (cy < minY) minY = cy
        if (cy > maxY) maxY = cy
        const neighbours = [
          cx > 0 ? idx - 1 : -1,
          cx < gw - 1 ? idx + 1 : -1,
          cy > 0 ? idx - gw : -1,
          cy < gh - 1 ? idx + gw : -1,
        ]
        for (const n of neighbours) {
          if (n < 0 || visited[n]) continue
          const nx = n % gw
          const ny = (n - nx) / gw
          if (isDark(nx, ny)) {
            visited[n] = 1
            stack.push(n)
          }
        }
      }
      // bbox in full-resolution pixels
      const x0 = minX * step
      const y0 = minY * step
      const bw = (maxX + 1) * step - x0
      const bh = (maxY + 1) * step - y0
      const aspect = bw / bh
      const fill = (count * step * step) / (bw * bh)
      const avgSide = (bw + bh) / 2
      const sizeError = Math.abs(avgSide - size) / size
      // squareness gate: both sides near the expected size, near-square bbox,
      // and a solid fill ratio. Everything else (lines, glyphs, shadows, text
      // blocks) is filtered out here.
      if (bw < 0.45 * size || bw > 2.0 * size) continue
      if (bh < 0.45 * size || bh > 2.0 * size) continue
      if (aspect < 0.6 || aspect > 1.65 || fill < 0.55) continue
      const score =
        3 +
        fill * 0.5 -
        Math.abs(aspect - 1) * 0.3 -
        sizeError * 0.2 -
        count * 1e-6
      candidates.push({ x: x0 + bw / 2, y: y0 + bh / 2, w: bw, h: bh, score })
    }
  }

  // best candidate per page quadrant, higher score wins ties
  const slots: Array<Candidate | null> = [null, null, null, null] // NW NE SW SE
  candidates.sort((a, b) => b.score - a.score)
  for (const candidate of candidates) {
    const col = candidate.x < width / 2 ? 0 : 1
    const row = candidate.y < height / 2 ? 0 : 1
    const slot = row * 2 + col
    const held = slots[slot]
    if (!held || candidate.score > held.score) slots[slot] = candidate
  }
  const corners = slots
    .filter((slot): slot is Candidate => slot !== null)
    .sort((a, b) => (a.y - b.y) || (a.x - b.x)) // reading order: NW NE SW SE
  if (corners.length < 3) throw new Error(NEED_FIDUCIALS_ERROR)
  return corners.map((candidate) => ({ x: candidate.x, y: candidate.y }))
}

function meanOf(gray: Uint8ClampedArray): number {
  let total = 0
  for (let i = 0; i < gray.length; i += 1) total += gray[i]!
  return total / gray.length
}

// --------------------------------------------------------------- homography --

/**
 * Pixel scale of the warped destination: the scan spec samples at 3x page
 * width in points on the long side (A4 -> ~1785 px) with the short side scaled
 * to preserve the page aspect. `aspect` is the page size in POINTS
 * (pageFormatSize output fed through as { w, h }).
 */
export function warpedPageScale(aspect: { w: number; h: number }): number {
  return (3 * aspect.w) / aspect.h
}

export function warpedPageSize(aspect: { w: number; h: number }): {
  width: number
  height: number
} {
  const s = warpedPageScale(aspect)
  return { width: Math.round(s * aspect.w), height: Math.round(3 * aspect.w) }
}

/**
 * Page-space positions (points, y-down) of the fiducial square CENTERS,
 * mirroring geometry.ts fiducialSquares(). These are the warp counterpart
 * targets: each detected corner maps to the center of its template fiducial,
 * which makes the warped output align exactly with computeTemplateLayout cells
 * scaled by warpedPageScale.
 */
export function fiducialCenterTargets(aspect: { w: number; h: number }): {
  nw: Point
  ne: Point
  sw: Point
  se: Point
} {
  const half = (FIDUCIAL_SIZE_MM * MM_TO_PT) / 2
  const inset = FIDUCIAL_INSET_MM * MM_TO_PT
  const left = inset + half
  const right = aspect.w - inset - half
  const top = inset + half
  const bottom = aspect.h - inset - half
  return {
    nw: { x: left, y: top },
    ne: { x: right, y: top },
    sw: { x: left, y: bottom },
    se: { x: right, y: bottom },
  }
}

/**
 * Perspective-unwrap a scanned page photo back to a flat page bitmap.
 *
 * `corners` carries 3 or 4 detected fiducial centers in SOURCE pixels; their
 * roles (NW/NE/SW/SE) are inferred from the quadrant of each point relative to
 * the corner centroid. The destination maps page points linearly at
 * warpedPageScale (long side = 3x page width in pt; a4 -> ~1785 px). With 4
 * corners the exact 3x3 homography is solved in closed form from the 4 point
 * correspondences; with 3 corners an APPROXIMATE affine fit is used (a true
 * page-to-camera transform may be projective, which 3 points cannot pin down:
 * documented limitation). Sampling is bilinear with edge clamping; y stays
 * y-down (geometry.ts consistent).
 */
export function warpToPage(
  gray: Uint8ClampedArray,
  width: number,
  height: number,
  corners: Point[],
  aspect: { w: number; h: number },
): GrayBitmap {
  if (width <= 0 || height <= 0 || gray.length !== width * height) {
    throw new Error('invalid warp input')
  }
  if (corners.length < 3) throw new Error(NEED_FIDUCIALS_ERROR)

  const roles = inferCornerRoles(corners)
  const targets = fiducialCenterTargets(aspect)
  const s = warpedPageScale(aspect)

  // correspondences: source px -> destination px (page pt * s)
  const src: Point[] = []
  const dst: Point[] = []
  for (let i = 0; i < corners.length; i += 1) {
    src.push(corners[i]!)
    const target = targets[roles[i]!]
    dst.push({ x: target.x * s, y: target.y * s })
  }

  // forward transform src -> dst, inverted once for the sampling loop
  const forward = src.length === 4 ? solveHomography(src, dst) : solveAffine(src, dst)
  const inverse = invert3x3(forward)
  const size = warpedPageSize(aspect)
  const out = new Uint8ClampedArray(size.width * size.height)
  for (let y = 0; y < size.height; y += 1) {
    for (let x = 0; x < size.width; x += 1) {
      const wRow = inverse[6]! * x + inverse[7]! * y + inverse[8]!
      const u = (inverse[0]! * x + inverse[1]! * y + inverse[2]!) / wRow
      const v = (inverse[3]! * x + inverse[4]! * y + inverse[5]!) / wRow
      out[y * size.width + x] = bilinearSample(gray, width, height, u, v)
    }
  }
  return { width: size.width, height: size.height, data: out }
}

type CornerRole = 'nw' | 'ne' | 'sw' | 'se'

/** Quadrant of each corner relative to the centroid (well-separated fiducials). */
function inferCornerRoles(corners: Point[]): CornerRole[] {
  let cx = 0
  let cy = 0
  for (const p of corners) {
    cx += p.x
    cy += p.y
  }
  cx /= corners.length
  cy /= corners.length
  return corners.map((p) => `${p.y < cy ? 'n' : 's'}${p.x < cx ? 'w' : 'e'}` as CornerRole)
}

/**
 * Closed-form homography from exactly 4 point correspondences (8 unknowns,
 * h33 normalized to 1; adequate for mild perspective page photos).
 */
function solveHomography(src: Point[], dst: Point[]): number[] {
  const n = 8
  const A: number[][] = []
  const b: number[] = []
  for (let i = 0; i < 4; i += 1) {
    const { x, y } = src[i]!
    const { x: u, y: v } = dst[i]!
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y])
    b.push(u)
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y])
    b.push(v)
  }
  const h = solveLinearSystem(A, b, n)
  return [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!, 1]
}

/** Exact affine fit from 3 point correspondences (APPROXIMATE page unwrap). */
function solveAffine(src: Point[], dst: Point[]): number[] {
  const A: number[][] = []
  const bu: number[] = []
  const bv: number[] = []
  for (let i = 0; i < 3; i += 1) {
    A.push([src[i]!.x, src[i]!.y, 1])
    bu.push(dst[i]!.x)
    bv.push(dst[i]!.y)
  }
  const u = solveLinearSystem(A, bu, 3)
  const v = solveLinearSystem(A, bv, 3)
  return [u[0]!, u[1]!, u[2]!, v[0]!, v[1]!, v[2]!, 0, 0, 1]
}

function invert3x3(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m
  const det = a! * (e! * i! - f! * h!) - b! * (d! * i! - f! * g!) + c! * (d! * h! - e! * g!)
  if (Math.abs(det) < 1e-12) throw new Error('singular page transform')
  return [
    (e! * i! - f! * h!) / det,
    (c! * h! - b! * i!) / det,
    (b! * f! - c! * e!) / det,
    (f! * g! - d! * i!) / det,
    (a! * i! - c! * g!) / det,
    (c! * d! - a! * f!) / det,
    (d! * h! - e! * g!) / det,
    (b! * g! - a! * h!) / det,
    (a! * e! - b! * d!) / det,
  ]
}

/** Gaussian elimination with partial pivoting on an n x n square system. */
function solveLinearSystem(A: number[][], b: number[], n: number): number[] {
  const m = A.map((row, i) => [...row, b[i]!])
  for (let col = 0; col < n; col += 1) {
    let pivot = col
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(m[r]![col]) > Math.abs(m[pivot]![col])) pivot = r
    }
    if (Math.abs(m[pivot]![col]) < 1e-9) throw new Error('singular page transform')
    const tmp = m[col]!
    m[col] = m[pivot]!
    m[pivot] = tmp
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue
      const factor = m[r]![col] / m[col]![col]
      for (let c = col; c <= n; c += 1) m[r]![c] -= factor * m[col]![c]
    }
  }
  return m.map((row, i) => row[n]! / row[i]!)
}

/** Bilinear gray sample with border clamp; out-of-range coordinates clamp to the edge. */
function bilinearSample(
  gray: Uint8ClampedArray,
  width: number,
  height: number,
  u: number,
  v: number,
): number {
  const x = Math.min(Math.max(u, 0), width - 1)
  const y = Math.min(Math.max(v, 0), height - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, width - 1)
  const y1 = Math.min(y0 + 1, height - 1)
  const fx = x - x0
  const fy = y - y0
  const rowTop = y0 * width
  const rowBottom = y1 * width
  const top =
    (1 - fx) * gray[rowTop + x0]! + fx * gray[rowTop + x1]!
  const bottom =
    (1 - fx) * gray[rowBottom + x0]! + fx * gray[rowBottom + x1]!
  return Math.round((1 - fy) * top + fy * bottom)
}

// -------------------------------------------------------------- thresholding --

/**
 * Global Otsu threshold of a gray buffer (0 = documented safe "no global
 * split" value, used when the histogram is flat). Never returns an actual
 * split on a single-bin histogram, so callers can treat 0 as "fall back".
 */
export function otsuThreshold(gray: Uint8ClampedArray): number {
  const hist = new Array<number>(256).fill(0)
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]!] += 1
  let distinct = 0
  for (const count of hist) if (count > 0) distinct += 1
  if (distinct <= 1) return 0 // flat histogram: no split exists (documented 0, not 128)
  const total = gray.length
  let sumAll = 0
  for (let v = 0; v < 256; v += 1) sumAll += v * hist[v]!
  let sumB = 0
  let wB = 0
  let best = -1
  let bestT = 0
  for (let t = 0; t < 255; t += 1) {
    wB += hist[t]!
    if (wB === 0) continue
    const wF = total - wB
    if (wF === 0) break
    sumB += t * hist[t]!
    const mB = sumB / wB
    const mF = (sumAll - sumB) / wF
    const between = wB * wF * (mB - mF) * (mB - mF)
    // >= on ties: prefer the HIGHEST split among equal-variance candidates so
    // the returned threshold always sits strictly inside the two classes
    // (gray < t then classifies both modes correctly; a boundary t would put a
    // mode pixel value outside its own class).
    if (between >= best) {
      best = between
      bestT = t
    }
  }
  return bestT
}

/**
 * Binarize a gray page buffer to a 0/1 ink mask (1 = ink).
 *
 * Decision tree (documented per the fm-scan spec "Otsu global; adaptive local
 * mean over window 31 IF global fails"):
 * 1. flat histogram -> otsuThreshold 0 -> no usable global split -> adaptive.
 * 2. Otsu split fine but the dominant bin holds > 99.5% of pixels -> the split
 *    is unstable -> adaptive.
 * 3. Otsu split collapses to a single class (all ink / all paper) -> adaptive.
 * 4. otherwise the global Otsu mask is returned.
 * The adaptive mask uses an integral image for O(1) window means over the
 * 31x31 window and ink = gray < ADAPTIVE_FACTOR * local mean.
 *
 * `width`/`height` are optional: the scan pipeline always passes them (the
 * warped bitmap is not square); 1-arg callers per the frozen spec signature
 * get dims inferred assuming a display-square buffer and a non-square buffer
 * throws.
 */
export function thresholdAdaptive(
  gray: Uint8ClampedArray,
  width?: number,
  height?: number,
): Uint8ClampedArray {
  const n = gray.length
  const mask = new Uint8ClampedArray(n)
  const t = otsuThreshold(gray)
  if (t > 0) {
    for (let i = 0; i < n; i += 1) mask[i] = gray[i]! < t ? 1 : 0
  }
  const hist = histogramOf(gray)
  let dominant = 0
  for (const count of hist) if (count > dominant) dominant = count
  let ink = 0
  for (let i = 0; i < n; i += 1) if (mask[i]) ink += 1
  const globalFailed =
    t === 0 || // flat histogram: no usable global split
    ink === 0 ||
    ink === n ||
    dominant / n > DOMINANT_BINS_FALLBACK // single-spike histogram: unstable split
  if (!globalFailed) return mask
  let w = width ?? Math.round(Math.sqrt(n))
  let h = height ?? Math.round(n / w)
  if (w * h !== n) throw new Error('adaptive threshold needs image dimensions')
  if (!(w > 0) || !(h > 0)) throw new Error('adaptive threshold needs image dimensions')
  return adaptiveMeanMask(gray, w, h, ADAPTIVE_WINDOW)
}

function histogramOf(gray: Uint8ClampedArray): number[] {
  const hist = new Array<number>(256).fill(0)
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]!] += 1
  return hist
}

/**
 * Adaptive local-mean mask over a `window`-sized square neighborhood. Uses an
 * integral image so each window mean is O(1). Ink = gray < ADAPTIVE_FACTOR x
 * local mean: on a flat image the local mean equals the pixel value, so
 * uniform paper stays blank (gray < 0.85x itself is impossible), while locally
 * darker blobs (faint ink on a photo with no usable global split) survive.
 */
function adaptiveMeanMask(
  gray: Uint8ClampedArray,
  width: number,
  height: number,
  window: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height)
  const half = Math.floor(window / 2)
  const sat = new Float64Array((width + 1) * (height + 1))
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0
    for (let x = 0; x < width; x += 1) {
      rowSum += gray[y * width + x]!
      sat[(y + 1) * (width + 1) + (x + 1)] = sat[y * (width + 1) + (x + 1)]! + rowSum
    }
  }
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - half)
    const y1 = Math.min(height - 1, y + half)
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - half)
      const x1 = Math.min(width - 1, x + half)
      const area =
        (x1 - x0 + 1) * (y1 - y0 + 1)
      const sum =
        sat[(y1 + 1) * (width + 1) + (x1 + 1)]! -
        sat[y0 * (width + 1) + (x1 + 1)]! -
        sat[(y1 + 1) * (width + 1) + x0]! +
        sat[y0 * (width + 1) + x0]!
      const localMean = sum / area
      out[y * width + x] = gray[y * width + x]! < ADAPTIVE_FACTOR * localMean ? 1 : 0
    }
  }
  return out
}

// --------------------------------------------------------------- extraction --

/**
 * Extract the written ink of one template cell from a binary Otsu mask
 * (0/1, 1 = ink) of the warped page. The returned sub-bitmap is the inner
 * body crop of `cellRect` (255 = ink) sized cropW x cropH.
 *
 * Contract details per docs/LANE-FM-SCAN.md:
 * - Printed guide-line rows (at the exact guide fractions of the cell height,
 *   +-GUIDE_ROW_TOLERANCE_PX rows) are EXCLUDED from ink counting, inkBytes,
 *   the tight bbox and the returned mask, so a full-width printed baseline is
 *   never counted as letter ink.
 * - bbox is the tight box around the counted ink, relative to the crop.
 * - baselineFrac / xHeightFrac are the drawn ink bottom/top edges as a
 *   fraction of the cell height from the cell top (0 top .. 1 tip), 0 when the
 *   cell is empty.
 * - flags: 'empty' = fewer ink pixels than `threshold` (the scan pipeline
 *   passes SCAN_EMPTY_CELL_INK_PX = 15); 'faint' = ink present but ink density
 *   below FAINT_INK_RATIO of the crop area (approximation of the spec's "mean
 *   intensity ratio" on a 0/1 mask, documented); 'multiBlob' = more than 2
 *   connected components counted on the FULL crop ink (including excluded
 *   guide rows: avoids flagging a single stroke sliced by a guide row) after
 *   8-connectivity labeling with a scratch label array, where a component
 *   consists only if it contains at least one counted non-guide pixel;
 *   'touchingBorder' = counted ink within TOUCHING_BORDER_PX of the cell rect
 *   edge (guide rows are excluded before this check, so ink only at a
 *   guide-row y does NOT flag).
 */
export function extractCellInk(
  otsuMask: Uint8ClampedArray,
  width: number,
  height: number,
  cellRect: CellRect,
  guides: ExtractGuides,
  threshold: number,
): ExtractResult {
  const emptyResult: ExtractResult = {
    mask: { width: 0, height: 0, data: new Uint8ClampedArray(0) },
    bbox: { x: 0, y: 0, w: 0, h: 0 },
    baselineFrac: 0,
    xHeightFrac: 0,
    inkBytes: 0,
    flags: ['empty'],
  }
  if (
    width <= 0 ||
    height <= 0 ||
    otsuMask.length !== width * height ||
    cellRect.w <= 0 ||
    cellRect.h <= 0
  ) {
    throw new Error('invalid cell extraction input')
  }
  const x0 = Math.max(0, Math.floor(cellRect.x))
  const y0 = Math.max(0, Math.floor(cellRect.y))
  const x1 = Math.min(width, Math.ceil(cellRect.x + cellRect.w))
  const y1 = Math.min(height, Math.ceil(cellRect.y + cellRect.h))
  const cropW = x1 - x0
  const cropH = y1 - y0
  if (cropW <= 0 || cropH <= 0) return emptyResult

  // guide-line rows of the CONFIGURED cell, +- tolerance in pixels
  const excludedRows = new Set<number>()
  const guideFracs: number[] = []
  if (guides.xHeight != null) guideFracs.push(guides.xHeight)
  guideFracs.push(guides.baseline)
  if (guides.ascender != null) guideFracs.push(guides.ascender)
  if (guides.descender != null) guideFracs.push(guides.descender)
  for (const frac of guideFracs) {
    const gy = cellRect.y + frac * cellRect.h
    const rowStart = Math.floor(gy - GUIDE_ROW_TOLERANCE_PX)
    const rowEnd = Math.ceil(gy + GUIDE_ROW_TOLERANCE_PX)
    for (let r = Math.max(rowStart, y0); r < Math.min(rowEnd + 1, y1); r += 1) {
      excludedRows.add(r)
    }
  }

  // inner-body crop + counted ink (guide rows skipped entirely)
  const sub = new Uint8ClampedArray(cropW * cropH)
  let inkCount = 0
  let minX = -1
  let maxX = -1
  let minY = -1
  let maxY = -1
  let touchingBorder = false
  for (let r = y0; r < y1; r += 1) {
    if (excludedRows.has(r)) continue
    for (let c = x0; c < x1; c += 1) {
      if (otsuMask[r * width + c]! <= 0) continue
      inkCount += 1
      const relX = c - x0
      const relY = r - y0
      sub[relY * cropW + relX] = 255
      if (minX < 0 || relX < minX) minX = relX
      if (maxX < relX) maxX = relX
      if (minY < 0 || relY < minY) minY = relY
      if (relY > maxY) maxY = relY
      if (
        relX < TOUCHING_BORDER_PX ||
        relX >= cropW - TOUCHING_BORDER_PX ||
        relY < TOUCHING_BORDER_PX ||
        relY >= cropH - TOUCHING_BORDER_PX
      ) {
        touchingBorder = true
      }
    }
  }

  // 8-connectivity labeling of the FULL crop ink with a scratch label array;
  // a component counts toward multiBlob only if it holds counted ink pixels
  // (pure guide strips are excluded so a slicing guide row cannot split a
  // stroke into artificial components).
  const labels = new Int32Array(cropW * cropH) // scratch array (spec)
  let nextLabel = 0
  const fullInkAt = (relX: number, relY: number): boolean =>
    otsuMask[(y0 + relY) * width + (x0 + relX)]! > 0
  for (let relY = 0; relY < cropH; relY += 1) {
    for (let relX = 0; relX < cropW; relX += 1) {
      const idx = relY * cropW + relX
      if (labels[idx] !== 0 || !fullInkAt(relX, relY)) continue
      nextLabel += 1
      const stack: number[] = [idx]
      labels[idx] = nextLabel
      while (stack.length > 0) {
        const cur = stack.pop()!
        const curX = cur % cropW
        const curY = (cur - curX) / cropW
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue
            const nx = curX + dx
            const ny = curY + dy
            if (nx < 0 || nx >= cropW || ny < 0 || ny >= cropH) continue
            const nIdx = ny * cropW + nx
            if (labels[nIdx] !== 0 || !fullInkAt(nx, ny)) continue
            labels[nIdx] = nextLabel
            stack.push(nIdx)
          }
        }
      }
    }
  }
  // recount components that actually contain counted ink pixels
  const comps = new Set<number>()
  for (let i = 0; i < sub.length; i += 1) {
    if (sub[i] === 255 && labels[i] !== 0) comps.add(labels[i])
  }
  const countedComponents = comps.size

  const flags: CellFlag[] = []
  if (inkCount < threshold) flags.push('empty')
  else if (inkCount / (cropW * cropH) < FAINT_INK_RATIO) flags.push('faint')
  if (countedComponents > 2) flags.push('multiBlob')
  if (touchingBorder) flags.push('touchingBorder')

  const hasInk = inkCount > 0
  return {
    mask: { width: cropW, height: cropH, data: sub },
    bbox: hasInk
      ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
      : { x: 0, y: 0, w: 0, h: 0 },
    baselineFrac: hasInk ? (y0 + maxY + 1 - cellRect.y) / cellRect.h : 0,
    xHeightFrac: hasInk ? (y0 + minY - cellRect.y) / cellRect.h : 0,
    inkBytes: inkCount,
    flags,
  }
}

// ------------------------------------------------------------ scan staging --

/**
 * Pure staging helper for the scan pipeline (exported for the headless test
 * suite; the worker composes exactly this). Runs the whole single-page flow:
 * toGray -> detectFiducials (throws NEED_FIDUCIALS_ERROR when < 3 corners) ->
 * warpToPage -> thresholdAdaptive -> extractCellInk per cell, reporting
 * 'warp' and 'extract' stage progress on onProgress.
 *
 * variantIndex / primary: the scan worker NEVER merges variants; every glyph
 * is emitted with variantIndex 0 and primary true, and the wrapper/UI lane
 * owning the project store resolves accumulation and primary flags.
 */
export function runScanStages(
  request: ScanStageRequest,
  onProgress?: (message: ScanProgressMessage) => void,
): ScanStageOutcome {
  if (typeof request.requestId !== 'string' || request.requestId.length === 0) {
    throw new Error('scan request is missing a requestId')
  }
  if (typeof request.templateId !== 'string' || request.templateId.length === 0) {
    throw new Error('scan request is missing a templateId')
  }
  const image = request.image
  const width = image.width
  const height = image.height
  if (width <= 0 || height <= 0 || image.data.length !== width * height * 4) {
    throw new Error('invalid scan image payload')
  }
  if (!Array.isArray(request.pageCells)) throw new Error('pageCells must be an array')
  const seenLigatureSequences = new Set<string>()
  request.pageCells.forEach((entry, index) => {
    const okCell =
      entry &&
      Number.isInteger(entry.cell?.page) &&
      Number.isInteger(entry.cell?.row) &&
      Number.isInteger(entry.cell?.col) &&
      entry.cell.row >= 0 &&
      entry.cell.col >= 0 &&
      typeof entry.char === 'string' &&
      entry.char.length > 0 &&
      Number.isInteger(entry.unicodePoint) &&
      // W3-LIGA-KIT ligature cells carry the clone-codepoint convention (0);
      // every normal cell keeps its real codepoint (> 0).
      (entry.unicodePoint > 0 || typeof entry.ligatureSequence === 'string')
    if (!okCell) throw new Error(`invalid pageCells entry at index ${index}`)
    if (entry.cell.page !== request.page) {
      throw new Error(
        `pageCells entry at index ${index} targets page ${entry.cell.page}, scanned page is ${request.page}`,
      )
    }
    // W3-LIGA-KIT: ligature cells must carry a valid unique sequence + their
    // own wide rect; character cells must NOT carry either (drift guard).
    if (typeof entry.ligatureSequence === 'string') {
      const error = ligatureSequenceError(entry.ligatureSequence, [...seenLigatureSequences])
      if (error) {
        throw new Error(`pageCells entry at index ${index}: ${error}`)
      }
      seenLigatureSequences.add(entry.ligatureSequence)
      const rect = entry.rect
      if (
        !rect ||
        !Number.isFinite(rect.x) ||
        !Number.isFinite(rect.y) ||
        !(rect.w > 0) ||
        !(rect.h > 0)
      ) {
        throw new Error(`pageCells entry at index ${index}: ligature cell needs a rect`)
      }
    } else if (entry.rect) {
      throw new Error(`pageCells entry at index ${index}: character cell carries a ligature rect`)
    }
  })
  if (request.pageCells.length === 0) throw new Error('pageCells must list at least one cell')

  const config = request.templateConfig
  const pagePt = pageFormatSize(config.page)
  const aspect = { w: pagePt.width, h: pagePt.height }

  const gray = toGray(image.data, width, height)
  const fidSizePx = FIDUCIAL_SIZE_MM * MM_TO_PT * (width / aspect.w)
  const corners = detectFiducials(gray, width, height, fidSizePx)

  const cellCount = request.pageCells.length
  const emit = (stage: 'warp' | 'extract', cellIndex: number): void => {
    onProgress?.({ type: 'scan-progress', requestId: request.requestId, stage, cellIndex, cellCount })
  }
  emit('warp', 0)

  const warped = warpToPage(gray, width, height, corners, aspect)
  const inkMask = thresholdAdaptive(warped.data, warped.width, warped.height)
  const scale = warpedPageScale(aspect)
  const layout = computeTemplateLayout(config, 0)

  const glyphs: ScannedGlyph[] = []
  let inkRatioSum = 0
  let inkRatioCells = 0
  request.pageCells.forEach((entry, index) => {
    emit('extract', index)
    // W3-LIGA-KIT: ligature cells carry their OWN geometry (wider than the
    // character grid); character cells keep the grid-derived rect path.
    const geo = entry.rect ?? (() => {
      const geoIndex = entry.cell.row * config.columns + entry.cell.col
      const slot = layout.cells[geoIndex]
      if (!slot) {
        throw new Error(
          `page cell (row=${entry.cell.row}, col=${entry.cell.col}) outside the template grid`,
        )
      }
      return slot
    })()
    const rect: CellRect = { x: geo.x * scale, y: geo.y * scale, w: geo.w * scale, h: geo.h * scale }
    const shown = config.guides
    const guides: ExtractGuides = {
      xHeight: shown.showX ? shown.xHeight : undefined,
      baseline: shown.baseline,
      ascender: shown.showAscender ? shown.ascender : undefined,
      descender: shown.showDescender ? shown.descender : undefined,
    }
    const extract = extractCellInk(inkMask, warped.width, warped.height, rect, guides, SCAN_EMPTY_CELL_INK_PX)
    const cellArea = extract.mask.width * extract.mask.height
    if (cellArea > 0 && !extract.flags.includes('empty')) {
      inkRatioSum += extract.inkBytes / cellArea
      inkRatioCells += 1
    }
    glyphs.push({
      id: `fm-${request.templateId}-p${entry.cell.page}-r${entry.cell.row}-c${entry.cell.col}`,
      // W3-LIGA-KIT: ligature cells emit the W2-LIGA clone convention
      // (char = LIGA_GLYPH_CHAR, unicodePoint 0 < 0x20 => isLigatureGlyphRecord
      // keeps them out of cmap/scan flows) and carry the sequence as
      // provenance; the wrapper/UI ingests record + LigatureDef in one patch.
      char: entry.ligatureSequence !== undefined ? LIGA_GLYPH_CHAR : entry.char,
      unicodePoint: entry.ligatureSequence !== undefined ? 0 : entry.unicodePoint,
      variantIndex: 0, // wrapper owns merge semantics (see header comment)
      primary: true, // wrapper accumulates variants; worker never demotes
      ...(entry.ligatureSequence !== undefined ? { ligatureSequence: entry.ligatureSequence } : {}),
      bitmap: { width: extract.mask.width, height: extract.mask.height, data: extract.mask.data },
      cell: { page: entry.cell.page, row: entry.cell.row, col: entry.cell.col },
      baselineFrac: extract.baselineFrac,
      xHeightFrac: extract.xHeightFrac,
      quality: { inkBytes: extract.inkBytes, flags: extract.flags },
    })
  })

  return {
    glyphs,
    debug: {
      fiducialDetections: corners.length,
      meanInkRatio: inkRatioCells > 0 ? inkRatioSum / inkRatioCells : 0,
      page: request.page,
    },
  }
}

