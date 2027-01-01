/**
 * Immutable document transforms shared by the F2 panels and tools. Every
 * function takes the document and returns a NEW document object — callers
 * commit through useDocumentEditor().update (optimistic version PUT).
 */
import type {
  Constraint,
  Dimension,
  DocumentEnvelope,
  Entity,
  Geometry,
  Layer,
  ReviewStatus,
  TraceDocument,
} from '../api/types'

export type TraceDoc = TraceDocument['document']

// ---------------------------------------------------------------- id helpers --

/** Next free `prefix-<n>` id (n = highest existing suffix + 1). */
export function nextId(doc: TraceDoc, prefix: string): string {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`)
  let max = 0
  for (const entity of doc.entities) {
    const match = pattern.exec(entity.id)
    if (match) {
      max = Math.max(max, Number.parseInt(match[1], 10))
    }
  }
  return `${prefix}-${max + 1}`
}

function nextListId(list: Array<{ id: string }>, prefix: string): string {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`)
  let max = 0
  for (const item of list) {
    const match = pattern.exec(item.id)
    if (match) {
      max = Math.max(max, Number.parseInt(match[1], 10))
    }
  }
  return `${prefix}-${max + 1}`
}

// ------------------------------------------------------------------ entities --

export function withEntities(doc: TraceDoc, entities: Entity[]): TraceDoc {
  return { ...doc, entities }
}

export function addEntities(doc: TraceDoc, added: Entity[]): TraceDoc {
  return { ...doc, entities: [...doc.entities, ...added] }
}

/** Replace the geometry of specific entities (solver adjustments, handle drags). */
export function withEntityGeometries(doc: TraceDoc, geometries: Record<string, Geometry>): TraceDoc {
  const changed = Object.keys(geometries)
  if (changed.length === 0) {
    return doc
  }
  return {
    ...doc,
    entities: doc.entities.map((entity) => {
      const geometry = geometries[entity.id]
      return geometry ? markEdited(entity, { ...entity, geometry }) : entity
    }),
  }
}

export function patchEntity(doc: TraceDoc, entityId: string, patch: Partial<Entity>): TraceDoc {
  return {
    ...doc,
    entities: doc.entities.map((entity) =>
      entity.id === entityId ? markEdited(entity, { ...entity, ...patch }) : entity,
    ),
  }
}

export function removeEntities(doc: TraceDoc, ids: Array<string>): TraceDoc {
  const drop = new Set(ids)
  return { ...doc, entities: doc.entities.filter((entity) => !drop.has(entity.id)) }
}

export function duplicateInto(doc: TraceDoc, ids: Array<string>, offsetDx = 2, offsetDy = -2): { doc: TraceDoc; newIds: string[] } {
  const byId = new Map(doc.entities.map((entity) => [entity.id, entity]))
  const clones: Entity[] = []
  for (const id of ids) {
    const original = byId.get(id)
    if (!original) {
      continue
    }
    const cloneId = nextId({ ...doc, entities: [...doc.entities, ...clones] }, original.type)
    clones.push({
      ...original,
      id: cloneId,
      geometry: translateGeometryForDuplicate(original.geometry, offsetDx, offsetDy),
      reviewStatus: 'pending',
      provenance: { origin: 'user', edited: false, editedHistory: ['duplicate'] },
    })
  }
  return { doc: addEntities(doc, clones), newIds: clones.map((c) => c.id) }
}

function translateGeometryForDuplicate(geometry: Geometry, dx: number, dy: number): Geometry {
  // tiny local copy to avoid a circular import with editor/tools/operations
  switch (geometry.type) {
    case 'point':
      return { ...geometry, x: geometry.x + dx, y: geometry.y + dy }
    case 'line':
      return { ...geometry, x1: geometry.x1 + dx, y1: geometry.y1 + dy, x2: geometry.x2 + dx, y2: geometry.y2 + dy }
    case 'circle':
      return { ...geometry, cx: geometry.cx + dx, cy: geometry.cy + dy }
    case 'arc':
      return { ...geometry, cx: geometry.cx + dx, cy: geometry.cy + dy }
    case 'ellipse':
      return { ...geometry, cx: geometry.cx + dx, cy: geometry.cy + dy }
    case 'polyline':
    case 'spline':
      return { ...geometry, points: geometry.points.map(([px, py]) => [px + dx, py + dy]) }
    case 'text':
      return { ...geometry, x: geometry.x + dx, y: geometry.y + dy }
    default:
      return geometry
  }
}

/** Batch review-status change (SPEC S9 approve/flag/reject individually or in batches). */
export function setReviewStatus(doc: TraceDoc, ids: Array<string>, status: ReviewStatus): TraceDoc {
  const targets = new Set(ids)
  return {
    ...doc,
    entities: doc.entities.map((entity) =>
      targets.has(entity.id) ? { ...entity, reviewStatus: status } : entity,
    ),
  }
}

function markEdited(original: Entity, next: Entity): Entity {
  if (original.geometry === next.geometry) {
    return next
  }
  return {
    ...next,
    provenance: {
      origin: next.provenance?.origin ?? 'user',
      edited: true,
      editedHistory: [...(next.provenance?.editedHistory ?? []), 'geometry-edit'],
    },
  }
}

// -------------------------------------------------------------------- layers --

export function patchLayer(doc: TraceDoc, layerId: string, patch: Partial<Layer>): TraceDoc {
  return { ...doc, layers: doc.layers.map((layer) => (layer.id === layerId ? { ...layer, ...patch } : layer)) }
}

export function addLayer(doc: TraceDoc, name: string, kind: Layer['kind'] = 'main'): TraceDoc {
  const layer: Layer = {
    id: nextListId(doc.layers, 'layer'),
    name,
    kind,
    visible: true,
    exportable: true,
    locked: false,
  }
  return { ...doc, layers: [...doc.layers, layer] }
}

