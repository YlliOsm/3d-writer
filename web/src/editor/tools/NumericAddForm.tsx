/**
 * Floating numeric mini-forms for the add tools (SPEC §7: "precise numeric
 * input mode mandatory — drag is never the only edit path"). Fields follow the
 * active tool; Apply commits the entity through the document editor.
 */
import { useState } from 'react'

import type { Entity } from '../../api/types'
import { addEntities, nextId } from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { makeArc, makeCircle, makeLine, makePoint } from './operations'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import './tools.css'

interface FieldSpec {
  key: string
  label: string
  step?: number
}

const FIELDS: Record<'add-line' | 'add-circle' | 'add-arc' | 'add-point', FieldSpec[]> = {
  'add-line': [
    { key: 'x1', label: 'x1', step: 0.1 },
    { key: 'y1', label: 'y1', step: 0.1 },
    { key: 'x2', label: 'x2', step: 0.1 },
    { key: 'y2', label: 'y2', step: 0.1 },
  ],
  'add-circle': [
    { key: 'cx', label: 'cx', step: 0.1 },
    { key: 'cy', label: 'cy', step: 0.1 },
    { key: 'r', label: 'r', step: 0.1 },
  ],
  'add-arc': [
    { key: 'cx', label: 'cx', step: 0.1 },
    { key: 'cy', label: 'cy', step: 0.1 },
    { key: 'r', label: 'r', step: 0.1 },
    { key: 'start', label: 'start°', step: 1 },
    { key: 'end', label: 'end°', step: 1 },
  ],
  'add-point': [
    { key: 'x', label: 'x', step: 0.1 },
    { key: 'y', label: 'y', step: 0.1 },
  ],
}

export function NumericAddForm({ editor }: { editor: DocumentEditor }): React.JSX.Element | null {
  const activeTool = useToolsStore((state) => state.activeTool)
  const [values, setValues] = useState<Record<string, string>>({})
  if (activeTool === 'select' || !editor.doc) {
    return null
  }
  const fields = FIELDS[activeTool]

  function setValue(key: string, value: string): void {
    setValues((current) => ({ ...current, [key]: value }))
  }

  function apply(): void {
    const doc = editor.doc
    if (!doc) {
      return
    }
    const n = (key: string): number => Number.parseFloat(values[key] ?? '')
    let added: Entity | null = null
    const layerId = doc.layers[0]?.id ?? null
    if (activeTool === 'add-line') {
      const x1 = n('x1')
      const y1 = n('y1')
      const x2 = n('x2')
      const y2 = n('y2')
      if ([x1, y1, x2, y2].every(Number.isFinite)) {
        added = makeLine(nextId(doc, 'line'), x1, y1, x2, y2, layerId)
      }
    } else if (activeTool === 'add-circle') {
      const cx = n('cx')
      const cy = n('cy')
      const r = n('r')
      if ([cx, cy, r].every(Number.isFinite) && r > 0) {
        added = makeCircle(nextId(doc, 'circle'), cx, cy, r, layerId)
      }
    } else if (activeTool === 'add-point') {
      const x = n('x')
      const y = n('y')
      if ([x, y].every(Number.isFinite)) {
        added = makePoint(nextId(doc, 'point'), x, y, layerId)
      }
    } else {
      const cx = n('cx')
      const cy = n('cy')
      const r = n('r')
      const start = n('start')
      const end = n('end')
      if ([cx, cy, r, start, end].every(Number.isFinite) && r > 0) {
        added = makeArc(nextId(doc, 'arc'), cx, cy, r, start, end, 'ccw', layerId)
      }
    }
    if (added) {
      editor.update((doc_) => addEntities(doc_, [added as Entity]))
      setValues({})
    }
  }

  return (
    <div className="tf-mini-form tf-mini-form-floating" role="form" aria-label={`Numeric ${activeTool} entry`}>
      <strong>{activeTool.replace('add-', 'add ')} — numeric entry</strong>
      <div className="tf-mini-form-fields">
        {fields.map((field) => (
          <label key={field.key}>
            {field.label}
            <input
              className="tf-num"
              type="number"
              step={field.step ?? 0.1}
              value={values[field.key] ?? ''}
              onChange={(event) => setValue(field.key, event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  apply()
                }
              }}
            />
          </label>
        ))}
      </div>
      <button type="button" onClick={apply}>
        Add
      </button>
    </div>
  )
}
