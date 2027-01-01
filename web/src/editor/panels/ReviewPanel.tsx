/**
 * Review panel (SPEC S9): per-entity and batch approve/flag/reject, confidence
 * badges, navigation to unresolved entities, and the difference-overlay toggle
 * backed by the compare-overlay job kind (per-entity residual list + markers).
 */
import { useEffect, useRef } from 'react'

import type { Entity, ReviewStatus } from '../../api/types'
import { useCreateJob, useJob } from '../../api/hooks'
import { setReviewStatus } from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import {
  applyScaleOverride,
  commitConvertedEntities,
  selectCanUndoImport,
  useConvertSessionStore,
} from '../../plotforge-state/convertSession'
import { StaleDocumentVersionError } from '../../api/client'
import { useEditorStore } from '../../plotforge-state/editorStore'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import './panels.css'

const BATCH_ACTIONS: Array<{ status: ReviewStatus; label: string }> = [
  { status: 'approved', label: '✓ Approve' },
  { status: 'flagged', label: '⚠ Flag' },
  { status: 'rejected', label: '✗ Reject' },
]

/** Commit failure → user-visible notice (409 = server document moved on). */
function conflictMessage(error: Error): string {
  if (error instanceof StaleDocumentVersionError) {
    return 'Conflict (409): the document changed on the server while committing. ' +
      'Your converted entities are preserved in the review queue — reload the document and retry.'
  }
  return `Commit failed: ${String(error)} The converted entities remain in the review queue.`
}

