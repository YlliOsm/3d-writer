/**
 * Document editing session hook: wraps the optimistic-version document PUT
 * (useSaveDocument) behind a small `update(mutate)` surface every F2 panel and
 * tool commits through. Lives under plotforge-state as a selector-style hook.
 *
 * SPEC §7 undo/redo: every `update` records the pre-edit document in the
 * history store (per project, capped); `undo()`/`redo()` restore snapshots
 * through the same optimistic PUT. API refreshes never record history.
 *
 * Lane FX-PUTRACE — PUT serialization/coalescing: update()/restore() no longer
 * launch a fetch per call from the (possibly stale) React closure. Instead
 * every call enqueues a transform against a mutable basis ref
 * ({document, version} = the LATEST known doc/server version for this
 * project) and each batch flushes as ONE PUT:
 *  - all mutations inside one ~0ms batch window coalesce into a single PUT
 *    (before: two updates in one render batch both captured the same stale
 *    envelope → the second PUT either 409s or silently dropped the first
 *    edit);
 *  - mutations arriving while a PUT is in flight queue behind it and flush as
 *    ONE additional PUT once it settles;
 *  - the PUT always carries the basis's CURRENT version (never a stale
 *    closure version); on success the server version is written back into the
 *    basis; on 409 the edits are preserved in the basis (marking it rejected
 *    so the refetched envelope advances the version while keeping the edited
 *    document) and the save hook's existing rollback/refetch converge keeps
 *    working — the next successful flush converges without losing edits.
 * The manual "Save document" button rides the same queue via save().
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { DocumentEnvelope, TraceDocument } from '../api/types'
import { useSaveDocument } from '../api/hooks'
import { useHistoryStore } from './historyStore'

export type TraceDoc = TraceDocument['document']

/** A queued document mutation: apply it to a document to get the next one. */
type DocTransform = (doc: TraceDoc) => TraceDoc

/**
 * The latest known {document, version} a flush serializes against. `version`
 * is the server's watermark (advanced ONLY from PUT responses / refetched
 * envelopes, never from a React closure); `document` is the newest local
 * document, which may still contain edits from a rejected PUT.
 */
interface EditBasis {
  projectId: number
  document: TraceDoc
  version: number
  /** A PUT carrying `document` was rejected (409): the next flush retries it against the refetched version. */
  rejected: boolean
}

export interface DocumentEditor {
  doc: TraceDoc | null
  version: number | null
  saving: boolean
  error: Error | null
  /**
   * Apply an immutable transform to the latest document and PUT it. Calls
   * coalesce: transforms enqueue against the latest basis and each batch
   * flushes as ONE PUT carrying all of them, so several edits inside one
   * batch (or while a PUT is in flight) can neither 409 nor drop each other.
   */
  update: (mutate: (doc: TraceDoc) => TraceDoc) => void
  /** Restore the previous snapshot (no-op when the undo stack is empty); rides the same flush queue. */
  undo: () => void
  /** Restore the next snapshot (no-op when the redo stack is empty); rides the same flush queue. */
  redo: () => void
  canUndo: boolean
  canRedo: boolean
  /**
   * Persist the latest basis through the SAME flush queue (manual Save path).
   * Never bypasses serialization — a direct save.mutate would reintroduce the
   * stale-closure/version race this hook serializes away.
   */
  save: () => void
  /** Server version advanced by the last successful PUT (null before the first save). */
  lastSavedVersion: number | null
}

