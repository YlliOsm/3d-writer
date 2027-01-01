/**
 * Pure geometry operations behind the editor tools (SPEC §7 operations list).
 * Everything here is drawing-mm in / Entity-or-Geometry out, fully immutable —
 * the tools layer commits results through the document editor (optimistic PUT).
 */
import type { ArcDirection, Constraint, Entity, Geometry } from '../../api/types'
import { infiniteLineIntersection } from '../snapping'

type LineGeometry = Extract<Geometry, { type: 'line' }>
type CircleGeometry = Extract<Geometry, { type: 'circle' }>
type ArcGeometry = Extract<Geometry, { type: 'arc' }>

export interface Point2 {
  x: number
  y: number
}

const RAD = Math.PI / 180
const DEG = 180 / Math.PI

function rotatePoint(p: Point2, pivot: Point2, angleDeg: number): Point2 {
  const rad = angleDeg * RAD
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const dx = p.x - pivot.x
  const dy = p.y - pivot.y
  return { x: pivot.x + dx * cos - dy * sin, y: pivot.y + dx * sin + dy * cos }
}

/** Translate any geometry by (dx, dy) mm. */
export function translateGeometry(g: Geometry, dx: number, dy: number): Geometry {
  switch (g.type) {
    case 'point':
      return { ...g, x: g.x + dx, y: g.y + dy }
    case 'line':
      return { ...g, x1: g.x1 + dx, y1: g.y1 + dy, x2: g.x2 + dx, y2: g.y2 + dy }
    case 'circle':
      return { ...g, cx: g.cx + dx, cy: g.cy + dy }
    case 'arc':
      return { ...g, cx: g.cx + dx, cy: g.cy + dy }
    case 'ellipse':
      return { ...g, cx: g.cx + dx, cy: g.cy + dy }
    case 'polyline':
    case 'spline':
      return { ...g, points: g.points.map(([px, py]) => [px + dx, py + dy]) }
    case 'text':
      return { ...g, x: g.x + dx, y: g.y + dy }
    default:
      return g
  }
}

/** Rotate any geometry about a pivot (degrees, ccw positive in mm space). */
export function rotateGeometry(g: Geometry, pivot: Point2, angleDeg: number): Geometry {
  switch (g.type) {
    case 'point': {
      const p = rotatePoint({ x: g.x, y: g.y }, pivot, angleDeg)
      return { ...g, x: p.x, y: p.y }
    }
    case 'line': {
      const a = rotatePoint({ x: g.x1, y: g.y1 }, pivot, angleDeg)
      const b = rotatePoint({ x: g.x2, y: g.y2 }, pivot, angleDeg)
      return { ...g, x1: a.x, y1: a.y, x2: b.x, y2: b.y }
    }
    case 'circle': {
      const c = rotatePoint({ x: g.cx, y: g.cy }, pivot, angleDeg)
      return { ...g, cx: c.x, cy: c.y }
    }
    case 'arc': {
      const c = rotatePoint({ x: g.cx, y: g.cy }, pivot, angleDeg)
      return { ...g, cx: c.x, cy: c.y, startAngleDeg: g.startAngleDeg + angleDeg, endAngleDeg: g.endAngleDeg + angleDeg }
    }
    case 'ellipse': {
      const c = rotatePoint({ x: g.cx, y: g.cy }, pivot, angleDeg)
      return { ...g, cx: c.x, cy: c.y, rotationDeg: (g.rotationDeg ?? 0) + angleDeg }
    }
    case 'polyline':
    case 'spline':
      return { ...g, points: g.points.map(([px, py]) => { const r = rotatePoint({ x: px, y: py }, pivot, angleDeg); return [r.x, r.y] }) }
    case 'text': {
      const p = rotatePoint({ x: g.x, y: g.y }, pivot, angleDeg)
      return { ...g, x: p.x, y: p.y, rotationDeg: (g.rotationDeg ?? 0) + angleDeg }
    }
    default:
      return g
  }
}

export function translateEntity(entity: Entity, dx: number, dy: number): Entity {
  return { ...entity, geometry: translateGeometry(entity.geometry, dx, dy) }
}

export function rotateEntity(entity: Entity, pivot: Point2, angleDeg: number): Entity {
  return { ...entity, geometry: rotateGeometry(entity.geometry, pivot, angleDeg) }
}

