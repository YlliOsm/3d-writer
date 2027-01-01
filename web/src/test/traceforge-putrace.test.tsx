/**
 * Lane FX-PUTRACE regression tests: the document editor PUT race (the second
 * PUT built from a stale closure either 409s with StaleDocumentVersionError or
 * silently DROPS the first edit). The fixes pinned here run through the REAL
 * useDocumentEditor -> useSaveDocument -> QueryClient pipeline:
 *  - two update() calls inside one batch coalesce into exactly ONE putDocument
 *    carrying both edits with the current server version (no 409; the page
 *    status text advances to "Saved - server version N+1");
 *  - three successive updates while a PUT is in flight flush as ONE extra PUT
 *    after it settles (final state only, no edit dropped);
 *  - a deliberate 409 keeps today's rollback contract (cache restore +
 *    save.error surfaces) WITHOUT losing edits: the next successful flush
 *    converges carrying the previously rejected edit and nothing rejects
 *    unhandled;
 *  - undo/redo restores ride the same queue: the queued redo after an
 *    in-flight PUT lands as one additional PUT with the final state only.
 *
 * The server is simulated over spies on defaultClient (getDocument /
 * putDocument) with a monotonic version watermark, exactly like the real
 * optimistic-version contract (409 on a stale expectedVersion).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultClient, StaleDocumentVersionError } from '../api/client'
import type { DocumentEnvelope, Entity } from '../api/types'
import { queryKeys, useDocument } from '../api/hooks'
import { TraceForgePage } from '../pages/TraceForgePage'
import { useDocumentEditor, type TraceDoc } from '../plotforge-state/documentEditor'
import { useHistoryStore } from '../plotforge-state/historyStore'

// ------------------------------------------------------------- fixtures ----

function lineEntity(id: string): Entity {
  return {
    id,
    type: 'line',
    geometry: { type: 'line', x1: 0, y1: 0, x2: 10, y2: 0 },
    layerId: 'l1',
  }
}

function baseDoc(entities: Entity[] = []): TraceDoc {
  return {
    units: 'mm',
    project: { id: 'p1', title: 'T', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    pages: [],
    layers: [{ id: 'l1', name: 'Main', kind: 'main', visible: true, exportable: true, locked: false }],
    entities,
    constraints: [],
    dimensions: [],
  }
}

interface Deferred {
  promise: Promise<void>
  release: () => void
}

function deferred(): Deferred {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/**
 * Minimal stand-in for the real backend document store: monotonic version
 * watermark, exact-version PUT acceptance (stale expectedVersion -> the same
 * StaleDocumentVersionError class the client throws on a real 409), and the
 * latest accepted document echoed by GET.
 */
class ServerSim {
  version: number
  document: TraceDoc
  readonly puts: Array<{ expectedVersion: number; document: TraceDoc }> = []
  private gate: Deferred | null = null
  private gateArmed = false

  constructor(version: number, document: TraceDoc) {
    this.version = version
    this.document = document
  }

  /** Arms a one-shot latch: the very NEXT put() awaits its release, so that response stays in flight. */
  holdNextPut(): Deferred {
    this.gate = deferred()
    this.gateArmed = true
    return this.gate
  }

  /** Simulates another writer advancing the store behind our back. */
  externalWrite(document: TraceDoc): void {
    this.version += 1
    this.document = document
  }

  async put(
    _projectId: number,
    document: TraceDoc,
    expectedVersion: number,
  ): Promise<{ project_id: number; version: number }> {
    this.puts.push({ expectedVersion, document })
    if (this.gateArmed) {
      this.gateArmed = false
      if (this.gate != null) {
        await this.gate.promise
      }
    }
    if (expectedVersion !== this.version) {
      throw new StaleDocumentVersionError('/api/v1/projects/1/document')
    }
    this.document = document
    this.version += 1
    return { project_id: 1, version: this.version }
  }

  get(): DocumentEnvelope {
    return {
      project_id: 1,
      schemaVersion: '1',
      version: this.version,
      document: this.document,
    }
  }

  putPayloadIds(index: number): string[] {
    return this.puts[index].document.entities.map((entity) => entity.id)
  }
}

/** One user edit: append a marker line entity, so payloads prove which edits a PUT carries. */
function appendLine(currentDoc: TraceDoc, editId: string): TraceDoc {
  return { ...currentDoc, entities: [...currentDoc.entities, lineEntity(editId)] }
}

