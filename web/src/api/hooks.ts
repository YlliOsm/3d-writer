/**
 * TanStack Query hooks over the TraceForge API. QueryClient defaults favor a
 * stale-while-refetch single-user prototype; the document query is the sync
 * point for optimistic saves (version comes from the envelope response and is
 * advanced by the PUT response).
 */
import {
  useMutation,
  useQuery,
  useQueryClient,
  QueryClient,
} from '@tanstack/react-query'

import { defaultClient, StaleDocumentVersionError } from './client'
import type {
  ConvertPageResponse,
  ConvertScope,
  DocumentEnvelope,
  JobRow,
  ProjectPagesResponse,
  ProjectRow,
  ScaleConsensusRequest,
  ScaleConsensusResponse,
  TemplateCatalog,
  TemplateRenderRequest,
  TemplateRenderResponse,
  UploadPagesResponse,
} from './types'

export const queryKeys = {
  projects: ['traceforge', 'projects'] as const,
  project: (projectId: number) => ['traceforge', 'project', projectId] as const,
  document: (projectId: number) => ['traceforge', 'document', projectId] as const,
  jobs: (projectId: number) => ['traceforge', 'jobs', projectId] as const,
  job: (jobId: number) => ['traceforge', 'job', jobId] as const,
  templates: ['traceforge', 'templates'] as const,
  // --- rehydration (lane rt-flow) ---
  pages: (projectId: number) => ['traceforge', 'pages', projectId] as const,
  // --- scale consensus (lane R3-scale) ---
  scaleConsensus: (pageId: number) => ['traceforge', 'scale-consensus', pageId] as const,
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        staleTime: 5_000,
        refetchOnWindowFocus: false,
      },
    },
  })
}

const POLL_INTERVAL_MS = 1_000
const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'pending', 'started'])

export function useProjects() {
  return useQuery<ProjectRow[]>({
    queryKey: queryKeys.projects,
    queryFn: () => defaultClient.listProjects(),
  })
}

export function useProject(projectId: number | null) {
  return useQuery<ProjectRow>({
    queryKey: queryKeys.project(projectId ?? -1),
    enabled: projectId != null,
    queryFn: () => defaultClient.getProject(projectId as number),
  })
}

export function useDocument(projectId: number | null) {
  return useQuery<DocumentEnvelope>({
    queryKey: queryKeys.document(projectId ?? -1),
    enabled: projectId != null,
    queryFn: () => defaultClient.getDocument(projectId as number),
  })
}

export function useJobs(projectId: number | null) {
  return useQuery<Record<string, JobRow[]>>({
    queryKey: queryKeys.jobs(projectId ?? -1),
    enabled: projectId != null,
    queryFn: () => defaultClient.listProjectJobs(projectId as number),
  })
}

export function useJob(jobId: number | null) {
  return useQuery<JobRow>({
    queryKey: queryKeys.job(jobId ?? -1),
    enabled: jobId != null,
    queryFn: () => defaultClient.getJob(jobId as number),
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status && ACTIVE_JOB_STATUSES.has(status) ? POLL_INTERVAL_MS : false
    },
  })
}

export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation<ProjectRow, Error, string>({
    mutationFn: (title) => defaultClient.createProject(title),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
      queryClient.setQueryData(queryKeys.project(created.id), created)
    },
  })
}

export function useDeleteProject() {
  const queryClient = useQueryClient()
  return useMutation<number, Error, number>({
    mutationFn: async (projectId) => {
      await defaultClient.deleteProject(projectId)
      return projectId
    },
    onSuccess: (projectId) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects })
      queryClient.removeQueries({ queryKey: queryKeys.document(projectId) })
    },
  })
}

export interface UploadPageArgs {
  projectId: number
  files: File[]
}

// --- rehydration (lane rt-flow) -------------------------------------------------
/**
 * Stored page rows for the Source pages card: after a reload the upload-time
 * session state is gone, so the card rehydrates from GET /projects/{id}/pages.
 * Failures degrade to "empty stored list" (the caller keeps upload rows).
 */
export function useProjectPages(projectId: number | null) {
  return useQuery<ProjectPagesResponse>({
    queryKey: queryKeys.pages(projectId ?? -1),
    enabled: projectId != null,
    // --- lane rt-flow: auxquery — single-shot (no retry storms on contract
    // drift like a 405; the rehydrate path degrades to the empty list ---
    retry: false,
    queryFn: () => defaultClient.listProjectPages(projectId as number),
  })
}

export function useUploadPage() {
  const queryClient = useQueryClient()
  return useMutation<UploadPagesResponse, Error, UploadPageArgs>({
    mutationFn: ({ projectId, files }) => defaultClient.uploadPages(projectId, files),
    onSuccess: (_result, variables) => {
      // Uploads land as raw raster rows; refresh the jobs view (worker stages)
      // and the document snapshot.
      queryClient.invalidateQueries({ queryKey: queryKeys.document(variables.projectId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.jobs(variables.projectId) })
      // --- rehydration (lane rt-flow): keep the stored-rows list in sync so ---
      // the source-pages card rehydrated from GET /pages reflects new uploads.
      queryClient.invalidateQueries({ queryKey: queryKeys.pages(variables.projectId) })
    },
  })
}

export function useCreateJob(projectId: number | null) {
  const queryClient = useQueryClient()
  return useMutation<JobRow, Error, { kind: string; params?: Record<string, unknown> }>({
    mutationFn: ({ kind, params }) =>
      defaultClient.createJob(projectId as number, kind, params ?? {}) as Promise<JobRow>,
    onSuccess: () => {
      if (projectId != null) {
        queryClient.invalidateQueries({ queryKey: queryKeys.jobs(projectId) })
      }
    },
  })
}

export interface ConvertPageArgs {
  /** Numeric /pages/<n> row id the convert endpoint keys on. */
  pageId: number
  scope: ConvertScope
}

/**
 * Lane R1-web convert mutation. The POST resolves to the standard job
 * envelope ({jobId}); its failures surface as ApiError on the mutation, while
 * job-side failures surface through the pre-existing 1 s job-status polling
 * (useJob / jobs strip) — no new polling paths are introduced here.
 */
export function useConvertPage(projectId: number | null) {
  const queryClient = useQueryClient()
  return useMutation<ConvertPageResponse, Error, ConvertPageArgs>({
    mutationFn: ({ pageId, scope }) => defaultClient.convertPage(pageId, { scope, runOcr: true }),
    onSuccess: (result, variables) => {
      const jobId = Number(result.jobId)
      if (Number.isFinite(jobId)) {
        // Seed the cache so the tracked strip shows the queued job until the
        // first poll lands.
        queryClient.setQueryData(queryKeys.job(jobId), {
          id: jobId,
          kind: 'convert',
          status: 'queued',
          progress: 0,
          params: { pageId: variables.pageId, scope: variables.scope },
        } satisfies JobRow)
      }
      if (projectId != null) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.jobs(projectId) })
      }
    },
  })
}

