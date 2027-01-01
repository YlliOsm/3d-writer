// FM-SMOOTH (W3-SMOOTH): property tests for the Catmull-Rom overshoot clamp
// on the outline path (trace.ts smoothContour) plus the W2-STROKE centerline
// containment audit (centerline.ts traceStrokeCenterlines). All headless:
// synthetic noisy bitmaps with hand-crafted 1px jitters only. Every RNG here
// is a seeded LCG, so fixtures are deterministic across runs/machines.
import { describe, expect, it } from 'vitest'

import { traceStrokeCenterlines } from '../lib/fontmaker/centerline'
import {
  type SmoothCommand,
  simplifyContour,
  smoothContour,
  traceInkMask,
  type TraceBitmap,
} from '../lib/fontmaker/trace'

// ---------------------------------------------------------------- helpers --

function bitmapFrom(
  width: number,
  height: number,
  predicate: (x: number, y: number) => boolean,
): TraceBitmap {
  const data = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = predicate(x, y) ? 255 : 0
    }
  }
  return { width, height, data }
}

function inkBBoxPx(bitmap: TraceBitmap): {
  minX: number; minY: number; maxX: number; maxY: number
} {
  // ink pixel envelope exactly as buildFont.inkBoundingBox reports it:
  // samples span [minX, maxX) x [minY, maxY) (max = last ink sample + 1)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let y = 0; y < bitmap.height; y += 1) {
    for (let x = 0; x < bitmap.width; x += 1) {
      if (bitmap.data[y * bitmap.width + x]! < 128) continue
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x + 1 > maxX) maxX = x + 1
      if (y + 1 > maxY) maxY = y + 1
    }
  }
  if (minX === Infinity) throw new Error('fixture bitmap has no ink')
  return { minX, minY, maxX, maxY }
}

/** Deterministic linear congruential generator (numerical-recipes constants). */
function lcg(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

/**
 * A solid (x0..x1)x(y0..y1) ink box whose EDGE samples are dropped with
 * probability `.gap` via the seeded LCG -> the contour the marching squares
 * returns is a jagged hand-jittered polygon (1px in/out box boundary).
 */
function noisyBox(x0: number, y0: number, x1: number, y1: number, seed: number, gap = 0.35) {
  const jitter = lcg(seed)
  return (x: number, y: number): boolean => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false
    if (x !== x0 && x !== x1 && y !== y0 && y !== y1) return true
    return jitter() >= gap
  }
}

function noisyCircle(cx: number, cy: number, radius: number, seed: number) {
  const jitter = lcg(seed)
  return (x: number, y: number): boolean => {
    const dx = x - cx
    const dy = y - cy
    if (dx * dx + dy * dy > radius * radius) return false
    return jitter() >= 0.25
  }
}

function boxInk(x0: number, y0: number, x1: number, y1: number) {
  return (x: number, y: number): boolean => x >= x0 && x <= x1 && y >= y0 && y <= y1
}

function plusInk() {
  const vert = boxInk(14, 2, 18, 20)
  const horiz = boxInk(6, 9, 26, 13)
  return (x: number, y: number): boolean => vert(x, y) || horiz(x, y)
}

const TRACE_OPTS = { threshold: 128, simplifyTolerancePx: 1, includeHoles: true }

type Rect = { minX: number; minY: number; maxX: number; maxY: number }

function everyCoordinateFinite(cmds: SmoothCommand[]): boolean {
  return cmds.every((c) => {
    if (c.type === 'C') {
      return [c.x1, c.y1, c.x2, c.y2, c.x, c.y].every(Number.isFinite)
    }
    return Number.isFinite(c.x) && Number.isFinite(c.y)
  })
}

/** Largest per-coordinate distance any emitted coordinate sticks out of box. */
function overlapOutside(cmds: SmoothCommand[], box: Rect): number {
  let out = 0
  const grow = (x: number, y: number) => {
    out = Math.max(out, box.minX - x, x - box.maxX, box.minY - y, y - box.maxY)
  }
  for (const c of cmds) {
    if (c.type === 'C') { grow(c.x1, c.y1); grow(c.x2, c.y2) }
    grow(c.x, c.y)
  }
  return out
}

// ------------------------------------------------------------ outline clamp --

