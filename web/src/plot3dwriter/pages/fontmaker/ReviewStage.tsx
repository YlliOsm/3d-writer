// Review stage: thumbnail grid over all scanned glyph records (canvas previews,
// variant chips like 'a #2', primary radio per character, delete), plus the
// editor sheet: re-threshold display slider, eraser brush with radius + a
// 20-deep undo stack over the bitmap ON CANVAS via pointer events, a
// 'Show traced outline' overlay (traceInkMask - the same tracing the export
// uses through buildFont) and 'Discard changes' back to the brush-start
// snapshot.
//
// Flag badges (empty/faint/multiBlob/touchingBorder) show as scanned; glyphs
// flagged 'empty' (or without ink) count as MISSING in the readiness summary
// the export stage reads via buildFont.summarizeGlyphReadiness.
//
// W2-LIGA: every variant's action row gains a 'Set as ligature' flow - typing
// a target sequence ('th'), seeing its PUA slot preview from the allocator,
// confirming stores a NEW 'liga' glyph record cloned from the chosen variant
// (the original record is untouched) plus the LigatureDef on the project.
// WAVE-3 (W3-LIGA-KIT): ligature glyphs now ALSO arrive scanned from the
// template's ligature cells in the scan stage (record + def land together at
// ingest, records carry .ligatureSequence provenance); before that they only
// came from the duplicate flow.
// Deleting a record the def depends on (the
// clone, or the original the clone came from) surfaces a stale-ligature
// warning card with a per-item Remove; template-scanned ligatures have no
// original record and never fire the stale card. The export stage note reports
// "ligatures active: N".

import { useEffect, useMemo, useRef, useState } from 'react'

import { Panel, ActionButton, Field, Toggle, InfoRow } from '../../components/ui'
import { traceInkMask } from '../../lib/fontmaker/trace'
import type { LigatureDef, ScannedGlyph } from '../../lib/fontmaker/types'
import {
  isLigatureGlyphRecord,
  isStaleLigature,
  ligaturesOf,
} from '../../lib/fontmaker/types'
import { summarizeGlyphReadiness } from '../../lib/fontmaker/buildFont'
import { allocateGlyphMapSlots, PuaCapacityError } from '../../lib/fontmaker/pua'
import { createId } from '../../lib/id'

import { glyphChipLabel, recomputeInkStats } from './stageUtils'

type ReviewStageProps = {
  project: import('../../lib/fontmaker/types').FontMakerProject
  onGlyphsChange: (glyphs: ScannedGlyph[]) => void
  /** W2-LIGA: replace the project's ligature def list (stale-card Remove). */
  onLigaturesChange: (ligatures: LigatureDef[]) => void
  /** W2-LIGA: store clone record + def in ONE persist (always consistent). */
  onLigatureCreate: (glyphs: ScannedGlyph[], ligatures: LigatureDef[]) => void
  onStatus: (message: string) => void
}

const UNDO_LIMIT = 20

