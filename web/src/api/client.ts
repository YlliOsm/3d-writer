/**
 * Typed fetch client for the TraceForge v1 API (SPEC §9).
 *
 * Base URL comes from VITE_API_URL (default http://localhost:8000). The client
 * takes an injectable fetch so tests can run against plain mocks with no new
 * dependencies, and an injectable base URL for tests/e2e.
 */
import type {
  ConvertPageRequest,
  ConvertPageResponse,
  DocumentEnvelope,
  JobRow,
  ProfileRow,
  ProjectPagesResponse,
  ProjectRow,
  PutDocumentRequest,
  PutDocumentResponse,
  ScaleConsensusRequest,
  ScaleConsensusResponse,
  TemplateCatalog,
  TemplateRenderRequest,
  TemplateRenderResponse,
  TraceDocument,
  UploadPagesResponse,
} from './types'

export const DEFAULT_API_URL = 'http://localhost:8000'

export type ApiFetch = typeof fetch

export interface ClientOptions {
  baseUrl?: string
  fetchImpl?: ApiFetch
}

export class ApiError extends Error {
  readonly status: number
  readonly url: string

  constructor(status: number, message: string, url: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.url = url
  }
}

export class StaleDocumentVersionError extends ApiError {
  /** 409 from PUT /document: our expectedVersion was behind the store. */
  constructor(url: string, status = 409) {
    super(status, 'document version conflict (409)', url)
    this.name = 'StaleDocumentVersionError'
  }
}

const API_PREFIX = '/api/v1'

export function resolveBaseUrl(baseUrl?: string): string {
  // Precedence: explicit runtime baseUrl > VITE_API_URL (even when empty,
  // which selects same-origin requests for nginx single-origin deploys)
  // > dev default (http://localhost:8000).
  const fromEnv = import.meta.env.VITE_API_URL
  if (typeof fromEnv === 'string') {
    const t = fromEnv.trim().replace(/\/+$/, '')
    if (baseUrl === undefined) {
      return t
    }
  }
  const raw = (baseUrl ?? fromEnv ?? DEFAULT_API_URL).trim()
  if (!raw) {
    return DEFAULT_API_URL
  }
  return raw.replace(/\/+$/, '')
}

export class TraceForgeClient {
  readonly baseUrl: string
  readonly fetchImpl: ApiFetch

