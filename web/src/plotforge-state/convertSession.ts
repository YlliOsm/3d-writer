/**
 * Convert review-queue session (lane R1-web): the store between the convert
 * job and the document PUT. A finished convert job is imported into a STAGED
 * review queue — entities keep their native ids verbatim (collision-suffixed
 * for display only, never renumbered) with reviewStatus 'pending' — and
 * nothing auto-PUTs: "Commit to document" is the explicit user action that
 * lands the pending set through the existing optimistic-version save flow
 * (exactly one PUT), after which the queue entries are marked approved.
 *
 * `importConvertedEntities` refuses while a convert job is still in flight,
 * and every import pushes exactly ONE undo entry (pre-import queue snapshot,
 * capped) so undo restores the prior review-queue state.
 */
import { create } from 'zustand'

import type { Entity, Layer } from '../api/types'
import type { TraceDoc } from './documentSession'

/** Native-document-shaped convert result (the job's `result`). */
export interface ConvertResultPayload {
  entities?: Entity[]
  layers?: Layer[]
  warnings?: string[]
}

export type ConvertPhase = 'idle' | 'running'

/** Undo depth for staged imports (one entry per importConvertedEntities). */
export const CONVERT_QUEUE_HISTORY_CAP = 20

/**
 * Display id for an imported entity: the native id kept verbatim when free,
 * otherwise a collision suffix — the NATIVE numbering is never renumbered.
 */
export function nextDisplayId(nativeId: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  if (!used.has(nativeId)) {
    return nativeId
  }
  let suffix = 2
  while (used.has(`${nativeId}~local${suffix}`)) {
    suffix += 1
  }
  return `${nativeId}~local${suffix}`
}

export type ImportRefusal = { ok: false; reason: 'convert-in-flight' }
export type ImportOutcome = { ok: true; importedIds: string[]; queuedCount: number } | ImportRefusal

// --- manual scale override (lane rt-flow) --------------------------------------
/**
 * The committed convert entities stay px / requiresCalibration (honest
 * default). The user MAY set a manual px/mm override in the Convert page
 * panel; it is applied exactly once, just before the import-to-document PUT.
 * null (= the default) commits px entities exactly as today.
 */
export const SCALE_OVERRIDE_PRESETS: Array<{ label: string; ratio: number }> = [
  { label: '1:1', ratio: 1 },
  { label: '1:2', ratio: 2 },
  { label: '1:5', ratio: 5 },
  { label: '1:10', ratio: 10 },
  { label: '1:20', ratio: 20 },
  { label: '1:50', ratio: 50 },
  { label: '1:100', ratio: 100 },
  { label: '1:200', ratio: 200 },
]

/**
 * Pure px-to-mm override transform: ONE uniform multiply of the positional px
 * fields by 1/pxPerMm. Everything else is untouched on purpose:
 *  - ids/order stay verbatim;
 *  - angles (arc start/end, ellipse rotationDeg, text rotationDeg) never
 *    change - a uniform scale preserves them;
 *  - text heightMm is already an mm figure and is not re-scaled;
 *  - a circle stays a circle: cx/cy/r share the same factor (same for
 *    ellipse rx/ry - no aspect distortion, no rotation handling).
 * Provenance records what happened: scaledFrom/pxPerMm/reason are appended to
 * the existing provenance naming patterns, units flip to 'mm' and
 * requiresCalibration is cleared. Entities already units 'mm' pass through
 * untouched (scaling them again would be a lie). Guards (0/absent pxPerMm or
 * an empty/pending-less list) return the input value untouched, so with no
 * override the commit is byte-for-byte today's behavior.
 */
export function applyScaleOverride(
  pendingEntities: Entity[],
  pxPerMm: number | null | undefined,
): Entity[] {
  if (!Array.isArray(pendingEntities) || pendingEntities.length === 0) {
    return pendingEntities
  }
  if (typeof pxPerMm !== 'number' || !Number.isFinite(pxPerMm) || pxPerMm <= 0) {
    return pendingEntities
  }
  const factor = 1 / pxPerMm
  return pendingEntities.map((entity) => {
    if (entity.provenance?.units === 'mm') {
      return entity
    }
    const next: Entity = {
      ...entity,
      geometry: scaleGeometryPx(entity.geometry, factor),
      provenance: {
        ...entity.provenance,
        origin: entity.provenance?.origin ?? 'manual',
        edited: true,
        editedHistory: [...(entity.provenance?.editedHistory ?? []), 'scale-override'],
        scaledFrom: 'px',
        pxPerMm,
        reason: 'manual-override',
        units: 'mm',
        requiresCalibration: false,
      },
    }
    return next
  })
}

