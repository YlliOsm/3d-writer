// Shared helpers for the Font Maker staged UI (FM-UI). Pure, headless-safe
// logic on top of the frozen lib/fontmaker contracts (+ the byte download
// helper), so the structural suite can assert on it without DOM or workers.
// Browser-only APIs (Blob download) live in downloadBytes().

import * as opentype from 'opentype.js'

import type {
  GlyphOutline,
} from '../../lib/fontmaker/pdfTemplate'
import {
  FIDUCIAL_INSET_MM,
  FIDUCIAL_SIZE_MM,
  HEADER_BAND_MM,
} from '../../lib/fontmaker/geometry'
import type {
  FontMakerProject,
  LigatureDef,
  ScannedGlyph,
  TemplateConfig,
} from '../../lib/fontmaker/types'
import {
  isLigatureGlyphRecord,
  LIGA_GLYPH_CHAR,
  ligaturesOf,
} from '../../lib/fontmaker/types'
import { createId } from '../../lib/id'

// ------------------------------------------------------------------- stages --

export type FontMakerStage =
  | 'projects'
  | 'template'
  | 'scan'
  | 'review'
  | 'export'

/** The four stages of an OPENED project, in flow order (stepper). */
export const PROJECT_STAGES: FontMakerStage[] = [
  'template',
  'scan',
  'review',
  'export',
]

export const STAGE_LABELS: Record<FontMakerStage, string> = {
  projects: 'Projects',
  template: 'Template',
  scan: 'Scan',
  review: 'Review',
  export: 'Export',
}

// ------------------------------------------------------------------ clamps --

/**
 * Numeric input clamps, all derived from geometry.ts template constants:
 * a cell is at least one fiducial square wide, the margin must reach past
 * the corner fiducials (inset + size), and the gap never exceeds the header
 * band height. The on-screen columns span follows the TemplateConfig type
 * comment (Calligraphr default 8, allowed 4..14).
 */
export const TEMPLATE_CLAMP = {
  columns: { min: 4, max: 14 },
  cellWidthMm: { min: FIDUCIAL_SIZE_MM, max: FIDUCIAL_SIZE_MM * 3 },
  cellHeightMm: { min: FIDUCIAL_SIZE_MM, max: FIDUCIAL_SIZE_MM * 4 },
  gapMm: { min: 1, max: HEADER_BAND_MM },
  marginMm: { min: FIDUCIAL_INSET_MM + FIDUCIAL_SIZE_MM, max: 40 },
  // Hint gray: keep the printed letter faint but visible (0..1 type, sane band).
  hintGray: { min: 0.05, max: 0.6 },
} as const

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/**
 * Order-preserving guide fraction clamp. Fractions measure from the cell TOP
 * edge, so on a correctly ordered sheet:
 *   ascender <= xHeight <= baseline <= descender
 * (ascender/x-height/baseline/descender lines top-to-bottom; the brief's
 * "ascender > xHeight > baseline" wording means the QUEUE of lines, which is
 * the same order constraint in top-edge fractions). Setting one fraction
 * clamps against its neighbors so the printed guides never cross.
 */
export function clampGuideValue(
  key: 'ascender' | 'xHeight' | 'baseline' | 'descender',
  raw: number,
  guides: TemplateConfig['guides'],
): number {
  const ascender = guides.ascender ?? 0.1
  const xHeight = guides.xHeight ?? 0.4
  const baseline = guides.baseline
  const descender = guides.descender ?? Math.min(1, baseline + 0.25)
  const eps = 0.01
  switch (key) {
    case 'ascender':
      return clampNumber(raw, 0, Math.max(0, xHeight - eps))
    case 'xHeight':
      return clampNumber(raw, Math.min(ascender + eps, baseline - eps), Math.max(0, baseline - eps))
    case 'baseline':
      return clampNumber(raw, xHeight + eps, Math.max(xHeight + eps, descender - eps))
    case 'descender':
      return clampNumber(raw, Math.min(1, baseline + eps), 1)
  }
}

