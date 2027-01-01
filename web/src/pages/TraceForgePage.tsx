/**
 * TraceForge project/document page (SPEC §7 three-region layout).
 *
 * Left: source pages + layers + entity tree. Center: editor viewport with the
 * raster underlay / vector overlay. Right: placeholder panels wired to the
 * editor stores — real inspector/constraint/export panels arrive from lane F2.
 */
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  useCreateProject,
  useDeleteProject,
  useDocument,
  useProject,
  useProjectPages,
  useProjects,
  useUploadPage,
} from '../api/hooks'
import { defaultClient } from '../api/client'
import type { Entity, Layer, PageRow, SourcePage } from '../api/types'
import { LayersPanel } from '../editor/panels/LayersPanel'
import { ConvertPagePanel } from '../editor/panels/ConvertPagePanel'
import { ConstraintsPanel } from '../editor/panels/ConstraintsPanel'
import { DimensionsPanel } from '../editor/panels/DimensionsPanel'
import { InsertTemplatePanel } from '../editor/panels/InsertTemplatePanel'
import { JobsStrip } from '../editor/panels/JobsStrip'
import { PropertiesPanel } from '../editor/panels/PropertiesPanel'
import { ReviewPanel } from '../editor/panels/ReviewPanel'
import { SheetSizePicker } from '../editor/panels/SheetSizePicker'
import { ValidationPanel } from '../editor/panels/ValidationPanel'
import { ToolPalette } from '../editor/tools/ToolPalette'
import { EditorViewport } from '../editor/viewport/EditorViewport'
import { useDocumentEditor } from '../plotforge-state/documentEditor'
import {
  isLayerShown,
  useEditorStore,
} from '../plotforge-state/editorStore'
import './traceforgePage.css'

const REVIEW_BADGE: Record<string, string> = {
  pending: '⏳',
  approved: '✓',
  rejected: '✗',
  flagged: '⚠',
}

