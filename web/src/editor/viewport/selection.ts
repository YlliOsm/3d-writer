/**
 * Geometry hit-testing for pointer entity selection (drawing mm space).
 * Distance returns are in mm; the caller supplies a tolerance sized from the
 * viewport zoom (e.g. 8px / transform.scale).
 */
import type { Entity, Geometry } from '../../api/types'

const TAU = Math.PI * 2

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}

function dist2(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx
  const dy = ay - by
  return dx * dx + dy * dy
}

function pointSegmentDistance2(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const length2 = dist2(x1, y1, x2, y2)
  if (length2 === 0) {
    return dist2(px, py, x1, y1)
  }
  const t = clamp01(((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / length2)
  return dist2(px, py, x1 + t * (x2 - x1), y1 + t * (y2 - y1))
}

function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360
}

/** Angular sweep from start to end in the given direction (degrees, 0..360). */
function arcSweep(a0: number, a1: number, direction: 'cw' | 'ccw'): number {
  const start = normalizeDeg(a0)
  const end = normalizeDeg(a1)
  if (direction === 'ccw') {
    return ((end - start) % 360 + 360) % 360
  }
  return ((start - end) % 360 + 360) % 360
}

function arcPoint(cx: number, cy: number, r: number, angleDeg: number): { x: number; y: number } {
  const rad = (angleDeg * Math.PI) / 180
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }
}

function arcDistance(px: number, py: number, g: Extract<Geometry, { type: 'arc' }>): number {
  if (g.r <= 0) {
    return Math.hypot(px - g.cx, py - g.cy)
  }
  const radial = Math.abs(Math.hypot(px - g.cx, py - g.cy) - g.r)
  const pointerAngle = normalizeDeg((Math.atan2(py - g.cy, px - g.cx) * 180) / Math.PI)
  const sweep = arcSweep(g.startAngleDeg, g.endAngleDeg, g.direction)
  const startA = normalizeDeg(g.startAngleDeg)
  // on-arc test: pointer lies within the swept range from the start angle
  const onArc = sweep >= 360 - 1e-9 || arcSweep(startA, pointerAngle, g.direction) <= sweep + 1e-9
  const inArcDistance = onArc ? radial : Infinity
  const p1 = arcPoint(g.cx, g.cy, g.r, startA)
  const p2 = arcPoint(g.cx, g.cy, g.r, normalizeDeg(g.endAngleDeg))
  const endpointDistance = Math.sqrt(Math.min(dist2(px, py, p1.x, p1.y), dist2(px, py, p2.x, p2.y)))
  return Math.min(inArcDistance, endpointDistance)
}

function ellipseDistance(px: number, py: number, g: Extract<Geometry, { type: 'ellipse' }>): number {
  const c = Math.cos(((g.rotationDeg ?? 0) * Math.PI) / 180)
  const s = Math.sin(((g.rotationDeg ?? 0) * Math.PI) / 180)
  // transform into the ellipse's un-rotated unit-radii space
  const dx = px - g.cx
  const dy = py - g.cy
  const ux = (dx * c + dy * s) / g.rx
  const uy = (-dx * s + dy * c) / g.ry
  const norm = Math.hypot(ux, uy)
  return Math.abs(norm - 1) * Math.min(g.rx, g.ry)
}

function bboxDistance(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = Math.max(x0 - px, 0, px - x1)
  const dy = Math.max(y0 - py, 0, py - y1)
  return Math.hypot(dx, dy)
}

export function geometryDistance(px: number, py: number, geometry: Geometry): number {
  switch (geometry.type) {
    case 'point':
      return Math.hypot(px - geometry.x, py - geometry.y)
    case 'line':
      return Math.sqrt(pointSegmentDistance2(px, py, geometry.x1, geometry.y1, geometry.x2, geometry.y2))
    case 'polyline':
    case 'spline': {
      const pts = geometry.points
      let best = Infinity
      for (let i = 0; i < pts.length - 1; i += 1) {
        best = Math.min(best, pointSegmentDistance2(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]))
      }
      if (geometry.type === 'spline' && geometry.closed && pts.length > 2) {
        const last = pts[pts.length - 1]
        best = Math.min(best, pointSegmentDistance2(px, py, last[0], last[1], pts[0][0], pts[0][1]))
      }
      return Math.sqrt(best)
    }
    case 'circle': {
      if (geometry.r <= 0) {
        return Math.hypot(px - geometry.cx, py - geometry.cy)
      }
      return Math.abs(Math.hypot(px - geometry.cx, py - geometry.cy) - geometry.r)
    }
    case 'arc':
      return arcDistance(px, py, geometry)
    case 'ellipse':
      return ellipseDistance(px, py, geometry)
    case 'text': {
      const h = geometry.heightMm ?? 3.5
      const textLines = (geometry.text ?? '').split('\n')
      const widest = Math.max(1, ...textLines.map((line) => line.length)) * h * 0.6
      return bboxDistance(px, py, geometry.x, geometry.y - h, geometry.x + widest, geometry.y)
    }
    default:
      return Infinity
  }
}

export interface HitMatch {
  entity: Entity
  distanceMm: number
}

/** Best (nearest) hit within tolerance, or null. Locked/construction is still pickable. */
export function pickEntity(entities: Entity[], xMm: number, yMm: number, toleranceMm: number): HitMatch | null {
  let best: HitMatch | null = null
  for (const entity of entities) {
    const distance = geometryDistance(xMm, yMm, entity.geometry)
    if (distance <= toleranceMm && (!best || distance < best.distanceMm)) {
      best = { entity, distanceMm: distance }
    }
  }
  return best
}

// Arc param helpers shared with the renderer (keeps sweep math in one place).
export { arcSweep, arcPoint, TAU }
