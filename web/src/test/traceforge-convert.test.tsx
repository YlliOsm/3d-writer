/**
 * Lane R1-web convert-flow tests: convertPage client contract, the convert
 * review-queue store (import / undo / in-flight refusal / commit), the pure
 * commit document builder, and the ReviewPanel convert-group wiring (single
 * PUT, 409 conflict stays loss-free). API-client mocks follow the existing
 * plain-mock patterns (traceforge-api.test.ts); component rendering uses the
 * available @testing-library/react.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { StaleDocumentVersionError, TraceForgeClient } from '../api/client'
import { defaultClient } from '../api/client'
import type { Entity, Layer } from '../api/types'
import { ConvertPagePanel } from '../editor/panels/ConvertPagePanel'
import { ReviewPanel } from '../editor/panels/ReviewPanel'
import {
  commitConvertedEntities,
  convertJobFinished,
  nextDisplayId,
  useConvertSessionStore,
  type ConvertResultPayload,
} from '../plotforge-state/convertSession'
import type { DocumentEditor } from '../plotforge-state/documentEditor'
import type { TraceDoc } from '../plotforge-state/documentSession'
import { useEditorStore } from '../plotforge-state/editorStore'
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

function layer(id: string): Layer {
  return { id, name: id, kind: 'main', visible: true, exportable: true, locked: false }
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

interface UpdateCall {
  mutate: (doc: TraceDoc) => TraceDoc
  result: TraceDoc
}

/** Fake DocumentEditor: records every update() (one optimistic PUT each). */
function makeEditor(
  base: TraceDoc,
  state: { saving: boolean; error: Error | null },
  updates: UpdateCall[],
): DocumentEditor {
  return {
    doc: doc(base.entities),
    version: 7,
    saving: state.saving,
    error: state.error,
    update: (mutate) => {
      // Non-destructive view of the PUT payload the mutationFn would send
      // (document + expectedVersion = the editor's held version).
      updates.push({ mutate, result: mutate(doc(base.entities)) })
    },
    undo: () => undefined,
    redo: () => undefined,
    canUndo: false,
    canRedo: false,
    save: () => undefined,
    lastSavedVersion: null,
  }
}

function convertResult(overrides: Partial<ConvertResultPayload> = {}): ConvertResultPayload {
  return {
    entities: [line('line-1', 0, 0, 10, 0), circle('circle-1', 20, 0, 5)],
    layers: [],
    warnings: [],
    ...overrides,
  }
}

// -------------------------------------------------------------- api client ----

const BASE = 'http://testapi.local'

function mockFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => handler(String(url), init))
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: String(status),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