/** Move a layer by `delta` positions in the stack (reorder). */
export function moveLayer(doc: TraceDoc, layerId: string, delta: number): TraceDoc {
  const index = doc.layers.findIndex((layer) => layer.id === layerId)
  if (index < 0) {
    return doc
  }
  const target = Math.min(doc.layers.length - 1, Math.max(0, index + delta))
  if (target === index) {
    return doc
  }
  const layers = [...doc.layers]
  const [moved] = layers.splice(index, 1)
  layers.splice(target, 0, moved)
  return { ...doc, layers }
}

// ---------------------------------------------------------------- constraints --

export function upsertConstraint(doc: TraceDoc, constraint: Constraint): TraceDoc {
  const constraints = doc.constraints ?? []
  const exists = constraints.some((c) => c.id === constraint.id)
  return {
    ...doc,
    constraints: exists
      ? constraints.map((c) => (c.id === constraint.id ? constraint : c))
      : [...constraints, constraint],
  }
}

export function patchConstraint(doc: TraceDoc, constraintId: string, patch: Partial<Constraint>): TraceDoc {
  return {
    ...doc,
    constraints: (doc.constraints ?? []).map((c) => (c.id === constraintId ? { ...c, ...patch } : c)),
  }
}

export function removeConstraints(doc: TraceDoc, ids: Array<string>): TraceDoc {
  const drop = new Set(ids)
  return { ...doc, constraints: (doc.constraints ?? []).filter((c) => !drop.has(c.id)) }
}

/**
 * Write a finished solve job back into the document: adjusted geometries,
 * per-constraint residuals + solver status. The backend `run()` reports
 * `underconstrained`, but the schema SolverStatus literal only allows
 * `unconstrained` — mapped here so the PUT always validates.
 */
export function applySolverResult(
  doc: TraceDoc,
  result: {
    status?: string
    perConstraintResiduals?: Record<string, number>
    adjustedEntities?: Record<string, Record<string, unknown>>
  },
): TraceDoc {
  let next = doc
  const adjusted = result.adjustedEntities ?? {}
  const geometries: Record<string, Geometry> = {}
  for (const entity of next.entities) {
    const flat = adjusted[entity.id]
    if (flat) {
      const geometry = geometryFromSolverParams(flat)
      if (geometry) {
        geometries[entity.id] = geometry
      }
    }
  }
  next = withEntityGeometries(next, geometries)
  const residuals = result.perConstraintResiduals ?? {}
  const solverStatus = mapSolverStatus(result.status)
  next = {
    ...next,
    constraints: (next.constraints ?? []).map((constraint) => ({
      ...constraint,
      residual: typeof residuals[constraint.id] === 'number' ? Math.max(0, residuals[constraint.id]) : constraint.residual,
      solverStatus: solverStatus ?? constraint.solverStatus ?? null,
    })),
  }
  return next
}

/** Map run() status → schema SolverStatus (null = leave unchanged). */
export function mapSolverStatus(status: string | undefined): 'unconstrained' | 'fully-constrained' | 'inconsistent' | 'failed' | null {
  switch (status) {
    case 'fully-constrained':
      return 'fully-constrained'
    case 'underconstrained':
      return 'unconstrained'
    case 'inconsistent':
      return 'inconsistent'
    case 'failed':
      return 'failed'
    default:
      return null
  }
}

/** Rebuild a typed Geometry from a solver flat param dict ({type, x1, ...}). */
export function geometryFromSolverParams(flat: Record<string, unknown>): Geometry | null {
  const type = flat['type']
  const num = (key: string): number => Number(flat[key])
  switch (type) {
    case 'point':
      return { type: 'point', x: num('x'), y: num('y') }
    case 'line':
      return { type: 'line', x1: num('x1'), y1: num('y1'), x2: num('x2'), y2: num('y2') }
    case 'circle':
      return { type: 'circle', cx: num('cx'), cy: num('cy'), r: num('r') }
    case 'arc':
      return {
        type: 'arc',
        cx: num('cx'),
        cy: num('cy'),
        r: num('r'),
        startAngleDeg: num('startAngleDeg'),
        endAngleDeg: num('endAngleDeg'),
        direction: flat['direction'] === 'cw' ? 'cw' : 'ccw',
      }
    case 'ellipse':
      return { type: 'ellipse', cx: num('cx'), cy: num('cy'), rx: num('rx'), ry: num('ry'), rotationDeg: num('rotationDeg') }
    default:
      return null
  }
}

// ----------------------------------------------------------------- dimensions --

export function patchDimension(doc: TraceDoc, dimensionId: string, patch: Partial<Dimension>): TraceDoc {
  return {
    ...doc,
    dimensions: (doc.dimensions ?? []).map((d) => (d.id === dimensionId ? { ...d, ...patch } : d)),
  }
}

export function upsertDimension(doc: TraceDoc, dimension: Dimension): TraceDoc {
  const dimensions = doc.dimensions ?? []
  const exists = dimensions.some((d) => d.id === dimension.id)
  return {
    ...doc,
    dimensions: exists
      ? dimensions.map((d) => (d.id === dimension.id ? dimension : d))
      : [...dimensions, dimension],
  }
}

// --------------------------------------------------------------------- helpers --

export function entitiesById(doc: TraceDoc | null | undefined): Map<string, Entity> {
  return new Map((doc?.entities ?? []).map((entity) => [entity.id, entity]))
}

export function envelopeVersion(envelope: DocumentEnvelope | null | undefined): number | null {
  return envelope?.version ?? null
}
