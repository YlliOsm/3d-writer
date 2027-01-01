/**
 * Lane F2 editing tests: snapping, pure tool operations, document session
 * transforms and the tools store (vitest, jsdom, no DOM rendering — the
 * component panels are exercised by the e2e layer).
 */
import { describe, expect, it } from 'vitest'

import type { Entity, Geometry } from '../api/types'
import {
  snapCandidatesFor,
  snapPoint,
  snapMarkerLabel,
  type SnapCandidate,
} from '../editor/snapping'
import {
  coincidentConstraint,
  duplicateEntity,
  entitiesBoundingBox,
  freshId,
  removeDuplicateEntities,
  rotateEntity,
  splitLine,
  translateEntity,
  trimExtendLines,
} from '../editor/tools/operations'
import {
  addEntities,
  addLayer,
  applySolverResult,
  moveLayer,
  nextId,
  patchEntity,
  patchLayer,
  removeEntities,
  setReviewStatus,
  upsertConstraint,
  type TraceDoc,
} from '../plotforge-state/documentSession'
import { useToolsStore } from '../plotforge-state/toolsStore'

// ------------------------------------------------------------------ fixtures --

function line(id: string, x1: number, y1: number, x2: number, y2: number): Entity {
  return {
    id,
    type: 'line',
    geometry: { type: 'line', x1, y1, x2, y2 },
    layerId: 'l1',
  }
}

function circle(id: string, cx: number, cy: number, r: number): Entity {
  return { id, type: 'circle', geometry: { type: 'circle', cx, cy, r }, layerId: 'l1' }
}

