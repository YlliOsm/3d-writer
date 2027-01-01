/**
 * API client tests: request/response shaping, error surface, and the document
 * PUT optimistic-version handling. Plain fetch mocks — no new test deps.
 */
import { describe, expect, it, vi } from 'vitest'

import { ApiError, resolveBaseUrl, TraceForgeClient } from '../api/client'
import { StaleDocumentVersionError } from '../api/client'

const BASE = 'http://testapi.local'

function mockFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
    handler(String(url), init),
  )
  return impl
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

describe('resolveBaseUrl', () => {
  it('defaults to localhost:8000 when nothing configured', () => {
    expect(resolveBaseUrl(undefined)).toBe('http://localhost:8000')
  })

  it('strips trailing slashes', () => {
    expect(resolveBaseUrl('http://x.local///')).toBe('http://x.local')
  })

  it('honours an explicit runtime baseUrl over VITE_API_URL', () => {
    vi.stubEnv('VITE_API_URL', '/api')
    expect(resolveBaseUrl('http://override.local')).toBe('http://override.local')
    vi.unstubAllEnvs()
  })
})

describe('TraceForgeClient request shaping', () => {
  it(' prefixes /api/v1 and sends JSON bodies for project creation', async () => {
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/projects`)
      expect(init?.method).toBe('POST')
      expect(init?.headers).toMatchObject({ 'Content-Type': 'application/json' })
      expect(String(init?.body)).toBe('{"title":"Demo plan"}')
      return jsonResponse({ id: 3, title: 'Demo plan' })
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const created = await client.createProject('Demo plan')
    expect(created.id).toBe(3)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('uploadPages builds multipart form data without a JSON content header', async () => {
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/projects/1/pages`)
      const body = init?.body
      expect(body).toBeInstanceOf(FormData)
      expect((body as FormData).get('files')).toBeInstanceOf(File)
      expect((init?.headers as Record<string, string>)['Content-Type']).toBeUndefined()
      return jsonResponse({ pages: [{ id: 11 }] }, 200)
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const file = new File(['raster-bytes'], 'scan.png', { type: 'image/png' })
    const result = await client.uploadPages(1, [file])
    expect(result.pages[0].id).toBe(11)
  })

  it('pagePreviewUrl targets the raster preview endpoint', () => {
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: undefined as unknown as typeof fetch })
    expect(client.pagePreviewUrl(21)).toBe(`${BASE}/api/v1/pages/21/preview`)
  })

  it('raises ApiError with the backend detail message', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ detail: 'project not found' }, 404))
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(client.getProject(9)).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'project not found',
    })
    await expect(client.getProject(9)).rejects.toBeInstanceOf(ApiError)
  })

  it('raises StaleDocumentVersionError on 409 (stale expectedVersion)', async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ detail: 'version conflict' }, 409))
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(client.putDocument(1, { document: {} } as never, 4)).rejects.toBeInstanceOf(
      StaleDocumentVersionError,
    )
  })

  it('raises ApiError (status 0) on network failure instead of throwing raw fetch errors', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fail')
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    await expect(client.getDocument(1)).rejects.toMatchObject({ status: 0 })
  })
})

describe('document PUT version contract', () => {
  it('sends expectedVersion from the client-held envelope', async () => {
    const seenVersions: number[] = []
    const fetchImpl = mockFetch((url, init) => {
      expect(url).toBe(`${BASE}/api/v1/projects/5/document`)
      expect(init?.method).toBe('PUT')
      const payload = JSON.parse(String(init?.body)) as { expectedVersion: number }
      seenVersions.push(payload.expectedVersion)
      return jsonResponse({ project_id: 5, version: payload.expectedVersion + 1 })
    })
    const client = new TraceForgeClient({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch })
    const result = await client.putDocument(5, { document: {} } as never, 12)
    expect(seenVersions).toEqual([12])
    expect(result.version).toBe(13) // optimistic version advances from the response
  })
})