describe('convertPage client contract (Wave-C)', () => {
  it('POSTs scope to /pages/{id}/convert, defaults runOcr false, returns jobId', async () => {
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/pages/11/convert`)
      expect(init?.method).toBe('POST')
      const payload = JSON.parse(String(init?.body)) as { scope: string; runOcr: boolean }
      expect(payload.scope).toBe('regions')
      expect(payload.runOcr).toBe(false)
      return jsonResponse({ jobId: 42 })
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const result = await client.convertPage(11, { scope: 'regions' })
    expect(result.jobId).toBe(42)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('surfaces backend failure detail as ApiError instead of losing the status', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ detail: 'page not found' }, 404))
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(client.convertPage(99, { scope: 'full' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'page not found',
    })
  })
})

// --------------------------------------------------------- convert-queue store --

describe('convert review queue (store)', () => {
  beforeEach(() => {
    useConvertSessionStore.getState().clearSession()
  })

  it('importConvertedEntities merges N entities + undo restores prior state', () => {
    const store = useConvertSessionStore.getState()
    const outcome = store.importConvertedEntities(
      convertResult({ warnings: ['low-confidence segments kept pending'] }),
    )
    expect(outcome).toMatchObject({ ok: true, importedIds: ['line-1', 'circle-1'] })
    let state = useConvertSessionStore.getState()
    expect(state.queue.map((entity) => entity.id)).toEqual(['line-1', 'circle-1'])
    expect(state.queue.every((entity) => entity.reviewStatus === 'pending')).toBe(true)
    expect(state.convertWarnings).toEqual(['low-confidence segments kept pending'])

    // second import layers onto the queue with exactly one more undo entry
    const second = useConvertSessionStore.getState().importConvertedEntities(
      convertResult({ entities: [line('line-7', 1, 1, 2, 2)] }),
    )
    expect(second).toMatchObject({ ok: true, importedIds: ['line-7'] })
    state = useConvertSessionStore.getState()
    expect(state.queuePast).toHaveLength(2)
    expect(state.queue).toHaveLength(3)

    // undo pops ONE import at a time
    useConvertSessionStore.getState().undoImport()
    state = useConvertSessionStore.getState()
    expect(state.queue.map((entity) => entity.id)).toEqual(['line-1', 'circle-1'])
    useConvertSessionStore.getState().undoImport()
    state = useConvertSessionStore.getState()
    expect(state.queue).toEqual([])
    expect(useConvertSessionStore.getState().undoImport()).toBeUndefined()
    expect(state.queuePast).toHaveLength(0)
  })

  it('second import while a convert job is in flight is refused', () => {
    const store = useConvertSessionStore.getState()
    store.beginConvertJob(9)
    const refused = useConvertSessionStore.getState().importConvertedEntities(convertResult())
    expect(refused).toMatchObject({ ok: false, reason: 'convert-in-flight' })
    expect(useConvertSessionStore.getState().queue).toEqual([])

    // after the job finishes, the same result imports fine
    useConvertSessionStore.getState().finishConvertJob([])
    const accepted = useConvertSessionStore.getState().importConvertedEntities(convertResult())
    expect(accepted).toMatchObject({ ok: true, importedIds: ['line-1', 'circle-1'] })
  })

  it('keeps native ids verbatim, never renumbering (collision → local suffix)', () => {
    expect(nextDisplayId('line-3', [])).toBe('line-3')
    expect(nextDisplayId('line-3', ['line-3', 'line-3~local2'])).toBe('line-3~local3')

    const store = useConvertSessionStore.getState()
    store.importConvertedEntities(convertResult({ entities: [line('line-1', 0, 0, 1, 0)] }))
    const secondBatch = useConvertSessionStore.getState().importConvertedEntities(
      convertResult({ entities: [line('line-1', 0, 5, 1, 5)] }),
    )
    expect(secondBatch).toMatchObject({ ok: true, importedIds: ['line-1~local2'] })
    expect(useConvertSessionStore.getState().queue.map((entity) => entity.id)).toEqual([
      'line-1',
      'line-1~local2',
    ])
    // display suffix only — the queue never rewrites native numbering
    expect(useConvertSessionStore.getState().queue[0].id.startsWith('line-1~')).toBe(false)
  })

  it('convertJobFinished only releases the phase on terminal statuses', () => {
    expect(convertJobFinished({ status: 'running' })).toBe(false)
    expect(convertJobFinished({ status: 'queued' })).toBe(false)
    expect(convertJobFinished({ status: 'completed' })).toBe(true)
    expect(convertJobFinished({ status: 'done' })).toBe(true)
    expect(convertJobFinished({ status: 'failed' })).toBe(true)
    expect(convertJobFinished(null)).toBe(false)
  })

  it('commit with empty selection stages exactly the pending set and then approves it', () => {
    const store = useConvertSessionStore.getState()
    store.importConvertedEntities(convertResult())
    store.importConvertedEntities(convertResult({ entities: [line('line-9', 3, 3, 4, 4)] }))
    // reconcile without a commit is a no-op — entities stay pending
    store.commitSucceeded()
    expect(useConvertSessionStore.getState().queue.every((e) => e.reviewStatus === 'pending')).toBe(true)

    // empty selection → all pending
    expect(useConvertSessionStore.getState().beginCommit([])).toEqual(['line-1', 'circle-1', 'line-9'])
    expect(useConvertSessionStore.getState().committingIds).toEqual(['line-1', 'circle-1', 'line-9'])

    // a selection subset is honored; the failure path keeps the queue pending
    expect(useConvertSessionStore.getState().beginCommit(['circle-1'])).toEqual(['circle-1'])
    useConvertSessionStore.getState().commitFailed('409')
    expect(useConvertSessionStore.getState().queue.every((e) => e.reviewStatus === 'pending')).toBe(true)

    expect(useConvertSessionStore.getState().beginCommit(['line-1'])).toEqual(['line-1'])
    useConvertSessionStore.getState().commitSucceeded()
    const state = useConvertSessionStore.getState()
    expect(state.committingIds).toBeNull()
    expect(state.lastCommittedIds).toEqual(['line-1'])
    const approvedIds = state.queue.filter((e) => e.reviewStatus === 'approved').map((e) => e.id)
    expect(approvedIds).toEqual(['line-1'])
    expect(state.queue.filter((e) => e.reviewStatus === 'pending').map((e) => e.id)).toEqual([
      'circle-1',
      'line-9',
    ])
  })
})

// -------------------------------------------------------- commit doc builder --

describe('commitConvertedEntities (single PUT payload)', () => {
  it('appends the pending set approved, replaces colliding ids and merges layers', () => {
    const base = doc([line('existing', 0, 0, 5, 5)])
    const targets = [
      line('line-1', 0, 0, 10, 0),
      // same id as an in-doc entity → replaced in place, not duplicated
      line('existing', 9, 9, 9, 9),
    ]
    const stagedLayers = [layer('l1'), layer('l2')] // l1 already in doc → not duplicated

    const next = commitConvertedEntities(base, targets, stagedLayers)
    expect(next.entities).toHaveLength(2)
    expect(next.entities.every((entity) => entity.reviewStatus === 'approved')).toBe(true)
    expect(next.entities.map((entity) => entity.id)).toEqual(['existing', 'line-1'])
    expect(next.entities.find((entity) => entity.id === 'existing')!.geometry).toEqual({
      type: 'line',
      x1: 9,
      y1: 9,
      x2: 9,
      y2: 9,
    })
    expect(next.layers.map((layer_) => layer_.id)).toEqual(['l1', 'l2'])

    // base document untouched (immutability — the rollback path relies on it)
    expect(base.entities).toHaveLength(1)
    expect(base.layers).toHaveLength(1)
    expect(base.entities[0].geometry).toEqual({ type: 'line', x1: 0, y1: 0, x2: 5, y2: 5 })

    // nothing staged → the exact same document (no pointless PUT)
    expect(commitConvertedEntities(base, [], [])).toBe(base)
  })
})

// ------------------------------------------------------------ component layer --

function freshQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

describe('ReviewPanel convert group', () => {
  let updates: UpdateCall[]
  let queryClient: QueryClient
  let rendered: { rerender: (element: React.JSX.Element) => void } | null = null
  const editorState: { saving: boolean; error: Error | null } = { saving: false, error: null }

  beforeEach(() => {
    useConvertSessionStore.getState().clearSession()
    useEditorStore.getState().clearSelection()
    useToolsStore.getState().clearTrackedJobs()
    updates = []
    editorState.saving = false
    editorState.error = null
    queryClient = freshQueryClient()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function queuePanelElement(): React.JSX.Element {
    const editor = makeEditor(doc([line('existing', 0, 0, 5, 5)]), editorState, updates)
    return (
      <QueryClientProvider client={queryClient}>
        <ReviewPanel editor={editor} projectId={1} />
      </QueryClientProvider>
    )
  }

  function renderQueuePanel(): void {
    rendered = render(queuePanelElement())
  }

  function rerenderPanel(): void {
    rendered?.rerender(queuePanelElement())
  }

  it('shows per-type/total counters; empty selection PUTs the whole pending set once and approves it', () => {
    useConvertSessionStore
      .getState()
      .importConvertedEntities(
        convertResult({ entities: [line('line-1', 0, 0, 10, 0), line('line-2', 1, 1, 11, 0), circle('circle-1', 4, 4, 1)] }),
      )

    renderQueuePanel()

    const group = screen.getByRole('group', { name: 'Converted entities review queue' })
    expect(group).toHaveTextContent('3 pending of 3 queued')
    expect(group).toHaveTextContent('2 line · 1 circle')

    fireEvent.click(screen.getByTestId('commit-converted'))
    // exactly ONE PUT for the whole pending set
    expect(updates).toHaveLength(1)
    const put = updates[0].result
    expect(put.entities.map((entity) => entity.id)).toEqual(['existing', 'line-1', 'line-2', 'circle-1'])
    expect(
      put.entities.filter((entity) => entity.id !== 'existing').every((entity) => entity.reviewStatus === 'approved'),
    ).toBe(true)

    // reconcile the finished PUT → queue marked approved in the store
    editorState.saving = true
    rerenderPanel()
    editorState.saving = false
    rerenderPanel()

    const state = useConvertSessionStore.getState()
    expect(state.committingIds).toBeNull()
    expect(state.lastCommittedIds).toEqual(['line-1', 'line-2', 'circle-1'])
    expect(state.queue.every((entity) => entity.reviewStatus === 'approved')).toBe(true)
    expect(screen.getByRole('group', { name: 'Converted entities review queue' })).toHaveTextContent(
      '0 pending of 3 queued',
    )
  })

  it('a 409 on the PUT surfaces a conflict notice without destroying local edits', () => {
    useConvertSessionStore.getState().importConvertedEntities(convertResult())
    renderQueuePanel()

    fireEvent.click(screen.getByTestId('commit-converted'))
    expect(updates).toHaveLength(1)

    // the PUT settles with a version conflict; the queue must survive intact
    editorState.error = new StaleDocumentVersionError('conflict-url', 409)
    rerenderPanel()

    const conflictEl = screen.getByTestId('convert-conflict')
    expect(conflictEl).toHaveAttribute('role', 'alert')
    expect(conflictEl.textContent).toContain('409')
    const state = useConvertSessionStore.getState()
    expect(state.committingIds).toBeNull()
    expect(state.queue.map((entity) => [entity.id, entity.reviewStatus])).toEqual([
      ['line-1', 'pending'],
      ['circle-1', 'pending'],
    ])
    // retry path: conflict cleared, commit re-run lands the same set again
    fireEvent.click(screen.getByTestId('clear-convert-conflict'))
    expect(screen.queryByTestId('convert-conflict')).toBeNull()
    editorState.error = null
    editorState.saving = true
    rerenderPanel()
    fireEvent.click(screen.getByTestId('commit-converted'))
    editorState.saving = false
    rerenderPanel()
    expect(updates).toHaveLength(2)
    expect(updates[1].result.entities.every((entity) => entity.id === 'existing' || entity.reviewStatus === 'approved')).toBe(true)
  })

  it('the undo-import control restores the pre-import queue', () => {
    useConvertSessionStore.getState().importConvertedEntities(convertResult())
    renderQueuePanel()
    const restoreUndo = screen.getByTestId('undo-import')
    expect(restoreUndo).not.toBeDisabled()
    fireEvent.click(restoreUndo)
    expect(useConvertSessionStore.getState().queue).toEqual([])
    // queue emptied → the whole convert group disappears again
    expect(screen.queryByTestId('converted-queue')).toBeNull()
  })
})

// -------------------------------------------------------- ConvertPagePanel ----

function completedConvertRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 42,
    kind: 'convert',
    status: 'completed',
    progress: 1,
    warnings: [],
    ...overrides,
  }
}

describe('ConvertPagePanel', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useConvertSessionStore.getState().clearSession()
    useToolsStore.getState().clearTrackedJobs()
  })

  it('runs convertPage, disables controls while the job is in flight and imports the result', async () => {
    let releaseConvert: (value: { jobId: number }) => void = () => undefined
    const convertCall = new Promise<{ jobId: number }>((resolve) => {
      releaseConvert = resolve
    })
    const convertSpy = vi
      .spyOn(defaultClient, 'convertPage')
      .mockReturnValueOnce(convertCall as never)
    const getJobSpy = vi
      .spyOn(defaultClient, 'getJob')
      .mockResolvedValue(completedConvertRow({ result: { entities: [line('line-1', 0, 0, 10, 0)], warnings: ['note'] } }) as never)

    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel projectId={1} pageRowId={11} />
      </QueryClientProvider>,
    )

    expect(screen.getByTestId('convert-run')).toBeEnabled()
    fireEvent.click(screen.getByTestId('convert-run'))
    // mutate() dispatches asynchronously — settle first
    await waitFor(() => expect(convertSpy).toHaveBeenCalledTimes(1))
    expect(convertSpy.mock.calls[0]).toEqual([11, { scope: 'regions', runOcr: true }])
    expect(screen.getByTestId('convert-run')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Converting…' })).toBeInTheDocument()

    // POST resolves → job tracked in the store/strip and (after the getJob
    // poll lands) the completed result is imported into the review queue
    releaseConvert({ jobId: 42 })
    await waitFor(() => expect(useToolsStore.getState().trackedJobs.convert).toBe(42))
    await waitFor(() => {
      const state = useConvertSessionStore.getState()
      expect(state.phase).toBe('idle')
      expect(state.queue.map((entity) => entity.id)).toEqual(['line-1'])
      expect(state.convertWarnings).toEqual(['note'])
    })
    expect(getJobSpy).toHaveBeenCalled()
    expect(useConvertSessionStore.getState().phase).toBe('idle')
    await waitFor(() => expect(screen.getByTestId('convert-run')).toBeEnabled())
  })

  it('refuses a second run while a convert job is still in flight', async () => {
    const convertSpy = vi
      .spyOn(defaultClient, 'convertPage')
      .mockReturnValueOnce(new Promise<{ jobId: number }>(() => undefined)) // never resolves
      .mockResolvedValueOnce({ jobId: 43 } as never)

    useConvertSessionStore.getState().beginConvertJob(42)
    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel projectId={1} pageRowId={11} />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('convert-run')).toBeDisabled()
    const callsBefore = convertSpy.mock.calls.length
    fireEvent.click(screen.getByTestId('convert-run'))
    expect(convertSpy.mock.calls.length).toBe(callsBefore)
  })

  it('surfaces a failed convert job as the standard job error', async () => {
    const jobFailure = vi
      .spyOn(defaultClient, 'convertPage')
      .mockResolvedValueOnce({ jobId: 44 } as never)
    const getJobSpy = vi
      .spyOn(defaultClient, 'getJob')
      .mockResolvedValue({ id: 44, kind: 'convert', status: 'failed', progress: 0.2, error: 'vectorize blew up' } as never)

    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel projectId={1} pageRowId={11} />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByTestId('convert-run'))
    await waitFor(() => expect(jobFailure).toHaveBeenCalledTimes(1))
    // the failed job surfaces through the standard job polling
    await waitFor(() => {
      expect(useConvertSessionStore.getState().convertError).toContain('vectorize blew up')
    })
    expect(useConvertSessionStore.getState().phase).toBe('idle')
    expect(getJobSpy).toHaveBeenCalled()
    expect(useConvertSessionStore.getState().queue).toEqual([])
  })
})