  constructor(options: ClientOptions = {}) {
    this.baseUrl = resolveBaseUrl(options.baseUrl)
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis)
  }

  private url(path: string): string {
    return `${this.baseUrl}${API_PREFIX}${path}`
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = this.url(path)
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...(init.body != null && !(init.body instanceof FormData)
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...init.headers,
        },
      })
    } catch (cause: unknown) {
      throw new ApiError(0, `network error calling ${url}: ${String(cause)}`, url)
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '')
      let detail = `${response.status} ${response.statusText}`.trim()
      try {
        const parsed = JSON.parse(bodyText) as { detail?: unknown }
        if (parsed && typeof parsed.detail === 'string' && parsed.detail) {
          detail = parsed.detail
        } else if (typeof parsed?.detail !== 'undefined') {
          detail = JSON.stringify(parsed.detail)
        }
      } catch {
        // keep default detail for non-JSON bodies
      }
      if (response.status === 409) {
        throw new StaleDocumentVersionError(url)
      }
      throw new ApiError(response.status, detail, url)
    }

    if (response.status === 204) {
      return undefined as T
    }
    return (await response.json()) as T
  }

  // ----------------------------------------------------------------- projects
  listProjects(): Promise<ProjectRow[]> {
    return this.request<ProjectRow[]>('/projects')
  }

  createProject(title: string): Promise<ProjectRow> {
    return this.request<ProjectRow>('/projects', {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
  }

  getProject(projectId: number): Promise<ProjectRow> {
    return this.request<ProjectRow>(`/projects/${projectId}`)
  }

  deleteProject(projectId: number): Promise<void> {
    return this.request<void>(`/projects/${projectId}`, { method: 'DELETE' })
  }

  // --------------------------------------------------------------- documents
  getDocument(projectId: number): Promise<DocumentEnvelope> {
    return this.request<DocumentEnvelope>(`/projects/${projectId}/document`)
  }

  /**
   * Optimistic-language document PUT: caller passes the document we currently
   * hold plus the version it holds. The backend validates the schema (422)
   * and enforces the optimistic version check (409 on stale).
   */
  putDocument(
    projectId: number,
    document: TraceDocument['document'],
    expectedVersion: number,
  ): Promise<PutDocumentResponse> {
    const payload: PutDocumentRequest = { expectedVersion, document }
    return this.request<PutDocumentResponse>(`/projects/${projectId}/document`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
  }

  // -------------------------------------------------------------------- pages
  uploadPages(projectId: number, files: File[]): Promise<UploadPagesResponse> {
    const form = new FormData()
    for (const file of files) {
      form.append('files', file, file.name)
    }
    return this.request<UploadPagesResponse>(`/projects/${projectId}/pages`, {
      method: 'POST',
      body: form,
    })
  }

  /** URL for the raster preview endpoint (GET /pages/{id}/preview). */
  pagePreviewUrl(pageId: number): string {
    return this.url(`/pages/${pageId}/preview`)
  }

  // --- rehydration (lane rt-flow) ------------------------------------------------
  /**
   * Stored page rows for the Source pages card after a reload (FROZEN
   * CONTRACT: {"pages": [{id, project_id, source_ref, meta_json, created_at,
   * meta: {file_name, size, content_type, original_filename}}]}).
   */
  listProjectPages(projectId: number): Promise<ProjectPagesResponse> {
    return this.request<ProjectPagesResponse>(`/projects/${projectId}/pages`)
  }

  // --------------------------------------------------------------------- jobs
  createJob(
    projectId: number,
    kind: string,
    params: Record<string, unknown> = {},
    options: { sync?: boolean } = {},
  ): Promise<JobRow | Record<string, unknown>> {
    return this.request(`/projects/${projectId}/jobs`, {
      method: 'POST',
      body: JSON.stringify({ kind, params, ...(options.sync ? { sync: true } : {}) }),
    })
  }

  getJob(jobId: number): Promise<JobRow> {
    return this.request<JobRow>(`/jobs/${jobId}`)
  }

  listProjectJobs(projectId: number): Promise<Record<string, JobRow[]>> {
    return this.request<Record<string, JobRow[]>>(`/projects/${projectId}/jobs`)
  }

  // ------------------------------------------------------------------ convert
  /**
   * Wave-C convert endpoint: POST /pages/{pageId}/convert with scope
   * 'regions' | 'full' (runOcr defaults to false). Resolves to the standard
   * job envelope `{jobId}`; poll it through the existing getJob/useJob
   * machinery — the job's `result` carries {entities, layers, warnings} in
   * native-document shape, and the job strip already renders its progress.
   */
  convertPage(pageId: number, body: ConvertPageRequest): Promise<ConvertPageResponse> {
    return this.request<ConvertPageResponse>(`/pages/${pageId}/convert`, {
      method: 'POST',
      body: JSON.stringify({ runOcr: false, ...body }),
    })
  }

  // -------------------------------------------------------- scale consensus
  /**
   * Lane R3-scale: POST /pages/{pageId}/scale-consensus (thin, stateless
   * consensus evaluation of one page's LAST dimension records (frozen R2
   * DimensionRecord schema). thin, stateless consensus of one page's LAST dimension records).
   * 200 -> {pageId, decision}; 404 unknown page and
   * 422 malformed body surface as typed ApiError. NO persistence on either
   * side, and the decision is a suggestion only: the panel prefills the
   * EXISTING manual scale override input after an explicit user click.
   */
  scaleConsensus(pageId: number, body: ScaleConsensusRequest): Promise<ScaleConsensusResponse> {
    return this.request<ScaleConsensusResponse>(`/pages/${pageId}/scale-consensus`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }

  // ----------------------------------------------------------------- profiles
  listProfiles(): Promise<ProfileRow[]> {
    return this.request<ProfileRow[]>('/profiles')
  }

  // --- templates (lane rt-ui) -----------------------------------------------
  /**
   * Frozen contract: GET /api/v1/templates → catalog of sheet sizes, frame
   * presets, title-block presets and table presets for the template composer.
   */
  listTemplates(): Promise<TemplateCatalog> {
    return this.request<TemplateCatalog>('/templates')
  }

  /**
   * Frozen contract: POST /api/v1/projects/{id}/templates/render. 200 →
   * {entities with layerId l-frame | l-titleblock | l-annotation, warnings};
   * 404 unknown kind/name; 422 invalid params (both surface as ApiError).
   */
  renderTemplate(projectId: number, request: TemplateRenderRequest): Promise<TemplateRenderResponse> {
    return this.request<TemplateRenderResponse>(`/projects/${projectId}/templates/render`, {
      method: 'POST',
      body: JSON.stringify(request),
    })
  }
}

export const defaultClient = new TraceForgeClient()
