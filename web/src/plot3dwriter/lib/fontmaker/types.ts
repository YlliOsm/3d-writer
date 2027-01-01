// Fractions of the CELL HEIGHT measured from the cell's top edge.
export type GuideFrac = { xHeight?: number; baseline: number; ascender?: number; descender?: number }
export type PageFormat = 'a4' | 'letter'
/**
 * W2-STROKE writing mode. 'outline' (default, wave-1 behavior) fills the ink
 * as marching-squares contours; 'single-line' builds the font from traced
 * centerline strokes (lib/fontmaker/centerline.ts) encoded as degenerate
 * closed contours. OPTIONAL in TemplateConfig: stored projects/timelines
 * from before this field may carry `undefined`, which every consumer MUST
 * treat as 'outline' (harmless IndexedDB migration per the lane brief).
 */
export type WritingMode = 'outline' | 'single-line'
export type HintConfig = { enabled: boolean; fontId: string | null; gray: number } // gray 0..1, 0.15 typical
export type TemplateConfig = {
  page: PageFormat
  columns: number            // cells per row (Calligraphr default 8 -> but allow 4..14)
  cellWidthMm: number        // default ~20
  cellHeightMm: number       // default ~26
  gapMm: number              // default ~4
  marginMm: number           // default ~15 (outside fiducials zone)
  guides: GuideFrac & { showX: boolean; showAscender: boolean; showDescender: boolean }
  hint: HintConfig
  footerText: string         // default 'Write every marked character. Keep all four corner markers untrimmed.'
  /** W2-STROKE: 'outline' (default; undefined reads as outline) or 'single-line'. */
  writingMode?: WritingMode
}
export type ScannedGlyph = {
  id: string
  char: string               // actually a single codepoint string (labels may be 'a-2' style for variants)
  unicodePoint: number       // primary codepoint of char
  variantIndex: number       // 0-based accumulation order for this char within the project
  primary: boolean           // exactly one true per (char) set
  /**
   * W3-LIGA-KIT: set ONLY on glyph records scanned from a template ligature
   * cell (additive, undefined for normal character cells). Such records
   * follow the W2-LIGA clone convention (char = LIGA_GLYPH_CHAR,
   * unicodePoint < 0x20) and additionally carry PROVENANCE: they were born
   * from the template scan flow, not by cloning a variant in S4, so staleness
   * never requires an original variant record at the same cell
   * (isStaleLigature).
   */
  ligatureSequence?: string
  bitmap: { width: number; height: number; data: Uint8ClampedArray } // 0..255 ink mask (255=ink)
  cell: { page: number; row: number; col: number }   // source provenance
  baselineFrac: number       // baseline y within the SOURCE cell as drawn (0 top .. 1 tip)
  xHeightFrac: number
  quality: { inkBytes: number; flags: Array<'empty' | 'faint' | 'multiBlob' | 'touchingBorder'> }
}
export type FontMakerProject = {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  kitIds: string[]           // selected starter kits
  extraChars: string[]       // hand-typed chars appended
  templateConfig: TemplateConfig
  glyphPages: number         // count of scanned template pages so far (informational)
  glyphs: ScannedGlyph[]
  /**
   * W2-LIGA: ligature definitions (sequence + the cloned 'liga' glyph record
   * that carries the ligature bitmap). OPTIONAL in the stored shape: saved
   * projects from before this field may carry `undefined`, which every
   * consumer MUST treat as an empty list (ligaturesOf).
   */
  ligatures?: LigatureDef[]
  /**
   * W3-LIGA-KIT: ligature sequences the user typed in S2 (e.g.
   * ['th', 'ffl']) that become EXTRA WIDE template cells after the character
   * cells; scanning those cells creates the liga glyphRecord + LigatureDef
   * automatically. OPTIONAL in the stored shape: saved projects from before
   * this field may carry `undefined`, which every consumer MUST treat as an
   * empty list (pendingLigaturesOf) - same harmless IndexedDB convention as
   * ligatures above, NO db version bump.
   */
  pendingLigatures?: string[]
}

/**
 * W2-LIGA ligature definition. `sequence` is the target shorthand the user
 * types at plot time ('th', 'ff', ...); `fromGlyphRecordId` is the CLONED
 * 'liga' glyph record (isLigatureGlyphRecord) whose bitmap is embedded at the
 * allocator PUA slot and drawn whenever the sequence substitutes. The
 * ORIGINAL variant record the user chose in S4 is never modified; the clone
 * stays independently editable on the review grid (eraser editor), so the
 * embedded ligature follows the clone, not the original.
 */
export type LigatureDef = {
  sequence: string
  fromGlyphRecordId: string
}