export function clampGray(raw: number): number {
  return clampNumber(raw, TEMPLATE_CLAMP.hintGray.min, TEMPLATE_CLAMP.hintGray.max)
}

// ------------------------------------------------------------- extra chars --

/**
 * Parse the free-typed characters input into an ordered, deduplicated list of
 * single-codepoint printable characters. Whitespace and control characters
 * are dropped (space is not written on Calligraphr sheets and would scan as
 * an empty cell).
 */
export function parseExtraChars(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) continue
    if (/\s/u.test(char)) continue
    if (seen.has(char)) continue
    seen.add(char)
    out.push(char)
  }
  return out
}

// ------------------------------------------------------------ glyph merge --

export type GlyphMergeResult = {
  glyphs: ScannedGlyph[]
  /** Chars seen for the first time in this batch (their first variant is primary). */
  addedChars: number
  /** Additional variants appended to already-known chars. */
  addedVariants: number
}

/**
 * Variant accumulation merge (scan-stage contract): a char the project already has
 * gains a new variant appended after its current last variantIndex with
 * primary=false; a NEW char arrives as the first variant with primary=true.
 * Ids are regenerated so repeated uploads can never collide.
 */
export function mergeScannedGlyphs(
  existing: ScannedGlyph[],
  incoming: ScannedGlyph[],
): GlyphMergeResult {
  const glyphs = existing.map((glyph) => ({ ...glyph }))
  const maxVariantIndex = new Map<string, number>()
  for (const glyph of glyphs) {
    const current = maxVariantIndex.get(glyph.char) ?? -1
    maxVariantIndex.set(glyph.char, Math.max(current, glyph.variantIndex))
  }

  let addedChars = 0
  let addedVariants = 0
  for (const glyph of incoming) {
    const known = maxVariantIndex.get(glyph.char)
    let next: ScannedGlyph
    if (known === undefined) {
      addedChars += 1
      next = { ...glyph, id: createId('fm-glyph'), variantIndex: 0, primary: true }
    } else {
      addedVariants += 1
      next = { ...glyph, id: createId('fm-glyph'), variantIndex: known + 1, primary: false }
    }
    maxVariantIndex.set(glyph.char, next.variantIndex)
    glyphs.push(next)
  }
  return { glyphs, addedChars, addedVariants }
}

/** `a` -> 'a', second variant -> 'a #2'. */
export function glyphChipLabel(char: string, variantIndex: number): string {
  return variantIndex === 0 ? char : `${char} #${variantIndex + 1}`
}

/**
 * Recompute ink stats + the 'empty' flag after in-editor erasing. Other
 * worker flags (faint/multiBlob/touchingBorder) are left as scanned history.
 */
export function recomputeInkStats(glyph: ScannedGlyph): ScannedGlyph {
  let inkBytes = 0
  for (let i = 0; i < glyph.bitmap.data.length; i += 1) {
    if (glyph.bitmap.data[i]! >= 1) inkBytes += 1
  }
  const others = glyph.quality.flags.filter((flag) => flag !== 'empty')
  const flags = inkBytes < 15 ? [...others, 'empty' as const] : others
  return { ...glyph, quality: { ...glyph.quality, inkBytes, flags } }
}

// ------------------------------------------------------- W3-LIGA-KIT ingest --

export type LigatureIngestResult = {
  /** NEW liga glyphRecords (fresh ids, W2-LIGA clone convention, stats recomputed). */
  records: ScannedGlyph[]
  /** LigatureDefs {sequence, fromGlyphRecordId} for the records above. */
  ligatures: LigatureDef[]
  /** Sequences skipped: empty scans, or sequences the project already has a def for. */
  skipped: Array<{ sequence: string; reason: 'empty' | 'duplicate' }>
}

