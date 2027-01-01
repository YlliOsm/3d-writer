/**
 * Lane rt-flow tests: source-page REHYDRATION (GET /projects/{id}/pages ->
 * Source pages card rows after a reload, raster underlay url, first-row
 * selection, upload-row fallback + dedupe) and the MANUAL SCALE OVERRIDE
 * (applyScaleOverride pure transform + ConvertPagePanel wiring + ReviewPanel
 * commit-time application). Reuses the plain-mock client conventions from
 * traceforge-convert.test.tsx.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultClient, TraceForgeClient } from '../api/client'
import type { Entity, Layer, PageRow, ProjectPagesResponse, SourcePage } from '../api/types'
import { ConvertPagePanel } from '../editor/panels/ConvertPagePanel'
import { ReviewPanel } from '../editor/panels/ReviewPanel'
import type { DocumentEditor } from '../plotforge-state/documentEditor'
import type { TraceDoc } from '../plotforge-state/documentSession'
import { TraceForgePage } from '../pages/TraceForgePage'
import {
  applyScaleOverride,
  SCALE_OVERRIDE_PRESETS,
  useConvertSessionStore,
} from '../plotforge-state/convertSession'
import {
  commitConvertedEntities,
} from '../plotforge-state/convertSession'
import type { EditorViewportProps } from '../editor/viewport/EditorViewport'
import { useEditorStore } from '../plotforge-state/editorStore'

// ------------------------------------------------------------------ fixtures --

function pxProvenance(): Entity['provenance'] {
  return { origin: 'detect', edited: false, editedHistory: [], units: 'px', requiresCalibration: true }
}

function line(id: string, x1: number, y1: number, x2: number, y2: number): Entity {
  return {
    id,
    type: 'line',
    geometry: { type: 'line', x1, y1, x2, y2 },
    layerId: 'l1',
    provenance: pxProvenance(),
  }
}

function circle(id: string, cx: number, cy: number, r: number): Entity {
  return {
    id,
    type: 'circle',
    geometry: { type: 'circle', cx, cy, r },
    layerId: 'l1',
    provenance: pxProvenance(),
  }
}

function arc(id: string): Entity {
  return {
    id,
    type: 'arc',
    geometry: { type: 'arc', cx: 30, cy: 40, r: 8, startAngleDeg: 15, endAngleDeg: 200, direction: 'ccw' },
    layerId: 'l1',
    provenance: pxProvenance(),
  }
}

function text(id: string): Entity {
  return {
    id,
    type: 'text',
    geometry: { type: 'text', x: 100, y: 200, text: 'Kilometer 0', heightMm: 3.5, rotationDeg: 45 },
    layerId: 'l1',
    provenance: pxProvenance(),
  }
}

function pageRow(id: number, filename: string): PageRow {
  return {
    id,
    project_id: 1,
    source_ref: `stored://${filename}`,
    created_at: '2026-10-01T00:00:00Z',
    meta_json: JSON.stringify({ file_name: filename, original_filename: filename }),
    meta: { file_name: filename, original_filename: filename },
  }
}

function layer(id: string): Layer {
  return { id, name: id, kind: 'main', visible: true, exportable: true, locked: false }
}

function doc(entities: Entity[], pages: SourcePage[] = []): TraceDoc {
  return {
    units: 'mm',
    project: {
      id: 'p1',
      title: 'T',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    pages,
    layers: [layer('l1')],
    entities,
    constraints: [],
    dimensions: [],
  }
}

// ==========================================================================
// applyScaleOverride — pure px→mm override transform
// =========================
describe('applyScaleOverride (pure transform)', () => {
  const PX_PER_MM = 4

  it('scales ONLY the positional px fields by 1/pxPerMm, one uniform factor', () => {
    const [out] = applyScaleOverride([line('line-1', 10, 20, 30, 40)], PX_PER_MM)
    expect(out.geometry).toEqual({ type: 'line', x1: 2.5, y1: 5, x2: 7.5, y2: 10 })
  })

  it('a circle stays a circle: cx/cy/r share the same factor', () => {
    const [out] = applyScaleOverride([circle('circle-1', 80, 120, 16)], PX_PER_MM)
    expect(out.geometry).toMatchObject({ cx: 20, cy: 30, r: 4 })
  })

  it('arc angles/direction and text rotation/height are untouched (no rotation handling)', () => {
    const out = applyScaleOverride([arc('arc-1'), text('text-1')], PX_PER_MM)
    expect(out[0].geometry).toMatchObject({
      type: 'arc', cx: 7.5, cy: 10, r: 2, startAngleDeg: 15, endAngleDeg: 200, direction: 'ccw',
    })
    expect(out[1].geometry).toMatchObject({ text: 'Kilometer 0', heightMm: 3.5, rotationDeg: 45 })
  })

  it('keeps ids/order verbatim and flips units to mm, clearing requiresCalibration', () => {
    const out = applyScaleOverride([line('line-1', 4, 0, 4, 4), circle('circle-1', 20, 0, 5)], 2)
    expect(out.map((entity) => entity.id)).toEqual(['line-1', 'circle-1'])
    for (const entity of out) {
      expect(entity.provenance).toMatchObject({
        scaledFrom: 'px',
        pxPerMm: 2,
        reason: 'manual-override',
        units: 'mm',
        requiresCalibration: false,
        origin: 'detect',
      })
      expect(entity.provenance?.edited).toBe(true)
      expect(entity.provenance?.editedHistory).toContain('scale-override')
    }
  })

  it('entities already in mm pass through untouched (never scaled twice)', () => {
    const mmLine: Entity = {
      ...line('line-1', 0, 0, 10, 0),
      provenance: { origin: 'user', edited: true, editedHistory: [], units: 'mm', requiresCalibration: false },
    }
    const out = applyScaleOverride([mmLine], PX_PER_MM)
    expect(out[0].geometry).toEqual({ type: 'line', x1: 0, y1: 0, x2: 10, y2: 0 })
    expect(out[0].provenance?.scaledFrom).toBeUndefined()
  })

  it('guards: empty list or absent/zero/nan pxPerMm return the input untouched', () => {
    const empty: Entity[] = []
    expect(applyScaleOverride(empty, PX_PER_MM)).toBe(empty)
    for (const bad of [0, -3, Number.NaN, null, undefined]) {
      const batch = [line('line-1', 1, 2, 3, 4)]
      expect(applyScaleOverride(batch, bad as number)).toBe(batch)
    }
    expect(applyScaleOverride(empty, null)).toBe(empty)
  })

  it('presets expose exactly the brief ratio ladder', () => {
    expect(SCALE_OVERRIDE_PRESETS.map((preset) => preset.label)).toEqual([
      '1:1', '1:2', '1:5', '1:10', '1:20', '1:50', '1:100', '1:200',
    ])
    expect(SCALE_OVERRIDE_PRESETS.every((preset) => Number.isFinite(preset.ratio) && preset.ratio > 0)).toBe(true)
  })

  it('commit-time wiring: the transform lands inside the one-PUT doc builder', () => {
    // The ReviewPanel applies applyScaleOverride BEFORE commitConvertedEntities;
    // prove the composed result through the real commit builder.
    const base = doc([])
    const targets = [line('line-1', 0, 0, 10, 0), circle('circle-1', 20, 0, 5)]
    const scaled = applyScaleOverride(targets, 2)
    const next = commitConvertedEntities(base, scaled, [])
    expect(next.entities.map((entity) => entity.id)).toEqual(['line-1', 'circle-1'])
    expect(next.entities.find((entity) => entity.id === 'line-1')!.geometry).toEqual({
      type: 'line', x1: 0, y1: 0, x2: 5, y2: 0,
    })
    expect(next.entities.every((entity) => entity.reviewStatus === 'approved')).toBe(true)
  })
})

// ==========================================================================
// ConvertPagePanel — override wiring (store echo only; transform is pure)
// ==========================================================================
describe('ConvertPagePanel scale override wiring', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useConvertSessionStore.getState().clearSession()
  })

  function freshQueryClient(): QueryClient {
    return new QueryClient({ defaultOptions: { queries: { retry: false } } })
  }

  it('numeric input populates the store override; blank/zero deactivates it', () => {
    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel projectId={1} pageRowId={11} />
      </QueryClientProvider>,
    )
    const input = screen.getByTestId('scale-override-input')
    fireEvent.change(input, { target: { value: '10.25' } })
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBe(10.25)
    fireEvent.change(input, { target: { value: '0' } })
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBeNull()
    fireEvent.change(input, { target: { value: '' } })
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBeNull()
  })

  it('1:n preset divides the current px/mm by the ratio (1:50 style plan)', () => {
    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel projectId={1} pageRowId={11} />
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByTestId('scale-override-input'), { target: { value: '100' } })
    fireEvent.change(screen.getByLabelText('Drawing scale preset (1:n)'), { target: { value: '1:50' } })
    expect(screen.getByTestId('scale-override-input')).toHaveValue(2)
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBe(2)
  })

  it('A4 picker feeds px/mm from scanned px size over sheet mm size (portrait scan)', () => {
    // 840×1188 px scan of a portrait A4 sheet → (840/210 + 1188/297)/2 = 4 px/mm
    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel projectId={1} pageRowId={11} rasterDimsPx={{ w: 840, h: 1188 }} />
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByLabelText('Sheet format (A4/A3)'), { target: { value: 'A4' } })
    expect(screen.getByTestId('scale-override-input')).toHaveValue(4)
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBe(4)
  })
})

// ==========================================================================
// ReviewPanel — override applied once before the import-to-document PUT
// ==========================================================================
describe('ReviewPanel commit with scale override', () => {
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
      doc: doc(base.entities),
      version: 7,
      saving: state.saving,
      error: state.error,
      update: (mutate) => {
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

  let updates: UpdateCall[]
  const editorState: { saving: boolean; error: Error | null } = { saving: false, error: null }

  beforeEach(() => {
    useConvertSessionStore.getState().clearSession()
    useEditorStore.getState().clearSelection()
    updates = []
    editorState.saving = false
    editorState.error = null
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function renderPanel(base: TraceDoc): void {
    const editor = makeEditor(base, editorState, updates)
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ReviewPanel editor={editor} projectId={1} />
      </QueryClientProvider>,
    )
  }

  it('with an override set, the queued px entities land scaled as mm in the ONE PUT', () => {
    const base = doc([])
    useConvertSessionStore.getState().importConvertedEntities({
      entities: [line('line-1', 0, 0, 100, 0)],
      layers: [],
      warnings: [],
    })
    useConvertSessionStore.getState().setScaleOverride(10)
    renderPanel(base)
    fireEvent.click(screen.getByTestId('commit-converted'))
    expect(updates).toHaveLength(1)
    const put = updates[0].result
    expect(put.entities.find((entity) => entity.id === 'line-1')!.geometry).toEqual({
      type: 'line', x1: 0, y1: 0, x2: 10, y2: 0,
    })
    const committed = put.entities.find((entity) => entity.id === 'line-1')!
    expect(committed.provenance).toMatchObject({
      scaledFrom: 'px', pxPerMm: 10, reason: 'manual-override', units: 'mm', requiresCalibration: false,
    })
    // queue untouched (same ids, still pending) until the PUT reconciles
    expect(useConvertSessionStore.getState().queue[0].reviewStatus).toBe('pending')
    expect(useConvertSessionStore.getState().queue[0].geometry).toEqual({
      type: 'line', x1: 0, y1: 0, x2: 100, y2: 0,
    })
  })

  it('no override (default) → px entities commit byte-for-byte as today', () => {
    const base = doc([])
    useConvertSessionStore.getState().importConvertedEntities({
      entities: [line('line-1', 0, 0, 100, 0)],
      layers: [],
      warnings: [],
    })
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBeNull()
    renderPanel(base)
    fireEvent.click(screen.getByTestId('commit-converted'))
    expect(updates).toHaveLength(1)
    const put = updates[0].result
    expect(put.entities.find((entity) => entity.id === 'line-1')!.geometry).toEqual({
      type: 'line', x1: 0, y1: 0, x2: 100, y2: 0,
    })
    expect(put.entities.find((entity) => entity.id === 'line-1')!.provenance?.scaledFrom).toBeUndefined()
  })
})

// ==========================================================================
// Source pages rehydration — TraceForgePage against mocked client methods
// ==========================================================================

const viewportCapture = vi.hoisted(() => {
  const props: Array<{ rasterUrl: string | null }> = []
  return { props }
})

vi.mock('../editor/viewport/EditorViewport', () => ({
  EditorViewport: (props: EditorViewportProps) => {
    viewportCapture.props.push(props)
    return <div data-testid="viewport-stub" data-raster-url={props.rasterUrl ?? ''} />
  },
}))

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  constructor(_cb: ResizeObserverCallback) {}
}

const sourcePage: SourcePage = {
  id: 'page-1',
  ref: 'stored://sheet-a.png',
  originalDims: { w: 210, h: 297 },
  rasterDims: { w: 840, h: 1188 },
  rasterDpi: 300,
  crop: null,
  rectification: null,
  calibration: null,
  preprocessingSettings: {},
  processingHistory: [],
}

function envelope(pages: SourcePage[]): Record<string, unknown> {
  return {
    project_id: 1,
    schemaVersion: '1',
    version: 3,
    document: { ...doc([], pages), sourcePageId: pages[0]?.id ?? null },
  }
}

describe('source-page rehydration (lane rt-flow)', () => {
  let queryClient: QueryClient

  function projectRow(): { id: number; title: string; created_at: string; updated_at: string } {
    return { id: 1, title: 'Alpha', created_at: '', updated_at: '' }
  }

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    useEditorStore.getState().clearSelection()
    useConvertSessionStore.getState().clearSession()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    viewportCapture.props.length = 0
  })

  function mountPage(): void {
    render(
      <QueryClientProvider client={queryClient}>
        <TraceForgePage />
      </QueryClientProvider>,
    )
  }

  async function selectProjectAlpha(): Promise<void> {
    fireEvent.click(await screen.findByRole('button', { name: '#1 Alpha' }))
  }

  it('client contract: GET /projects/{id}/pages echoes the frozen response shape', async () => {
    const fetchImpl = vi.fn(
      async (_url: unknown): Promise<Response> =>
        ({
          status: 200,
          ok: true,
          statusText: '200',
          text: async () => JSON.stringify({ pages: [pageRow(7, 'sheet-b.png')] }),
          json: async () => ({ pages: [pageRow(7, 'sheet-b.png')] }),
        }) as unknown as Response,
    )
    const client = new TraceForgeClient({
      baseUrl: 'http://testapi.local',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const result: ProjectPagesResponse = await client.listProjectPages(1)
    // the frozen URL path is asserted exactly; the init shape is client detail
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][0]).toBe('http://testapi.local/api/v1/projects/1/pages')
    expect(result.pages[0]).toMatchObject({ id: 7, project_id: 1, source_ref: 'stored://sheet-b.png' })
  })

  it('stored rows rehydrate the card after a remount; first row feeds underlay + convert panel', async () => {
    const stored = vi
      .spyOn(defaultClient, 'listProjectPages')
      .mockResolvedValue({ pages: [pageRow(12, 'sheet-a.png'), pageRow(13, 'sheet-b.png')] })
    vi.spyOn(defaultClient, 'listProjects').mockResolvedValue([projectRow()])
    vi.spyOn(defaultClient, 'getProject').mockResolvedValue(projectRow())
    vi.spyOn(defaultClient, 'getDocument').mockResolvedValue(envelope([sourcePage]) as never)
    vi.spyOn(defaultClient, 'listProjectJobs').mockResolvedValue({})

    // Mount, then select the project (queries fire once a project is active)
    mountPage()
    await selectProjectAlpha()
    await waitFor(() => expect(stored).toHaveBeenCalled())

    // Rows render from GET /projects/1/pages
    await screen.findByText(/Raster #12 · sheet-a\.png/)
    expect(screen.getByText(/Raster #13 · sheet-b\.png/)).toBeInTheDocument()

    // last viewport render carries the rehydrated underlay: preview endpoint
    const lastViewport = viewportCapture.props[viewportCapture.props.length - 1]
    expect(lastViewport.rasterUrl).toBe(defaultClient.pagePreviewUrl(12))
    expect(lastViewport.rasterUrl).toContain('/pages/12/preview')

    // Convert panel selection survived the same path (first rehydrated row)
    const panelRow = document.querySelector('[data-testid="convert-panel"]')
    expect(panelRow).not.toBeNull()
    expect(document.querySelector('[data-testid="source-pages-list"] .tf-item.is-active')?.textContent).toContain('Raster #12')

    // -- remount: upload rows live only in component session state; a fresh --
    // mount rehydrates the SAME rows from the stored fetch (reload-proof).
    cleanup()
    viewportCapture.props.length = 0
    mountPage()
    await selectProjectAlpha()
    await waitFor(() => expect(stored).toHaveBeenCalledTimes(2))
    await screen.findByText(/Raster #12 · sheet-a\.png/)
    expect(screen.getByText(/Raster #13 · sheet-b\.png/)).toBeInTheDocument()
    await waitFor(() => {
      expect(viewportCapture.props[viewportCapture.props.length - 1]?.rasterUrl ?? null).toBe(defaultClient.pagePreviewUrl(12))
    })
  })

  it('just-uploaded rows and stored rows are deduped by page id', async () => {
    vi.spyOn(defaultClient, 'listProjects').mockResolvedValue([projectRow()])
    vi.spyOn(defaultClient, 'getProject').mockResolvedValue(projectRow())
    vi.spyOn(defaultClient, 'getDocument').mockResolvedValue(envelope([sourcePage]) as never)
    vi.spyOn(defaultClient, 'listProjectJobs').mockResolvedValue({})
    const stored = vi
      .spyOn(defaultClient, 'listProjectPages')
      .mockResolvedValue({ pages: [pageRow(21, 'fresh.png'), pageRow(12, 'sheet-a.png')] })
    vi.spyOn(defaultClient, 'uploadPages').mockResolvedValue({ pages: [pageRow(21, 'fresh.png')] })

    mountPage()
    await selectProjectAlpha()
    await waitFor(() => expect(stored).toHaveBeenCalled())

    // upload the same page the store already knows → one row only
    const input = document.querySelector('input.hidden-input') as HTMLInputElement
    const file = new File(['x'], 'fresh.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file] })
    fireEvent.change(input)

    await waitFor(() => {
      expect(
        Array.from(document.querySelectorAll('li')).filter((li) =>
          li.textContent?.includes('Raster #21'),
        ),
      ).toHaveLength(1)
    })
    expect(screen.getByText(/Raster #12 · sheet-a\.png/)).toBeInTheDocument()
    // the freshly selected upload row drives the underlay (not row 12 again)
    await waitFor(() => {
      const url = viewportCapture.props[viewportCapture.props.length - 1]?.rasterUrl ?? ''
      expect(url).toContain('/pages/21/preview')
    })
  })

  it('stored-pages fetch failure degrades gracefully: upload rows still render', async () => {
    vi.spyOn(defaultClient, 'listProjects').mockResolvedValue([projectRow()])
    vi.spyOn(defaultClient, 'getProject').mockResolvedValue(projectRow())
    vi.spyOn(defaultClient, 'getDocument').mockResolvedValue(envelope([sourcePage]) as never)
    vi.spyOn(defaultClient, 'listProjectJobs').mockResolvedValue({})
    vi.spyOn(defaultClient, 'listProjectPages').mockRejectedValue(new Error('backend down'))
    vi.spyOn(defaultClient, 'uploadPages').mockResolvedValue({ pages: [pageRow(31, 'local-only.png')] })

    mountPage()
    await selectProjectAlpha()

    const input = document.querySelector('input.hidden-input') as HTMLInputElement
    const file = new File(['x'], 'local-only.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file] })
    fireEvent.change(input)

    await screen.findByText(/Raster #31 · local-only\.png/)
    const storedRows = Array.from(document.querySelectorAll('li')).filter((li) =>
      li.textContent?.includes('Raster #'),
    )
    expect(storedRows).toHaveLength(1) // the upload row survived the failed fetch
  })
})
