/**
 * Project settings widget (lane rt-ui): ISO A-series sheet-size picker.
 * A0..A5 in both orientations; the choice writes project.pageDims =
 * [Dims(w, h)] through the existing optimistic document PUT (useDocumentEditor
 * update — the project's only channel back to the backend), so it is undoable
 * and 409-safe like every other edit. Loading state while the PUT resolves,
 * and the save failure surfaces as a toast alert in the card.
 */
import { useMemo } from 'react'

import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import './panels.css'

interface SheetOption {
  label: string
  w: number
  h: number
}

/** ISO 216 A-series sheet sizes, portrait + landscape (mm). */
const SHEET_OPTIONS: SheetOption[] = [
  { label: 'A0 portrait (841x1189)', w: 841, h: 1189 },
  { label: 'A0 landscape (1189x841)', w: 1189, h: 841 },
  { label: 'A1 portrait (594x841)', w: 594, h: 841 },
  { label: 'A1 landscape (841x594)', w: 841, h: 594 },
  { label: 'A2 portrait (420x594)', w: 420, h: 594 },
  { label: 'A2 landscape (594x420)', w: 594, h: 420 },
  { label: 'A3 portrait (297x420)', w: 297, h: 420 },
  { label: 'A3 landscape (420x297)', w: 420, h: 297 },
  { label: 'A4 portrait (210x297)', w: 210, h: 297 },
  { label: 'A4 landscape (297x210)', w: 297, h: 210 },
  { label: 'A5 portrait (148x210)', w: 148, h: 210 },
  { label: 'A5 landscape (210x148)', w: 210, h: 148 },
]

const CUSTOM_VALUE = 'custom'

export function SheetSizePicker({
  editor,
}: {
  editor: DocumentEditor
}): React.JSX.Element {
  const dims = editor?.doc?.project?.pageDims?.[0] ?? null

  const currentValue = useMemo(() => {
    if (!dims) {
      return ''
    }
    const match = SHEET_OPTIONS.find((option) => option.w === dims.w && option.h === dims.h)
    return match ? match.label : CUSTOM_VALUE
  }, [dims])

  function applySheetSize(label: string): void {
    const option = SHEET_OPTIONS.find((sheet) => sheet.label === label)
    if (!option || !editor?.doc) {
      return
    }
    // Saves through the existing document-PUT path (optimistic version,
    // history entry, 409 roll-back); no bespoke mutation.
    editor.update((doc) => ({
      ...doc,
      project: { ...doc.project, pageDims: [{ w: option.w, h: option.h }] },
    }))
  }

  return (
    <section className="tf-card" data-testid="sheet-size-picker">
      <h3>Sheet size</h3>
      <div className="tf-row" role="group" aria-label="Sheet size settings">
        <label className="tf-snap-toggle">
          <span>page</span>
          <select
            aria-label="Sheet size"
            value={currentValue}
            disabled={!editor?.doc || editor.saving}
            onChange={(event) => applySheetSize(event.target.value)}
          >
            {!dims ? <option value="">—</option> : null}
            {dims && currentValue === CUSTOM_VALUE ? (
              <option value={CUSTOM_VALUE}>custom pageDims</option>
            ) : null}
            {SHEET_OPTIONS.map((option) => (
              <option key={option.label} value={option.label}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {editor.saving ? <span className="tf-muted">Saving sheet size…</span> : null}
      </div>
      {editor.error ? (
        <p className="tf-error" role="alert" data-testid="sheet-size-error">
          {editor.error instanceof Error ? editor.error.message : String(editor.error)}
        </p>
      ) : null}
    </section>
  )
}