export function useDocumentEditor(projectId: number | null, envelope: DocumentEnvelope | null): DocumentEditor {
  const saveMutation = useSaveDocument(projectId)
  const doc = envelope?.document ?? null
  const version = envelope?.version ?? null

  const recordHistory = useHistoryStore((state) => state.record)
  const resetHistory = useHistoryStore((state) => state.reset)

  // History is per project: a document switch invalidates the stacks.
  useEffect(() => {
    resetHistory(projectId)
  }, [projectId, resetHistory])

  // ---------------------------------------------------------------- lane fx-putrace
  // Serialize/coalesce queue state (all mutable, never re-rendered):
  // - basis: the latest {document, version} the NEXT flush serializes against;
  //   advanced from PUT responses (per-call onSettled) and reconciled against
  //   refetched envelopes (server truth) only while no PUT is in flight, so
  //   the flushed edits can never be clobbered by a stale cache read.
  // - queue: transforms waiting to be applied sequentially to the basis doc.
  // - inFlight: payload of the currently running coalesced PUT.
  const basisRef = useRef<EditBasis | null>(null)
  const queueRef = useRef<DocTransform[]>([])
  const inFlightRef = useRef<{ document: TraceDoc } | null>(null)
  const flushTimerRef = useRef<number | null>(null)
  const runFlushRef = useRef<() => void>(() => undefined)
  const [lastSavedVersion, setLastSavedVersion] = useState<number | null>(null)

  // Reconcile the basis against the latest (refetched) envelope. Server truth
  // is authoritative for the VERSION watermark; the DOCUMENT is adopted only
  // when the basis holds no unaccepted (rejected) edits — after a 409 the
  // basis document keeps the user's edits through the refetch until a
  // successful flush converges onto the server state.
  useEffect(() => {
    if (!envelope) {
      basisRef.current = null
      return
    }
    const basis = basisRef.current
    if (inFlightRef.current != null) {
      // A coalesced PUT is running: its flushed payload already contains
      // everything queued so far — never overwrite the basis mid-flight.
      return
    }
    if (basis == null || basis.projectId !== envelope.project_id) {
      basisRef.current = {
        projectId: envelope.project_id,
        document: envelope.document,
        version: envelope.version,
        rejected: false,
      }
      return
    }
    if (envelope.version > basis.version) {
      basisRef.current = basis.rejected
        ? { ...basis, version: envelope.version }
        : {
            ...basis,
            document: envelope.document,
            version: envelope.version,
            rejected: false,
          }
      return
    }
    if (!basis.rejected) {
      // Same server watermark: converge onto the (possibly server-normalized)
      // document. Queued transforms re-apply on top at flush time.
      basisRef.current = { ...basis, document: envelope.document }
    }
  }, [envelope])

  // A project/document switch resets the "Saved — server version N" marker.
  useEffect(() => {
    setLastSavedVersion(null)
  }, [envelope?.project_id])

  // The flush timer fires one ~0ms batch window per tick: every
  // update()/restore() landing inside it (or while a PUT is in flight)
  // coalesces into the single PUT flushed at the end of the window.
  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current != null) {
      return
    }
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null
      runFlushRef.current()
    }, 0)
  }, [])

  const runFlush = useCallback(() => {
    const basis = basisRef.current
    if (basis == null || inFlightRef.current != null) {
      // In flight: leave the transforms queued; the settle handler flushes
      // them once — "flush after previous PUT settles, whichever is later".
      return
    }
    const transforms = queueRef.current
    if (transforms.length === 0) {
      return
    }
    queueRef.current = []
    let flushedDocument = basis.document
    for (const transform of transforms) {
      flushedDocument = transform(flushedDocument)
    }
    const flushed = { document: flushedDocument, version: basis.version }
    inFlightRef.current = flushed
    saveMutation.mutate(
      { document: flushed.document, version: flushed.version },
      {
        onSettled: (data, error) => {
          inFlightRef.current = null
          const currentBasis = basisRef.current
          if (currentBasis != null) {
            if (error != null) {
              // Keep today's rollback contract (cache restore + converge by
              // refetch happens in the save hook), preserve the edits: the
              // basis adopts the COMPOSED document (it contains every edit the
              // rejected PUT carried) and is marked rejected so the refetched
              // watermark is adopted WITHOUT dropping those edits.
              basisRef.current = { ...currentBasis, document: flushed.document, rejected: true }
            } else if (data) {
              // Server version is the authoritative watermark now.
              const accepted: EditBasis = {
                ...currentBasis,
                document: flushed.document,
                version: data.version,
                rejected: false,
              }
              basisRef.current = accepted
              setLastSavedVersion(data.version)
            }
          }
          // Transform(s) that arrived while this PUT was in flight flush now.
          if (queueRef.current.length > 0) {
            scheduleFlush()
          }
        },
      },
    )
  }, [saveMutation, scheduleFlush])

  // Stable wiring for the timer indirection above.
  useEffect(() => {
    runFlushRef.current = runFlush
  }, [runFlush])

  // Unmount: disarm the batch window (queued-but-unflushed edits die with the
  // component, matching the old envelope-closure contract).
  useEffect(
    () => () => {
      if (flushTimerRef.current != null) {
        window.clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
    },
    [],
  )

  const update = useCallback(
    (mutate: DocTransform) => {
      const basis = basisRef.current
      if (basis == null) {
        return
      }
      if (queueRef.current.length === 0) {
        // One history step per flush batch: record the pre-edit document for
        // the FIRST edit of a batch — later edits in the same batch are
        // already applied on top of it.
        recordHistory(projectId, basis.document)
      }
      queueRef.current.push(mutate)
      scheduleFlush()
    },
    [projectId, recordHistory, scheduleFlush],
  )

  const restore = useCallback(
    (target: TraceDoc | null) => {
      const basis = basisRef.current
      if (basis == null || target == null) {
        return
      }
      // Restore rides the same queue: a constant transform replacing any
      // state already queued in the batch (final state only, ONE PUT).
      queueRef.current.push(() => target)
      scheduleFlush()
    },
    [scheduleFlush],
  )

  const undo = useCallback(() => {
    const basis = basisRef.current
    if (basis == null) {
      return
    }
    restore(useHistoryStore.getState().undo(projectId, basis.document))
  }, [projectId, restore])

  const redo = useCallback(() => {
    const basis = basisRef.current
    if (basis == null) {
      return
    }
    restore(useHistoryStore.getState().redo(projectId, basis.document))
  }, [projectId, restore])

  // Manual "Save document": identity transform through the SAME queue — when
  // transforms are already queued it just flushes them; otherwise it PUTs the
  // current basis doc once.
  const save = useCallback(() => {
    const basis = basisRef.current
    if (basis == null) {
      return
    }
    if (queueRef.current.length === 0) {
      queueRef.current.push((current) => current)
    }
    scheduleFlush()
  }, [scheduleFlush])

  const canUndo = useHistoryStore((state) => state.projectId === projectId && state.past.length > 0)
  const canRedo = useHistoryStore((state) => state.projectId === projectId && state.future.length > 0)

  return useMemo(
    () => ({
      doc,
      version,
      saving: saveMutation.isPending,
      error: (saveMutation.error as Error | null) ?? null,
      update,
      undo,
      redo,
      canUndo,
      canRedo,
      save,
      lastSavedVersion,
    }),
    [
      doc,
      version,
      saveMutation.isPending,
      saveMutation.error,
      update,
      undo,
      redo,
      canUndo,
      canRedo,
      save,
      lastSavedVersion,
    ],
  )
}