export function ReviewStage({ project, onGlyphsChange, onLigaturesChange, onLigatureCreate, onStatus }: ReviewStageProps) {
  const [editingId, setEditingId] = useState<string | null>(null)
  // W2-LIGA inline panel state: which glyph's 'Set as ligature' panel is open,
  // the typed target sequence and the current validation message.
  const [ligaSourceId, setLigaSourceId] = useState<string | null>(null)
  const [ligaSequence, setLigaSequence] = useState('')
  const [ligaError, setLigaError] = useState<string | null>(null)

  const grouped = useMemo(() => {
    const byChar = new Map<string, ScannedGlyph[]>()
    for (const glyph of project.glyphs) {
      const list = byChar.get(glyph.char) ?? []
      list.push(glyph)
      byChar.set(glyph.char, list)
    }
    return [...byChar.entries()].sort((left, right) => left[0].codePointAt(0)! - right[0].codePointAt(0)!)
  }, [project.glyphs])

  const readiness = useMemo(() => summarizeGlyphReadiness(project), [project])

  // W2-LIGA: defs whose clone record (or original source record) was deleted.
  const staleLigatures = useMemo(
    () => ligaturesOf(project).filter((def) => isStaleLigature(def, project.glyphs)),
    [project],
  )
  const ligatureCount = ligaturesOf(project).length

  const setPrimary = (glyph: ScannedGlyph): void => {
    if (glyph.primary) return
    onGlyphsChange(
      project.glyphs.map((entry) =>
        entry.char === glyph.char
          ? { ...entry, primary: entry.id === glyph.id }
          : entry,
      ),
    )
    onStatus(`Primary variant for "${glyph.char}" set to ${glyphChipLabel(glyph.char, glyph.variantIndex)}.`)
  }

  const deleteGlyph = (glyph: ScannedGlyph): void => {
    const remaining = project.glyphs.filter((entry) => entry.id !== glyph.id)
    // Keep exactly one primary per char when the deleted one was primary.
    if (glyph.primary) {
      const siblings = remaining.filter((entry) => entry.char === glyph.char)
      if (siblings[0]) siblings[0].primary = true
    }
    onGlyphsChange(remaining)
    if (editingId === glyph.id) setEditingId(null)
    onStatus(`Deleted ${glyphChipLabel(glyph.char, glyph.variantIndex)}${glyph.primary ? ' (primary moved to the next variant)' : ''}.`)
  }

  const commitEdited = (next: ScannedGlyph): void => {
    onGlyphsChange(project.glyphs.map((entry) => (entry.id === next.id ? next : entry)))
  }

  const removeStaleLigature = (def: LigatureDef): void => {
    onLigaturesChange(ligaturesOf(project).filter((entry) => entry.sequence !== def.sequence))
    onStatus(`Stale ligature "${def.sequence}" removed; its reserved PUA slot is released on the next build.`)
  }

  // W2-LIGA: allocator preview for the CURRENT typed sequence against the
  // project's records + ligatures. Returns the PUA codepoint or an error.
  const previewLigatureSlot = (sequence: string): { pua?: number; error?: string } => {
    if (sequence.length < 2) {
      return { error: 'Ligature sequences need at least 2 characters (like "th").' }
    }
    if (ligaturesOf(project).some((def) => def.sequence === sequence)) {
      return { error: `Sequence "${sequence}" already has a ligature. Remove it first.` }
    }
    try {
      const allocation = allocateGlyphMapSlots(
        project.glyphs.filter((record) => !isLigatureGlyphRecord(record)),
        [
          ...ligaturesOf(project).map((def) => ({ sequence: def.sequence, glyphSequence: [...def.sequence] })),
          { sequence, glyphSequence: [...sequence] },
        ],
      )
      return { pua: allocation.ligaturePua.get(sequence) }
    } catch (error) {
      if (error instanceof PuaCapacityError) {
        return { error: error.message }
      }
      throw error
    }
  }

  const confirmLigature = (source: ScannedGlyph): void => {
    const preview = previewLigatureSlot(ligaSequence)
    if (preview.pua === undefined) {
      setLigaError(preview.error ?? 'Ligature sequence invalid.')
      return
    }
    // Clone the chosen variant's bitmap into a NEW 'liga' record; the
    // original is never modified. The clone keeps the source's cell
    // provenance and guide fractions, resets its variant identity, and stays
    // independently editable on this grid.
    const existingLigatureClones = project.glyphs.filter(isLigatureGlyphRecord)
    const clone = recomputeInkStats({
      id: createId('fm-glyph'),
      char: 'liga',
      unicodePoint: 0,
      variantIndex: existingLigatureClones.length + 1,
      primary: false,
      bitmap: {
        width: source.bitmap.width,
        height: source.bitmap.height,
        data: new Uint8ClampedArray(source.bitmap.data),
      },
      cell: { ...source.cell },
      baselineFrac: source.baselineFrac,
      xHeightFrac: source.xHeightFrac,
      quality: { inkBytes: 0, flags: [] },
    })
    onLigatureCreate(
      [...project.glyphs, clone],
      [...ligaturesOf(project), { sequence: ligaSequence, fromGlyphRecordId: clone.id }],
    )
    setLigaSourceId(null)
    setLigaSequence('')
    setLigaError(null)
    onStatus(
      `Ligature "${ligaSequence}" set from ${glyphChipLabel(source.char, source.variantIndex)} as a cloned 'liga' record at PUA 0x${preview.pua.toString(16).toUpperCase().padStart(4, '0')} (embedded on export).`,
    )
  }

  const editing = editingId ? project.glyphs.find((glyph) => glyph.id === editingId) ?? null : null

  return (
    <div>
      <Panel
        title="Glyph review"
        subtitle="One column of cells per character. Flag primary variants, delete junk scans, open cells in the eraser editor."
      >
        <div className="info-grid">
          <InfoRow label="Characters" value={String(grouped.length)} />
          <InfoRow label="Glyph records" value={String(project.glyphs.length)} />
          <InfoRow label="USABLE (primary, inked)" value={String(readiness.present)} />
          <InfoRow label="Missing primaries" value={String(readiness.primaryMissing.length)} />
          <InfoRow label="Flagged records" value={String(readiness.flagged)} />
          <InfoRow label="Ligatures active" value={String(ligatureCount)} />
        </div>
        {staleLigatures.length > 0 ? (
          <div className="warning-list" data-testid="stale-ligatures">
            {staleLigatures.map((def) => (
              <p key={def.sequence} className="fontmaker-warning">
                Stale ligature &quot;{def.sequence}&quot;: its glyph record was deleted - the sequence
                will NOT substitute until restored.
                <ActionButton
                  label="Remove"
                  variant="ghost"
                  onClick={() => removeStaleLigature(def)}
                />
              </p>
            ))}
          </div>
        ) : null}
        {grouped.map(([char, glyphs]) => (
          <div key={char} className="fontmaker-chargroup">
            <span className="fontmaker-charname">{glyphChipLabel(char, 0)}</span>
            <div className="fontmaker-glyphgrid">
              {glyphs.map((glyph) => (
                <div key={glyph.id} className="fontmaker-glyph">
                  <GlyphThumb glyph={glyph} onOpen={() => setEditingId(glyph.id)} />
                  <span className="fontmaker-glyphtitle">
                    {glyphChipLabel(glyph.char, glyph.variantIndex)}
                  </span>
                  <div className="fontmaker-flagrow">
                    {glyph.quality.flags.length === 0 ? (
                      <span className="fontmaker-flag ok">clean</span>
                    ) : (
                      glyph.quality.flags.map((flag) => (
                        <span key={flag} className={`fontmaker-flag ${flag === 'empty' ? 'bad' : ''}`}>
                          {flag}
                        </span>
                      ))
                    )}
                  </div>
                  {!isLigatureGlyphRecord(glyph) ? (
                    <label className="fontmaker-primaryradio">
                      <input
                        type="radio"
                        name={`primary-${glyph.char}`}
                        checked={glyph.primary}
                        onChange={() => setPrimary(glyph)}
                      />
                      <span>primary</span>
                    </label>
                  ) : (
                    <span className="fontmaker-flag ok">
                      liga glyph
                      {glyph.ligatureSequence !== undefined ? ` (${glyph.ligatureSequence})` : ''}
                    </span>
                  )}
                  <div className="button-row compact">
                    <ActionButton label="Editor" variant="ghost" onClick={() => setEditingId(glyph.id)} />
                    <ActionButton label="Delete" variant="ghost" onClick={() => deleteGlyph(glyph)} />
                    {!isLigatureGlyphRecord(glyph) ? (
                      <ActionButton
                        label="Set as ligature"
                        variant="ghost"
                        onClick={() => {
                          setLigaSourceId(glyph.id)
                          setLigaSequence('')
                          setLigaError(null)
                        }}
                      />
                    ) : null}
                  </div>
                  {ligaSourceId === glyph.id ? (
                    <div className="fontmaker-ligapanel" data-testid="ligature-panel">
                      <Field label="Target sequence (2+ chars, like th)">
                        <input
                          autoFocus
                          value={ligaSequence}
                          onChange={(event) => {
                            setLigaSequence(event.target.value)
                            setLigaError(null)
                          }}
                        />
                      </Field>
                      {ligaError ? <p className="fontmaker-warning">{ligaError}</p> : null}
                      {(() => {
                        if (ligaSequence.length === 0) {
                          return <p className="fontmaker-note">PUA slot preview appears here once you type a sequence.</p>
                        }
                        const preview = previewLigatureSlot(ligaSequence)
                        if (preview.error) {
                          return <p className="fontmaker-warning">{preview.error}</p>
                        }
                        return (
                          <p className="fontmaker-note">
                            PUA slot preview: 0x{(preview.pua ?? 0).toString(16).toUpperCase().padStart(4, '0')}
                          </p>
                        )
                      })()}
                      <div className="button-row compact">
                        <ActionButton label="Cancel" variant="ghost" onClick={() => setLigaSourceId(null)} />
                        <ActionButton
                          label="Confirm ligature"
                          onClick={() => confirmLigature(glyph)}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ))}
        {grouped.length === 0 ? (
          <p className="empty-state">
            No glyphs scanned yet. Scan filled template photos in stage 3 first.
          </p>
        ) : null}
      </Panel>

      {editing ? (
        <GlyphEditor
          glyph={editing}
          onCommit={(next) => {
            commitEdited(next)
            setEditingId(null)
            onStatus(`Editor changes saved for ${glyphChipLabel(next.char, next.variantIndex)}.`)
          }}
          onNotify={onStatus}
          onClose={() => setEditingId(null)}
        />
      ) : null}
    </div>
  )
}

// ------------------------------------------------------------- thumbnail grid --

function GlyphThumb({ glyph, onOpen }: { glyph: ScannedGlyph; onOpen: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.width = glyph.bitmap.width
    canvas.height = glyph.bitmap.height
    const context = canvas.getContext('2d')
    if (!context) return
    context.putImageData(bitmapToImageData(glyph.bitmap, 128), 0, 0)
  }, [glyph])

  return (
    <canvas
      ref={canvasRef}
      className="fontmaker-thumb"
      data-glyph-id={glyph.id}
      role="button"
      tabIndex={0}
      aria-label={`Open editor for ${glyphChipLabel(glyph.char, glyph.variantIndex)}`}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
    />
  )
}

// ------------------------------------------------------------------- editor --

function GlyphEditor({
  glyph,
  onCommit,
  onNotify,
  onClose,
}: {
  glyph: ScannedGlyph
  onCommit: (glyph: ScannedGlyph) => void
  onNotify: (message: string) => void
  onClose: () => void
}) {
  const [data, setData] = useState<Uint8ClampedArray>(() => new Uint8ClampedArray(glyph.bitmap.data))
  const [threshold, setThreshold] = useState(128)
  const [brushRadius, setBrushRadius] = useState(14)
  const [showOutline, setShowOutline] = useState(false)
  const undoStack = useRef<Uint8ClampedArray[]>([])
  const draftSnapshot = useRef<Uint8ClampedArray | null>(new Uint8ClampedArray(glyph.bitmap.data))
  const erasing = useRef(false)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.width = glyph.bitmap.width
    canvas.height = glyph.bitmap.height
    const context = canvas.getContext('2d')
    if (!context) return
    context.putImageData(bitmapToImageDataWithOutline({ ...glyph.bitmap, data }, threshold, showOutline), 0, 0)
  }, [glyph, data, threshold, showOutline])

  const pushUndo = (): void => {
    const snapshot = new Uint8ClampedArray(data)
    undoStack.current.push(snapshot)
    if (undoStack.current.length > UNDO_LIMIT) undoStack.current.shift()
  }

  const undo = (): void => {
    const snapshot = undoStack.current.pop()
    if (!snapshot) return
    setData(snapshot)
  }

  const eraseAt = (clientX: number, clientY: number): void => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const scaleX = glyph.bitmap.width / rect.width
    const scaleY = glyph.bitmap.height / rect.height
    const cx = Math.round((clientX - rect.left) * scaleX)
    const cy = Math.round((clientY - rect.top) * scaleY)
    const radius = Math.max(1, brushRadius * scaleX)
    if (cx < -radius || cy < -radius || cx > glyph.bitmap.width + radius || cy > glyph.bitmap.height + radius) {
      return
    }
    const next = new Uint8ClampedArray(data)
    const r2 = radius * radius
    const x0 = Math.max(0, Math.floor(cx - radius))
    const x1 = Math.min(glyph.bitmap.width - 1, Math.ceil(cx + radius))
    const y0 = Math.max(0, Math.floor(cy - radius))
    const y1 = Math.min(glyph.bitmap.height - 1, Math.ceil(cy + radius))
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const dx = x - cx
        const dy = y - cy
        if (dx * dx + dy * dy <= r2) next[y * glyph.bitmap.width + x] = 0
      }
    }
    setData(next)
  }

  const discardChanges = (): void => {
    const snapshot = draftSnapshot.current
    if (snapshot) setData(new Uint8ClampedArray(snapshot))
    undoStack.current = []
    onNotify('Editor changes discarded - back to the scan snapshot.')
  }

  const commit = (): void => {
    const next = recomputeInkStats({
      ...glyph,
      bitmap: { ...glyph.bitmap, data },
    })
    onCommit(next)
  }

  return (
    <div className="fontmaker-editorbackdrop" role="dialog" aria-modal="true" aria-label="Glyph eraser editor">
      <div className="fontmaker-editor">
        <div className="fontmaker-editorhead">
          <strong>
            Editor - {glyphChipLabel(glyph.char, glyph.variantIndex)}
            {glyph.primary ? ' (primary)' : ''}
          </strong>
          <ActionButton label="Close" variant="ghost" onClick={onClose} />
        </div>
        <canvas
          ref={canvasRef}
          className="fontmaker-canvas"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            pushUndo()
            erasing.current = true
            eraseAt(event.clientX, event.clientY)
          }}
          onPointerMove={(event) => {
            if (erasing.current) eraseAt(event.clientX, event.clientY)
          }}
          onPointerUp={() => {
            erasing.current = false
          }}
          onPointerLeave={() => {
            erasing.current = false
          }}
        />
        <div className="fontmaker-editorcols">
          <Field label={`Display threshold (ink look): ${threshold}`}>
            <input
              type="range"
              min={1}
              max={254}
              value={threshold}
              onChange={(event) => setThreshold(Number(event.target.value))}
            />
          </Field>
          <Field label={`Eraser radius (display px): ${brushRadius}`}>
            <input
              type="range"
              min={2}
              max={80}
              value={brushRadius}
              onChange={(event) => setBrushRadius(Number(event.target.value))}
            />
          </Field>
          <Toggle
            checked={showOutline}
            label="Show traced outline preview"
            onChange={setShowOutline}
          />
          <div className="fontmaker-edbtns">
            <ActionButton
              label={`Undo (${undoStack.current.length}/${UNDO_LIMIT})`}
              variant="ghost"
              onClick={undo}
            />
            <ActionButton label="Discard changes" variant="ghost" onClick={discardChanges} />
            <ActionButton label="Save glyph changes" onClick={commit} />
          </div>
        </div>
        <p className="fontmaker-note">
          Brush edits happen directly on the bitmap. The display threshold only affects the preview;
          the export traces at the frozen build threshold. Empty cells stay flagged as MISSING until
          new ink is scanned.
        </p>
      </div>
    </div>
  )
}