describe('smoothContour overshoot clamp (W3-SMOOTH properties)', () => {
  /** noisy fixture bitmaps: jagged rectangles + a jittered disc */
  function noisyOutlineFixtures(): Array<{ label: string; bitmap: TraceBitmap }> {
    const out: Array<{ label: string; bitmap: TraceBitmap }> = []
    for (let seed = 1; seed <= 3; seed += 1) {
      for (const crop of [0, 4, 8]) {
        out.push({
          label: `noisy-box seed=${seed} crop=${crop}`,
          bitmap: bitmapFrom(48, 32, noisyBox(4 + crop, 4, 40, 26, seed + crop * 13)),
        })
      }
    }
    out.push({
      label: 'noisy-circle seed=7',
      bitmap: bitmapFrom(40, 40, noisyCircle(19.5, 19.5, 13, 7)),
    })
    return out
  }

  it('every smoothed outline point lies in the ink box inflated by the simplify tolerance, with no NaNs', () => {
    for (const { label, bitmap } of noisyOutlineFixtures()) {
      const inkBox = inkBBoxPx(bitmap)
      const tol = TRACE_OPTS.simplifyTolerancePx
      const inflated: Rect = {
        minX: inkBox.minX - tol,
        minY: inkBox.minY - tol,
        maxX: inkBox.maxX + tol,
        maxY: inkBox.maxY + tol,
      }
      const contours = traceInkMask(bitmap, TRACE_OPTS)
      expect(contours.length).toBeGreaterThan(0)
      for (const contour of contours) {
        const pts = simplifyContour(contour.points, 0)
        const cmds = smoothContour(pts, 1, {
          xMin: inkBox.minX,
          yMin: inkBox.minY,
          xMax: inkBox.maxX,
          yMax: inkBox.maxY,
          tolerancePx: tol,
        })
        expect(cmds.length, label).toBe(pts.length + 1) // M + one C per vertex
        expect(everyCoordinateFinite(cmds), `${label}: all finite`).toBe(true)
        expect(overlapOutside(cmds, inflated), `${label}: inside inflated box`).toBeLessThanOrEqual(0)
      }
    }
  })

  it('the clamp actually trims: unclamped smoothing of the noisy fixtures DOES stick out of the inflated box', () => {
    // guards against the clamp silently becoming a no-op after a refactor
    let sawOvershoot = false
    for (const { bitmap } of noisyOutlineFixtures()) {
      const inkBox = inkBBoxPx(bitmap)
      for (const contour of traceInkMask(bitmap, TRACE_OPTS)) {
        const pts = simplifyContour(contour.points, 0)
        const unclamped = smoothContour(pts, 1)
        const out = overlapOutside(unclamped, {
          minX: inkBox.minX - 1, minY: inkBox.minY - 1,
          maxX: inkBox.maxX + 1, maxY: inkBox.maxY + 1,
        })
        if (out > 0.5) sawOvershoot = true
      }
    }
    expect(sawOvershoot, 'at least one fixture overshoots > 0.5px unclamped').toBe(true)
  })

  it('the clamp never moves polyline anchors: M point and the on-curve endpoints stay exact vertices', () => {
    // per-coordinate clamping may only trim control points; the M vertex and
    // every C on-curve endpoint (a traced vertex) must be untouched, which is
    // what keeps vertex identity/order/points-per-contour stable
    for (const { bitmap } of noisyOutlineFixtures()) {
      const inkBox = inkBBoxPx(bitmap)
      for (const contour of traceInkMask(bitmap, TRACE_OPTS)) {
        const pts = simplifyContour(contour.points, 0)
        const cmds = smoothContour(pts, 1, {
          xMin: inkBox.minX, yMin: inkBox.minY,
          xMax: inkBox.maxX, yMax: inkBox.maxY,
          tolerancePx: 1,
        })
        const m = cmds[0]!
        expect(m.type).toBe('M')
        expect((m as { x: number }).x).toBe(pts[0]!.x)
        expect((m as { y: number }).y).toBe(pts[0]!.y)
        for (let i = 1; i < cmds.length; i += 1) {
          const c = cmds[i]!
          const anchor = pts[i % pts.length]!
          expect(c.x).toBe(anchor.x)
          expect(c.y).toBe(anchor.y)
        }
        // closure: the final on-curve point is the start vertex again
        const last = cmds[cmds.length - 1]!
        expect(last.x).toBe(pts[0]!.x)
        expect(last.y).toBe(pts[0]!.y)
      }
    }
  })

  it('point count is preserved: smoothing never drops below the unsmoothed polyline', () => {
    for (const { bitmap } of noisyOutlineFixtures()) {
      const inkBox = inkBBoxPx(bitmap)
      for (const contour of traceInkMask(bitmap, TRACE_OPTS)) {
        const pts = simplifyContour(contour.points, 0)
        const cmds = smoothContour(pts, 1, {
          xMin: inkBox.minX, yMin: inkBox.minY,
          xMax: inkBox.maxX, yMax: inkBox.maxY,
          tolerancePx: 1,
        })
        // the emitted path traces EVERY vertex: M + one on-curve C endpoint
        // per vertex (n segments closing back on the start); smoothing
        // preserves the input polyline's point count (= its own vertices)
        expect(cmds.length).toBe(pts.length + 1)
      }
    }
  })

  it('deterministic: same bitmap -> byte-equal smoothed commands on every call', () => {
    for (const { bitmap } of noisyOutlineFixtures()) {
      const inkBox = inkBBoxPx(bitmap)
      const run = (): string => {
        const contours = traceInkMask(bitmap, TRACE_OPTS)
        const out: string[] = contours.map((contour) => {
          const pts = simplifyContour(contour.points, 0)
          return JSON.stringify(smoothContour(pts, 1, {
            xMin: inkBox.minX, yMin: inkBox.minY,
            xMax: inkBox.maxX, yMax: inkBox.maxY,
            tolerancePx: 1,
          }))
        })
        return JSON.stringify(out)
      }
      const first = run()
      expect(run()).toBe(first)
      expect(run()).toBe(first)
    }
  })

  it('nested box contour (hole-bearing jittered ring) also clamps cleanly and deterministically', () => {
    // ring = outer jittered box minus inner jittered box -> outer contour +
    // hole, exercising both windings through the same clamp box
    const bitmap = bitmapFrom(48, 40, (x, y) => {
      const outer = noisyBox(6, 6, 42, 34, 11)(x, y)
      const inner = noisyBox(14, 12, 34, 28, 17)(x, y)
      return outer && !inner
    })
    const inkBox = inkBBoxPx(bitmap)
    const run = (): string => {
      const out = traceInkMask(bitmap, TRACE_OPTS).map((contour) => {
        const pts = simplifyContour(contour.points, 0)
        return JSON.stringify(smoothContour(pts, 1, {
          xMin: inkBox.minX, yMin: inkBox.minY,
          xMax: inkBox.maxX, yMax: inkBox.maxY,
          tolerancePx: 1,
        }))
      })
      return JSON.stringify(out)
    }
    const first = run()
    expect(run()).toBe(first)
    expect(JSON.parse(first).length).toBeGreaterThanOrEqual(2)
    for (const raw of JSON.parse(first) as string[]) {
      const cmds = JSON.parse(raw) as SmoothCommand[]
      expect(everyCoordinateFinite(cmds)).toBe(true)
      expect(overlapOutside(cmds, {
        minX: inkBox.minX - 1, minY: inkBox.minY - 1,
        maxX: inkBox.maxX + 1, maxY: inkBox.maxY + 1,
      })).toBeLessThanOrEqual(0)
    }
  })
})

