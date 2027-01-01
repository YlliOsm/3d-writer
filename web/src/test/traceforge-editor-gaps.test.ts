/**
 * Lane FX-F editor-gap tests (SPEC §7): undo/redo history, copy/paste,
 * add-point, tangency snapping math and arc splitting. Pure/store-level —
 * component wiring is exercised by the Playwright smoke layer.
 */
import { beforeEach, describe, expect, it } from 'vitest'

import type { Entity } from '../api/types'
import {
  DEFAULT_SNAP_CONFIG,
  snapMarkerLabel,
  snapPoint,
  tangentPointOnCircle,
  tangentSnapCandidates,
} from '../editor/snapping'
import { makePoint, splitArc, splitLine } from '../editor/tools/operations'
import { copyEntities, pasteEntities, PASTE_OFFSET_MM } from '../plotforge-state/clipboard'
import { HISTORY_CAP, pushBounded, useHistoryStore } from '../plotforge-state/historyStore'
import type { TraceDoc } from '../plotforge-state/documentSession'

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

function arc(
  id: string,
  cx: number,
  cy: number,
  r: number,
  startAngleDeg: number,
  endAngleDeg: number,
  direction: 'cw' | 'ccw' = 'ccw',
): Entity {
  return {
    id,
    type: 'arc',
    geometry: { type: 'arc', cx, cy, r, startAngleDeg, endAngleDeg, direction },
    layerId: 'l1',
  }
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

// ------------------------------------------------------------------ undo/redo --

describe('history store (undo/redo)', () => {
  beforeEach(() => {
    useHistoryStore.getState().reset(null)
  })

  it('round-trips add → undo → redo', () => {
    const base = doc([line('a', 0, 0, 10, 0)])
    const h = useHistoryStore.getState()
    h.record(1, base)
    const afterAdd = doc([line('a', 0, 0, 10, 0), circle('c', 5, 5, 2)])

    // undo returns the pre-edit snapshot
    expect(useHistoryStore.getState().undo(1, afterAdd)?.entities.map((e) => e.id)).toEqual(['a'])
    // redo restores the edit
    expect(useHistoryStore.getState().redo(1, base)?.entities.map((e) => e.id)).toEqual(['a', 'c'])
  })

  it('covers entity add, delete and parameter change round-trips', () => {
    const h = useHistoryStore.getState()
    const d0 = doc([line('a', 0, 0, 10, 0)])
    h.record(1, d0) // pre-edit snapshot of edit 1 (add entity b)
    // edit 1: add an entity
    const d1 = doc([line('a', 0, 0, 10, 0), line('b', 0, 5, 10, 5)])
    useHistoryStore.getState().record(1, d1) // pre-edit of edit 2 (delete a)
    // edit 2: delete entity a
    const d2 = doc([line('b', 0, 5, 10, 5)])
    useHistoryStore.getState().record(1, d2) // pre-edit of edit 3 (param change)
    // edit 3: parameter change on b
    const d3 = doc([line('b', 0, 5, 10, 9)])

    const state = useHistoryStore.getState()
    expect(state.past).toHaveLength(3)
    expect(state.future).toHaveLength(0)

    // undo 3 → d2, undo 2 → d1, undo 1 → d0
    expect(useHistoryStore.getState().undo(1, d3)?.entities.map((e) => e.id)).toEqual(['b'])
    expect(useHistoryStore.getState().undo(1, d2)?.entities.map((e) => e.id)).toEqual(['a', 'b'])
    expect(useHistoryStore.getState().undo(1, d1)?.entities[0].geometry).toEqual(d0.entities[0].geometry)
    expect(useHistoryStore.getState().undo(1, d0)).toBeNull() // stack exhausted

    // redo all the way forward
    expect(useHistoryStore.getState().redo(1, d0)?.entities.map((e) => e.id)).toEqual(['a', 'b'])
    expect(useHistoryStore.getState().redo(1, d1)?.entities.map((e) => e.id)).toEqual(['b'])
    expect(useHistoryStore.getState().redo(1, d2)?.entities[0].geometry).toEqual(d3.entities[0].geometry)
    expect(useHistoryStore.getState().redo(1, d3)).toBeNull()
  })

  it('clears the redo stack on a fresh edit and caps the undo stack', () => {
    const h = useHistoryStore.getState()
    const base = doc([])
    h.record(1, base)
    for (let i = 0; i < HISTORY_CAP + 10; i += 1) {
      useHistoryStore.getState().record(1, doc([line(`a${i}`, 0, 0, 1, 1)]))
    }
    const state = useHistoryStore.getState()
    expect(state.past).toHaveLength(HISTORY_CAP)
    expect(state.future).toHaveLength(0)
    // the oldest pre-edit docs were dropped; the newest survives
    expect(state.past[state.past.length - 1].entities[0].id).toBe(`a${HISTORY_CAP + 9}`)

    // undo once → redo stack has exactly one entry; a new edit clears it
    const current = doc([line('final', 0, 0, 1, 1)])
    expect(useHistoryStore.getState().undo(1, current)).not.toBeNull()
    expect(useHistoryStore.getState().future).toHaveLength(1)
    useHistoryStore.getState().record(1, current)
    expect(useHistoryStore.getState().future).toHaveLength(0)
  })

  it('resets stacks when the project changes', () => {
    useHistoryStore.getState().record(1, doc([]))
    useHistoryStore.getState().record(1, doc([line('a', 0, 0, 1, 1)]))
    expect(useHistoryStore.getState().past).toHaveLength(2)

    // a different project id seeds a fresh stack
    useHistoryStore.getState().record(2, doc([circle('c', 0, 0, 1)]))
    expect(useHistoryStore.getState().past).toHaveLength(1)
    expect(useHistoryStore.getState().undo(1, doc([]))).toBeNull()
    expect(useHistoryStore.getState().undo(2, doc([circle('c', 0, 0, 1)]))).not.toBeNull()

    expect(pushBounded([], doc([]))).toHaveLength(1)
  })
})

// ---------------------------------------------------------------- copy/paste --

describe('copy/paste', () => {
  it('copies selected entities only', () => {
    const entities = [line('a', 0, 0, 1, 1), circle('c', 5, 5, 2)]
    expect(copyEntities(entities, ['a'])).toHaveLength(1)
    expect(copyEntities(entities, ['a'])[0].id).toBe('a')
    expect(copyEntities(entities, ['nope'])).toHaveLength(0)
  })

  it('pastes at +5 mm,+5 mm with fresh stable ids and pending review', () => {
    const base = doc([line('a', 10, 10, 20, 10), circle('circle-1', 5, 5, 3)])
    const clipboard = copyEntities(base.entities, ['a', 'circle-1'])
    const { doc: next, newIds } = pasteEntities(base, clipboard)

    expect(newIds).toEqual(['line-1', 'circle-2'])
    const pastedLine = next.entities.find((e) => e.id === 'line-1')!
    expect(pastedLine.geometry).toEqual({ type: 'line', x1: 15, y1: 15, x2: 25, y2: 15 })
    expect(pastedLine.reviewStatus).toBe('pending')
    expect(pastedLine.provenance?.editedHistory).toEqual(['paste'])
    const pastedCircle = next.entities.find((e) => e.id === 'circle-2')!
    expect(pastedCircle.geometry).toEqual({ type: 'circle', cx: 10, cy: 10, r: 3 })
    expect(base.entities).toHaveLength(2) // original untouched (immutability)
  })

  it('does not copy constraints (documented contract)', () => {
    const base = doc([line('a', 0, 0, 10, 0), line('b', 10.2, 0.2, 20, 5)])
    base.constraints = [
      { id: 'con-1', type: 'coincident', entityIds: ['a', 'b'], status: 'driving', enabled: true },
    ]
    const clipboard = copyEntities(base.entities, ['a', 'b'])
    const { doc: next, newIds } = pasteEntities(base, clipboard)
    // clones exist but carry no constraint references; doc constraints unchanged
    expect(next.constraints).toHaveLength(1)
    expect(next.constraints![0].entityIds).toEqual(['a', 'b'])
    for (const id of newIds) {
      const clone = next.entities.find((e) => e.id === id)!
      expect(clone.constraints ?? []).toHaveLength(0)
    }
  })

  it('uses the documented +5 mm default offset', () => {
    expect(PASTE_OFFSET_MM).toBe(5)
    const { doc: next } = pasteEntities(doc([]), [line('a', 0, 0, 1, 1)])
    expect(next.entities[0].geometry).toEqual({ type: 'line', x1: 5, y1: 5, x2: 6, y2: 6 })
  })
})

// ------------------------------------------------------------------ add-point --

describe('add-point', () => {
  it('creates a construction point entity', () => {
    const point = makePoint('point-1', 3.5, 7.25, 'l1')
    expect(point.type).toBe('point')
    expect(point.geometry).toEqual({ type: 'point', x: 3.5, y: 7.25 })
    expect(point.construction).toBe(true)
    expect(point.reviewStatus).toBe('approved')
  })

  it('snapPoint picks grid positions for point placement', () => {
    const snap = snapPoint(4.3, 5.4, [], 1.0, 5)
    expect(snap).toMatchObject({ kind: 'grid', x: 5, y: 5 })
  })
})

// ------------------------------------------------------------- tangency snap --

describe('tangency snapping', () => {
  it('computes the perpendicular foot of the radius through the pointer', () => {
    // pointer due right of center → foot at (cx + r, cy)
    expect(tangentPointOnCircle(0, 0, 10, 35, 0)).toEqual({ x: 10, y: 0 })
    // pointer due above → foot at (cx, cy + r)
    expect(tangentPointOnCircle(0, 0, 10, 0, -5)).toEqual({ x: 0, y: -10 })
    // diagonal pointer at distance d → foot on the same ray at radius r
    const foot = tangentPointOnCircle(2, 3, 5, 12, 14)!
    expect(foot.x).toBeCloseTo(2 + 5 * (10 / Math.hypot(10, 11)))
    expect(foot.y).toBeCloseTo(3 + 5 * (11 / Math.hypot(10, 11)))
  })

  it('returns null at the center or for degenerate radii', () => {
    expect(tangentPointOnCircle(0, 0, 10, 0, 0)).toBeNull()
    expect(tangentPointOnCircle(0, 0, 0, 5, 5)).toBeNull()
  })

  it('yields tangency candidates for circles', () => {
    const candidates = tangentSnapCandidates([circle('c', 20, 0, 5)], 30, 7)
    expect(candidates).toHaveLength(1)
    expect(candidates[0].kind).toBe('tangency')
    expect(candidates[0].sourceEntityId).toBe('c')
    const expected = tangentPointOnCircle(20, 0, 5, 30, 7)!
    expect(candidates[0].x).toBeCloseTo(expected.x)
    expect(candidates[0].y).toBeCloseTo(expected.y)
  })

  it('only yields arc candidates within the swept span', () => {
    // quarter arc 0°→90° ccw; pointer pointing right of center → foot at 0° (on arc)
    expect(tangentSnapCandidates([arc('a', 0, 0, 5, 0, 90)], 10, 0)).toHaveLength(1)
    // pointer pointing left of center → foot at 180° (not on the arc)
    expect(tangentSnapCandidates([arc('a', 0, 0, 5, 0, 90)], -10, 0)).toHaveLength(0)
    // cw arc 90°→0° sweeps the same quarter from the other side
    expect(tangentSnapCandidates([arc('a', 0, 0, 5, 90, 0, 'cw')], -10, 0)).toHaveLength(1)
    // lines never contribute tangency candidates
    expect(tangentSnapCandidates([line('l', 0, 0, 10, 10)], 5, 5)).toHaveLength(0)
  })

  it('snaps to tangency within tolerance and labels the marker distinctly', () => {
    const candidates = tangentSnapCandidates([circle('c', 20, 0, 5)], 30, 7)
    const foot = tangentPointOnCircle(20, 0, 5, 30, 7)!
    // just inside the tolerance ring around the tangency foot
    const snap = snapPoint(foot.x + 0.4, foot.y, candidates, 0.5, null)
    expect(snap?.kind).toBe('tangency')
    expect(snapMarkerLabel('tangency')).toBe('tangent')
    expect(snapMarkerLabel('endpoint')).not.toBe('tangent')
  })

  it('tangencies default on in the snap config', () => {
    expect(DEFAULT_SNAP_CONFIG.tangencies).toBe(true)
  })
})

// ------------------------------------------------------------------ arc split --

describe('splitArc', () => {
  it('splits a ccw arc at t into two arcs sharing the mid endpoint', () => {
    const pieces = splitArc(arc('a', 10, 10, 20, 0, 90), 0.5)
    expect(pieces).not.toBeNull()
    expect(pieces).toHaveLength(2)
    const [first, second] = pieces!
    expect(first.geometry).toEqual({ type: 'arc', cx: 10, cy: 10, r: 20, startAngleDeg: 0, endAngleDeg: 45, direction: 'ccw' })
    expect(second.geometry).toEqual({ type: 'arc', cx: 10, cy: 10, r: 20, startAngleDeg: 45, endAngleDeg: 90, direction: 'ccw' })
  })

  it('preserves direction and center for cw arcs', () => {
    const [first, second] = splitArc(arc('a', 0, 0, 8, 90, 0, 'cw'), 0.25)!
    expect(first.geometry.type).toBe('arc')
    expect(second.geometry.type).toBe('arc')
    expect((first.geometry as Extract<Entity['geometry'], { type: 'arc' }>).direction).toBe('cw')
    expect((second.geometry as Extract<Entity['geometry'], { type: 'arc' }>).direction).toBe('cw')
    expect((first.geometry as Extract<Entity['geometry'], { type: 'arc' }>).endAngleDeg).toBeCloseTo(67.5)
    expect((second.geometry as Extract<Entity['geometry'], { type: 'arc' }>).startAngleDeg).toBeCloseTo(67.5)
  })

  it('handles wrap-around sweeps (350° → 10° ccw)', () => {
    const [first, second] = splitArc(arc('a', 0, 0, 5, 350, 10), 0.5)!
    const g1 = first.geometry as Extract<Entity['geometry'], { type: 'arc' }>
    const g2 = second.geometry as Extract<Entity['geometry'], { type: 'arc' }>
    expect(g1.startAngleDeg).toBe(350)
    expect(g1.endAngleDeg).toBeCloseTo(360)
    expect(g2.startAngleDeg).toBeCloseTo(360)
    expect(g2.endAngleDeg).toBe(10)
    // shared endpoint = the same point on the circle
    expect(Math.cos((g1.endAngleDeg * Math.PI) / 180)).toBeCloseTo(Math.cos((g2.startAngleDeg * Math.PI) / 180))
  })

  it('rejects non-arcs and degenerate parameters', () => {
    expect(splitArc(line('a', 0, 0, 10, 0), 0.5)).toBeNull()
    expect(splitArc(arc('a', 0, 0, 5, 0, 90), 0)).toBeNull()
    expect(splitArc(arc('a', 0, 0, 5, 0, 90), 1)).toBeNull()
    expect(splitArc(arc('a', 0, 0, 5, 0, 90), -0.1)).toBeNull()
  })

  it('keeps the line splitter intact (regression)', () => {
    const pieces = splitLine(line('a', 0, 0, 10, 0), 0.25)
    expect(pieces![0].geometry).toEqual({ type: 'line', x1: 0, y1: 0, x2: 2.5, y2: 0 })
  })
})
