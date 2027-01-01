/**
 * Lane rt-ui template-composer tests: the frozen-contract API client surface
 * (GET /templates, POST /projects/{id}/templates/render with typed
 * 404/422), the templateInsert document builders, the template hooks, the
 * InsertTemplatePanel (insert action produces store entities with the right
 * layerIds + success/failure toasts) and the SheetSizePicker (pageDims PUT).
 * Plain fetch mocks / client spies — no new test deps.
 */
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, TraceForgeClient, defaultClient } from '../api/client'
import { useRenderTemplate, useTemplates } from '../api/hooks'
import type { Entity, TemplateCatalog } from '../api/types'
import { InsertTemplatePanel } from '../editor/panels/InsertTemplatePanel'
import { SheetSizePicker } from '../editor/panels/SheetSizePicker'
import type { DocumentEditor } from '../plotforge-state/documentEditor'
import type { TraceDoc } from '../plotforge-state/documentSession'
import {
  insertTemplateEntities,
  uniqueTemplateId,
} from '../plotforge-state/templateInsert'

// ------------------------------------------------------------------ fixtures --

const CATALOG: TemplateCatalog = {
  sheetSizes: [
    { a: 'A0', w: 841, h: 1189 },
    { a: 'A4', w: 210, h: 297 },
  ],
  frames: ['iso-5457-basic'],
  titleBlocks: ['iso-7200-compact', 'generic-3row'],
  tablePresets: [{ name: 'rows_x_cols', rows: 4, cols: 8 }],
}

function frameLine(id: string): Entity {
  return {
    id,
    type: 'polyline',
    geometry: { type: 'polyline', points: [[0, 0], [210, 0], [210, 297], [0, 297], [0, 0]] },
    layerId: 'l-frame',
  }
}

function titleText(id: string): Entity {
  return {
    id,
    type: 'text',
    geometry: { type: 'text', x: 20, y: 20, text: 'TITLE', heightMm: 5 },
    layerId: 'l-titleblock',
  }
}

function doc(): TraceDoc {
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
    entities: [],
    constraints: [],
    dimensions: [],
  }
}

interface UpdateCall {
  mutate: (doc: TraceDoc) => TraceDoc
  result: TraceDoc
}

function makeEditor(
  base: TraceDoc,
  state: { saving: boolean; error: Error | null },
  updates: UpdateCall[],
): DocumentEditor {
  return {
    doc: base,
    version: 7,
    saving: state.saving,
    error: state.error,
    update: (mutate) => {
      updates.push({ mutate, result: mutate(base) })
    },
    undo: () => undefined,
    redo: () => undefined,
    canUndo: false,
    canRedo: false,
    save: () => undefined,
    lastSavedVersion: null,
  }
}

function freshQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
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

describe('template client contract (frozen)', () => {
  it('listTemplates GETs /api/v1/templates and returns the catalog', async () => {
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/templates`)
      expect(init?.method ?? 'GET').toBe('GET')
      return jsonResponse(CATALOG)
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const catalog = await client.listTemplates()
    expect(catalog.frames).toEqual(['iso-5457-basic'])
    expect(catalog.titleBlocks).toEqual(['iso-7200-compact', 'generic-3row'])
    expect(catalog.tablePresets).toEqual([{ name: 'rows_x_cols', rows: 4, cols: 8 }])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('renderTemplate POSTs kind/name/pageW/pageH/params to /projects/{id}/templates/render', async () => {
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/projects/7/templates/render`)
      expect(init?.method).toBe('POST')
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body).toEqual({
        kind: 'table',
        name: 'rows_x_cols',
        pageW: 420,
        pageH: 297,
        params: { rows: 4, cols: 8 },
      })
      return jsonResponse({ entities: [titleText('t-1')], warnings: [] })
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const result = await client.renderTemplate(7, {
      kind: 'table',
      name: 'rows_x_cols',
      pageW: 420,
      pageH: 297,
      params: { rows: 4, cols: 8 },
    })
    expect(result.entities.map((entity) => entity.layerId)).toEqual(['l-titleblock'])
  })

  it('typed failures: 404 unknown kind/name and 422 invalid params keep status + detail', async () => {
    const codes = [404, 404, 422, 422]
    const details = ['unknown template name', 'unknown template name', 'rows must be >= 1', 'rows must be >= 1']
    let call = -1
    const fetchImpl = mockFetch(() => {
      call += 1
      return jsonResponse({ detail: details[call] }, codes[call])
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const render = (name: string) =>
      client.renderTemplate(1, { kind: 'frame', name, pageW: 210, pageH: 297 })
    await expect(render('bogus-frame')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'unknown template name',
    })
    await expect(render('iso-5457-basic')).rejects.toBeInstanceOf(ApiError)
    await expect(
      client.renderTemplate(1, { kind: 'table', name: 'rows_x_cols', pageW: 210, pageH: 297, params: { rows: 0 } }),
    ).rejects.toMatchObject({ status: 422, message: 'rows must be >= 1' })
  })
})

// --------------------------------------------------------- insert plumbing ----