/** Duplicate with a fresh id, pending review status and manual provenance. */
export function duplicateEntity(entity: Entity, newId: string, offsetDx = 2, offsetDy = -2): Entity {
  return {
    ...entity,
    id: newId,
    geometry: translateGeometry(entity.geometry, offsetDx, offsetDy),
    reviewStatus: 'pending',
    provenance: { origin: 'user', edited: false, editedHistory: ['duplicate'] },
  }
}

/** Bounding box of a set of entities (mm). */
export function entitiesBoundingBox(entities: Entity[]): { min: Point2; max: Point2 } | null {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const consider = (p: Point2): void => {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  for (const entity of entities) {
    const g = entity.geometry
    switch (g.type) {
      case 'point':
        consider({ x: g.x, y: g.y })
        break
      case 'line':
        consider({ x: g.x1, y: g.y1 })
        consider({ x: g.x2, y: g.y2 })
        break
      case 'circle':
        consider({ x: g.cx - g.r, y: g.cy - g.r })
        consider({ x: g.cx + g.r, y: g.cy + g.r })
        break
      case 'arc': {
        const a0 = g.startAngleDeg * RAD
        const a1 = g.endAngleDeg * RAD
        consider({ x: g.cx + g.r * Math.cos(a0), y: g.cy + g.r * Math.sin(a0) })
        consider({ x: g.cx + g.r * Math.cos(a1), y: g.cy + g.r * Math.sin(a1) })
        consider({ x: g.cx, y: g.cy })
        break
      }
      case 'ellipse':
        consider({ x: g.cx - g.rx, y: g.cy - g.ry })
        consider({ x: g.cx + g.rx, y: g.cy + g.ry })
        break
      case 'polyline':
      case 'spline':
        for (const p of g.points) {
          consider({ x: p[0], y: p[1] })
        }
        break
      case 'text':
        consider({ x: g.x, y: g.y })
        break
      default:
        break
    }
  }
  if (!Number.isFinite(minX)) {
    return null
  }
  return { min: { x: minX, y: minY }, max: { x: maxX, y: maxY } }
}

/** Center of the selection bounding box — default rotate pivot. */
export function selectionCenter(entities: Entity[]): Point2 {
  const box = entitiesBoundingBox(entities)
  if (!box) {
    return { x: 0, y: 0 }
  }
  return { x: (box.min.x + box.max.x) / 2, y: (box.min.y + box.max.y) / 2 }
}

// ------------------------------------------------------------------ add tools --

let addCounter = 0

/** Stable-ish fresh id for user-added entities (caller dedupes via doc ids). */
export function freshId(prefix: string, existingIds: Iterable<string>): string {
  const used = new Set(existingIds)
  let n = ++addCounter
  while (used.has(`${prefix}-${n}`)) {
    n += 1
  }
  return `${prefix}-${n}`
}

export function makeLine(id: string, x1: number, y1: number, x2: number, y2: number, layerId?: string | null): Entity {
  return {
    id,
    type: 'line',
    geometry: { type: 'line', x1, y1, x2, y2 },
    layerId: layerId ?? null,
    reviewStatus: 'approved',
    provenance: { origin: 'user', edited: false, editedHistory: [] },
  }
}

export function makeCircle(id: string, cx: number, cy: number, r: number, layerId?: string | null): Entity {
  return {
    id,
    type: 'circle',
    geometry: { type: 'circle', cx, cy, r },
    layerId: layerId ?? null,
    reviewStatus: 'approved',
    provenance: { origin: 'user', edited: false, editedHistory: [] },
  }
}

export function makeArc(
  id: string,
  cx: number,
  cy: number,
  r: number,
  startAngleDeg: number,
  endAngleDeg: number,
  direction: ArcDirection = 'ccw',
  layerId?: string | null,
): Entity {
  return {
    id,
    type: 'arc',
    geometry: { type: 'arc', cx, cy, r, startAngleDeg, endAngleDeg, direction },
    layerId: layerId ?? null,
    reviewStatus: 'approved',
    provenance: { origin: 'user', edited: false, editedHistory: [] },
  }
}

/** Construction point (SPEC §7 add point); renders as a small cross. */
export function makePoint(id: string, x: number, y: number, layerId?: string | null): Entity {
  return {
    id,
    type: 'point',
    geometry: { type: 'point', x, y },
    layerId: layerId ?? null,
    construction: true,
    reviewStatus: 'approved',
    provenance: { origin: 'user', edited: false, editedHistory: [] },
  }
}

// ----------------------------------------------------------- modify operations --

/** Split a line at parameter t ∈ (0,1) into two entities; original is replaced. */
export function splitLine(entity: Entity, t: number): Array<Entity> | null {
  if (entity.geometry.type !== 'line' || t <= 0 || t >= 1) {
    return null
  }
  const g = entity.geometry
  const mx = g.x1 + t * (g.x2 - g.x1)
  const my = g.y1 + t * (g.y2 - g.y1)
  const first: Entity = {
    ...entity,
    id: `${entity.id}-a`,
    geometry: { type: 'line', x1: g.x1, y1: g.y1, x2: mx, y2: my },
    provenance: { origin: 'manual', edited: true, editedHistory: ['split'] },
  }
  const second: Entity = {
    ...entity,
    id: `${entity.id}-b`,
    geometry: { type: 'line', x1: mx, y1: my, x2: g.x2, y2: g.y2 },
    provenance: { origin: 'manual', edited: true, editedHistory: ['split'] },
  }
  return [first, second]
}

/**
 * Split an arc at parameter t ∈ (0,1) of its swept span into two arcs that
 * share the mid endpoint; both keep the original direction, center and radius.
 * The original entity is replaced by the caller. Null for non-arcs and for
 * degenerate t.
 */
export function splitArc(entity: Entity, t: number): Array<Entity> | null {
  if (entity.geometry.type !== 'arc' || t <= 0 || t >= 1) {
    return null
  }
  const g = entity.geometry
  // swept span magnitude: ccw measures end−start, cw measures start−end
  // (matches viewport/selection arcSweep); zero-span means a full circle
  let span =
    g.direction === 'ccw'
      ? (((g.endAngleDeg - g.startAngleDeg) % 360) + 360) % 360
      : (((g.startAngleDeg - g.endAngleDeg) % 360) + 360) % 360
  if (span < 1e-9) {
    span = 360
  }
  const step = g.direction === 'ccw' ? span * t : -span * t
  const midDeg = Number((g.startAngleDeg + step).toFixed(6))
  const provenance = { origin: 'manual' as const, edited: true, editedHistory: ['split'] }
  const first: Entity = {
    ...entity,
    id: `${entity.id}-a`,
    geometry: { ...g, endAngleDeg: midDeg },
    provenance,
  }
  const second: Entity = {
    ...entity,
    id: `${entity.id}-b`,
    geometry: { ...g, startAngleDeg: midDeg },
    provenance,
  }
  return [first, second]
}

/**
 * Trim/extend two lines to their (infinite) intersection: each line moves the
 * endpoint nearer the intersection onto it. Null when parallel/coincident.
 */
export function trimExtendLines(a: Entity, b: Entity): { a: Entity; b: Entity } | null {
  if (a.geometry.type !== 'line' || b.geometry.type !== 'line') {
    return null
  }
  const hit = infiniteLineIntersection(a.geometry, b.geometry)
  if (!hit) {
    return null
  }
  const snapNearest = (entity: Entity): Entity => {
    const g = entity.geometry as LineGeometry
    const d1 = Math.hypot(g.x1 - hit.x, g.y1 - hit.y)
    const d2 = Math.hypot(g.x2 - hit.x, g.y2 - hit.y)
    const geometry = d1 <= d2
      ? { ...g, x1: hit.x, y1: hit.y }
      : { ...g, x2: hit.x, y2: hit.y }
    return { ...entity, geometry, provenance: { origin: 'manual', edited: true, editedHistory: ['trim-extend'] } }
  }
  return { a: snapNearest(a), b: snapNearest(b) }
}

function samePoint(p: Point2, q: Point2, tol: number): boolean {
  return Math.hypot(p.x - q.x, p.y - q.y) <= tol
}

function lineOf(entity: Entity): LineGeometry | null {
  return entity.geometry.type === 'line' ? entity.geometry : null
}

/** Near-identical geometry check for the duplicate-removal tool. */
export function geometryEquivalent(a: Entity, b: Entity, tolMm: number): boolean {
  if (a.id === b.id || a.geometry.type !== b.geometry.type) {
    return false
  }
  const ga = a.geometry
  const gb = b.geometry
  switch (ga.type) {
    case 'line': {
      const l1 = ga
      const l2 = gb as LineGeometry
      const p1a = { x: l1.x1, y: l1.y1 }
      const p1b = { x: l1.x2, y: l1.y2 }
      const p2a = { x: l2.x1, y: l2.y1 }
      const p2b = { x: l2.x2, y: l2.y2 }
      return (samePoint(p1a, p2a, tolMm) && samePoint(p1b, p2b, tolMm))
        || (samePoint(p1a, p2b, tolMm) && samePoint(p1b, p2a, tolMm))
    }
    case 'circle':
      return Math.hypot(ga.cx - (gb as CircleGeometry).cx, ga.cy - (gb as CircleGeometry).cy) <= tolMm
        && Math.abs(ga.r - (gb as CircleGeometry).r) <= tolMm
    case 'arc': {
      const a2 = gb as ArcGeometry
      return Math.hypot(ga.cx - a2.cx, ga.cy - a2.cy) <= tolMm
        && Math.abs(ga.r - a2.r) <= tolMm
        && Math.abs(normalize360(ga.startAngleDeg - a2.startAngleDeg)) <= Math.max(0.5, tolMm)
        && Math.abs(normalize360(ga.endAngleDeg - a2.endAngleDeg)) <= Math.max(0.5, tolMm)
    }
    case 'point':
      return samePoint({ x: ga.x, y: ga.y }, { x: (gb as Extract<Geometry, { type: 'point' }>).x, y: (gb as Extract<Geometry, { type: 'point' }>).y }, tolMm)
    default:
      return false
  }
}

function normalize360(deg: number): number {
  let d = ((deg % 360) + 360) % 360
  if (d > 180) {
    d -= 360
  }
  return d
}

/**
 * Duplicate-removal (SPEC §7): keeps the first entity of each near-identical
 * run, reports the removed ids.
 */
export function removeDuplicateEntities(
  entities: Entity[],
  tolMm: number,
): { kept: Entity[]; removedIds: string[] } {
  const removed = new Set<string>()
  const kept: Entity[] = []
  for (let i = 0; i < entities.length; i += 1) {
    const candidate = entities[i]
    if (removed.has(candidate.id)) {
      continue
    }
    let duplicated = false
    for (const earlier of kept) {
      if (geometryEquivalent(earlier, candidate, tolMm)) {
        removed.add(candidate.id)
        duplicated = true
        break
      }
    }
    if (!duplicated) {
      kept.push(candidate)
    }
  }
  return { kept, removedIds: [...removed] }
}

/** Endpoints of any entity-ish geometry the solver-style tools care about. */
export function entityEnds(entity: Entity): Array<{ which: 1 | 2; p: Point2 }> {
  const line = lineOf(entity)
  if (line) {
    return [
      { which: 1, p: { x: line.x1, y: line.y1 } },
      { which: 2, p: { x: line.x2, y: line.y2 } },
    ]
  }
  if (entity.geometry.type === 'arc') {
    const g = entity.geometry
    const pt = (deg: number): Point2 => ({
      x: g.cx + g.r * Math.cos(deg * RAD),
      y: g.cy + g.r * Math.sin(deg * RAD),
    })
    return [
      { which: 1, p: pt(g.startAngleDeg) },
      { which: 2, p: pt(g.endAngleDeg) },
    ]
  }
  return []
}

/**
 * Coincident constraint between the NEAREST endpoint pair of two entities
 * (solver contract: parameter.endA/endB select the endpoints, defaults 2/1).
 */
export function coincidentConstraint(a: Entity, b: Entity, id: string): Constraint | null {
  const endsA = entityEnds(a)
  const endsB = entityEnds(b)
  let best: { endA: 1 | 2; endB: 1 | 2; d2: number } | null = null
  for (const ea of endsA) {
    for (const eb of endsB) {
      const d2 = (ea.p.x - eb.p.x) ** 2 + (ea.p.y - eb.p.y) ** 2
      if (!best || d2 < best.d2) {
        best = { endA: ea.which, endB: eb.which, d2 }
      }
    }
  }
  if (!best) {
    return null
  }
  return {
    id,
    type: 'coincident',
    entityIds: [a.id, b.id],
    parameter: { endA: best.endA, endB: best.endB },
    status: 'driving',
    enabled: true,
  }
}

export { DEG, RAD }