// ----------------------------------------------------------- bitmap rendering --

/** Bitmap (255=ink mask) -> white paper / dark ink ImageData at a threshold. */
function bitmapToImageData(
  bitmap: { width: number; height: number; data: Uint8ClampedArray },
  threshold: number,
): ImageData {
  return bitmapToImageDataWithOutline(bitmap, threshold, false)
}

function bitmapToImageDataWithOutline(
  bitmap: { width: number; height: number; data: Uint8ClampedArray },
  threshold: number,
  withOutline: boolean,
): ImageData {
  const rgba = new Uint8ClampedArray(bitmap.width * bitmap.height * 4)
  for (let i = 0; i < bitmap.width * bitmap.height; i += 1) {
    const ink = bitmap.data[i]! >= threshold
    const level = ink ? 26 : 255
    rgba[i * 4] = level
    rgba[i * 4 + 1] = level
    rgba[i * 4 + 2] = level
    rgba[i * 4 + 3] = 255
  }
  const imageData = new ImageData(rgba, bitmap.width, bitmap.height)
  if (!withOutline) return imageData

  // Overlay the traced contours in translucent red so the user sees exactly
  // what the export would trace at this threshold.
  const contours = traceInkMask({ ...bitmap, data: Uint8ClampedArray.from(bitmap.data, (v) => (v >= threshold ? 255 : 0)) }, {
    threshold: 1,
    simplifyTolerancePx: 2,
    includeHoles: true,
  })
  const set = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height) return
    const index = (y * bitmap.width + x) * 4
    rgba[index] = 214
    rgba[index + 1] = 42
    rgba[index + 2] = 42
  }
  for (const contour of contours) {
    for (let i = 0; i < contour.points.length; i += 1) {
      const point = contour.points[i]!
      set(Math.round(point.x), Math.round(point.y))
    }
  }
  return imageData
}