export function TraceForgePage() {
  const [activeProjectId, setActiveProjectId] = useState<number | null>(null)
  const [uploadedPageRows, setUploadedPageRows] = useState<PageRow[]>([])
  const [rasterRowId, setRasterRowId] = useState<number | null>(null)
  const [newProjectTitle, setNewProjectTitle] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const projectsQuery = useProjects()
  const projectQuery = useProject(activeProjectId)
  const documentQuery = useDocument(activeProjectId)
  // --- rehydration (lane rt-flow): after a reload the upload-time session
  // rows are gone; the stored page rows rehydrate the Source pages card ---
  const storedPagesQuery = useProjectPages(activeProjectId)
  const storedPageRows = useMemo(() => storedPagesQuery.data?.pages ?? [], [storedPagesQuery.data])

  const createProject = useCreateProject()
  const deleteProject = useDeleteProject()
  const uploadPage = useUploadPage()

  const document_ = documentQuery.data ?? null
  const doc = document_?.document ?? null
  const layers: Layer[] = doc?.layers ?? []
  const entities: Entity[] = doc?.entities ?? []
  const docPages: SourcePage[] = doc?.pages ?? []
  const editor = useDocumentEditor(activeProjectId, document_)

  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const toggleEntitySelected = useEditorStore((state) => state.toggleEntitySelected)
  const layerVisibility = useEditorStore((state) => state.layerVisibility)
  const toggleLayerVisible = useEditorStore((state) => state.toggleLayerVisible)

  const rasterUrl = useMemo(
    () => (rasterRowId != null ? defaultClient.pagePreviewUrl(rasterRowId) : null),
    [rasterRowId],
  )

  // --- rehydration (lane rt-flow): when a project is (de)selected the
  // upload-time session rows and viewport selection must reset, or a stale
  // row id of the previous project would feed the underlay/convert panel ---
  useEffect(() => {
    setUploadedPageRows([])
    setRasterRowId(null)
  }, [activeProjectId])

  /**
   * Stored rows (after a reload) merged with just-uploaded rows — deduped by
   * page id (uploads land through the same store rows): first upload rows
   * (newest user intent), then stored rows not already present. A failed
   * stored-pages fetch degrades to the empty stored list, so the upload rows
   * still render (rehydration must never erase what the user sees).
   */
  const pageRows = useMemo(() => {
    const merged: PageRow[] = []
    const seen = new Set<number>()
    for (const row of [...uploadedPageRows, ...storedPageRows]) {
      if (row != null && !seen.has(row.id)) {
        seen.add(row.id)
        merged.push(row)
      }
    }
    return merged
  }, [uploadedPageRows, storedPageRows])

  // Convert panel page selection + raster underlay survive the rehydrate
  // path: with no explicit selection yet, the first rehydrated row is picked.
  useEffect(() => {
    if (rasterRowId == null && pageRows.length > 0) {
      setRasterRowId(pageRows[0].id)
    }
  }, [pageRows, rasterRowId])

  const activeDocumentPage =
    docPages.find((page) => page.id === doc?.sourcePageId) ?? docPages[0] ?? null

  function handleCreateProject(): void {
    const title = newProjectTitle.trim() || `TraceForge project ${new Date().toISOString().slice(0, 16)}`
    createProject.mutate(title, {
      onSuccess: (project) => {
        setNewProjectTitle('')
        setActiveProjectId(project.id)
      },
    })
  }

  function handleUpload(files: FileList | null): void {
    if (!activeProjectId || !files || files.length === 0) {
      return
    }
    const list = Array.from(files)
    uploadPage.mutate(
      { projectId: activeProjectId, files: list },
      {
        onSuccess: (result) => {
          setUploadedPageRows(result.pages)
          setRasterRowId((current) => current ?? result.pages[0]?.id ?? null)
        },
      },
    )
  }

  function handleSaveDocument(): void {
    // Lane FX-PUTRACE: the manual Save rides the editor's coalesce/serialize
    // flush queue — a direct save.mutate here would reintroduce the
    // stale-closure/version race (the editor flushes the latest basis).
    editor.save()
  }

  return (
    <div className="traceforge-page">
      <input
        ref={fileInputRef}
        type="file"
        className="hidden-input"
        accept=".pdf,.png,.jpeg,.jpg,.tif,.tiff"
        multiple
        onChange={(event) => handleUpload(event.target.files)}
      />

      {/* ---------------------------------------------------------- left rail */}
      <aside className="tf-region tf-left" aria-label="Pages, layers and entities">
        <section className="tf-card">
          <h3>Projects</h3>
          {projectsQuery.isLoading ? <p className="tf-muted">Loading…</p> : null}
          {projectsQuery.isError ? (
            <p className="tf-error" role="alert">
              Backend unreachable: {String(projectsQuery.error)}. In dev, start uvicorn on
              port 8000 (or set VITE_API_URL); when deployed, the nginx /api proxy is used.
            </p>
          ) : null}
          <ul className="tf-list">
            {(projectsQuery.data ?? []).map((project) => (
              <li key={project.id} className={project.id === activeProjectId ? 'tf-item is-active' : 'tf-item'}>
                <button type="button" onClick={() => setActiveProjectId(project.id)}>
                  <strong>#{project.id}</strong> {project.title}
                </button>
                <button
                  type="button"
                  className="tf-icon-btn"
                  aria-label={`Delete project ${project.title}`}
                  onClick={() => {
                    if (activeProjectId === project.id) {
                      setRasterRowId(null)
                      setActiveProjectId(null)
                    }
                    deleteProject.mutate(project.id)
                  }}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
          <div className="tf-row">
            <input
              type="text"
              placeholder="New project title"
              value={newProjectTitle}
              onChange={(event) => setNewProjectTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  handleCreateProject()
                }
              }}
            />
            <button type="button" onClick={handleCreateProject} disabled={createProject.isPending}>
              Create
            </button>
          </div>
        </section>

        <section className="tf-card">
          <h3>Source pages</h3>
          <div className="tf-row">
            <button type="button" disabled={!activeProjectId || uploadPage.isPending} onClick={() => fileInputRef.current?.click()}>
              {uploadPage.isPending ? 'Uploading…' : 'Upload raster/PDF'}
            </button>
            {uploadPage.isError ? (
              <span className="tf-error">{String(uploadPage.error)}</span>
            ) : null}
            {uploadPage.isSuccess && uploadPage.data ? (
              <span className="tf-muted">Uploaded {uploadPage.data.pages.length} page(s)</span>
            ) : null}
          </div>
          <ul className="tf-list" data-testid="source-pages-list">
            {pageRows.map((page) => (
              <li key={page.id} className={page.id === rasterRowId ? 'tf-item is-active' : 'tf-item'}>
                <button type="button" onClick={() => setRasterRowId(page.id)}>
                  Raster #{page.id} · {page.meta?.original_filename ?? page.source_ref}
                </button>
              </li>
            ))}
            {pageRows.length === 0 && docPages.length === 0 ? (
              <li className="tf-muted">No pages yet — upload a raster or PDF.</li>
            ) : null}
          </ul>
      </section>

        <ConvertPagePanel
          projectId={activeProjectId}
          pageRowId={rasterRowId}
          rasterDimsPx={activeDocumentPage?.rasterDims ?? null}
        />

        <SheetSizePicker editor={editor} />

        <InsertTemplatePanel editor={editor} projectId={activeProjectId} />

        <section className="tf-card">
          <h3>Layers</h3>
          <ul className="tf-list">
            {layers.map((layer) => (
              <li key={layer.id} className="tf-item">
                <label>
                  <input
                    type="checkbox"
                    checked={isLayerShown({ layerVisibility }, layer.id, layer.visible)}
                    onChange={() => toggleLayerVisible(layer.id)}
                  />{' '}
                  {layer.name} <span className="tf-muted">({layer.kind})</span>
                </label>
              </li>
            ))}
            {layers.length === 0 ? <li className="tf-muted">No layers.</li> : null}
          </ul>
        </section>

        <section className="tf-card">
          <h3>Entities</h3>
          <ul className="tf-list tf-entity-tree">
            {entities.map((entity) => (
              <li key={entity.id}>
                <button
                  type="button"
                  className={
                    selectedEntityIds.includes(entity.id) ? 'tf-tree-row is-selected' : 'tf-tree-row'
                  }
                  onClick={(event) => toggleEntitySelected(entity.id, event.shiftKey)}
                >
                  <span aria-hidden="true">{REVIEW_BADGE[entity.reviewStatus ?? 'pending'] ?? '·'}</span>{' '}
                  {entity.type} <span className="tf-muted">{entity.id}</span>
                  <span className="tf-confidence">{confidencePct(entity)}</span>
                </button>
              </li>
            ))}
            {entities.length === 0 ? <li className="tf-muted">No entities.</li> : null}
          </ul>
        </section>
      </aside>

      {/* -------------------------------------------------------- center view */}
      <main className="tf-region tf-center" aria-label="Drawing viewport">
        <ToolPalette editor={editor} />
        <EditorViewport
          entities={entities}
          layers={layers}
          page={activeDocumentPage}
          rasterUrl={rasterUrl}
          editor={editor}
        />
        <div className="tf-row tf-doc-actions">
          <button type="button" disabled={!doc || editor.saving} onClick={handleSaveDocument}>
            {editor.saving
              ? 'Saving…'
              : `Save document${doc ? ` (v${document_?.version ?? '?'})` : ''}`}
          </button>
          {editor.lastSavedVersion != null ? (
            <span className="tf-muted">Saved — server version {editor.lastSavedVersion}</span>
          ) : null}
          {editor.error ? (
            <span className="tf-error" role="alert">
              {String(editor.error)}
            </span>
          ) : null}
          {projectQuery.data ? (
            <span className="tf-muted">
              Project #{projectQuery.data.id} · {projectQuery.data.title}
            </span>
          ) : null}
        </div>
      </main>

      {/* -------------------------------------------------------- right rail */}
      <aside className="tf-region tf-right" aria-label="Panels">
        <PropertiesPanel editor={editor} />
        <LayersPanel editor={editor} />
        <ConstraintsPanel editor={editor} projectId={activeProjectId} />
        <DimensionsPanel editor={editor} />
        <ValidationPanel editor={editor} projectId={activeProjectId} />
        <ReviewPanel editor={editor} projectId={activeProjectId} />
        <JobsStrip projectId={activeProjectId} />
      </aside>
    </div>
  )
}

function confidencePct(entity: Entity): string {
  const confidence = entity.confidence
  return typeof confidence === 'number' && confidence > 0 ? `${Math.round(confidence * 100)}%` : ''
}