describe('insertTemplateEntities (document builder)', () => {
  const base = doc()

  it('appends entities with layerIds preserved verbatim and registers missing template layers', () => {
    const next = insertTemplateEntities(base, [frameLine('poly-1'), titleText('text-1')])
    expect(next.entities.map((entity) => [entity.id, entity.layerId])).toEqual([
      ['poly-1', 'l-frame'],
      ['text-1', 'l-titleblock'],
    ])
    const addedKinds = next.layers.map((layer) => [layer.id, layer.kind])
    expect(addedKinds).toContainEqual(['l-frame', 'annotation'])
    expect(addedKinds).toContainEqual(['l-titleblock', 'annotation'])
    expect(addedKinds).toContainEqual(['l1', 'main'])
    // base document untouched (immutability — the 409 rollback path relies on it)
    expect(base.entities).toHaveLength(0)
    expect(base.layers).toHaveLength(1)
  })

  it('renames colliding native ids with a local ~i<n> suffix instead of renumbering', () => {
    const busy = {
      ...base,
      entities: [{ ...frameLine('poly-1'), layerId: 'l1' }] as Entity[],
    }
    expect(uniqueTemplateId('poly-1', new Set(['poly-1']))).toBe('poly-1~i2')
    const next = insertTemplateEntities(busy, [frameLine('poly-1')])
    expect(next.entities.map((entity) => entity.id)).toEqual(['poly-1', 'poly-1~i2'])
    // both entities keep their layerIds verbatim
    expect(next.entities.map((entity) => entity.layerId)).toEqual(['l1', 'l-frame'])
  })

  it('an empty render result is the exact same document (no pointless PUT)', () => {
    expect(insertTemplateEntities(base, [])).toBe(base)
  })
})

// -------------------------------------------------------------------- hooks ---

function renderHookWithClient<TResult>(hook: () => TResult): { result: { current: TResult } } {
  const queryClient = freshQueryClient()
  const view = renderHook(() => hook(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
  return view as unknown as { result: { current: TResult } }
}

describe('template hooks', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('useTemplates resolves the catalog through defaultClient.listTemplates', async () => {
    const spy = vi.spyOn(defaultClient, 'listTemplates').mockResolvedValue(CATALOG)
    const view = renderHookWithClient(() => useTemplates())
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    expect(view.result.current.data).toEqual(CATALOG)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('useRenderTemplate calls the render endpoint with the request payload', async () => {
    const spy = vi
      .spyOn(defaultClient, 'renderTemplate')
      .mockResolvedValue({ entities: [frameLine('f-1')], warnings: ['note'] })
    const view = renderHookWithClient(() => useRenderTemplate(3))
    view.result.current.mutate({
      request: { kind: 'frame', name: 'iso-5457-basic', pageW: 210, pageH: 297, params: {} },
    })
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    expect(view.result.current.data?.entities[0].layerId).toBe('l-frame')
    expect(spy.mock.calls[0]).toEqual([3, { kind: 'frame', name: 'iso-5457-basic', pageW: 210, pageH: 297, params: {} }])
  })
})

// ---------------------------------------------------------- component layer ---

describe('InsertTemplatePanel', () => {
  let updates: UpdateCall[]
  const editorState: { saving: boolean; error: Error | null } = { saving: false, error: null }

  beforeEach(() => {
    vi.restoreAllMocks()
    updates = []
    editorState.saving = false
    editorState.error = null
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function mountPanel(): void {
    render(
      <QueryClientProvider client={freshQueryClient()}>
        <InsertTemplatePanel editor={makeEditor(doc(), editorState, updates)} projectId={3} />
      </QueryClientProvider>,
    )
  }

  it('renders the three groups from the catalog and inserts frame entities with l-frame layerIds', async () => {
    vi.spyOn(defaultClient, 'listTemplates').mockResolvedValue(CATALOG)
    const renderSpy = vi
      .spyOn(defaultClient, 'renderTemplate')
      .mockResolvedValue({ entities: [frameLine('poly-1')], warnings: [] })
    mountPanel()

    // three groups render their pickers once the catalog lands
    await waitFor(() => expect(screen.getByTestId('insert-frame')).toBeEnabled())
    expect(screen.getByLabelText('Frame preset')).toBeEnabled()
    expect(screen.getByLabelText('Title block preset')).toBeEnabled()
    expect(screen.getByLabelText('Table rows')).toHaveValue(4)
    expect(screen.getByRole('button', { name: '4x8' })).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('insert-frame'))
    await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1))
    expect(renderSpy.mock.calls[0]).toEqual([
      3,
      { kind: 'frame', name: 'iso-5457-basic', pageW: 210, pageH: 297, params: {} },
    ])
    // the update rides the normal editor.update document-PUT path, not a bespoke save
    await waitFor(() => expect(updates).toHaveLength(1))
    const next = updates[0].result
    expect(next.entities.map((entity) => [entity.id, entity.layerId])).toEqual([['poly-1', 'l-frame']])
    expect(next.layers.map((layer) => layer.id)).toContain('l-frame')
    await waitFor(() => expect(screen.getByTestId('insert-template-toast')).toHaveTextContent('Inserted 1 frame entity'))
  })

  it('inserts a table through the numeric rows/cols inputs and the preset row', async () => {
    vi.spyOn(defaultClient, 'listTemplates').mockResolvedValue(CATALOG)
    const renderSpy = vi
      .spyOn(defaultClient, 'renderTemplate')
      .mockResolvedValue({ entities: [], warnings: [] })
    mountPanel()

    await waitFor(() => expect(screen.getByTestId('insert-table')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Table rows'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Table cols'), { target: { value: '5' } })
    fireEvent.click(screen.getByTestId('insert-table'))
    await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1))
    expect(renderSpy.mock.calls[0][1]).toMatchObject({
      kind: 'table',
      name: 'rows_x_cols',
      pageW: 210,
      pageH: 297,
      params: { rows: 2, cols: 5 },
    })
    await waitFor(() => expect(screen.getByTestId('insert-template-toast')).toHaveTextContent('nothing to insert'))
    expect(updates).toHaveLength(0)
  })

  it('a typed 404 render failure surfaces as a toast alert (and no PUT)', async () => {
    vi.spyOn(defaultClient, 'listTemplates').mockResolvedValue(CATALOG)
    vi.spyOn(defaultClient, 'renderTemplate').mockRejectedValue(new ApiError(404, 'unknown template name', 'u'))
    mountPanel()

    await waitFor(() => expect(screen.getByTestId('insert-titleblock')).toBeEnabled())
    fireEvent.click(screen.getByTestId('insert-titleblock'))
    await waitFor(() => expect(screen.getByTestId('insert-template-toast')).toBeVisible())
    const toast = screen.getByTestId('insert-template-toast')
    expect(toast).toHaveAttribute('role', 'alert')
    expect(toast).toHaveTextContent('404')
    expect(toast).toHaveTextContent('unknown template name')
    expect(updates).toHaveLength(0)
  })

  it('a typed 422 render failure surfaces as a toast alert (and no PUT)', async () => {
    vi.spyOn(defaultClient, 'listTemplates').mockResolvedValue(CATALOG)
    vi.spyOn(defaultClient, 'renderTemplate').mockRejectedValue(new ApiError(422, 'rows must be >= 1', 'u'))
    mountPanel()

    await waitFor(() => expect(screen.getByTestId('insert-table')).toBeEnabled())
    fireEvent.click(screen.getByTestId('insert-table'))
    await waitFor(() => expect(screen.getByTestId('insert-template-toast')).toHaveTextContent('422'))
    expect(screen.getByTestId('insert-template-toast')).toHaveTextContent('rows must be >= 1')
    expect(updates).toHaveLength(0)
  })
})

