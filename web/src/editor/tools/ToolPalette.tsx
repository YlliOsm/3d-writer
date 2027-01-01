/**
 * Contextual tool toolbar (SPEC §7): tool pick buttons, the modify actions on
 * the current selection (join / split / trim-extend / dedupe / duplicate /
 * delete) and the numeric rotate form — rotate is deliberately locked behind
 * numeric input, never drag.
 */
import { useMemo, useState } from 'react'

import type { Entity } from '../../api/types'
import {
  addEntities,
  nextId,
  removeEntities,
  setReviewStatus,
  upsertConstraint,
  withEntities,
} from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { useEditorStore } from '../../plotforge-state/editorStore'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import {
  coincidentConstraint,
  removeDuplicateEntities,
  rotateEntity,
  selectionCenter,
  splitArc,
  splitLine,
  trimExtendLines,
} from './operations'
import { copyEntities, pasteEntities } from '../../plotforge-state/clipboard'
import { NumericAddForm } from './NumericAddForm'
import './tools.css'

const TOOLS: Array<{ id: 'select' | 'add-line' | 'add-circle' | 'add-arc' | 'add-point'; label: string; hint: string }> = [
  { id: 'select', label: '⬈ Select', hint: 'Select / move / endpoint drag (V)' },
  { id: 'add-line', label: '／ Line', hint: 'Drag a line, or type endpoints (L)' },
  { id: 'add-circle', label: '◯ Circle', hint: 'Drag center→edge, or type (C)' },
  { id: 'add-arc', label: '◠ Arc', hint: 'Drag center→end (start 0°), or type (A)' },
  { id: 'add-point', label: '✛ Point', hint: 'Click to plant a construction point (P)' },
]

