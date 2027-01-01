/**
 * Lane R3-scale tests: the scaleConsensus client contract (POST
 * /pages/{id}/scale-consensus with typed 404/422), the useScaleConsensus
 * hook + queryKey, and the ConvertPagePanel "Scale consensus" card:
 * confirmed/ambiguous/unresolved states from mocked endpoint responses, the
 * Use-scale click prefills the EXISTING override input verbatim, and nothing
 * is ever silently auto-applied. Plain client spies, no new test deps.
 */
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, TraceForgeClient, defaultClient } from '../api/client'
import { queryKeys, useScaleConsensus } from '../api/hooks'
import type { ScaleConsensusResponse } from '../api/types'
import { ConvertPagePanel } from '../editor/panels/ConvertPagePanel'
import { useConvertSessionStore } from '../plotforge-state/convertSession'
import { useToolsStore } from '../plotforge-state/toolsStore'

// ------------------------------------------------------------------ fixtures --

/** Minimal frozen-schema DimensionRecord fixture set (5 agreeing + 1 outlier). */
function dimensionRecords(): Array<Record<string, unknown>> {
  const record = (id: string, magnitude: number, measuredPx: number) => ({
    id,
    text: String(magnitude),
    conf: 0.95,
    box: [0, 0, 100, 20],
    value: { magnitude, unit: 'mm' },
    parsing: 'plain',
    associations: [{ entityId: 'C0001', measuredPx, kind: 'extension' }],
    evidence: { tokenOverlap: 0.8, axisCoincidence: 0.9 },
  })
  return [
    record('D0000', 100, 50),
    record('D0001', 100, 50),
    record('D0002', 100, 50),
    record('D0003', 100, 50),
    record('D0004', 100, 50),
    record('D0005', 100, 62),
  ]
}

function confirmedDecision(): ScaleConsensusResponse {
  return {
    pageId: 11,
    decision: {
      state: 'confirmed',
      pxPerMm: 0.5,
      agreementCount: 5,
      residualPct: 0,
      references: ['D0000', 'D0001', 'D0002', 'D0003', 'D0004'],
      rejected: [{ pxPerMm: 0.62, count: 1, references: ['D0005'] }],
    },
  }
}

function ambiguousDecision(): ScaleConsensusResponse {
  return {
    pageId: 11,
    decision: {
      state: 'ambiguous',
      warnings: ['anisotropic-scale'],
      candidates: [
        { pxPerMm: 0.5, count: 2, references: ['D0000', 'D0001'], axis: 'x' },
        { pxPerMm: 0.62, count: 2, references: ['D0002', 'D0003'], axis: 'y' },
      ],
    },
  }
}