export interface SaveDocumentVersionResult {
  version: number
}

export interface SaveDocumentArgs {
  document: DocumentEnvelope['document']
  version: number
}

interface SaveDocumentMutationContext {
  previous?: DocumentEnvelope
  optimisticVersion: number
}

/**
 * Optimistic document save. Flow:
 * 1. onMutate — advance the cached envelope to the optimistic document and
 *    bump the cached version so other consumers (viewport, tree) read the
 *    pending state immediately.
 * 2. mutationFn — PUT with the exact expectedVersion the cache held. On 409
 *    the rollback in onError restores the server envelope; the next refetch
 *    converges on the server version.
 * 3. onSuccess — version now comes from the PUT response (authoritative) and
 *    is written back into the cache as part of onSettled's refetch safety.
 */
export function useSaveDocument(projectId: number | null) {
  const queryClient = useQueryClient()
  return useMutation<SaveDocumentVersionResult, Error, SaveDocumentArgs, SaveDocumentMutationContext>({
    mutationFn: ({ document, version }) =>
      defaultClient.putDocument(projectId as number, document, version),
    onMutate: async ({ document, version }) => {
      const key = queryKeys.document(projectId ?? -1)
      await queryClient.cancelQueries({ queryKey: key })
      const previous = queryClient.getQueryData<DocumentEnvelope>(key)
      const context: { previous?: DocumentEnvelope; optimisticVersion: number } = {
        optimisticVersion: version,
      }
      if (previous) {
        context.previous = previous
      }
      queryClient.setQueryData<DocumentEnvelope>(key, (current) => {
        const base: DocumentEnvelope = current ?? {
          project_id: projectId ?? 0,
          schemaVersion: '1',
          version,
          document,
        }
        return { ...base, document }
      })
      return context
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKeys.document(projectId ?? -1), context.previous)
      }
    },
    onSuccess: (result) => {
      queryClient.setQueryData<DocumentEnvelope>(queryKeys.document(projectId ?? -1), (current) =>
        current ? { ...current, version: result.version } : current,
      )
    },
    onSettled: () => {
      // Rare race without a conflict (e.g. another tab saved concurrently)
      // converges here; 409s already rolled back via onError.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.document(projectId ?? -1),
      })
    },
  })
}

export { StaleDocumentVersionError }

// --- templates (lane rt-ui) -------------------------------------------------

/** Frozen-contract catalog query backing the template composer UI. */
export function useTemplates() {
  return useQuery<TemplateCatalog>({
    queryKey: queryKeys.templates,
    queryFn: () => defaultClient.listTemplates(),
  })
}

export interface TemplateInsertArgs {
  request: TemplateRenderRequest
}

/**
 * Template render mutation: POST /projects/{id}/templates/render resolves
 * directly (200) with native entities/warnings — 404 (unknown kind/name) and
 * 422 (invalid params) surface as ApiError on the mutation for the panel to
 * toast. Callers commit the returned entities through the editor's normal
 * update()/document-PUT path (undoable, 409-safe) — never a bespoke save.
 */
export function useRenderTemplate(projectId: number | null) {
  return useMutation<TemplateRenderResponse, Error, TemplateInsertArgs>({
    mutationFn: ({ request }) =>
      defaultClient.renderTemplate(projectId as number, request),
  })
}

// --- scale consensus (lane R3-scale) -----------------------------------------

export interface ScaleConsensusArgs {
  /** Numeric /pages/<n> row id the scale-consensus endpoint keys on. */
  pageId: number
  body: ScaleConsensusRequest
}

/**
 * Lane R3-scale consensus evaluation mutation: POST /pages/{id}/scale-consensus
 * resolves directly (200) with {pageId, decision}; 404 (unknown page) and 422
 * (malformed body) surface as typed ApiError for the panel to render as
 * "(404) detail". Pure backend evaluation: nothing persists and the decision
 * is a suggestion; the converter panel only ever prefills the EXISTING manual
 * scale override input from an explicit user click (never auto-applies).
 * The decision is seeded into the query cache under the page's key so repeat
 * evaluations within the session don't re-pay the round-trip.
 */
export function useScaleConsensus() {
  const queryClient = useQueryClient()
  return useMutation<ScaleConsensusResponse, Error, ScaleConsensusArgs>({
    mutationFn: ({ pageId, body }) => defaultClient.scaleConsensus(pageId, body),
    onSuccess: (result, variables) => {
      queryClient.setQueryData(queryKeys.scaleConsensus(variables.pageId), result)
    },
  })
}