// ------------------------------------------------------------ SheetSizePicker --

describe('SheetSizePicker', () => {
  let updates: UpdateCall[]
  const editorState: { saving: boolean; error: Error | null } = { saving: false, error: null }

  beforeEach(() => {
    updates = []
    editorState.saving = false
    editorState.error = null
    cleanup()
  })

  afterEach(() => {
    cleanup()
  })

  it('reflects the current pageDims and PUTs pageDims through editor.update (load state + failure toast)', () => {
    const withDims = {
      ...doc(),
      project: { ...doc().project, pageDims: [{ w: 210, h: 297 }] },
    }
    const editor = makeEditor(withDims, editorState, updates)
    const { rerender } = render(<SheetSizePicker editor={editor} />)

    const select = screen.getByLabelText('Sheet size')
    expect(select).toHaveValue('A4 portrait (210x297)')

    // A3 landscape → pageDims [Dims(420, 297)] through the existing document PUT
    fireEvent.change(select, { target: { value: 'A3 landscape (420x297)' } })
    expect(updates).toHaveLength(1)
    expect(updates[0].result.project.pageDims).toEqual([{ w: 420, h: 297 }])

    // saving state while the PUT is in flight
    editorState.saving = true
    rerender(<SheetSizePicker editor={makeEditor(withDims, editorState, updates)} />)
    expect(screen.getByText('Saving sheet size…')).toBeInTheDocument()
    expect(screen.getByLabelText('Sheet size')).toBeDisabled()

    // PUT failure surfaces as a toast alert
    editorState.saving = false
    editorState.error = new ApiError(409, 'document version conflict (409)', 'u')
    rerender(<SheetSizePicker editor={makeEditor(withDims, editorState, updates)} />)
    const toast = screen.getByTestId('sheet-size-error')
    expect(toast).toHaveAttribute('role', 'alert')
    expect(toast).toHaveTextContent('409')
  })

  it('shows a neutral empty select when the document carries no pageDims yet', () => {
    render(<SheetSizePicker editor={makeEditor(doc(), editorState, updates)} />)
    expect(screen.getByLabelText('Sheet size')).toHaveValue('')
    const options = Array.from(screen.getByLabelText('Sheet size').querySelectorAll('option')).map(
      (option) => option.value,
    )
    expect(options).toContain('A0 portrait (841x1189)')
    expect(options).toContain('A5 landscape (210x148)')
  })
})
