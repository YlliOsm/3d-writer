/**
 * Snapping (SPEC §7): endpoint / center / intersection / grid candidates with a
 * tolerance-parameterized picker. All math is drawing-mm; the caller converts a
 * screen-pixel tolerance to mm via the view transform (px / scale).
 */
import type { Entity, Geometry } from '../api/types'

export type SnapKind = 'endpoint' | 'center' | 'intersection' | 'tangency' | 'grid'

export interface SnapCandidate {
  kind: SnapKind
  x: number
  y: number
  /** Entity the candidate came from (grid/intersection-less snaps omit it). */
  sourceEntityId?: string
}

export interface SnapConfig {
  endpoints: boolean
  centers: boolean
  intersections: boolean
  tangencies: boolean
  grid: boolean
}

export const DEFAULT_SNAP_CONFIG: SnapConfig = {
  endpoints: true,
  centers: true,
  intersections: false,
  tangencies: true,
  grid: true,
}

export const DEFAULT_SNAP_TOLERANCE_PX = 10
export const DEFAULT_GRID_SPACING_MM = 5

function lineEndpoints(g: Extract<Geometry, { type: 'line' }>): Array<{ x: number; y: number }> {
  return [
    { x: g.x1, y: g.y1 },
    { x: g.x2, y: g.y2 },
  ]
}

/** Collect snap candidates from entity geometry (endpoints + centers). */
export function entitySnapCandidates(entity: Entity): SnapCandidate[] {
  const out: SnapCandidate[] = []
  const g = entity.geometry
  switch (g.type) {
    case 'line':
      for (const p of lineEndpoints(g)) {
        out.push({ kind: 'endpoint', ...p, sourceEntityId: entity.id })
      }
      break
    case 'circle':
      out.push({ kind: 'center', x: g.cx, y: g.cy, sourceEntityId: entity.id })
      break
    case 'arc':
      out.push(
        { kind: 'center', x: g.cx, y: g.cy, sourceEntityId: entity.id },
        {
          kind: 'endpoint',
          x: g.cx + g.r * Math.cos((g.startAngleDeg * Math.PI) / 180),
          y: g.cy + g.r * Math.sin((g.startAngleDeg * Math.PI) / 180),
          sourceEntityId: entity.id,
        },
        {
          kind: 'endpoint',
          x: g.cx + g.r * Math.cos((g.endAngleDeg * Math.PI) / 180),
          y: g.cy + g.r * Math.sin((g.endAngleDeg * Math.PI) / 180),
          sourceEntityId: entity.id,
        },
      )
      break
    case 'polyline':
    case 'spline':
      for (const p of g.points) {
        out.push({ kind: 'endpoint', x: p[0], y: p[1], sourceEntityId: entity.id })
      }
      break
    case 'point':
      out.push({ kind: 'endpoint', x: g.x, y: g.y, sourceEntityId: entity.id })
      break
    case 'ellipse':
      out.push({ kind: 'center', x: g.cx, y: g.cy, sourceEntityId: entity.id })
      break
    default:
      break
  }
  return out
}

/** All candidates for a document slice: entities first, then grid points. */
export function snapCandidatesFor(
  entities: Entity[],
  config: Pick<SnapConfig, 'endpoints' | 'centers' | 'intersections'>,
): SnapCandidate[] {
  const out: SnapCandidate[] = []
  const endpoints: SnapCandidate[] = []
  const centers: SnapCandidate[] = []
  for (const entity of entities) {
    for (const candidate of entitySnapCandidates(entity)) {
      if (candidate.kind === 'endpoint' && config.endpoints) {
        endpoints.push(candidate)
      }
      if (candidate.kind === 'center' && config.centers) {
        centers.push(candidate)
      }
    }
  }
  out.push(...endpoints, ...centers)
  if (config.intersections) {
    out.push(...lineIntersections(entities))
  }
  return out
}

/** Proper line-line intersections (pairwise, parallel pairs skipped). */
export function lineIntersections(entities: Entity[]): SnapCandidate[] {
  const lines = entities.filter((e): e is Entity & { geometry: Extract<Geometry, { type: 'line' }> } => e.geometry.type === 'line')
  const out: SnapCandidate[] = []
  for (let i = 0; i < lines.length; i += 1) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const hit = infiniteLineIntersection(lines[i].geometry, lines[j].geometry)
      if (hit) {
        out.push({ kind: 'intersection', ...hit })
      }
    }
  }
  return out
}

