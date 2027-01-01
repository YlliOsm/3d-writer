// Scan stage: upload photo(s)/scan(s) of printed templates (jpg/png, multiple),
// decode them to RGBA page images, page-loop them through
// scanApi.createGlyphScanner with a live progress bar (stage + cellIndex /
// cellCount) and merge the resulting glyph variants into the project.
//
// Page-assignment rule (documented in the UI): uploaded photos are consumed in
// print order, one template page per photo (image i -> page i modulo the
// template's page count). With the usual one-page template every photo is
// another printout of sheet 1 and becomes a new variant per character.
//
// W3-LIGA-KIT: the template sequence also carries WIDE ligature cells
// (geometry.paginateLigatureCells) appended after the character cells; their
// scan requests identify them via ScanPageCell.ligatureSequence + rect and the
// ingest (stageUtils.ingestScannedLigatures) turns them into W2-LIGA-shaped
// liga glyphRecords + LigatureDefs in ONE project patch with the merged chars.
//
// Merge contract is stageUtils.mergeScannedGlyphs (variant accumulation,
// primary resolution) + ingestScannedLigatures (record + def land together).
// debug warnings are listed per page; a page with <3 fiducials surfaces the
// exact frozen error string from the scan lane.

import { useRef, useState } from 'react'

import type { FontMakerProject, LigatureDef, ScannedGlyph } from '../../lib/fontmaker/types'
import { LIGA_GLYPH_CHAR, pendingLigaturesOf } from '../../lib/fontmaker/types'
import { paginateCells, paginateLigatureCells } from '../../lib/fontmaker/geometry'
import {
  createGlyphScanner,
  type PageInput,
  type ScanPageCell,
} from '../../lib/fontmaker/scanApi'
import { Panel, ActionButton, InfoRow } from '../../components/ui'

import { glyphChipLabel, ingestScannedLigatures, mergeScannedGlyphs, type GlyphMergeResult } from './stageUtils'
import { buildSelectionStats } from '../../lib/fontmaker/charsets'

type ScanStageProps = {
  project: FontMakerProject
  /**
   * Commits the merged glyph list (including W3-LIGA-KIT liga records), the
   * number of pages scanned and the NEW ligature defs - items land in ONE
   * project persist so defs always point at persisted records.
   */
  onGlyphsChange: (glyphs: ScannedGlyph[], pagesScanned: number, ligatureDefs: LigatureDef[]) => void
  onStatus: (message: string) => void
}

// Frozen in docs/LANE-FM-SCAN.md as imageProc.NEED_FIDUCIALS_ERROR (the error
// the worker rejects with); the UI consumes scanApi only, so the string is
// asserted here and must never drift.
const NEED_FIDUCIALS_ERROR = 'need at least 3 corner markers'

/** Longest photo side allowed before canvas downscale (keeps the worker bounded). */
const MAX_SCAN_DIMENSION = 2400

type ProgressState = {
  file: string
  stage: 'warp' | 'extract'
  cellIndex: number
  cellCount: number
}