export function ToolPalette({ editor }: { editor: DocumentEditor }): React.JSX.Element | null {
  const activeTool = useToolsStore((state) => state.activeTool)
  const setActiveTool = useToolsStore((state) => state.setActiveTool)
  const snapping = useToolsStore((state) => state.snapping)
  const toggleSnap = useToolsStore((state) => state.toggleSnap)
  const showGrid = useToolsStore((state) => state.showGrid)
  const toggleShowGrid = useToolsStore((state) => state.toggleShowGrid)
  const gridSpacingMm = useToolsStore((state) => state.gridSpacingMm)
  const setGridSpacingMm = useToolsStore((state) => state.setGridSpacingMm)

  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const clipboard = useEditorStore((state) => state.clipboard)
  const setClipboard = useEditorStore((state) => state.setClipboard)
  const [rotateOpen, setRotateOpen] = useState(false)
  const [splitT, setSplitT] = useState('0.5')
  const doc = editor.doc
  const selected = useMemo(() => {
    const ids = new Set(selectedEntityIds)
    return (doc?.entities ?? []).filter((entity) => ids.has(entity.id))
  }, [doc, selectedEntityIds])

  if (!doc) {
    return null
  }

  const lines = selected.filter((entity) => entity.geometry.type === 'line')
  /** Single selected line/arc the Split button acts on (else null). */
  const splittable =
    selected.length === 1 && (selected[0].geometry.type === 'line' || selected[0].geometry.type === 'arc')
      ? selected[0]
      : null

  function pick(ids: string[]): Entity[] {
    const map = new Map(doc!.entities.map((entity) => [entity.id, entity]))
    return ids.map((id) => map.get(id)).filter((entity): entity is Entity => Boolean(entity))
  }

  return (
    <div className="tf-toolbar" data-testid="tool-palette">
      <div className="tf-toolbar-group" role="toolbar" aria-label="Editor tools">
        {TOOLS.map((tool) => (
          <button
            key={tool.id}
            type="button"
            title={tool.hint}
            className={activeTool === tool.id ? 'tf-tool is-active' : 'tf-tool'}
            aria-pressed={activeTool === tool.id}
            onClick={() => setActiveTool(tool.id)}
          >
            {tool.label}
          </button>
        ))}
        <button
          type="button"
          className={rotateOpen ? 'tf-tool is-active' : 'tf-tool'}
          title="Rotate selection — numeric angle input"
          disabled={selected.length === 0}
          onClick={() => setRotateOpen((open) => !open)}
        >
          ⟲ Rotate
        </button>
      </div>

      <div className="tf-toolbar-group" role="group" aria-label="History">
        <button
          type="button"
          data-testid="undo-btn"
          disabled={!editor.canUndo}
          title="Undo (Ctrl+Z)"
          onClick={() => editor.undo()}
        >
          ↶ Undo
        </button>
        <button
          type="button"
          data-testid="redo-btn"
          disabled={!editor.canRedo}
          title="Redo (Ctrl+Shift+Z / Ctrl+Y)"
          onClick={() => editor.redo()}
        >
          ↷ Redo
        </button>
      </div>

      <div className="tf-toolbar-group" role="group" aria-label="Modify selection">
        <button
          type="button"
          data-testid="copy-btn"
          disabled={selected.length < 1}
          title="Copy selection (Ctrl+C) — geometry only, constraints are not copied"
          onClick={() => setClipboard(copyEntities(doc.entities, selectedEntityIds))}
        >
          Copy
        </button>
        <button
          type="button"
          data-testid="paste-btn"
          disabled={clipboard.length === 0}
          title="Paste at +5 mm, +5 mm with fresh ids (Ctrl+V)"
          onClick={() => {
            let newIds: string[] = []
            editor.update((doc_) => {
              const result = pasteEntities(doc_, clipboard)
              newIds = result.newIds
              return result.doc
            })
            if (newIds.length > 0) {
              useEditorStore.getState().setSelectedEntity(newIds)
            }
          }}
        >
          Paste
        </button>
        <button
          type="button"
          disabled={selected.length !== 2}
          title="Join nearest endpoints with a coincident constraint"
          onClick={() => {
            const [a, b] = pick(selectedEntityIds)
            editor.update((doc_) => {
              const constraint = coincidentConstraint(a, b, nextId(doc_, 'con'))
              return constraint ? upsertConstraint(doc_, constraint) : doc_
            })
          }}
        >
          Join
        </button>
        <button
          type="button"
          disabled={splittable === null}
          title="Split the selected line or arc at parameter t of its length/span"
          onClick={() => {
            const t = Number.parseFloat(splitT)
            if (!Number.isFinite(t) || splittable === null) {
              return
            }
            const target = splittable
            editor.update((doc_) => {
              const pieces = target.geometry.type === 'arc' ? splitArc(target, t) : splitLine(target, t)
              if (!pieces) {
                return doc_
              }
              const drop = new Set([target.id])
              return addEntities(
                { ...doc_, entities: doc_.entities.filter((e) => !drop.has(e.id)) },
                pieces,
              )
            })
          }}
        >
          Split
        </button>
        {splittable !== null ? (
          <label className="tf-snap-toggle">
            <span>t</span>
            <input
              type="number"
              className="tf-num"
              min={0.01}
              max={0.99}
              step={0.05}
              value={splitT}
              onChange={(event) => setSplitT(event.target.value)}
              aria-label="Split parameter t"
              title="Split parameter t ∈ (0,1): fraction of length (line) or swept span (arc)"
            />
          </label>
        ) : null}
        <button
          type="button"
          disabled={lines.length !== 2 || selected.length !== 2}
          title="Trim/extend both lines to their intersection"
          onClick={() => {
            const [a, b] = pick(selectedEntityIds)
            editor.update((doc_) => {
              const result = trimExtendLines(a, b)
              if (!result) {
                return doc_
              }
              return withEntities(
                doc_,
                doc_.entities.map((e) =>
                  e.id === result.a.id ? result.a : e.id === result.b.id ? result.b : e,
                ),
              )
            })
          }}
        >
          Trim/Ext
        </button>
        <button
          type="button"
          disabled={selected.length < 1}
          title="Remove duplicate entities under the selection (0.05 mm)"
          onClick={() => {
            const ids = new Set(selectedEntityIds)
            editor.update((doc_) => {
              const chosen = doc_.entities.filter((e) => ids.has(e.id))
              const { removedIds } = removeDuplicateEntities(chosen, 0.05)
              return removeEntities(doc_, removedIds)
            })
          }}
        >
          Dedupe
        </button>
        <button
          type="button"
          disabled={selected.length < 1}
          title="Duplicate selection (offset 2 mm)"
          onClick={() => {
            editor.update((doc_) => {
              const map = new Map(doc_.entities.map((entity) => [entity.id, entity]))
              const clones = selectedEntityIds
                .map((id) => map.get(id))
                .filter((entity): entity is Entity => Boolean(entity))
                .map((original, index) => duplicateClone(original, nextId(doc_, original.type), index))
              return addEntities(doc_, clones)
            })
          }}
        >
          Duplicate
        </button>
        <button
          type="button"
          disabled={selected.length < 1}
          title="Delete selection"
          onClick={() => {
            const ids = [...selectedEntityIds]
            editor.update((doc_) => removeEntities(doc_, ids))
            useEditorStore.getState().clearSelection()
          }}
        >
          Delete
        </button>
        <button
          type="button"
          disabled={selected.length < 1}
          title="Mark selection approved"
          onClick={() => editor.update((doc_) => setReviewStatus(doc_, [...selectedEntityIds], 'approved'))}
        >
          ✓ Approve
        </button>
      </div>

      <div className="tf-toolbar-group" role="group" aria-label="Snapping and grid">
        {(['endpoints', 'centers', 'intersections', 'tangencies', 'grid'] as const).map((kind) => (
          <label key={kind} className="tf-snap-toggle">
            <input type="checkbox" checked={snapping[kind]} onChange={() => toggleSnap(kind)} />
            {kind}
          </label>
        ))}
        <label className="tf-snap-toggle">
          <input type="checkbox" checked={showGrid} onChange={toggleShowGrid} />
          grid
        </label>
        <label className="tf-snap-toggle">
          <span>mm</span>
          <input
            type="number"
            className="tf-num"
            min={0.5}
            step={0.5}
            value={gridSpacingMm}
            onChange={(event) => setGridSpacingMm(Math.max(0.1, Number(event.target.value) || 1))}
            aria-label="Grid spacing mm"
          />
        </label>
      </div>

      {rotateOpen && selected.length > 0 ? (
        <RotateNumericForm selected={selected} onDone={() => setRotateOpen(false)} editor={editor} />
      ) : null}

      {activeTool !== 'select' ? <NumericAddForm editor={editor} /> : null}
    </div>
  )
}