/** One uniform px multiply per geometry kind; angular fields untouched. */
function scaleGeometryPx(geometry: Entity['geometry'], factor: number): Entity['geometry'] {
  switch (geometry.type) {
    case 'point':
      return { ...geometry, x: geometry.x * factor, y: geometry.y * factor }
    case 'line':
      return {
        ...geometry,
        x1: geometry.x1 * factor,
        y1: geometry.y1 * factor,
        x2: geometry.x2 * factor,
        y2: geometry.y2 * factor,
      }
    case 'polyline':
    case 'spline':
      return { ...geometry, points: geometry.points.map(([x, y]) => [x * factor, y * factor]) }
    case 'arc':
      return {
        ...geometry,
        cx: geometry.cx * factor,
        cy: geometry.cy * factor,
        r: geometry.r * factor,
      }
    case 'circle':
      return {
        ...geometry,
        cx: geometry.cx * factor,
        cy: geometry.cy * factor,
        r: geometry.r * factor,
      }
    case 'ellipse':
      return {
        ...geometry,
        cx: geometry.cx * factor,
        cy: geometry.cy * factor,
        rx: geometry.rx * factor,
        ry: geometry.ry * factor,
      }
    case 'text':
      return { ...geometry, x: geometry.x * factor, y: geometry.y * factor }
  }
}

export interface ConvertSessionState {
  /** 'running' from POST → terminal job status; import refuses while set. */
  phase: ConvertPhase
  convertJobId: number | null
  /** POST-side or job-side failure.notice surfaced on the controls. */
  convertError: string | null
  convertWarnings: string[]
  /** Layers arriving with the job result, landed by the commit PUT. */
  stagedLayers: Layer[]
  /** The review queue (display ids, reviewStatus pending → approved). */
  queue: Entity[]
  /** One snapshot per import (pre-import queue), most recent last. */
  queuePast: Entity[][]
  /** Snapshot of staged layers before each import (popped with queuePast). */
  layersPast: Layer[][]
  /** Ids locked for the in-flight commit (null = no commit in flight). */
  committingIds: string[] | null
  /** User-visible conflict notice; set on 409, does NOT clear the queue. */
  conflict: string | null
  // --- manual scale override (lane rt-flow) --------------------------------------
  /** Manual px/mm override for the convert commit; null = honest px default. */
  scaleOverridePxPerMm: number | null
  setScaleOverride: (value: number | null) => void

  beginConvertJob: (jobId: number) => void
  failConvertJob: (message: string) => void
  finishConvertJob: (warnings: string[]) => void
  importConvertedEntities: (result: ConvertResultPayload) => ImportOutcome
  undoImport: () => void
  /** Snapshot of the pending set actually PUT — asserted by tests. */
  lastCommittedIds: string[] | null
  beginCommit: (selectedIds: string[]) => string[]
  commitSucceeded: () => void
  commitFailed: (message: string) => void
  clearConflict: () => void
  /** Clear the whole session (project switch / test isolation). */
  clearSession: () => void
}

const TERMINAL_OK = new Set(['completed', 'done'])

/** Terminal-status helper shared by the panel wiring (kept store-side for tests). */
export function convertJobFinished(row: { status: string } | null | undefined): boolean {
  if (!row) {
    return false
  }
  return TERMINAL_OK.has(row.status) || row.status === 'failed'
}