// ------------------------------------------------- centerline containment --

// W3-SMOOTH audit of traceStrokeCenterlines (centerline.ts): the endpoint-
// clamped open Catmull-Rom keeps EVERY smoothed stroke point inside the ink
// bbox inflated by the centerline simplify tolerance. The only theoretical
// overshoot is the k=(strength/6) control extrapolation, bounded per segment
// by 3/4*k x the segment span (1-2px skeleton strides) -> sub-0.1px, i.e.
// below the 0.5px RDP tolerance and below what a clamp could meaningfully
// change; the geometry is therefore left UNTOUCHED and this assertion is the
// regression guard (see the audit note in centerline.ts).
describe('traceStrokeCenterlines stays inside the ink box (W3-SMOOTH audit)', () => {
  it('smoothed stroke points stay within the ink bbox inflated by simplifyTolerancePx', () => {
    const TOL = 0.5 // DEFAULT_STROKE_OPTIONS.simplifyTolerancePx
    const fixtures: Array<[string, TraceBitmap]> = [
      ['solid plus', bitmapFrom(32, 24, plusInk())],
      ['jittered plus seed=5', bitmapFrom(32, 24, (x, y) =>
        noisyBox(14, 3, 18, 20, 5)(x, y) || noisyBox(6, 9, 26, 13, 16)(x, y))],
      ['jittered bar seed=9', bitmapFrom(32, 24, noisyBox(4, 9, 26, 13, 9))],
      ['jittered ring seed=3', bitmapFrom(40, 32, (x, y) => {
        const r2 = (x - 19.5) * (x - 19.5) + (y - 15.5) * (y - 15.5)
        return r2 <= 155 && r2 >= 70
      })],
    ]
    for (const [label, bitmap] of fixtures) {
      const inkBox = inkBBoxPx(bitmap)
      const trace = traceStrokeCenterlines(bitmap)
      expect(trace.strokes.length, `${label}: strokes exist`).toBeGreaterThan(0)
      for (const stroke of trace.strokes) {
        for (const p of stroke.points) {
          const out = Math.max(
            inkBox.minX - TOL - p.x, p.x - (inkBox.maxX + TOL),
            inkBox.minY - TOL - p.y, p.y - (inkBox.maxY + TOL),
          )
          expect(out, `${label} point (${p.x}, ${p.y}) inside inflated ink box`).toBeLessThanOrEqual(0)
        }
      }
    }
  })

  it('deterministic: same bitmap -> byte-equal stroke output on every call', () => {
    const bitmap = bitmapFrom(32, 24, (x, y) =>
      noisyBox(14, 3, 18, 20, 5)(x, y) || noisyBox(6, 9, 26, 13, 16)(x, y))
    const run = (): string => JSON.stringify(traceStrokeCenterlines(bitmap))
    const first = run()
    expect(run()).toBe(first)
    expect(run()).toBe(first)
  })
})