/**
 * W2-LIGA clone convention: ligature glyph records share the reserved
 * label `liga` and map to NO real codepoint (unicodePoint < 0x20 keeps them
 * out of the cmap and of every char-keyed scan flow). This is the single
 * place that decides what counts as a ligature record - S4 review, buildFont
 * and the allocator partitioning all go through it.
 *
 * Wave-3 limitation (documented per the lane brief): ligature bitmaps are
 * born in S4 by duplicating a chosen variant; the template kit/scan flow has
 * NO ligature cells yet.
 */
export const LIGA_GLYPH_CHAR = 'liga'

export function isLigatureGlyphRecord(record: ScannedGlyph): boolean {
  return record.char === LIGA_GLYPH_CHAR && record.unicodePoint < 0x20
}

/** Stored shape tolerance: undefined reads as an empty list, never null/undefined. */
export function ligaturesOf(project: Pick<FontMakerProject, 'ligatures'>): LigatureDef[] {
  return Array.isArray(project.ligatures) ? project.ligatures : []
}

/**
 * A ligature def is STALE when its cloned ligature record is gone (deleted
 * from the review grid) or - for records born via the S4 duplicate flow -
 * when the ORIGINAL variant record it was cloned from is gone (per the lane
 * brief, deleting the original invalidates the def). The clone keeps the
 * original's unique cell provenance, so the original is recovered by cell
 * match - cells are unique per scanned record.
 *
 * W3-LIGA-KIT: template-scanned ligature records (ScannedGlyph
 * `.ligatureSequence` set) have NO original variant record - their cell IS
 * the ligature cell - so they are fresh purely by the existence of the
 * ligature record itself (def and record land together at ingest; see
 * LANE-W3-LIGA-KIT.md "no stale warnings should fire for these").
 */
export function isStaleLigature(def: LigatureDef, glyphs: readonly ScannedGlyph[]): boolean {
  const clone = glyphs.find((glyph) => glyph.id === def.fromGlyphRecordId)
  if (!clone || !isLigatureGlyphRecord(clone)) {
    return true
  }
  if (clone.ligatureSequence !== undefined) {
    return false // template-born: there is no original variant record to lose
  }
  const original = glyphs.find(
    (glyph) =>
      !isLigatureGlyphRecord(glyph) &&
      glyph.cell.page === clone.cell.page &&
      glyph.cell.row === clone.cell.row &&
      glyph.cell.col === clone.cell.col,
  )
  return !original
}

// ------------------------------------------------------- W3-LIGA-KIT data model --

/** Stored shape tolerance: undefined reads as an empty list, never null/undefined. */
export function pendingLigaturesOf(project: Pick<FontMakerProject, 'pendingLigatures'>): string[] {
  return Array.isArray(project.pendingLigatures) ? project.pendingLigatures : []
}

/**
 * Owner contract (LANE-W3-LIGA-KIT): a ligature sequence is a JOINED FORM -
 * 2..5 characters long, unique per project (case-sensitive), and every
 * character must be a printable BMP char, accepted with the same idiom as
 * extraChars (parseExtraChars): no C0 controls, no DEL, no whitespace, no
 * surrogates. Single-char sequences are normal glyphs (reject); sequences
 * longer than 5 chars are rejected in the UI with a message. Returns the
 * rejection message, or null when the sequence is acceptable.
 */
export function ligatureSequenceError(
  raw: unknown,
  existingSequences: readonly string[] = [],
): string | null {
  if (typeof raw !== 'string' || (raw as string).trim().length === 0) {
    return 'Type a ligature sequence first (2-5 joined characters, like "th").'
  }
  const sequence = raw as string
  const chars = [...sequence]
  if (chars.length > 5) {
    return `Ligature sequences are at most 5 characters ("${sequence.slice(0, 5)}..." has ${chars.length}).`
  }
  if (chars.length === 1) {
    return 'A single character is a normal glyph, not a ligature - type 2-5 characters (like "th").'
  }
  for (const char of chars) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x21) {
      return 'Ligature sequences cannot contain control characters or spaces.'
    }
    if (code === 0x7f) {
      return 'Ligature sequences cannot contain the DEL character.'
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      return 'Ligature sequences must be printable BMP characters.'
    }
    if (code > 0xffff) {
      return 'Ligature sequences must be printable BMP characters (astral chars are not supported).'
    }
    if (/\s/u.test(char)) {
      return 'Ligature sequences cannot contain whitespace.'
    }
  }
  if (existingSequences.includes(sequence)) {
    return `Sequence "${sequence}" is already in the ligature list.`
  }
  return null
}

export type TemplateLayout = {
  pageWidthPt: number; pageHeightPt: number
  fiducials: Array<{ x: number; y: number; size: number }>     // pts, y grows DOWNWARD like screen/pdf top-left origin
  cells: Array<{ x: number; y: number; w: number; h: number; page: number; row: number; col: number }>
  footer: { x: number; y: number }
}