/** Intersection of two infinite lines, or null when parallel. */
export function infiniteLineIntersection(
  a: Extract<Geometry, { type: 'line' }>,
  b: Extract<Geometry, { type: 'line' }>,
): { x: number; y: number } | null {
  const d1x = a.x2 - a.x1
  const d1y = a.y2 - a.y1
  const d2x = b.x2 - b.x1
  const d2y = b.y2 - b.y1
  const denom = d1x * d2y - d1y * d2x
  if (Math.abs(denom) < 1e-9) {
    return null
  }
  const t = ((b.x1 - a.x1) * d2y - (b.y1 - a.y1) * d2x) / denom
  return { x: a.x1 + t * d1x, y: a.y1 + t * d1y }
}

/**
 * Pick the nearest candidate within `toleranceMm`, or the grid point nearest
 * the pointer when nothing entity-based matches and grid snapping is on.
 * Priority is inherent in candidate order (endpoints before centers).
 */
export function snapPoint(
  xMm: number,
  yMm: number,
  candidates: SnapCandidate[],
  toleranceMm: number,
  gridMm: number | null,
): SnapCandidate | null {
  let best: SnapCandidate | null = null
  let bestD2 = toleranceMm * toleranceMm
  for (const candidate of candidates) {
    const dx = candidate.x - xMm
    const dy = candidate.y - yMm
    const d2 = dx * dx + dy * dy
    if (d2 <= bestD2) {
      best = candidate
      bestD2 = d2
    }
  }
  if (best) {
    return best
  }
  if (gridMm != null && gridMm > 0) {
    const gx = Math.round(xMm / gridMm) * gridMm
    const gy = Math.round(yMm / gridMm) * gridMm
    const d2 = (gx - xMm) ** 2 + (gy - yMm) ** 2
    if (d2 <= bestD2) {
      return { kind: 'grid', x: gx, y: gy }
    }
  }
  return null
}

/**
 * Tangency snap (SPEC §7): the point on a circle/arc where the radius through
 * the pointer lands — the perpendicular foot of that radius. The tangent line
 * at that point is perpendicular to the radius, so dragging an endpoint onto
 * it makes the endpoint's segment tangent to the circle. Null at the center
 * (direction undefined) or for degenerate r ≤ 0.
 */
export function tangentPointOnCircle(
  cx: number,
  cy: number,
  r: number,
  px: number,
  py: number,
): { x: number; y: number } | null {
  if (!(r > 0)) {
    return null
  }
  const dx = px - cx
  const dy = py - cy
  const d = Math.hypot(dx, dy)
  if (d < 1e-9) {
    return null
  }
  return { x: cx + (dx / d) * r, y: cy + (dy / d) * r }
}

function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360
}

/** Is `angleDeg` inside the swept span of an arc (ccw from start to end)? */
function angleOnArc(
  angleDeg: number,
  startAngleDeg: number,
  endAngleDeg: number,
  direction: 'cw' | 'ccw',
): boolean {
  const span = normalizeDeg(endAngleDeg - startAngleDeg)
  if (span >= 360 - 1e-9) {
    return true
  }
  const rel = normalizeDeg(angleDeg - startAngleDeg)
  return direction === 'ccw' ? rel <= span + 1e-9 : 360 - rel <= span + 1e-9
}

/**
 * Tangency candidates for circles/arcs relative to a pointer position: the
 * on-arc footprint of the radius through (px, py). Arcs contribute a candidate
 * only when the foot lies within their swept range.
 */
export function tangentSnapCandidates(entities: Entity[], px: number, py: number): SnapCandidate[] {
  const out: SnapCandidate[] = []
  for (const entity of entities) {
    const g = entity.geometry
    if (g.type !== 'circle' && g.type !== 'arc') {
      continue
    }
    const pointerAngle = normalizeDeg((Math.atan2(py - g.cy, px - g.cx) * 180) / Math.PI)
    if (g.type === 'arc' && !angleOnArc(pointerAngle, g.startAngleDeg, g.endAngleDeg, g.direction)) {
      continue
    }
    const foot = tangentPointOnCircle(g.cx, g.cy, g.r, px, py)
    if (foot) {
      out.push({ kind: 'tangency', x: foot.x, y: foot.y, sourceEntityId: entity.id })
    }
  }
  return out
}

export function snapMarkerLabel(kind: SnapKind): string {
  switch (kind) {
    case 'endpoint':
      return 'endpoint'
    case 'center':
      return 'center'
    case 'intersection':
      return 'intersect'
    case 'tangency':
      return 'tangent'
    case 'grid':
      return 'grid'
  }
}