/**
 * W3-LIGA-KIT scan ingest (pure; ScanStage composes this with
 * mergeScannedGlyphs): turn the worker's ligature-cell ScannedGlyphs into
 * W2-LIGA shape so the embed/substitution pipeline runs unchanged:
 * - one NEW glyphRecord per scanned ligature cell with the clone convention
 *   (char = LIGA_GLYPH_CHAR, unicodePoint 0 < 0x20, provenance = the
 *   ligature cell, ligatureSequence carried), fresh id, recomputeInkStats
 * - one LigatureDef {sequence, fromGlyphRecordId} appended to project.ligatures
 * - variantIndex continues the project's existing liga-record numbering and
 *   primary=false, exactly like the "Set as ligature" clone flow
 * - cells scanned EMPTY produce nothing but a documented skip (an empty
 *   ligature bitmap would embed as nothing but still reserve a sequence)
 * - sequences that already carry a def on the project (or earlier in this
 *   batch) are skipped as duplicates - sequences are unique per project.
 */
export function ingestScannedLigatures(
  project: Pick<FontMakerProject, 'glyphs' | 'ligatures'>,
  scanned: ReadonlyArray<ScannedGlyph & { ligatureSequence?: string }>,
): LigatureIngestResult {
  const existingSequences = new Set(ligaturesOf(project).map((def) => def.sequence))
  let ligatureRecordCount = project.glyphs.filter(isLigatureGlyphRecord).length
  const records: ScannedGlyph[] = []
  const ligatures: LigatureDef[] = []
  const skipped: LigatureIngestResult['skipped'] = []

  for (const glyph of scanned) {
    if (glyph.ligatureSequence === undefined) continue
    const sequence = glyph.ligatureSequence
    if (glyph.quality.flags.includes('empty') || glyph.bitmap.width === 0) {
      skipped.push({ sequence, reason: 'empty' })
      continue
    }
    if (existingSequences.has(sequence)) {
      skipped.push({ sequence, reason: 'duplicate' })
      continue
    }
    const record = recomputeInkStats({
      id: createId('fm-glyph'),
      char: LIGA_GLYPH_CHAR,
      unicodePoint: 0,
      variantIndex: ligatureRecordCount + 1,
      primary: false,
      ligatureSequence: sequence,
      bitmap: {
        width: glyph.bitmap.width,
        height: glyph.bitmap.height,
        data: new Uint8ClampedArray(glyph.bitmap.data),
      },
      cell: { ...glyph.cell },
      baselineFrac: glyph.baselineFrac,
      xHeightFrac: glyph.xHeightFrac,
      quality: { ...glyph.quality, flags: [...glyph.quality.flags] },
    })
    ligatureRecordCount += 1
    existingSequences.add(sequence)
    records.push(record)
    ligatures.push({ sequence, fromGlyphRecordId: record.id })
  }
  return { records, ligatures, skipped }
}

// ------------------------------------------------------------- byte export --

/** Blob download for binary payloads (template PDF + built font bytes). */
export function downloadBytes(filename: string, bytes: ArrayBuffer, mimeType: string): void {
  const blob = new Blob([bytes], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')

  anchor.href = url
  anchor.download = filename
  anchor.click()

  URL.revokeObjectURL(url)
}

// --------------------------------------------------- outline providers (PDF) --

export type GlyphOutlineProvider = (char: string) => GlyphOutline | null

export type GlyphOutlineProviderSet = {
  label: GlyphOutlineProvider
  hint: GlyphOutlineProvider
}

/**
 * Build the pdfTemplate.ts outline providers from one library font's bytes.
 * opentype.js Path commands are named-field commands, structurally equal to
 * GlyphOutlineCommand; chars without an outline (space etc.) return null so
 * the PDF writer falls back (labels use tick marks, hints are skipped).
 */
export function glyphOutlineProvidersForFont(
  fontBytes: ArrayBuffer,
): GlyphOutlineProviderSet | null {
  try {
    const font = opentype.parse(fontBytes.slice(0))
    const provider = (char: string): GlyphOutline | null => {
      const glyph = font.charToGlyph(char)
      const path = glyph?.path
      if (!path || path.commands.length === 0) return null
      return { commands: path.commands } as unknown as GlyphOutline
    }
    return { label: provider, hint: provider }
  } catch {
    return null
  }
}
