/**
 * Dimensions panel (SPEC §5 S6 + §7): list dimension entities, edit raw
 * OCR text / typed value via point-and-confirm inputs, mark verified, toggle
 * driving|reference. Confirmed edits go through the document PUT version flow.
 */
import { useState } from 'react'

import type { ConstraintStatus, Dimension } from '../../api/types'
import { nextId, patchDimension, upsertDimension } from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { useEditorStore } from '../../plotforge-state/editorStore'
import './panels.css'

export function DimensionsPanel({ editor }: { editor: DocumentEditor }): React.JSX.Element {
  const doc = editor.doc
  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)

  if (!doc) {
    return (
      <section className="tf-card" data-testid="dimensions-panel">
        <h3>Dimensions</h3>
        <p className="tf-muted">Open a project to review dimensions.</p>
      </section>
    )
  }

  const dimensions = doc.dimensions ?? []

  function addFromSelection(): void {
    if (!doc) {
      return
    }
    editor.update((doc_) =>
      upsertDimension(doc_, {
        id: nextId(doc_, 'dim'),
        type: 'linear',
        rawOcrText: null,
        parsedValue: null,
        unit: 'mm',
        position: { x: 0, y: 0 },
        associatedEntityIds: [...selectedEntityIds],
        confidence: 1,
        verified: false,
        status: 'reference',
      }),
    )
  }

  return (
    <section className="tf-card" data-testid="dimensions-panel">
      <h3>Dimensions</h3>
      <div className="tf-row">
        <button type="button" disabled={selectedEntityIds.length === 0} onClick={addFromSelection}>
          Add dimension for selection
        </button>
      </div>
      <ul className="tf-panel-list">
        {dimensions.map((dimension) => (
          <DimensionRow key={dimension.id} dimension={dimension} editor={editor} />
        ))}
        {dimensions.length === 0 ? (
          <li className="tf-muted">No dimensions yet (S6 OCR populates these; or add one).</li>
        ) : null}
      </ul>
    </section>
  )
}

function DimensionRow({ dimension, editor }: { dimension: Dimension; editor: DocumentEditor }): React.JSX.Element {
  const [rawText, setRawText] = useState(dimension.rawOcrText ?? '')
  const [value, setValue] = useState(dimension.parsedValue != null ? String(dimension.parsedValue) : '')
  const dirty = rawText !== (dimension.rawOcrText ?? '') || value !== (dimension.parsedValue != null ? String(dimension.parsedValue) : '')

  function confirm(): void {
    const parsed = Number.parseFloat(value)
    editor.update((doc_) =>
      patchDimension(doc_, dimension.id, {
        rawOcrText: rawText,
        parsedValue: Number.isFinite(parsed) ? parsed : dimension.parsedValue,
      }),
    )
  }

  return (
    <li className="tf-dimension-row" data-dimension-id={dimension.id}>
      <div className="tf-prop-head">
        <strong>{dimension.type}</strong> <span className="tf-muted">{dimension.id}</span>
        {typeof dimension.confidence === 'number' && dimension.confidence > 0 ? (
          <span className="tf-confidence">{Math.round(dimension.confidence * 100)}%</span>
        ) : null}
        {dimension.verified ? <span className="tf-badge tf-badge-ok">verified</span> : <span className="tf-badge">unverified</span>}
      </div>
      <div className="tf-dim-edit">
        <label>
          raw text
          <input type="text" value={rawText} onChange={(event) => setRawText(event.target.value)} />
        </label>
        <label>
          value
          <input className="tf-num" type="number" step={0.1} value={value} onChange={(event) => setValue(event.target.value)} />
        </label>
        <span className="tf-muted">{dimension.unit ?? 'mm'}</span>
      </div>
      <div className="tf-prop-row">
        <button type="button" disabled={!dirty} onClick={confirm}>
          Confirm
        </button>
        <button
          type="button"
          onClick={() => editor.update((doc_) => patchDimension(doc_, dimension.id, { verified: !dimension.verified }))}
        >
          {dimension.verified ? 'Unmark verified' : 'Mark verified'}
        </button>
        <label>
          role
          <select
            value={dimension.status ?? 'reference'}
            onChange={(event) =>
              editor.update((doc_) =>
                patchDimension(doc_, dimension.id, { status: event.target.value as ConstraintStatus }),
              )
            }
          >
            <option value="driving">driving</option>
            <option value="reference">reference</option>
          </select>
        </label>
        <span className="tf-muted">
          {dimension.associatedEntityIds?.length ? `↔ ${dimension.associatedEntityIds.join(', ')}` : 'no association'}
        </span>
      </div>
    </li>
  )
}
