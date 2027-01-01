/**
 * Insert template panel (lane rt-ui): the template composer rail group.
 *
 * Three groups — Frame (iso-5457-basic), Title block (iso-7200-compact |
 * generic-3row), Table (rows/cols numeric inputs + one preset row) — each
 * backed by the frozen-contract render endpoint. A successful render maps the
 * returned entities into the editor store with layerIds preserved verbatim
 * and commits through the editor's ordinary update()/document-PUT path
 * (undoable, 409-safe); 404/422 render failures surface as a toast alert.
 *
 * Mounted in the TraceForgePage editor rail next to the insert controls.
 */
import { useEffect, useState } from 'react'

import { ApiError } from '../../api/client'
import { useRenderTemplate, useTemplates } from '../../api/hooks'
import type { TemplateRenderRequest } from '../../api/types'
import { insertTemplateEntities } from '../../plotforge-state/templateInsert'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import './panels.css'

/** Fallback sheet when the loaded document carries no pageDims (A4 portrait). */
const DEFAULT_PAGE: { w: number; h: number } = { w: 210, h: 297 }

interface ToastState {
  kind: 'success' | 'error'
  /** Auto-dismiss handle sentinel forces a re-toast for identical messages. */
  key: number
  text: string
}

let toastSequence = 0

export function InsertTemplatePanel({
  editor,
  projectId,
}: {
  editor: DocumentEditor
  projectId: number | null
}): React.JSX.Element {
  const templates = useTemplates()
  const render = useRenderTemplate(projectId)
  const doc = editor?.doc ?? null

  const catalog = templates.data ?? null
  const frames = catalog?.frames ?? []
  const titleBlocks = catalog?.titleBlocks ?? []
  const tablePresets = catalog?.tablePresets ?? []

  const [frameName, setFrameName] = useState('')
  const [titleBlockName, setTitleBlockName] = useState('')
  const [tableRows, setTableRows] = useState('4')
  const [tableCols, setTableCols] = useState('8')
  const [activePreset, setActivePreset] = useState('')
  const [toast, setToast] = useState<ToastState | null>(null)

  // Keep the pickers pointed at a distinct backend preset once the catalog
  // answers (the selects may render before the query settles).
  useEffect(() => {
    if (frames.length > 0 && !frames.includes(frameName)) {
      setFrameName(frames[0])
    }
  }, [frames, frameName])
  useEffect(() => {
    if (titleBlocks.length > 0 && !titleBlocks.includes(titleBlockName)) {
      setTitleBlockName(titleBlocks[0])
    }
  }, [titleBlocks, titleBlockName])
  useEffect(() => {
    const first = tablePresets[0]
    if (first && activePreset === '') {
      setActivePreset(first.name)
      setTableRows(String(first.rows))
      setTableCols(String(first.cols))
    }
  }, [tablePresets, activePreset])

  useEffect(() => {
    if (!toast) {
      return undefined
    }
    const timer = window.setTimeout(() => setToast(null), 6000)
    return () => window.clearTimeout(timer)
  }, [toast])

  const pageDims = doc?.project?.pageDims?.[0] ?? DEFAULT_PAGE
  const pageW = pageDims.w
  const pageH = pageDims.h

  function insert(request: TemplateRenderRequest, label: string): void {
    if (!projectId || !doc || render.isPending) {
      return
    }
    render.mutate(
      { request },
      {
        onSuccess: (result) => {
          const count = Array.isArray(result.entities) ? result.entities.length : 0
          if (count > 0) {
            // Entities land ON the returned layers (layerIds verbatim) and the
            // commit rides the normal undo/history document-PUT flow.
            editor.update((currentDoc) => insertTemplateEntities(currentDoc, result.entities))
          }
          const warnings = Array.isArray(result.warnings) ? result.warnings : []
          setToast({
            kind: 'success',
            key: (toastSequence += 1),
            text:
              count > 0
                ? `Inserted ${count} ${label} entit${count === 1 ? 'y' : 'ies'}${warnings.length > 0 ? ` (warnings: ${warnings.join('; ')})` : ''}`
                : `${label}: nothing to insert`,
          })
        },
        onError: (error) => {
          // Typed render failures keep the HTTP status visible: 404 unknown
          // kind/name, 422 invalid params, else the network/other message.
          const detail = error instanceof ApiError ? `(${error.status}) ${error.message}` : String(error)
          setToast({
            kind: 'error',
            key: (toastSequence += 1),
            text: `${label} insert failed ${detail}`,
          })
        },
      },
    )
  }

  function insertFrame(): void {
    const name = frameName || frames[0]
    if (!name) {
      setToast({ kind: 'error', key: (toastSequence += 1), text: 'Frame insert failed: no frame presets available' })
      return
    }
    insert({ kind: 'frame', name, pageW, pageH, params: {} }, 'frame')
  }

  function insertTitleBlock(): void {
    const name = titleBlockName || titleBlocks[0]
    if (!name) {
      setToast({ kind: 'error', key: (toastSequence += 1), text: 'Title block insert failed: no title-block presets available' })
      return
    }
    insert({ kind: 'titleblock', name, pageW, pageH, params: {} }, 'title block')
  }

  function insertTable(): void {
    const rows = Number.parseInt(tableRows, 10)
    const cols = Number.parseInt(tableCols, 10)
    if (!(rows >= 1) || !(cols >= 1)) {
      return
    }
    const name = activePreset || tablePresets[0]?.name // backend rejects unknown names (404)
    insert({ kind: 'table', name, pageW, pageH, params: { rows, cols } }, 'table')
  }

  const blocked = !doc || !projectId
  const rendering = render.isPending

  return (
    <section className="tf-card" data-testid="insert-template-panel">
      <h3>Templates</h3>
      <div className="tf-row" role="group" aria-label="Frame template">
        <select
          aria-label="Frame preset"
          value={frameName}
          disabled={composeDisabled(templates.isLoading, blocked, rendering)}
          onChange={(event) => setFrameName(event.target.value)}
        >
          {frames.length === 0 ? <option value="">—</option> : null}
          {frames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <button type="button" data-testid="insert-frame" disabled={composeDisabled(templates.isLoading, blocked, rendering)} onClick={insertFrame}>
          Insert frame
        </button>
      </div>

      <div className="tf-row" role="group" aria-label="Title block template">
        <select
          aria-label="Title block preset"
          value={titleBlockName}
          disabled={composeDisabled(templates.isLoading, blocked, rendering)}
          onChange={(event) => setTitleBlockName(event.target.value)}
        >
          {titleBlocks.length === 0 ? <option value="">—</option> : null}
          {titleBlocks.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-testid="insert-titleblock"
          disabled={composeDisabled(templates.isLoading, blocked, rendering)}
          onClick={insertTitleBlock}
        >
          Insert title block
        </button>
      </div>

      <div className="tf-row" role="group" aria-label="Table template">
        <label className="tf-snap-toggle">
          <span>rows</span>
          <input
            aria-label="Table rows"
            type="number"
            min={1}
            step={1}
            value={tableRows}
            onChange={(event) => setTableRows(event.target.value)}
          />
        </label>
        <label className="tf-snap-toggle">
          <span>cols</span>
          <input
            aria-label="Table cols"
            type="number"
            min={1}
            step={1}
            value={tableCols}
            onChange={(event) => setTableCols(event.target.value)}
          />
        </label>
        <button type="button" data-testid="insert-table" disabled={composeDisabled(templates.isLoading, blocked, rendering)} onClick={insertTable}>
          Insert table
        </button>
      </div>

      {tablePresets.length > 0 ? (
        <div className="tf-row" role="group" aria-label="Table presets">
          {tablePresets.map((preset) => (
            <button
              key={preset.name}
              type="button"
              className={preset.name === activePreset ? 'tf-icon-btn is-active' : 'tf-icon-btn'}
              title={`${preset.name} (${preset.rows} x ${preset.cols})`}
              onClick={() => {
                setActivePreset(preset.name)
                setTableRows(String(preset.rows))
                setTableCols(String(preset.cols))
              }}
            >
              {preset.rows}x{preset.cols}
            </button>
          ))}
        </div>
      ) : null}

      {templates.isLoading ? <p className="tf-muted">Loading templates…</p> : null}
      {templates.isError ? (
        <p className="tf-error" role="alert">
          {String(templates.error)}
        </p>
      ) : null}
      {blocked ? <p className="tf-muted">Select a project to insert templates.</p> : null}
      {toast && toast.kind === 'success' ? (
        <p className="tf-muted" role="status" data-testid="insert-template-toast">
          {toast.text}
        </p>
      ) : null}
      {toast && toast.kind === 'error' ? (
        <p className="tf-error" role="alert" data-testid="insert-template-toast">
          {toast.text}
        </p>
      ) : null}
    </section>
  )
}

function composeDisabled(isLoading: boolean, blocked: boolean, rendering: boolean): boolean {
  return isLoading || blocked || rendering
}