function doc(entities: Entity[]): TraceDoc {
  return {
    units: 'mm',
    project: {
      id: 'p1',
      title: 'T',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    pages: [],
    layers: [{ id: 'l1', name: 'Main', kind: 'main', visible: true, exportable: true, locked: false }],
    entities,
    constraints: [],
    dimensions: [],
  }
}

// ------------------------------------------------------------------- snapping --

describe('snapping', () => {
  const entities = [line('a', 0, 0, 10, 0), circle('c', 20, 0, 5)]

  it('collects endpoints and centers', () => {
    const candidates = snapCandidatesFor(entities, { endpoints: true, centers: true, intersections: false })
    const kinds = new Set(candidates.map((candidate) => candidate.kind))
    expect(kinds.has('endpoint')).toBe(true)
    expect(kinds.has('center')).toBe(true)
    const center = candidates.find((c) => c.sourceEntityId === 'c')
    expect(center).toMatchObject({ kind: 'center', x: 20, y: 0 })
  })

  it('respects disabled kinds', () => {
    const candidates = snapCandidatesFor(entities, { endpoints: false, centers: false, intersections: false })
    expect(candidates).toHaveLength(0)
  })

  it('snaps to the nearest endpoint within tolerance', () => {
    const candidates = snapCandidatesFor(entities, { endpoints: true, centers: true, intersections: false })
    const snap = snapPoint(10.3, 0.2, candidates, 0.5, null)
    expect(snap).toMatchObject({ kind: 'endpoint', x: 10, y: 0 })
  })

  it('returns null outside tolerance without grid', () => {
    const candidates = snapCandidatesFor(entities, { endpoints: true, centers: true, intersections: false })
    expect(snapPoint(30, 30, candidates, 0.5, null)).toBeNull()
  })

  it('falls back to the nearest grid point', () => {
    const snap = snapPoint(4.2, 5.6, [], 1.0, 5)
    expect(snap).toMatchObject({ kind: 'grid', x: 5, y: 5 })
  })

  it('labels markers', () => {
    const candidate: SnapCandidate = { kind: 'center', x: 0, y: 0 }
    expect(snapMarkerLabel(candidate.kind)).toBe('center')
  })
})

// ------------------------------------------------------------------ operations --

describe('tool operations', () => {
  it('translates line and circle geometry', () => {
    const moved = translateEntity(line('a', 0, 0, 10, 0), 2, 3)
    expect(moved.geometry).toEqual({ type: 'line', x1: 2, y1: 3, x2: 12, y2: 3 })
    const movedCircle = translateEntity(circle('c', 1, 1, 5), 1, 1)
    expect(movedCircle.geometry).toEqual({ type: 'circle', cx: 2, cy: 2, r: 5 })
  })

  it('rotates a line 90° about the origin', () => {
    const rotated = rotateEntity(line('a', 10, 0, 20, 0), { x: 0, y: 0 }, 90)
    const g = rotated.geometry as Extract<Geometry, { type: 'line' }>
    expect(g.x1).toBeCloseTo(0)
    expect(g.y1).toBeCloseTo(10)
    expect(g.x2).toBeCloseTo(0)
    expect(g.y2).toBeCloseTo(20)
  })

  it('splits a line at a parameter', () => {
    const pieces = splitLine(line('a', 0, 0, 10, 0), 0.5)
    expect(pieces).not.toBeNull()
    expect(pieces).toHaveLength(2)
    expect(pieces![0].geometry).toEqual({ type: 'line', x1: 0, y1: 0, x2: 5, y2: 0 })
    expect(pieces![1].geometry).toEqual({ type: 'line', x1: 5, y1: 0, x2: 10, y2: 0 })
    expect(splitLine(line('a', 0, 0, 10, 0), 1)).toBeNull()
  })

  it('trims/extends two lines to their intersection', () => {
    const a = line('a', 0, 0, 10, 0)
    const b = line('b', 8, 5, 8, 1) // crosses a at (8, 0); endpoint 2 is nearer
    const result = trimExtendLines(a, b)
    expect(result).not.toBeNull()
    expect(result!.a.geometry).toEqual({ type: 'line', x1: 0, y1: 0, x2: 8, y2: 0 })
    expect(result!.b.geometry).toEqual({ type: 'line', x1: 8, y1: 5, x2: 8, y2: 0 })
  })

  it('reports parallel lines as untrimmable', () => {
    expect(trimExtendLines(line('a', 0, 0, 10, 0), line('b', 0, 1, 10, 1))).toBeNull()
  })

  it('removes duplicates only', () => {
    const { kept, removedIds } = removeDuplicateEntities(
      [line('a', 0, 0, 10, 0), line('b', 0, 0, 10, 0), line('c', 0, 3, 10, 3)],
      0.05,
    )
    expect(kept.map((entity) => entity.id)).toEqual(['a', 'c'])
    expect(removedIds).toEqual(['b'])
  })

  it('creates a coincident constraint for the nearest endpoints', () => {
    const constraint = coincidentConstraint(line('a', 0, 0, 10, 10), line('b', 10.5, 10.5, 40, 10), 'con-1')
    expect(constraint).toMatchObject({
      id: 'con-1',
      type: 'coincident',
      entityIds: ['a', 'b'],
      parameter: { endA: 2, endB: 1 },
      status: 'driving',
      enabled: true,
    })
  })

  it('duplicates with a fresh id and pending review', () => {
    const clone = duplicateEntity(line('a', 0, 0, 1, 1), 'line-9')
    expect(clone.id).toBe('line-9')
    expect(clone.reviewStatus).toBe('pending')
    expect(clone.provenance?.origin).toBe('user')
  })

  it('generates collision-free ids', () => {
    const used = ['line-1', 'line-2', 'line-3']
    const id = freshId('line', used)
    expect(used).not.toContain(id)
  })

  it('computes the selection bounding box', () => {
    const box = entitiesBoundingBox([line('a', 0, 0, 10, 0), circle('c', 20, 0, 5)])
    expect(box).toEqual({ min: { x: 0, y: -5 }, max: { x: 25, y: 5 } })
  })
})

// ------------------------------------------------------------- document session --

describe('document session', () => {
  it('adds and removes entities immutably', () => {
    const base = doc([line('a', 0, 0, 1, 1)])
    const next = addEntities(base, [circle('c', 5, 5, 1)])
    expect(next.entities).toHaveLength(2)
    expect(base.entities).toHaveLength(1)
    const removed = removeEntities(next, ['a'])
    expect(removed.entities.map((entity) => entity.id)).toEqual(['c'])
  })

  it('patches entities and layers', () => {
    const base = doc([line('a', 0, 0, 1, 1)])
    const patched = patchEntity(base, 'a', { locked: true })
    expect(patched.entities[0].locked).toBe(true)
    expect(patchLayer(base, 'l1', { exportable: false }).layers[0].exportable).toBe(false)
    expect(patchLayer(base, 'l1', { exportable: false }).layers[0].visible).toBe(true)
  })

  it('adds and reorders layers', () => {
    let base = doc([])
    base = addLayer(base, 'Notes', 'annotation')
    base = addLayer(base, 'Extra')
    expect(base.layers.map((layer) => layer.name)).toEqual(['Main', 'Notes', 'Extra'])
    const extraId = base.layers.find((layer) => layer.name === 'Extra')!.id
    base = moveLayer(base, extraId, -1)
    expect(base.layers.map((layer) => layer.name)).toEqual(['Main', 'Extra', 'Notes'])
  })

  it('batch-sets review status', () => {
    const base = doc([line('a', 0, 0, 1, 1), line('b', 2, 2, 3, 3), line('c', 4, 4, 5, 5)])
    const next = setReviewStatus(base, ['a', 'b'], 'approved')
    expect(next.entities.map((entity) => entity.reviewStatus)).toEqual(['approved', 'approved', undefined])
  })

  it('upserts constraints with fresh ids', () => {
    let base = doc([line('a', 0, 0, 1, 1), line('b', 1, 1, 2, 2)])
    const constraint = coincidentConstraint(base.entities[0], base.entities[1], nextId(base, 'con'))
    expect(constraint).not.toBeNull()
    base = upsertConstraint(base, constraint!)
    expect(base.constraints).toHaveLength(1)
    const updated = upsertConstraint(base, { ...constraint!, enabled: false })
    expect(updated.constraints).toHaveLength(1)
    expect(updated.constraints![0].enabled).toBe(false)
  })

  it('applies solver results: geometry, residuals, status mapping', () => {
    const base = doc([line('a', 0, 0, 10, 10)])
    const result = {
      status: 'underconstrained',
      perConstraintResiduals: { 'con-1': 0.002 },
      adjustedEntities: { a: { type: 'line', x1: 0, y1: 0, x2: 10, y2: 0 } },
    }
    const next = applySolverResult(base, result)
    expect(next.entities[0].geometry).toEqual({ type: 'line', x1: 0, y1: 0, x2: 10, y2: 0 })
    expect(next.entities[0].provenance?.edited).toBe(true)
  })
})

// --------------------------------------------------------------------- stores --

describe('stores', () => {
  it('tracks the active tool and snapping toggles', () => {
    const { setActiveTool, toggleSnap } = useToolsStore.getState()
    setActiveTool('add-line')
    toggleSnap('endpoints')
    expect(useToolsStore.getState().activeTool).toBe('add-line')
    expect(useToolsStore.getState().snapping.endpoints).toBe(false)
    setActiveTool('select')
    toggleSnap('endpoints')
    expect(useToolsStore.getState().activeTool).toBe('select')
  })

  it('tracks jobs per purpose', () => {
    useToolsStore.getState().trackJob('validation', 7)
    useToolsStore.getState().trackJob('solve', 9)
    expect(useToolsStore.getState().trackedJobs).toMatchObject({ validation: 7, solve: 9 })
    useToolsStore.getState().clearTrackedJobs()
    expect(useToolsStore.getState().trackedJobs).toEqual({})
  })
})
