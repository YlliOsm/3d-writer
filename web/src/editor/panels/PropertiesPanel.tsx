/**
 * Properties panel: numeric parameters of the current selection with a
 * point-and-confirm Apply (all edits flow through the document PUT version
 * flow), layer reassignment, construction/locked toggles, review status.
 */
import { useEffect, useState } from 'react'

import type { Entity, Geometry, ReviewStatus } from '../../api/types'
import { patchEntity, withEntityGeometries } from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { useEditorStore } from '../../plotforge-state/editorStore'
import './panels.css'

type NumberFields = Record<string, number>

/** Numeric fields per geometry type (keyed like the schema geometry). */
function numericFields(geometry: Geometry): Array<{ key: string; label: string }> {
  switch (geometry.type) {
    case 'point':
      return [
        { key: 'x', label: 'x' },
        { key: 'y', label: 'y' },
      ]
    case 'line':
      return [
        { key: 'x1', label: 'x1' },
        { key: 'y1', label: 'y1' },
        { key: 'x2', label: 'x2' },
        { key: 'y2', label: 'y2' },
      ]
    case 'circle':
      return [
        { key: 'cx', label: 'cx' },
        { key: 'cy', label: 'cy' },
        { key: 'r', label: 'r' },
      ]
    case 'arc':
      return [
        { key: 'cx', label: 'cx' },
        { key: 'cy', label: 'cy' },
        { key: 'r', label: 'r' },
        { key: 'startAngleDeg', label: 'start°' },
        { key: 'endAngleDeg', label: 'end°' },
      ]
    case 'ellipse':
      return [
        { key: 'cx', label: 'cx' },
        { key: 'cy', label: 'cy' },
        { key: 'rx', label: 'rx' },
        { key: 'ry', label: 'ry' },
        { key: 'rotationDeg', label: 'rot°' },
      ]
    default:
      return []
  }
}

function geometryNumbers(geometry: Geometry): NumberFields {
  const out: NumberFields = {}
  for (const field of numericFields(geometry)) {
    const value = (geometry as unknown as Record<string, number>)[field.key]
    if (typeof value === 'number') {
      out[field.key] = value
    }
  }
  return out
}

function OneEntityEditor({ entity, editor }: { entity: Entity; editor: DocumentEditor }): React.JSX.Element {
  const doc = editor.doc
  const [numbers, setNumbers] = useState<NumberFields>(() => geometryNumbers(entity.geometry))

  useEffect(() => {
    setNumbers(geometryNumbers(entity.geometry))
  }, [entity.id, entity.geometry])

  const fields = numericFields(entity.geometry)
  const dirty = fields.some((field) => numbers[field.key] !== geometryNumbers(entity.geometry)[field.key])

  function applyGeometry(): void {
    if (!doc) {
      return
    }
    const geometry = { ...entity.geometry } as Geometry & Record<string, number>
    for (const field of fields) {
      const value = numbers[field.key]
      if (Number.isFinite(value)) {
        geometry[field.key] = value
      }
    }
    editor.update((doc_) => withEntityGeometries(doc_, { [entity.id]: geometry as Geometry }))
  }

  if (!doc) {
    return <li className="tf-muted">No document.</li>
  }

  return (
    <li className="tf-prop-entity" data-entity-id={entity.id}>
      <div className="tf-prop-head">
        <strong>{entity.type}</strong> <span className="tf-muted">{entity.id}</span>
        {typeof entity.confidence === 'number' && entity.confidence > 0 ? (
          <span className="tf-confidence">{Math.round(entity.confidence * 100)}%</span>
        ) : null}
      </div>

      {fields.length > 0 ? (
        <div className="tf-prop-fields" aria-label={`Numeric parameters of ${entity.id}`}>
          {fields.map((field) => (
            <label key={field.key}>
              {field.label}
              <input
                className="tf-num"
                type="number"
                step={0.1}
                value={Number.isFinite(numbers[field.key]) ? numbers[field.key] : ''}
                onChange={(event) =>
                  setNumbers((current) => ({ ...current, [field.key]: Number.parseFloat(event.target.value) }))
                }
              />
            </label>
          ))}
          <button type="button" disabled={!dirty} onClick={applyGeometry}>
            Apply
          </button>
        </div>
      ) : (
        <span className="tf-muted">no numeric params ({entity.geometry.type})</span>
      )}

      <div className="tf-prop-row">
        <label>
          layer
          <select
            value={entity.layerId ?? ''}
            onChange={(event) =>
              editor.update((doc_) => patchEntity(doc_, entity.id, { layerId: event.target.value || null }))
            }
          >
            <option value="">—</option>
            {doc.layers.map((layer) => (
              <option key={layer.id} value={layer.id}>
                {layer.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={Boolean(entity.construction)}
            onChange={(event) => editor.update((doc_) => patchEntity(doc_, entity.id, { construction: event.target.checked }))}
          />
          construction
        </label>
        <label>
          <input
            type="checkbox"
            checked={Boolean(entity.locked)}
            onChange={(event) => editor.update((doc_) => patchEntity(doc_, entity.id, { locked: event.target.checked }))}
          />
          locked
        </label>
        <label>
          review
          <select
            value={entity.reviewStatus ?? 'pending'}
            onChange={(event) =>
              editor.update((doc_) =>
                patchEntity(doc_, entity.id, { reviewStatus: event.target.value as ReviewStatus }),
              )
            }
          >
            <option value="pending">pending</option>
            <option value="approved">approved</option>
            <option value="flagged">flagged</option>
            <option value="rejected">rejected</option>
          </select>
        </label>
      </div>
      <span className="tf-muted">
        provenance {entity.provenance?.origin ?? '—'}
        {entity.provenance?.edited ? ' · edited' : ''}
      </span>
    </li>
  )
}

export function PropertiesPanel({ editor }: { editor: DocumentEditor }): React.JSX.Element {
  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const doc = editor.doc
  const selected: Entity[] = doc
    ? doc.entities.filter((entity) => selectedEntityIds.includes(entity.id))
    : []

  return (
    <section className="tf-card" data-testid="properties-panel">
      <h3>Properties</h3>
      {!doc ? (
        <p className="tf-muted">Open a project to edit properties.</p>
      ) : selected.length === 0 ? (
        <p className="tf-muted">Select geometry in the viewport or tree.</p>
      ) : (
        <ul className="tf-panel-list">
          {selected.map((entity) => (
            <OneEntityEditor key={entity.id} entity={entity} editor={editor} />
          ))}
        </ul>
      )}
      {doc && selected.length > 0 ? (
        <p className="tf-muted">
          {selected.length} selected · ids {selectedEntityIds.slice(0, 4).join(', ')}
          {selectedEntityIds.length > 4 ? '…' : ''}
        </p>
      ) : null}
    </section>
  )
}