// --------------------------------------------------- unhandled rejection net --
const unhandledRejections: unknown[] = []
function captureUnhandledRejection(reason: unknown): void {
  unhandledRejections.push(reason)
}

beforeEach(() => {
  process.on('unhandledRejection', captureUnhandledRejection)
  unhandledRejections.length = 0
  useHistoryStore.getState().reset(1)
})

afterEach(() => {
  process.off('unhandledRejection', captureUnhandledRejection)
  cleanup()
  vi.restoreAllMocks()
  useHistoryStore.getState().reset(1)
})

// ------------------------------------------------------------- harness ------
function EditorHarness(): React.JSX.Element {
  const documentQuery = useDocument(1)
  const editor = useDocumentEditor(1, documentQuery.data ?? null)
  return (
    <div>
      <button type="button" onClick={() => editor.update((doc) => appendLine(doc, 'edit-a'))}>Edit A</button>
      <button type="button" onClick={() => editor.update((doc) => appendLine(doc, 'edit-b'))}>Edit B</button>
      <button type="button" onClick={() => editor.update((doc) => appendLine(doc, 'edit-c'))}>Edit C</button>
      <button type="button" onClick={() => editor.undo()}>Undo</button>
      <button type="button" onClick={() => editor.redo()}>Redo</button>
      <span data-testid="doc-ids">{(editor.doc?.entities ?? []).map((entity) => entity.id).join(' ')}</span>
      <span data-testid="saved">
        {editor.lastSavedVersion == null ? '' : `Saved — server version ${String(editor.lastSavedVersion)}`}
      </span>
      <span data-testid="error">{editor.error == null ? '' : String(editor.error)}</span>
    </div>
  )
}

function mountHarness(server: ServerSim): QueryClient {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(queryKeys.document(1), server.get())
  vi.spyOn(defaultClient, 'getDocument').mockImplementation(async () => server.get())
  vi.spyOn(defaultClient, 'putDocument').mockImplementation(async (projectId, document, expectedVersion) =>
    server.put(projectId, document, expectedVersion),
  )
  render(
    <QueryClientProvider client={queryClient}>
      <EditorHarness />
    </QueryClientProvider>,
  )
  return queryClient
}