function unresolvedDecision(): ScaleConsensusResponse {
  return {
    pageId: 11,
    decision: {
      state: 'unresolved',
      reason:
        'no scale references: dimension records carry magnitude but no associated geometry and no drawn frame was given; image DPI alone is never used to infer physical scale',
    },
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

describe('scaleConsensus client contract (lane R3-scale)', () => {
  it('POSTs the records array verbatim to /pages/{id}/scale-consensus', async () => {
    const records = dimensionRecords()
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/pages/11/scale-consensus`)
      expect(init?.method).toBe('POST')
      const payload = JSON.parse(String(init?.body)) as { records: Array<Record<string, unknown>> }
      expect(payload.records).toEqual(records)
      return jsonResponse(confirmedDecision())
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const result = await client.scaleConsensus(11, { records: records as never })
    expect(result.decision).toMatchObject({ state: 'confirmed', pxPerMm: 0.5 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('typed failures: 404 unknown page and 422 malformed body keep status + detail', async () => {
    const fetchImpl = mockFetch((url) => {
      expect(url.endsWith('/scale-consensus')).toBe(true)
      return jsonResponse({ detail: 'page not found' }, 404)
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(client.scaleConsensus(99, { records: [] })).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'page not found',
    })
    const four22 = new TraceForgeClient({
      baseUrl: BASE,
      fetchImpl: mockFetch(() => jsonResponse({ detail: 'framePx dims must be positive' }, 422)) as unknown as typeof fetch,
    })
    await expect(four22.scaleConsensus(11, { records: [], framePx: { w: -1, h: 0 } })).rejects.toMatchObject({
      status: 422,
      message: 'framePx dims must be positive',
    })
  })
})

// -------------------------------------------------------------------- hooks ---

describe('useScaleConsensus hook', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('calls defaultClient.scaleConsensus and seeds the decision into the page queryKey', async () => {
    const spy = vi.spyOn(defaultClient, 'scaleConsensus').mockResolvedValue(confirmedDecision())
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = renderHook(() => useScaleConsensus(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    })
    view.result.current.mutate({ pageId: 11, body: { records: [] } })
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    expect(view.result.current.data?.decision.state).toBe('confirmed')
    expect(spy.mock.calls[0]).toEqual([11, { records: [] }])
    await waitFor(() => {
      const cached = queryClient.getQueryData<ScaleConsensusResponse>(queryKeys.scaleConsensus(11))
      expect(cached?.decision.state).toBe('confirmed')
    })
  })
})

// ---------------------------------------------------------- component layer ---

function freshQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

describe('ConvertPagePanel scale consensus card', () => {
  const BASE_PROPS = { projectId: 1, pageRowId: 11 }

  async function mountPanelWithConvertedDimensionRecords(
    options: { scaleConsensus?: (pageId: number, body: { records: unknown[] }) => Promise<ScaleConsensusResponse> } = {},
  ): Promise<void> {
    const convertSpy = vi.spyOn(defaultClient, 'convertPage').mockResolvedValue({ jobId: 42 } as never)
    vi.spyOn(defaultClient, 'getJob').mockResolvedValue({
      id: 42,
      kind: 'convert',
      status: 'completed',
      progress: 1,
      warnings: [],
      result: {
        entities: [],
        layers: [],
        warnings: [],
        sessions: { dimensions: { recordCount: 6, unparsed: 0, records: dimensionRecords(), elapsedS: 0.1 } },
      },
    } as never)
    if (options.scaleConsensus) {
      vi.spyOn(defaultClient, 'scaleConsensus').mockImplementation(options.scaleConsensus as never)
    }
    const view = render(
      <QueryClientProvider client={freshQueryClient()} key={Math.random()}>
        <ConvertPagePanel {...BASE_PROPS} />
      </QueryClientProvider>,
    )
    void view
    void convertSpy
    fireEvent.click(screen.getByTestId('convert-run'))
    // the completed job settles: the panel keeps the job's sessions
    await waitFor(() => expect(screen.getByTestId('scale-consensus-evaluate')).toBeEnabled())
  }

  beforeEach(() => {
    useConvertSessionStore.getState().clearSession()
    useToolsStore.getState().clearTrackedJobs()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useConvertSessionStore.getState().clearSession()
    useToolsStore.getState().clearTrackedJobs()
  })

  it('renders the neutral "not yet decided" card before any evaluation (no auto-fill)', () => {
    render(
      <QueryClientProvider client={freshQueryClient()}>
        <ConvertPagePanel {...BASE_PROPS} />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('scale-consensus-card')).toBeInTheDocument()
    expect(screen.getAllByTestId('scale-consensus-neutral').length).toBeGreaterThan(0)
    expect(screen.getByTestId('scale-override-input')).toHaveValue(null)
    expect(screen.queryByTestId('scale-consensus-evaluate')).toBeNull()
  })

  it('confirmed: Use suggested scale pre-fills the override input verbatim (state only)', async () => {
    const scaleSpy = vi.fn(async (...args: unknown[]) => {
      expect(args[0]).toBe(11)
      return confirmedDecision()
    })
    await mountPanelWithConvertedDimensionRecords({ scaleConsensus: scaleSpy as never })

    // the prefill (state only) never fires by itself and the convert flow
    // sends the records array verbatim to the consensus endpoint
    fireEvent.click(screen.getByTestId('scale-consensus-evaluate'))
    await waitFor(() => expect(screen.getByTestId('scale-consensus-confirmed')).toBeInTheDocument())
    expect(screen.getByTestId('scale-override-input')).toHaveValue(null)
    expect(scaleSpy).toHaveBeenCalledTimes(1)
    const posted = scaleSpy.mock.calls[0] as [number, { records: unknown[] }]
    expect(posted[1].records.length).toBe(6)

    // the user click is the only thing that fills the input
    fireEvent.click(screen.getByTestId('scale-consensus-use'))
    const input = screen.getByTestId('scale-override-input') as HTMLInputElement
    expect(input.value).toBe('0.5')
    // the override store holds the prefill (the existing workflow applies it
    // once at commit time, which this test never triggers)
    expect(useConvertSessionStore.getState().scaleOverridePxPerMm).toBe(0.5)
  })

  it('ambiguous: candidates render as radio options with per-option Use buttons', async () => {
    await mountPanelWithConvertedDimensionRecords({ scaleConsensus: async () => ambiguousDecision() })
    fireEvent.click(screen.getByTestId('scale-consensus-evaluate'))
    await waitFor(() => expect(screen.getByTestId('scale-consensus-ambiguous')).toBeInTheDocument())
    expect(screen.getByTestId('scale-consensus-warning')).toHaveTextContent('anisotropic-scale')
    expect(screen.getByTestId('scale-consensus-radio-0')).toBeInTheDocument()
    expect(screen.getByTestId('scale-consensus-radio-1')).toBeInTheDocument()
    expect(screen.getByTestId('scale-override-input')).toHaveValue(null)

    fireEvent.click(screen.getByTestId('scale-consensus-candidate-1'))
    expect((screen.getByTestId('scale-override-input') as HTMLInputElement).value).toBe('0.62')
  })

  it('unresolved: shows the engine reason verbatim and fills nothing', async () => {
    await mountPanelWithConvertedDimensionRecords({ scaleConsensus: async () => unresolvedDecision() })
    fireEvent.click(screen.getByTestId('scale-consensus-evaluate'))
    const unresolved = unresolvedDecision().decision
    const reason = unresolved.state === 'unresolved' ? unresolved.reason : ''
    await waitFor(() => expect(screen.getByTestId('scale-consensus-unresolved')).toBeInTheDocument())
    expect(screen.getByTestId('scale-consensus-reason')).toHaveTextContent(reason)
    expect(screen.getByTestId('scale-override-input')).toHaveValue(null)
  })

  it('a typed 404 surfaces as "(404) detail" alert and never fills the override', async () => {
    await mountPanelWithConvertedDimensionRecords({
      scaleConsensus: async () => {
        throw new ApiError(404, 'page not found', 'u')
      },
    })
    fireEvent.click(screen.getByTestId('scale-consensus-evaluate'))
    const error = await screen.findByTestId('scale-consensus-error')
    expect(error).toHaveAttribute('role', 'alert')
    expect(error.textContent).toBe('(404) page not found')
    expect(screen.getByTestId('scale-override-input')).toHaveValue(null)
  })
})