export function ScanStage({ project, onGlyphsChange, onStatus }: ScanStageProps) {
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<ProgressState | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)

  const config = project.templateConfig
  // W3-LIGA-KIT: per-page cells = that page's character cells followed by its
  // ligature cells (the printed template order).
  const chars = selectionChars(project)
  const ligatureSequences = pendingLigaturesOf(project)
  const charGroups = paginateCells(config, chars)
  const ligatureGroups = paginateLigatureCells(config, ligatureSequences, chars.length)
  const pageGroups = mergePageGroups(charGroups, ligatureGroups)

  const handleFiles = async (files: File[]): Promise<void> => {
    if (busy || files.length === 0) return
    if (pageGroups.length === 0) {
      onStatus('The template has no cells to scan - select charset kits in stage 2 first.')
      return
    }

    setBusy(true)
    setWarnings([])
    setErrors([])
    setProgress(null)

    const scanner = createGlyphScanner()
    let pageCursor = project.glyphPages
    let glyphs = project.glyphs
    const nextWarnings: string[] = []
    const nextErrors: string[] = []
    let totalMerge: GlyphMergeResult = { glyphs, addedChars: 0, addedVariants: 0 }
    // W3-LIGA-KIT: ligature defs + records accumulate ACROSS the batch and are
    // handed to the caller in ONE onGlyphsChange commit at the end.
    const newLigatures: LigatureDef[] = []
    const newLigaRecords: ScannedGlyph[] = []
    const skipMessages: string[] = []
    let scannedOk = 0

    try {
      for (const file of files) {
        const pageIndex = pageCursor % pageGroups.length
        pageCursor += 1
        try {
          const pageCells: ScanPageCell[] = (pageGroups[pageIndex] ?? []).map((entry) =>
            entry.ligatureSequence !== undefined
              ? {
                  cell: { ...entry.cell },
                  char: LIGA_GLYPH_CHAR,
                  unicodePoint: 0, // W2-LIGA clone codepoint convention (< 0x20)
                  ligatureSequence: entry.ligatureSequence,
                  rect: {
                    x: entry.cell.x,
                    y: entry.cell.y,
                    w: entry.cell.w,
                    h: entry.cell.h,
                  },
                }
              : {
                  cell: { ...entry.cell },
                  char: entry.char,
                  unicodePoint: entry.char.codePointAt(0) ?? 0,
                },
          )
          const pageInput = await fileToPageInput(file, pageIndex, pageCells)
          const outcome = await scanner.scan(
            { config, templateId: project.id, page: pageInput },
            (message) => {
              setProgress({
                file: file.name,
                stage: message.stage,
                cellIndex: message.cellIndex,
                cellCount: message.cellCount,
              })
            },
          )

          if (outcome.debug.fiducialDetections < 3) {
            nextErrors.push(`${file.name}: ${NEED_FIDUCIALS_ERROR}`)
          } else {
            scannedOk += 1
            nextWarnings.push(
              `${file.name}: page ${outcome.debug.page} scanned - ${outcome.debug.fiducialDetections} corner markers, mean ink ${(outcome.debug.meanInkRatio * 100).toFixed(1)}%`,
            )
            // W3-LIGA-KIT: ligature cells ingest SEPARATE from the char
            // variant-accumulation merge (liga records never become variants).
            const ligaGlyphs = outcome.glyphs.filter((glyph) => glyph.ligatureSequence !== undefined)
            const charGlyphs = outcome.glyphs.filter((glyph) => glyph.ligatureSequence === undefined)
            const merged = mergeScannedGlyphs(totalMerge.glyphs, charGlyphs)
            totalMerge = { ...merged, glyphs: merged.glyphs }
            const ingest = ingestScannedLigatures(
              {
                glyphs: [...totalMerge.glyphs, ...newLigaRecords],
                ligatures: [
                  ...(project.ligatures ?? []),
                  ...newLigatures,
                ] satisfies LigatureDef[],
              },
              ligaGlyphs,
            )
            for (const record of ingest.records) newLigaRecords.push(record)
            for (const def of ingest.ligatures) newLigatures.push(def)
            for (const skip of ingest.skipped) {
              skipMessages.push(
                skip.reason === 'duplicate'
                  ? `Ligature "${skip.sequence}" already exists - its def was kept (scan skipped).`
                  : `Ligature cell "${skip.sequence}" scanned empty - no ligature created.`,
              )
            }
          }
        } catch (error) {
          nextErrors.push(
            `${file.name}: ${error instanceof Error ? error.message : 'scan worker failed'}`,
          )
        }
        setProgress(null)
      }
    } finally {
      scanner.dispose()
    }

    glyphs = [...totalMerge.glyphs, ...newLigaRecords]

    if (scannedOk > 0) {
      onGlyphsChange(glyphs, scannedOk, newLigatures)
      const ligaNote = newLigatures.length > 0 ? `, ${newLigatures.length} ligature${newLigatures.length === 1 ? '' : 's'}` : ''
      onStatus(
        `Scanned ${scannedOk} page${scannedOk === 1 ? '' : 's'}: ${totalMerge.addedChars} new character${totalMerge.addedChars === 1 ? '' : 's'}, ${totalMerge.addedVariants} new variant${totalMerge.addedVariants === 1 ? '' : 's'}${ligaNote}.${skipMessages.length > 0 ? ` Skipped: ${skipMessages.join(' ')}` : ''}`,
      )
    } else if (nextErrors.length > 0) {
      onStatus('No page could be scanned - check the errors below.')
    }
    setWarnings([...nextWarnings, ...skipMessages])
    setErrors(nextErrors)
    setBusy(false)
  }

  const percent =
    progress && progress.cellCount > 0
      ? Math.round((progress.cellIndex / progress.cellCount) * 100)
      : 0

  return (
    <div className="fontmaker-columns">
      <Panel
        title="Upload filled templates"
        subtitle="Photos or flatbed scans (jpg/png, several at once) of the printed template. Each upload may contain more than one page photo; every character re-use adds a variant."
      >
        <div className="toolbar-row">
          <input
            ref={inputRef}
            className="fontmaker-hiddeninput"
            type="file"
            accept="image/*"
            multiple
            disabled={busy}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])]
              event.target.value = ''
              void handleFiles(files)
            }}
          />
          <ActionButton
            label={busy ? 'Scanning...' : 'Choose photos / scans'}
            onClick={() => inputRef.current?.click()}
            disabled={busy}
          />
        </div>
        <p className="fontmaker-note">
          Photos are consumed in print order - the first file aligns to template page 1, the next to
          page 2, and so on (the template has {pageGroups.length} page
          {pageGroups.length === 1 ? '' : 's'}, so files wrap around when you print batches).
        </p>
        {progress && progress.cellCount > 0 ? (
          <div className="fontmaker-progresswrap">
            <div className="fontmaker-progress" aria-hidden="true">
              <div className="fontmaker-progress-fill" style={{ width: `${percent}%` }} />
            </div>
            <span>
              {progress.file}: {progress.stage} - glyph {progress.cellIndex}/{progress.cellCount}
            </span>
          </div>
        ) : null}
        {errors.length > 0 ? (
          <div className="warning-list">
            {errors.map((entry) => (
              <p key={entry} className="fontmaker-warning">
                {entry}
              </p>
            ))}
          </div>
        ) : null}
        {warnings.length > 0 ? (
          <div className="warning-list">
            {warnings.map((entry) => (
              <p key={entry} className="fontmaker-warning">
                {entry}
              </p>
            ))}
          </div>
        ) : null}
      </Panel>

      <Panel title="Variants so far" subtitle="A variant is one write of a character. The primary variant (marked in stage 4) is what the export builds.">
        <div className="info-grid">
          <InfoRow label="Glyph records" value={String(project.glyphs.length)} />
          <InfoRow label="Scanned pages" value={String(project.glyphPages)} />
          <InfoRow
            label="Distinct characters"
            value={String(new Set(project.glyphs.map((glyph) => glyph.char)).size)}
          />
          {Object.entries(countCharsAndVariants(project))
            .filter(([, count]) => count > 1)
            .sort((left, right) => right[1] - left[1])
            .slice(0, 6)
            .map(([char, count]) => (
              <InfoRow key={char} label={`Char ${glyphChipLabel(char, 0)}`} value={`${count} variants`} />
            ))}
        </div>
      </Panel>
    </div>
  )
}