// ==========================================================================
describe('traceforge putrace (lane FX-PUTRACE)', () => {
  it('two update() calls in one batch -> exactly ONE put with BOTH edits at the current version; status advances to N+1', async () => {
    const server = new ServerSim(3, baseDoc())
    vi.stubGlobal(
      'ResizeObserver',
      class Stub {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
    const projectRow = { id: 1, title: 'Alpha', created_at: '', updated_at: '' }
    vi.spyOn(defaultClient, 'listProjects').mockResolvedValue([projectRow])
    vi.spyOn(defaultClient, 'getProject').mockResolvedValue(projectRow)
    vi.spyOn(defaultClient, 'getDocument').mockImplementation(async () => server.get())
    vi.spyOn(defaultClient, 'putDocument').mockImplementation(async (_projectId, document, expectedVersion) =>
      server.put(1, document, expectedVersion),
    )
    vi.spyOn(defaultClient, 'listProjectJobs').mockResolvedValue({})
    vi.spyOn(defaultClient, 'listProjectPages').mockResolvedValue({ pages: [] })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <TraceForgePage />
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: '#1 Alpha' }))
    await screen.findByRole('button', { name: /Save document \(v3\)/ })
    expect(server.puts).toHaveLength(0)

    // Two editor commit points in one batch (the template-insert / sheet-size
    // picker shape): both land inside the same coalesce window -> ONE PUT.
    const layerInput = screen.getByPlaceholderText('New layer name')
    fireEvent.change(layerInput, { target: { value: 'Frame' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add layer' }))
    fireEvent.change(layerInput, { target: { value: 'Margin' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add layer' }))

    await waitFor(() => expect(server.puts).toHaveLength(1))
    expect(server.puts[0].expectedVersion).toBe(3)
    expect(
      server.puts[0].document.layers.map((layer) => [layer.id, layer.name]),
    ).toEqual([
      ['l1', 'Main'],
      ['layer-1', 'Frame'],
      ['layer-2', 'Margin'],
    ])

    // The second PUT never happened -> no 409, and the page status text pins
    // the new server version (single advance, N+1 after).
    await screen.findByText(/Saved — server version 4/)
    expect(server.puts).toHaveLength(1)
    await screen.findByText(/Save document \(v4\)/)
  })

  it('three updates while the first PUT is in flight coalesce into ONE extra PUT with all three edits', async () => {
    const server = new ServerSim(3, baseDoc())
    const gate = server.holdNextPut() // latch the very first PUT
    mountHarness(server)

    fireEvent.click(screen.getByRole('button', { name: 'Edit A' }))
    await waitFor(() => expect(server.puts).toHaveLength(1)) // PUT #1 in flight

    // Two further edits arrive while PUT #1 is still in flight: queued, never
    // launched as separate fetches against the stale closure version.
    fireEvent.click(screen.getByRole('button', { name: 'Edit B' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit C' }))
    await new Promise((resolve) => setImmediate(resolve))
    expect(server.puts).toHaveLength(1) // still ONE net call while in flight

    gate.release()
    await waitFor(() => expect(server.puts).toHaveLength(2))
    expect(server.putPayloadIds(0)).toEqual(['edit-a'])
    expect(server.putPayloadIds(1)).toEqual(['edit-a', 'edit-b', 'edit-c'])
    expect(server.puts[1].expectedVersion).toBe(4) // current server watermark, not the stale v3 closure
    await waitFor(() => expect(server.version).toBe(5))
    expect(screen.getByTestId('saved').textContent).toBe('Saved — server version 5')
  })

  it('409 on the coalesced PUT: rollback keeps working, save.error surfaces, next successful flush converges without losing edits, no unhandled rejection', async () => {
    const server = new ServerSim(3, baseDoc())
    mountHarness(server)
    await waitFor(() => expect(screen.getByTestId('doc-ids').textContent).toBe(''))

    // Another writer advanced the store behind our back: our in-flight
    // expectedVersion (3) is now stale -> the next PUT gets 409.
    server.externalWrite(baseDoc([lineEntity('ext-1')]))
    fireEvent.click(screen.getByRole('button', { name: 'Edit A' }))
    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toContain('document version conflict (409)')
    })
    expect(server.puts).toHaveLength(1)
    expect(server.putPayloadIds(0)).toEqual(['edit-a'])

    // Edit B has to wait for the refetched watermark (v4): the refetch echoes
    // the external writer's document before we edit again.
    await waitFor(() => {
      expect(screen.getByTestId('doc-ids').textContent).toContain('ext-1')
    })
    fireEvent.click(screen.getByRole('button', { name: 'Edit B' }))
    await waitFor(() => expect(server.puts).toHaveLength(2))
    expect(server.puts[1].expectedVersion).toBe(4)
    // NO edit dropped through the 409: the rejected edit-a rides the converging flush.
    expect(server.putPayloadIds(1)).toEqual(['edit-a', 'edit-b'])
    await waitFor(() => expect(screen.getByTestId('error').textContent).toBe(''))
    expect(screen.getByTestId('saved').textContent).toBe('Saved — server version 5')
    await waitFor(() => {
      expect(unhandledRejections).toEqual([])
    })
  })

  it('undo/redo ride the queue: the redo queued behind an in-flight PUT lands as ONE additional PUT with the final state only', async () => {
    const server = new ServerSim(3, baseDoc())
    mountHarness(server)

    fireEvent.click(screen.getByRole('button', { name: 'Edit A' }))
    await waitFor(() => {
      expect(screen.getByTestId('saved').textContent).toBe('Saved — server version 4')
    })

    // Undo (restore doc0) PUT is deliberately held in flight...
    const gate = server.holdNextPut()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(server.puts).toHaveLength(2))
    expect(server.putPayloadIds(1)).toEqual([]) // the undo puts the pre-edit doc back

    // ...the redo arrives while THE UNDO is still in flight: queued, then one
    // additional PUT after settle carrying the final state only.
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(server.puts).toHaveLength(2) // not launched while the undo is in flight
    gate.release()
    await waitFor(() => expect(server.puts).toHaveLength(3))
    expect(server.putPayloadIds(2)).toEqual(['edit-a']) // final state = redone edit, final doc only
    expect(server.puts[2].expectedVersion).toBe(5) // watermark advanced by the undo PUT
    await waitFor(() => {
      expect(screen.getByTestId('saved').textContent).toBe('Saved — server version 6')
    })
    await waitFor(() => {
      expect(unhandledRejections).toEqual([])
    })
  })
})