export const useConvertSessionStore = create<ConvertSessionState>((set, get) => ({
  phase: 'idle',
  convertJobId: null,
  convertError: null,
  convertWarnings: [],
  stagedLayers: [],
  queue: [],
  queuePast: [],
  layersPast: [],
  committingIds: null,
  conflict: null,
  lastCommittedIds: null,
  scaleOverridePxPerMm: null,

  beginConvertJob: (jobId) =>
    set({
      phase: 'running',
      convertJobId: jobId,
      convertError: null,
      convertWarnings: [],
    }),

  failConvertJob: (message) =>
    set({
      phase: 'idle',
      convertJobId: null,
      convertError: message,
    }),

  finishConvertJob: (warnings) =>
    set({
      phase: 'idle',
      convertJobId: null,
      convertError: null,
      convertWarnings: warnings,
    }),

  importConvertedEntities: (result) => {
    const state = get()
    if (state.phase === 'running') {
      return { ok: false, reason: 'convert-in-flight' }
    }
    const incoming = Array.isArray(result.entities) ? result.entities : []
    const layers = Array.isArray(result.layers) ? result.layers : []
    const warnings = Array.isArray(result.warnings) ? result.warnings : []

    const taken = new Set(state.queue.map((entity) => entity.id))
    const staged: Entity[] = []
    for (const entity of incoming) {
      const id = nextDisplayId(entity.id, taken)
      taken.add(id)
      staged.push({
        ...entity,
        id,
        reviewStatus: 'pending',
      })
    }
    const trackedLayerIds = new Set(state.stagedLayers.map((layer) => layer.id))
    const freshLayers = layers
      .filter((layer) => layer && !trackedLayerIds.has(layer.id))
      // dedupe within the batch itself too
      .filter((layer, index, list) => list.findIndex((l) => l.id === layer.id) === index)

    const queuePast = [...state.queuePast, state.queue].slice(-CONVERT_QUEUE_HISTORY_CAP)
    const layersPast = [...state.layersPast, state.stagedLayers].slice(-CONVERT_QUEUE_HISTORY_CAP)
    set({
      queue: [...state.queue, ...staged],
      queuePast,
      layersPast,
      stagedLayers: [...state.stagedLayers, ...freshLayers],
      convertWarnings: warnings,
      convertError: null,
    })
    return { ok: true, importedIds: staged.map((entity) => entity.id), queuedCount: state.queue.length + staged.length }
  },

  undoImport: () => {
    const state = get()
    if (state.queuePast.length === 0) {
      return
    }
    const previous = state.queuePast[state.queuePast.length - 1]
    const previousLayers = state.layersPast[state.layersPast.length - 1]
    set({
      queue: previous,
      queuePast: state.queuePast.slice(0, -1),
      layersPast: state.layersPast.slice(0, -1),
      stagedLayers: previousLayers.length > 0 ? previousLayers : [],
      convertWarnings: [],
    })
  },

  beginCommit: (selectedIds) => {
    const state = get()
    const pending = state.queue.filter((entity) => entity.reviewStatus !== 'approved')
    const chosen = new Set(selectedIds)
    const targets = selectedIds.length > 0 ? pending.filter((entity) => chosen.has(entity.id)) : pending
    if (targets.length > 0) {
      set({ committingIds: targets.map((entity) => entity.id), conflict: null, lastCommittedIds: null })
    }
    return targets.map((entity) => entity.id)
  },

  commitSucceeded: () => {
    const state = get()
    const ids = new Set(state.committingIds ?? [])
    set({
      queue: state.queue.map((entity) =>
        ids.has(entity.id) ? { ...entity, reviewStatus: 'approved' } : entity,
      ),
      committingIds: null,
      conflict: null,
      stagedLayers: [],
      lastCommittedIds: state.committingIds,
    })
  },

  commitFailed: (message) => {
    // Keep the queue and staged layers intact — the PUT did not land.
    set({ committingIds: null, conflict: message })
  },

  clearConflict: () => set({ conflict: null }),

  // --- manual scale override (lane rt-flow) --------------------------------------
  /** Invalid/empty input arrives as null from the panel wiring. */
  setScaleOverride: (value) =>
    set({
      scaleOverridePxPerMm:
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null,
    }),

  clearSession: () =>
    set({
      phase: 'idle',
      convertJobId: null,
      convertError: null,
      convertWarnings: [],
      stagedLayers: [],
      queue: [],
      queuePast: [],
      layersPast: [],
      committingIds: null,
      conflict: null,
      lastCommittedIds: null,
      scaleOverridePxPerMm: null,
    }),
}))

export function selectCanUndoImport(state: ConvertSessionState): boolean {
  return state.queuePast.length > 0
}

/**
 * The single document change the Commit button stages: the targeted pending
 * set replaces same-id entities (or appends) with reviewStatus 'approved',
 * and any staged layers not yet in the document join it. Callers hand this to
 * DocumentEditor.update — exactly one optimistic-version PUT per commit.
 */
export function commitConvertedEntities(doc: TraceDoc, targets: Entity[], stagedLayers: Layer[]): TraceDoc {
  if (targets.length === 0 && stagedLayers.length === 0) {
    return doc
  }
  const approved = targets.map((entity) => ({ ...entity, reviewStatus: 'approved' as const }))
  const approvedById = new Map(approved.map((entity) => [entity.id, entity]))
  const existingIds = new Set(doc.entities.map((entity) => entity.id))
  const patchedIds = new Set(approved.filter((entity) => existingIds.has(entity.id)).map((entity) => entity.id))
  const additions = approved.filter((entity) => !existingIds.has(entity.id))
  const documentLayerIds = new Set(doc.layers.map((layer) => layer.id))
  const newLayers = stagedLayers.filter(
    (layer, index, list) => !documentLayerIds.has(layer.id) && list.findIndex((l) => l.id === layer.id) === index,
  )
  return {
    ...doc,
    layers: [...doc.layers, ...newLayers],
    entities: [
      ...doc.entities.map((entity) =>
        patchedIds.has(entity.id) ? approvedById.get(entity.id) ?? entity : entity,
      ),
      ...additions,
    ],
  }
}