export function ReviewPanel({ editor, projectId }: { editor: DocumentEditor; projectId: number | null }): React.JSX.Element | null {
  const doc = editor.doc
  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const setSelectedEntity = useEditorStore((state) => state.setSelectedEntity)
  const toggleEntitySelected = useEditorStore((state) => state.toggleEntitySelected)
  const createJob = useCreateJob(projectId)
  const trackJob = useToolsStore((state) => state.trackJob)
  const jobId = useToolsStore((state) => state.trackedJobs['compare'] ?? null)
  const job = useJob(jobId)
  const differenceOverlay = useToolsStore((state) => state.differenceOverlay)
  const setDifferenceOverlay = useToolsStore((state) => state.setDifferenceOverlay)
  const setDeviations = useToolsStore((state) => state.setDeviations)
  const deviationToleranceMm = useToolsStore((state) => state.deviationToleranceMm)
  const setDeviationToleranceMm = useToolsStore((state) => state.setDeviationToleranceMm)

  // ---------------------------------------------------------------- convert queue
  const convertQueue = useConvertSessionStore((state) => state.queue)
  const convertConflict = useConvertSessionStore((state) => state.conflict)
  const convertWarnings = useConvertSessionStore((state) => state.convertWarnings)
  const convertCommitting = useConvertSessionStore((state) => state.committingIds)
  const canUndoImport = useConvertSessionStore(selectCanUndoImport)
  const queuedPending = convertQueue.filter((entry) => entry.reviewStatus !== 'approved')
  const queuedByType = new Map<string, number>()
  for (const entry of convertQueue) {
    queuedByType.set(entry.type, (queuedByType.get(entry.type) ?? 0) + 1)
  }

  // Commit reconciliation: while committingIds is set the PUT rendered by
  // editor.update is in flight. When it settles without an error the queue
  // entries are marked approved; a 409 (or any failure) surfaces a user-
  // visible conflict notice and leaves the queue untouched — no data loss.
  useEffect(() => {
    const convertStore = useConvertSessionStore.getState()
    if (convertStore.committingIds == null || editor.saving) {
      return
    }
    if (editor.error) {
      convertStore.commitFailed(conflictMessage(editor.error))
      return
    }
    convertStore.commitSucceeded()
  }, [editor.saving, editor.error])

  /** Baseline captured when the overlay is switched on (server-synced state). */
  const baselineRef = useRef<Entity[] | null>(null)
  const appliedJobRef = useRef<number | null>(null)
  const deviations = useToolsStore((state) => state.deviations)

  useEffect(() => {
    if (differenceOverlay && !baselineRef.current && doc) {
      baselineRef.current = structuredClone(doc.entities)
    }
    if (!differenceOverlay) {
      baselineRef.current = null
      setDeviations(null)
    }
  }, [differenceOverlay, doc, setDeviations])

  // Consume compare job result → deviation map for the viewport overlay + list.
  useEffect(() => {
    const data = job.data
    if (!data || !(data.status === 'completed' || data.status === 'done')) {
      return
    }
    if (appliedJobRef.current === data.id) {
      return
    }
    const result = data.result as { residuals?: Array<{ entityId: string; residualMm: number | null; matchedSourceId: string | null; exceedsTolerance: boolean }> } | undefined
    const residuals = result?.residuals
    if (!residuals) {
      return
    }
    appliedJobRef.current = data.id
    const map: Record<string, { residualMm: number | null; matchedSourceId: string | null; exceedsTolerance: boolean }> = {}
    for (const r of residuals) {
      map[r.entityId] = { residualMm: r.residualMm, matchedSourceId: r.matchedSourceId, exceedsTolerance: Boolean(r.exceedsTolerance) }
    }
    setDeviations(map)
  }, [job.data, setDeviations])

  if (!doc) {
    return (
      <section className="tf-card" data-testid="review-panel">
        <h3>Review</h3>
        <p className="tf-muted">Open a project to review entities.</p>
      </section>
    )
  }

  const entities = doc.entities
  const unresolved = entities.filter((entity) => (entity.reviewStatus ?? 'pending') === 'pending')
  const flagged = entities.filter((entity) => entity.reviewStatus === 'flagged')
  const deviationEntries = Object.entries(deviations ?? {})

  function runCompare(): void {
    if (!doc || !projectId) {
      return
    }
    const baseline = baselineRef.current ?? doc.entities
    baselineRef.current = structuredClone(doc.entities)
    createJob.mutate(
      {
        kind: 'compare-overlay',
        params: {
          entities: doc.entities,
          sourceEntities: baseline,
          deviationToleranceMm,
        },
      },
      { onSuccess: (row) => trackJob('compare', row.id) },
    )
  }

  /**
   * "Commit to document": exactly one optimistic-version PUT through the
   * editor session. Empty selection commits the whole pending queue. The
   * queue stays the source of truth until the effect above reconciles the
   * mutation outcome (approved on success, conflict notice on 409).
   */
  function commitConverted(): void {
    if (!doc) {
      return
    }
    const convertStore = useConvertSessionStore.getState()
    if (convertStore.committingIds != null || convertStore.phase === 'running') {
      return
    }
    const pending = convertStore.queue.filter((entry) => entry.reviewStatus !== 'approved')
    const chosen = new Set(selectedEntityIds)
    const targets = selectedEntityIds.length > 0 ? pending.filter((entry) => chosen.has(entry.id)) : pending
    if (targets.length === 0) {
      return
    }
    // --- scale override (lane rt-flow): when the user set a manual px/mm
    // value it is applied to the pending set exactly once, BEFORE the
    // import-to-document PUT (still one undoable optimistic PUT). No override
    // → the px entities commit byte-for-byte as today.
    const pxPerMm = convertStore.scaleOverridePxPerMm
    const commitTargets = pxPerMm != null ? applyScaleOverride(targets, pxPerMm) : targets
    convertStore.beginCommit(targets.map((entry) => entry.id))
    editor.update((doc_) => commitConvertedEntities(doc_, commitTargets, convertStore.stagedLayers))
  }

  return (
    <section className="tf-card" data-testid="review-panel">
      <h3>Review</h3>

      <div className="tf-row" role="group" aria-label="Batch review actions">
        {BATCH_ACTIONS.map((action) => (
          <button
            key={action.status}
            type="button"
            disabled={selectedEntityIds.length === 0}
            onClick={() => editor.update((doc_) => setReviewStatus(doc_, [...selectedEntityIds], action.status))}
          >
            {action.label} ({selectedEntityIds.length})
          </button>
        ))}
        <button
          type="button"
          disabled={unresolved.length === 0}
          onClick={() => editor.update((doc_) => setReviewStatus(doc_, unresolved.map((entity) => entity.id), 'approved'))}
        >
          Approve all pending
        </button>
      </div>

      {/* ---------------------------------------------------- convert queue */}
      {convertQueue.length > 0 || convertConflict ? (
        <div className="tf-row" role="group" aria-label="Converted entities review queue" data-testid="converted-queue">
          <strong>Converted — pending review</strong>
          <p className="tf-muted">
            {queuedPending.length} pending of {convertQueue.length} queued
            {['line', 'circle', 'arc'].map((type) =>
              queuedByType.has(type) ? ` · ${queuedByType.get(type)} ${type}` : '',
            ).join('')}
          </p>
          <ul className="tf-panel-list" data-testid="converted-queue-list">
            {convertQueue.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className={selectedEntityIds.includes(entry.id) ? 'tf-tree-row is-selected' : 'tf-tree-row'}
                  aria-label={`Converted ${entry.type} ${entry.id} (${entry.reviewStatus ?? 'pending'})`}
                  data-converted-id={entry.id}
                  data-converted-status={entry.reviewStatus ?? 'pending'}
                  onClick={() => toggleEntitySelected(entry.id, true)}
                >
                  ⏳ {entry.type} <span className="tf-muted">{entry.id}</span>
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            data-testid="commit-converted"
            aria-label="Commit converted entities to document"
            disabled={queuedPending.length === 0 || convertCommitting != null || convertConflict != null}
            onClick={commitConverted}
          >
            {convertCommitting != null ? `Committing ${convertCommitting.length}…` : `Commit to document${queuedPending.length > 0 ? ` (${queuedPending.length})` : ''}`}
          </button>
          <button
            type="button"
            data-testid="undo-import"
            aria-label="Undo last convert import"
            disabled={!canUndoImport}
            onClick={() => useConvertSessionStore.getState().undoImport()}
          >
            ↶ Undo import
          </button>
          {convertWarnings.length > 0 ? (
            <ul className="tf-job-warnings">
              {convertWarnings.map((warning, index) => (
                <li key={index} className="tf-muted">
                  ⚠ {warning}
                </li>
              ))}
            </ul>
          ) : null}
          {convertConflict ? (
            <>
              <span className="tf-error" role="alert" data-testid="convert-conflict">
                {convertConflict}
              </span>
              <button
                type="button"
                data-testid="clear-convert-conflict"
                onClick={() => useConvertSessionStore.getState().clearConflict()}
              >
                Dismiss conflict
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      <div className="tf-row">
        <label className="tf-snap-toggle">
          <input
            type="checkbox"
            checked={differenceOverlay}
            onChange={(event) => setDifferenceOverlay(event.target.checked)}
          />
          difference overlay
        </label>
        {differenceOverlay ? (
          <>
            <label className="tf-snap-toggle">
              tol mm
              <input
                className="tf-num"
                type="number"
                step={0.1}
                min={0}
                value={deviationToleranceMm}
                onChange={(event) => setDeviationToleranceMm(Math.max(0, Number(event.target.value) || 0))}
                aria-label="Deviation tolerance mm"
              />
            </label>
            <button type="button" disabled={!projectId || createJob.isPending} onClick={runCompare}>
              Compare vs baseline
            </button>
          </>
        ) : null}
        {createJob.isError ? <span className="tf-error">{String(createJob.error)}</span> : null}
      </div>

      {deviationEntries.length > 0 ? (
        <ul className="tf-panel-list" data-testid="deviation-markers">
          {deviationEntries
            .filter(([, entry]) => entry.residualMm != null)
            .sort((a, b) => (b[1].residualMm ?? 0) - (a[1].residualMm ?? 0))
            .map(([entityId, entry]) => (
              <li key={entityId}>
                <button type="button" className="tf-issue-row" onClick={() => setSelectedEntity([entityId])}>
                  <span className={entry.exceedsTolerance ? 'tf-badge tf-badge-fatal' : 'tf-badge tf-badge-advisory'}>
                    {entry.residualMm != null ? entry.residualMm.toFixed(2) : '—'} mm
                  </span>{' '}
                  <span className="tf-muted">{entityId} vs {entry.matchedSourceId ?? '?'}</span>
                </button>
              </li>
            ))}
        </ul>
      ) : null}

      <p className="tf-muted">
        {unresolved.length} pending · {flagged.length} flagged of {entities.length} entities
      </p>
      <ul className="tf-panel-list" data-testid="unresolved-list">
        {unresolved.slice(0, 30).map((entity) => (
          <li key={entity.id}>
            <button
              type="button"
              className={selectedEntityIds.includes(entity.id) ? 'tf-tree-row is-selected' : 'tf-tree-row'}
              onClick={() => setSelectedEntity([entity.id])}
              data-entity-id={entity.id}
            >
              ⏳ {entity.type} <span className="tf-muted">{entity.id}</span>
              {typeof entity.confidence === 'number' && entity.confidence > 0 ? (
                <span className="tf-confidence">{Math.round(entity.confidence * 100)}%</span>
              ) : null}
            </button>
          </li>
        ))}
        {unresolved.length === 0 ? <li className="tf-muted">All entities reviewed.</li> : null}
      </ul>
    </section>
  )
}