function duplicateClone(original: Entity, newId: string, _index: number): Entity {
  return {
    ...original,
    id: newId,
    reviewStatus: 'pending',
    provenance: { origin: 'user', edited: false, editedHistory: ['duplicate'] },
  }
}

/** Numeric rotate form (angle about a pivot; no drag path by design). */
function RotateNumericForm({
  selected,
  editor,
  onDone,
}: {
  selected: Entity[]
  editor: DocumentEditor
  onDone: () => void
}): React.JSX.Element {
  const center = selectionCenter(selected)
  const [angleDeg, setAngleDeg] = useState('90')
  const [pivotX, setPivotX] = useState(String(Number(center.x.toFixed(2))))
  const [pivotY, setPivotY] = useState(String(Number(center.y.toFixed(2))))

  function apply(): void {
    const angle = Number.parseFloat(angleDeg)
    const pivot = { x: Number.parseFloat(pivotX), y: Number.parseFloat(pivotY) }
    if (!Number.isFinite(angle) || !Number.isFinite(pivot.x) || !Number.isFinite(pivot.y)) {
      return
    }
    const ids = new Set(selected.map((entity) => entity.id))
    editor.update((doc_) => ({
      ...doc_,
      entities: doc_.entities.map((entity) =>
        ids.has(entity.id)
          ? {
              ...rotateEntity(entity, pivot, angle),
              provenance: {
                origin: 'manual',
                edited: true,
                editedHistory: [...(entity.provenance?.editedHistory ?? []), `rotate ${angle}deg`],
              },
            }
          : entity,
      ),
    }))
    onDone()
  }

  return (
    <div className="tf-mini-form" role="form" aria-label="Rotate selection numerically">
      <strong>Rotate (numeric)</strong>
      <label>
        angle °
        <input className="tf-num" type="number" step="1" value={angleDeg} onChange={(e) => setAngleDeg(e.target.value)} />
      </label>
      <label>
        pivot x
        <input className="tf-num" type="number" step="0.1" value={pivotX} onChange={(e) => setPivotX(e.target.value)} />
      </label>
      <label>
        pivot y
        <input className="tf-num" type="number" step="0.1" value={pivotY} onChange={(e) => setPivotY(e.target.value)} />
      </label>
      <button type="button" onClick={apply}>
        Apply
      </button>
      <button type="button" onClick={onDone}>
        Cancel
      </button>
    </div>
  )
}
