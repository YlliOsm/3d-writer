/**
 * Single source of truth for all viewport transforms (SPEC §3: ONE consistent
 * coordinate system — no ad-hoc transforms anywhere else).
 *
 * Spaces:
 * - drawing: millimeters, origin bottom-left, +Y up (backend coords.py).
 * - raster: source raster pixels, origin TYPICAL image top-left, +Y down.
 *   Mapping to drawing mm needs a calibration (scaleMmPerPx / scaleX+scaleY)
 *   or a raster DPI fallback; anchored bottom-left of the page.
 * - svg: the screen viewport, px, origin top-left, +Y down.
 */

export interface ViewTransform {
  /** drawing-mm -> svg px scale (svg px per drawing mm). */
  scale: number
  /** svg px of the drawing mm origin (x left edge of page). */
  tx: number
  /** svg px of the *top* of the page in svg coords. */
  ty: number
  /** Page height in drawing-mm (bears the y-flip base). */
  pageHeightMm: number
}

export interface PageViewBox {
  width: number // svg px
  height: number // svg px
}

/** Convert a drawing-mm point to svg px under `t` (applies the y-flip). */
export function mmToSvg(xMm: number, yMm: number, t: ViewTransform): { x: number; y: number } {
  return {
    x: t.tx + xMm * t.scale,
    y: t.ty + (t.pageHeightMm - yMm) * t.scale,
  }
}

/** Inverse of mmToSvg. */
export function svgToMm(xPx: number, yPx: number, t: ViewTransform): { x: number; y: number } {
  return {
    x: (xPx - t.tx) / t.scale,
    y: t.pageHeightMm - (yPx - t.ty) / t.scale,
  }
}

/**
 * Fit a page of pageW×pageH mm into a viewport of viewW×viewH px with a
 * padding margin (px). Returns the identity-style transform that shows the
 * whole page, or null when sizes are not finite/positive.
 */
export function createFitTransform(
  pageWidthMm: number,
  pageHeightMm: number,
  viewWidthPx: number,
  viewHeightPx: number,
  paddingPx = 24,
): ViewTransform | null {
  if (!(pageWidthMm > 0) || !(pageHeightMm > 0) || !(viewWidthPx > 0) || !(viewHeightPx > 0)) {
    return null
  }
  const usableW = Math.max(1, viewWidthPx - paddingPx * 2)
  const usableH = Math.max(1, viewHeightPx - paddingPx * 2)
  const scale = Math.min(usableW / pageWidthMm, usableH / pageHeightMm)
  return {
    scale,
    tx: (viewWidthPx - pageWidthMm * scale) / 2,
    ty: (viewHeightPx - pageHeightMm * scale) / 2,
    pageHeightMm,
  }
}

/** Zoom about a fixed svg point (cursor position), clamped to sane bounds. */
export function zoomAbout(t: ViewTransform, svgX: number, svgY: number, factor: number): ViewTransform {
  const zoomed: ViewTransform = {
    ...t,
    scale: clampScale(t.scale * factor),
  }
  const effective = zoomed.scale / t.scale
  zoomed.tx = svgX - (svgX - t.tx) * effective
  zoomed.ty = svgY - (svgY - t.ty) * effective
  return zoomed
}

export const MIN_SCALE = 0.05
export const MAX_SCALE = 20

export function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

// -------------------------------------------------------------- raster space --

export interface RasterCalibrationInfo {
  rasterWidthPx: number
  rasterHeightPx: number
  scaleMmPerPxX: number
  scaleMmPerPxY: number
}

/**
 * Extract the raster→mm scale from a document source page (SPEC §7: calibration
 * is explicit; NEVER infer from DPI alone — DPI is only a last-resort fallback
 * and callers surface that it is uncalibrated).
 */
export function rasterCalibration(page: {
  rasterDims: { w: number; h: number }
  rasterDpi?: number | null
  calibration?: {
    basis?: 'vector' | 'anisotropic'
    scaleMmPerPx?: number | null
    scaleX?: number | null
    scaleY?: number | null
  } | null
}): RasterCalibrationInfo | null {
  if (!(page.rasterDims.w > 0) || !(page.rasterDims.h > 0)) {
    return null
  }
  const cal = page.calibration
  if (cal) {
    if (cal.basis === 'anisotropic' && (cal.scaleX ?? 0) > 0 && (cal.scaleY ?? 0) > 0) {
      return {
        rasterWidthPx: page.rasterDims.w,
        rasterHeightPx: page.rasterDims.h,
        scaleMmPerPxX: cal.scaleX as number,
        scaleMmPerPxY: cal.scaleY as number,
      }
    }
    if ((cal.scaleMmPerPx ?? 0) > 0) {
      return {
        rasterWidthPx: page.rasterDims.w,
        rasterHeightPx: page.rasterDims.h,
        scaleMmPerPxX: cal.scaleMmPerPx as number,
        scaleMmPerPxY: cal.scaleMmPerPx as number,
      }
    }
  }
  if ((page.rasterDpi ?? 0) > 0) {
    const mmPerPx = 25.4 / (page.rasterDpi as number)
    return {
      rasterWidthPx: page.rasterDims.w,
      rasterHeightPx: page.rasterDims.h,
      scaleMmPerPxX: mmPerPx,
      scaleMmPerPxY: mmPerPx,
    }
  }
  return null
}

/**
 * Raster px (top-left origin, +Y down) → drawing mm (bottom-left origin,
 * +Y up). Anchored at the page bottom-left corner: raster (0, highestY) sits on
 * drawing (0, 0).
 */
export function rasterToMm(px: number, py: number, cal: RasterCalibrationInfo): { x: number; y: number } {
  return {
    x: px * cal.scaleMmPerPxX,
    y: (cal.rasterHeightPx - py) * cal.scaleMmPerPxY,
  }
}

/** Inverse of rasterToMm. */
export function mmToRaster(xMm: number, yMm: number, cal: RasterCalibrationInfo): { x: number; y: number } {
  return {
    x: xMm / cal.scaleMmPerPxX,
    y: cal.rasterHeightPx - yMm / cal.scaleMmPerPxY,
  }
}

/**
 * SVG placement of the raster underlay: the raster keeps its calibrated mm
 * extent and is drawn through the SAME mmToSvg transform as the vector data —
 * there is exactly one mm→svg pipeline (raster mm → svg px).
 */
export function rasterSvgPlacement(cal: RasterCalibrationInfo, t: ViewTransform): {
  x: number
  y: number
  width: number
  height: number
} {
  const bottomLeft = mmToSvg(0, 0, t)
  const topLeftEdge = bottomLeft.y - cal.rasterHeightPx * cal.scaleMmPerPxY * t.scale
  return {
    x: bottomLeft.x,
    y: topLeftEdge,
    width: cal.rasterWidthPx * cal.scaleMmPerPxX * t.scale,
    height: cal.rasterHeightPx * cal.scaleMmPerPxY * t.scale,
  }
}
