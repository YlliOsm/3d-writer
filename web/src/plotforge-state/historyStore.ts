/**
 * Undo/redo history (SPEC §7) for document edits. Stacks live per project in
 * a small Zustand store so they survive across the tool/panel components that
 * share one `DocumentEditor` session; `documentEditor.ts` records every
 * user/model edit before its optimistic PUT and restores on undo/redo.
 *
 * Only editor-session edits are recorded — API refreshes (query refetches,
 * job-driven updates) never push history entries. Stack depth is capped.
 */
import { create } from 'zustand'

import type { TraceDoc } from './documentEditor'

/** Maximum undo steps retained (oldest entries are dropped). */
export const HISTORY_CAP = 100

/** Push onto a bounded undo stack (immutably). */
export function pushBounded(stack: TraceDoc[], doc: TraceDoc, cap = HISTORY_CAP): TraceDoc[] {
  const next = [...stack, doc]
  return next.length > cap ? next.slice(next.length - cap) : next
}

export interface HistoryState {
  projectId: number | null
  /** Previous document snapshots (most recent last). */
  past: TraceDoc[]
  /** Future snapshots invalidated by undo (most recent first). */
  future: TraceDoc[]
  /**
   * Record the pre-edit document before applying an edit. First record after
   * a project switch seeds the stack with the freshly loaded document.
   */
  record: (projectId: number | null, currentDoc: TraceDoc) => void
  /** Pop the undo stack; returns the document to restore (null = nothing). */
  undo: (projectId: number | null, currentDoc: TraceDoc) => TraceDoc | null
  /** Pop the redo stack; returns the document to restore (null = nothing). */
  redo: (projectId: number | null, currentDoc: TraceDoc) => TraceDoc | null
  /** Clear stacks (project switch / document reload boundary). */
  reset: (projectId: number | null) => void
}

export const useHistoryStore = create<HistoryState>((set, get) => ({
  projectId: null,
  past: [],
  future: [],

  record: (projectId, currentDoc) =>
    set((state) => {
      if (state.projectId !== projectId) {
        return { projectId, past: [currentDoc], future: [] }
      }
      return { past: pushBounded(state.past, currentDoc), future: [] }
    }),

  undo: (projectId, currentDoc) => {
    const state = get()
    if (state.projectId !== projectId || state.past.length === 0) {
      return null
    }
    const target = state.past[state.past.length - 1]
    set({ past: state.past.slice(0, -1), future: [currentDoc, ...state.future] })
    return target
  },

  redo: (projectId, currentDoc) => {
    const state = get()
    if (state.projectId !== projectId || state.future.length === 0) {
      return null
    }
    const [target, ...rest] = state.future
    set({ past: pushBounded(state.past, currentDoc), future: rest })
    return target
  },

  reset: (projectId) => set({ projectId, past: [], future: [] }),
}))