// Expand the project's character list exactly as stage 2 (charsets API,
// kit order + extras) so cell indices line up with the printed template.
function selectionChars(project: FontMakerProject): string[] {
  return buildSelectionStats(project.kitIds, project.extraChars).chars
}

// W3-LIGA-KIT: per-page union of the character pagination and the ligature
// pagination (page i = char cells of page i, then that page's ligature cells).
// The union spans every page that exists in EITHER grouping so ligature-only
// trailing pages still appear (their char slice is empty).
type CharPageEntry = { cell: { x: number; y: number; w: number; h: number; page: number; row: number; col: number }; char: string }
type LigaturePageEntry = { cell: CharPageEntry['cell']; sequence: string }
type MergedPageEntry = CharPageEntry & { ligatureSequence?: string }

function mergePageGroups(
  charGroups: ReadonlyArray<ReadonlyArray<CharPageEntry>>,
  ligatureGroups: ReadonlyArray<ReadonlyArray<LigaturePageEntry>>,
): Array<Array<{ cell: CharPageEntry['cell']; char: string; ligatureSequence?: string }>> {
  const pageCount = Math.max(charGroups.length, ligatureGroups.length)
  const pages: Array<Array<MergedPageEntry>> = []
  for (let page = 0; page < pageCount; page += 1) {
    const entries: Array<MergedPageEntry> = []
    for (const entry of charGroups[page] ?? []) {
      entries.push({ cell: entry.cell, char: entry.char })
    }
    for (const entry of ligatureGroups[page] ?? []) {
      entries.push({ cell: entry.cell, char: entry.sequence, ligatureSequence: entry.sequence })
    }
    pages.push(entries)
  }
  return pages
}

function countCharsAndVariants(project: FontMakerProject): Map<string, number> {
  const counts = new Map<string, number>()
  for (const glyph of project.glyphs) {
    counts.set(glyph.char, (counts.get(glyph.char) ?? 0) + 1)
  }
  return counts
}

async function fileToPageInput(
  file: File,
  page: number,
  cells: ScanPageCell[],
): Promise<PageInput> {
  const source = await createImageBitmap(file)
  const scale = Math.min(1, MAX_SCAN_DIMENSION / Math.max(source.width, source.height))
  const width = Math.max(1, Math.round(source.width * scale))
  const height = Math.max(1, Math.round(source.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) {
    source.close()
    throw new Error('canvas 2D context unavailable for image decoding')
  }
  try {
    context.drawImage(source, 0, 0, width, height)
  } finally {
    source.close()
  }
  const imageData = context.getImageData(0, 0, width, height)
  return { width, height, rgba: imageData.data, page, cells }
}
