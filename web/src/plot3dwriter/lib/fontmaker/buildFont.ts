// FM-FONT: traced glyph contours -> opentype.js font -> font bytes.
//
// VERTICAL FRAME (single frame of reference, baseline-referenced):
// EVERY y coordinate written into the font is computed as
//   glyph y (font units) = (baselineFrac - bitmapRowFrac) * EM_SIZE
// where bitmapRowFrac is the traced vertex's row as a fraction of the glyph
// bitmap height. The glyph's baseline guide row therefore ALWAYS maps to
// y == 0: ink above it is positive, ink below it (descenders) is negative.
// All font-wide metrics live in the SAME frame:
//   ascender  = (baselineFrac - ascenderFrac)  * EM_SIZE  (positive)
//   descender = (baselineFrac - descenderFrac) * EM_SIZE  (negative)
// opentype.js copies font.ascender/descender into BOTH the hhea table
// (ascender/descender) and the OS/2 table (sTypoAscender/sTypoDescender), so
// hhea and OS/2 stay consistent by construction; usWinAscent/usWinDescent are
// derived from the glyph ink extents, which are measured in this same frame.
//
// Horizontal scale contract (frozen, from LANE-FM-FONT.md): em 1000 units ==
// cellHeightMm, so the glyph bitmap (one full scanned cell) maps 1:1 to the
// em and visual proportions match the writing sheet.
// outline coordinates live in y-UP glyph units above the baseline. Outer
// contours are emitted CLOCKWISE (as rendered: the fill region stays on the
// right when walking the vertices) and holes COUNTER-CLOCKWISE, so the
// nonzero fill rule renders handwriting with correct counters. This lines up
// with trace.ts, which already normalizes contours in y-down bitmap space
// (outer clockwise as seen on screen, holes counter-clockwise): the single
// vertical flip performed here swaps both windings into glyph-space
// convention, so contours are consumed as-is.
//
// opentype.js compatibility note: this lane's brief sketched commands as
// [{type:'M'|'L'|'C', args:[...]}]. The installed opentype.js 1.3.4 (and its
// @types) does NOT consume `args` arrays - Glyph.path commands must carry
// named fields {type:'M',x,y} / {type:'L',...} / {type:'C',x1,y1,x2,y2,x,y}
// (and Q with x1,y1,x,y). smoothContour in trace.ts emits the named-field
// form; Q-style output is accepted by Font too (CFF export converts quads to
// cubics internally). Also note that toArrayBuffer() on a constructed Font
// serializes an OpenType/CFF container ('OTTO' + CFF charstrings, opentype.js
// 1.3.4 has no glyf serializer), not a raw glyph-table TTF; the winding
// convention above is the TrueType-convention outline orientation requested
// by the lane brief and works under the nonzero fill rule.

import * as opentype from 'opentype.js'

import type { FontMakerProject, LigatureDef, ScannedGlyph, WritingMode } from './types'
import { isLigatureGlyphRecord, isStaleLigature, ligaturesOf } from './types'
import { buildTrueTypeFont, FontBuildError } from './builder/ttf'
import type { TtfFontSpec, TtfGlyphSpec } from './builder/ttf'
import {
  allocateGlyphMapSlots,
  buildGlyphMapSidecar,
} from './pua'
import type { PuaAllocation } from './pua'
import type { GlyphMapInfo } from '../../types'
import {
  type SmoothCommand,
  type TracePoint,
  simplifyContour,
  smoothContour,
  traceInkMask,
} from './trace'
import { traceStrokeCenterlines } from './centerline'

// --- constants ---------------------------------------------------------

export const EM_SIZE = 1000
/**
 * Fixed horizontal spacing added on each side of a glyph's ink box, in em
 * units (0.06 em = 60 units per side). No manual-spacing plumbing this wave.
 */
export const BASE_SPACING_EMS = 0.06

/** Default binarization threshold (ScannedGlyph bitmaps are 0..255, 255=ink). */
export const TRACING_THRESHOLD = 128
/** Contour simplification tolerance in bitmap pixels. */
export const TRACING_SIMPLIFY_TOLERANCE_PX = 1
/** Catmull-Rom smoothing strength fed into smoothContour. */
export const TRACING_SMOOTHNESS = 1

// --- single-line (W2-STROKE) writing mode constants -----------------------

/** RDP tolerance for skeleton stroke polylines (centerline.ts default 0.5 px). */
export const CENTERLINE_SIMPLIFY_TOLERANCE_PX = 0.5
/** Spur chains shorter than this many px are pruned from the skeleton. */
export const CENTERLINE_SPUR_LIMIT_PX = 2
/** Catmull-Rom strength applied to skeleton strokes. */
export const CENTERLINE_SMOOTHING = 0.5

/**
 * Effective writing mode of a project: 'outline' for every template that
 * predates the W2-STROKE field (undefined reads as outline, per the lane's
 * harmless-migration rule).
 */
export function writingModeOf(project: FontMakerProject): WritingMode {
  return project.templateConfig.writingMode ?? 'outline'
}

const FAMILY_FALLBACK = 'TraceForge Handwriting'
const COPYRIGHT = 'Generated with TraceForge Font Maker'
const SUBFAMILY = 'Regular'
const VERSION = 'Version 1.0'
const MANUFACTURER = 'TraceForge'
// Fallback guide fractions used only when templateConfig.guides OMIT a row
// (the FM-CORE type marks x-height/ascender/descender optional).
const DEFAULT_ASCENDER_FRAC = 0.1
const DEFAULT_DESCENDER_BELOW_BASELINE = 0.25

// --- font metrics from guide fractions ---------------------------------

/**
 * Font-wide vertical metrics derived from the template cell guide fractions
 * (fractions of cell height measured from the cell's TOP edge, per FM-CORE).
 * The design height of one writing-sheet cell is the full em (em 1000 ==
 * cellHeightMm), so visual proportions of the handwriting carry over.
 */
export function deriveFontMetrics(
  guides: FontMakerProject['templateConfig']['guides'],
): { ascender: number; descender: number } {
  const ascFrac = guides.ascender ?? Math.max(
    DEFAULT_ASCENDER_FRAC,
    guides.xHeight ?? 0,
  )
  const baselineFrac = guides.baseline
  const descFrac = guides.descender ?? baselineFrac + DEFAULT_DESCENDER_BELOW_BASELINE
  // Baseline-referenced frame: the baseline guide row is font y == 0, ink
  // above it positive, ink below it negative. Same frame the glyph outlines
  // are placed in (see header), so hhea/OS/2 metrics never disagree with the
  // actual outlines.
  const ascender = Math.round((baselineFrac - ascFrac) * EM_SIZE)
  const descender = Math.round((baselineFrac - descFrac) * EM_SIZE)
  return {
    ascender,
    descender: Math.min(descender, -1), // opentype.js requires a negative descender
  }
}

/** Letters/digits/space/hyphen only, trimmed, at most 32 chars. */
export function sanitizeFamilyName(rawName: string): string {
  const cleaned = rawName
    .replace(/[^A-Za-z0-9 -]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > 0 ? cleaned.slice(0, 32) : FAMILY_FALLBACK
}

// --- glyph readiness ---------------------------------------------------

export type GlyphReadiness = {
  present: number
  primaryMissing: string[]
  flagged: number
}

/**
 * Summarize how ready a project's characters are for font building, for
 * the Font Maker review UI.
 *
 * - present: chars that have a usable primary variant (one exists and its
 *   bitmap contains ink)
 * - primaryMissing: chars that lack a primary variant or whose primary
 *   bitmap is all paper (no value >= 1 in the ink mask)
 * - flagged: number of glyph records carrying at least one quality flag
 */
export function summarizeGlyphReadiness(project: FontMakerProject): GlyphReadiness {
  const byChar = new Map<string, ScannedGlyph[]>()
  for (const glyph of project.glyphs) {
    // W2-LIGA: ligature clones are NOT characters - they must never enter
    // the per-char grouping (they would otherwise surface as a fake
    // "missing primary" row on the review grid and in this summary).
    if (isLigatureGlyphRecord(glyph)) continue
    const list = byChar.get(glyph.char) ?? []
    list.push(glyph)
    byChar.set(glyph.char, list)
  }

  const primaryMissing: string[] = []
  let present = 0
  for (const [char, glyphs] of byChar) {
    const primary = glyphs.find((g) => g.primary) ?? null
    if (primary && bitmapHasInk(primary.bitmap, 1) && !primary.quality.flags.includes('empty')) {
      present += 1
    } else {
      primaryMissing.push(char)
    }
  }

  return {
    present,
    primaryMissing,
    // W2-LIGA: clone records carry scan-flow quality flags by construction
    // (they are born via duplicate), so they stay out of the flagged count.
    flagged: project.glyphs.filter((g) => g.quality.flags.length > 0 && !isLigatureGlyphRecord(g)).length,
  }
}

function bitmapHasInk(
  bitmap: ScannedGlyph['bitmap'],
  threshold: number,
): boolean {
  for (let i = 0; i < bitmap.data.length; i += 1) {
    if (bitmap.data[i] >= threshold) return true
  }
  return false
}

// --- shared outline prep (both serializers) ------------------------------

/**
 * Tunables for outline prep; DEFAULT_OUTLINE_PREP reproduces the frame
 * exactly as shipped (see the header frame contract).
 */
export type OutlinePrepConfig = {
  /** Font units per em (1000 == cellHeightMm horizontal contract). */
  emSize: number
  /** Fixed side spacing as a fraction of the em. */
  spacingEms: number
  /** Binarization threshold passed to traceInkMask. */
  threshold: number
  /** Marching-squares simplification tolerance in bitmap pixels. */
  simplifyTolerancePx: number
  /** Catmull-Rom smoothing strength fed into smoothContour. */
  smoothness: number
  /** W2-STROKE: 'single-line' bakes centerline strokes as zero-area contours. */
  writingMode?: WritingMode
}

export const DEFAULT_OUTLINE_PREP: OutlinePrepConfig = {
  emSize: EM_SIZE,
  spacingEms: BASE_SPACING_EMS,
  threshold: TRACING_THRESHOLD,
  simplifyTolerancePx: TRACING_SIMPLIFY_TOLERANCE_PX,
  smoothness: TRACING_SMOOTHNESS,
}

/**
 * W2 merge (STROKE): project-aware prep config — outlines for everything
 * that predates the writing-mode field, centerlines when the project opts
 * into single-line mode. One source of truth for both serializers.
 */
export function outlinePrepForProject(project: FontMakerProject): OutlinePrepConfig {
  return { ...DEFAULT_OUTLINE_PREP, writingMode: writingModeOf(project) }
}

/**
 * Per-character outline payload shared by the OTF (opentype.js) and TTF
 * (builder/ttf.ts) serializers: LANE-W2-TTF requires both to consume
 * IDENTICAL geometry.
 */
export type PreparedGlyph = {
  char: string
  /** Mapped codepoint (>= 0x20; below 0x20 never maps). */
  codepoint: number
  /** Glyph name: uniXXXX upper hex. */
  name: string
  /** Primary variant has ink (false -> empty outline, advance 0). */
  hasInk: boolean
  /** Advance width as a fraction of the em (em units * emSize == font units). */
  advanceWidthEm: number
  /** Integer advance width in font units (what hmtx/OTF write). */
  advanceWidthUnits: number
  /** Left side bearing in font units (the spacing pad). */
  leftSideBearingUnits: number
  /** Ink box in the baseline-referenced font frame; null without ink. */
  inkBoxUnits: { xMin: number; yMin: number; xMax: number; yMax: number } | null
  /**
   * Outline commands in the baseline-referenced glyph frame (y-up,
   * baseline row at y == 0), named coordinate fields, starting with M and
   * ending on the M coordinate (closed implicitly). Outer contours
   * clockwise, holes counter-clockwise (TrueType convention).
   */
  outlines: SmoothCommand[]
}

/**
 * Trace/simplify/smooth/map every PRIMARY glyph variant of `records` into
 * font-space outline commands, computing advances and ink boxes. Pure:
 * no opentype.js, no dependencies beyond trace.ts, so both serializers
 * can consume the payload safely.
 */
export function prepareGlyphOutlines(
  records: readonly ScannedGlyph[],
  config: OutlinePrepConfig = DEFAULT_OUTLINE_PREP,
): PreparedGlyph[] {
  // unique mappable chars, ordered by codepoint
  const charSet = new Map<string, number>()
  for (const glyph of records) {
    const code = glyph.unicodePoint
    if (code < 0x20) continue
    charSet.set(glyph.char, code)
  }
  const chars = [...charSet.entries()].sort((a, b) => a[1] - b[1])

  const out: PreparedGlyph[] = []
  for (const [char, code] of chars) {
    const glyph = primaryVariantFor(char, records)!
    const name = `uni${code.toString(16).toUpperCase().padStart(4, '0')}`

    if (!bitmapHasInk(glyph.bitmap, 1)) {
      // empty glyph failsafe: empty outline, advance 0, still in cmap
      out.push({
        char,
        codepoint: code,
        name,
        hasInk: false,
        advanceWidthEm: 0,
        advanceWidthUnits: 0,
        leftSideBearingUnits: 0,
        inkBoxUnits: null,
        outlines: [],
      })
      continue
    }

    out.push(prepInkedRecord(glyph, code, name, config))
  }
  return out
}

// --- font assembly -----------------------------------------------------

export type BuiltFont = {
  bytes: ArrayBuffer
  meta: {
    glyphCount: number
    familyName: string
    missingChars: string[]
    /** W2-RAND: sidecar contract emitted for multi-variant projects. */
    glyphMap: GlyphMapInfo
    /** Number of non-primary variant glyphs actually embedded at PUA slots. */
    variantGlyphCount: number
    /**
     * W2-LIGA: number of ligature glyphs actually embedded at PUA slots
     * (equals the sidecar ligaturePua entry count; stale/uninked ligatures
     * keep only a reserved slot and are not embedded).
     */
    ligatureGlyphCount: number
  }
}

/** Characters below 0x20 never map into the font. */
function primaryVariantFor(char: string, glyphs: readonly ScannedGlyph[]): ScannedGlyph | null {
  const forChar = glyphs.filter((g) => g.char === char)
  if (forChar.length === 0) return null
  return forChar.find((g) => g.primary) ?? forChar[0]!
}

/**
 * W2 merge (RAND x TTF): the glyph placement pipeline shared by primary
 * chars and PUA variant embeds — one geometry source for both serializers.
 * Traces, winds and maps one inked record's bitmap into the em box payload
 * (PreparedGlyph, codepoint included). Pure: no opentype.js, no deps
 * beyond trace.ts, so the OTF and TTF builders consume it identically.
 */
function prepInkedRecord(
  record: ScannedGlyph,
  codepoint: number,
  name: string,
  config: OutlinePrepConfig,
): PreparedGlyph {
  const mode = config.writingMode ?? 'outline'
  const bbox = inkBoundingBox(record.bitmap, config.threshold)!
  const px2em = config.emSize / record.bitmap.height
  const baselineRowUnits = record.baselineFrac * config.emSize
  const pad = config.spacingEms * config.emSize
  const inkWidthUnits = (bbox.maxX - bbox.minX) * px2em
  const advance = Math.round(inkWidthUnits + 2 * pad)

  const outlines: SmoothCommand[] = []
  if (mode === 'single-line') {
    // W2-STROKE: glyphs are centerline strokes encoded as TRUE degenerate
    // (zero-area) closed contours: M p0 .. L pn, the same vertices retraced
    // back to p0. The full retrace makes the STORED signed area exactly 0
    // (glyf stores contours implicitly closed; fontTools-verified per the
    // w2-stroke evidence) and the plotter engines collapse each such
    // retrace to ONE open pen stroke. No explicit Z in the shared stream —
    // the TTF serializer splits contours at M and closes implicitly, the
    // CFF path relies on implicit closure, same as the outline mode.
    for (const stroke of traceStrokeCenterlines(record.bitmap, {
      threshold: config.threshold,
      simplifyTolerancePx: CENTERLINE_SIMPLIFY_TOLERANCE_PX,
      minSpurLengthPx: CENTERLINE_SPUR_LIMIT_PX,
      smoothing: CENTERLINE_SMOOTHING,
    }).strokes) {
      const mapped = stroke.points.map((point) => ({
        x: pad + (point.x - bbox.minX) * px2em,
        y: baselineRowUnits - point.y * px2em,
      }))
      if (mapped.length === 0) continue
      const first = mapped[0]!
      outlines.push({ type: 'M', x: first.x, y: first.y })
      for (let i = 1; i < mapped.length; i += 1) {
        const point = mapped[i]!
        outlines.push({ type: 'L', x: point.x, y: point.y })
      }
      for (let i = mapped.length - 2; i >= 1; i -= 1) {
        const point = mapped[i]!
        outlines.push({ type: 'L', x: point.x, y: point.y })
      }
      outlines.push({ type: 'L', x: first.x, y: first.y })
    }
  } else {
    for (const contour of traceInkMask(record.bitmap, {
      threshold: config.threshold,
      simplifyTolerancePx: config.simplifyTolerancePx,
      includeHoles: true,
    })) {
      const points = simplifyContour(contour.points, 0)
      // W3-SMOOTH: clamp Catmull-Rom overshoot into the ink box inflated by
      // the upstream simplify tolerance (rationale in trace.ts
      // SmoothClampBox). The box here is the glyph's ink pixel envelope
      // (minX..maxX with maxX = last ink sample + 1, exactly the frame
      // inkBoundingBox reports), in bitmap pixels; the clamp is a no-op on
      // the traced vertices and only trims spline control points, so C
      // anchors and vertex order are untouched.
      const smoothed = smoothContour(points, config.smoothness, {
        xMin: bbox.minX,
        yMin: bbox.minY,
        xMax: bbox.maxX,
        yMax: bbox.maxY,
        tolerancePx: config.simplifyTolerancePx,
      })
      const mapped = mapCommands(smoothed, (x, y) => ({
        x: pad + (x - bbox.minX) * px2em,
        y: baselineRowUnits - y * px2em,
      }))
      for (const cmd of mapped) outlines.push(cmd)
    }
  }

  // ink box from the outline extremes (includes curve control points,
  // mirroring opentype.js Path.getBoundingBox semantics). A single-line
  // record whose bitmap has ink but yields no strokes collapses to the
  // empty-glyph failsafe shape, matching wave-1 semantics.
  if (outlines.length === 0) {
    return {
      char: record.char,
      codepoint,
      name,
      hasInk: false,
      advanceWidthEm: 0,
      advanceWidthUnits: 0,
      leftSideBearingUnits: 0,
      inkBoxUnits: null,
      outlines,
    }
  }

  let xMin = Infinity
  let yMin = Infinity
  let xMax = -Infinity
  let yMax = -Infinity
  for (const cmd of outlines) {
    const xs = cmd.type === 'M' || cmd.type === 'L'
      ? [cmd.x]
      : cmd.type === 'Q' ? [cmd.x1, cmd.x] : [cmd.x1, cmd.x2, cmd.x]
    const ys = cmd.type === 'M' || cmd.type === 'L'
      ? [cmd.y]
      : cmd.type === 'Q' ? [cmd.y1, cmd.y] : [cmd.y1, cmd.y2, cmd.y]
    for (const x of xs) {
      if (x < xMin) xMin = x
      if (x > xMax) xMax = x
    }
    for (const y of ys) {
      if (y < yMin) yMin = y
      if (y > yMax) yMax = y
    }
  }

  return {
    char: record.char,
    codepoint,
    name,
    hasInk: true,
    advanceWidthEm: advance / config.emSize,
    advanceWidthUnits: advance,
    leftSideBearingUnits: Math.round(pad),
    inkBoxUnits: { xMin, yMin, xMax, yMax },
    outlines,
  }
}

function inkBoundingBox(
  bitmap: ScannedGlyph['bitmap'],
  threshold: number,
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let y = 0; y < bitmap.height; y += 1) {
    for (let x = 0; x < bitmap.width; x += 1) {
      if (bitmap.data[y * bitmap.width + x] < threshold) continue
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x + 1 > maxX) maxX = x + 1
      if (y + 1 > maxY) maxY = y + 1
    }
  }
  if (minX === Infinity) return null
  return { minX, minY, maxX, maxY }
}

/**
 * Build the handwriting font for the PRIMARY variant of every mappable
 * character (codepoint >= 0x20) in the project, as an OpenType/CFF
 * container (OTTO) via opentype.js.
 *
 * Placement contract (unit-tested):
 * - em 1000 units == cellHeightMm of the source template, so visual
 *   proportions match the writing sheet; the glyph bitmap is expected to
 *   span the full scanned cell height (FM-SCAN contract)
 * - vertical (baseline-referenced frame): every traced vertex is mapped with
 *   y = (baselineFrac - bitmapRowFrac) * EM_SIZE, so the glyph's baseline
 *   guide row is font y == 0; ink above it is positive, ink below it
 *   (descenders) stays negative
 * - horizontal: advance = ink bbox width + 2 * BASE_SPACING_EMS (60 units
 *   each side at em 1000)
 * - no-ink glyphs emit an empty outline (".notdef-like failsafe") but still
 *   map in cmap with advance 0 and are reported in meta.missingChars
 */
/**
 * W2 merge (RAND + STROKE + LIGA): deterministic PUA allocation + sidecar +
 * inked variant outlines AND ligature glyph embeds, shared verbatim by the
 * OTF and TTF builders (one allocation, one sidecar, one writing mode - both
 * containers carry the identical glyph set).
 *
 * W2-LIGA: only NON-ligature records feed the variant slot walk; the ligature
 * defs (one per `project.ligatures` entry, undefined reads as empty) are
 * handed to the SAME allocator, which claims their slots deterministically
 * after the variants (sequences lexicographic). A ligature is embedded when
 * its cloned 'liga' glyph record exists, is stale-free (isStaleLigature) and
 * carries ink; otherwise the slot stays reserved but neither font nor sidecar
 * lists it - the engine's per-ligature glyph check therefore drops it.
 */
function prepareVariantEmbeds(project: FontMakerProject): {
  allocation: PuaAllocation
  sidecar: GlyphMapInfo
  entries: PreparedGlyph[]
  ligatureEntries: PreparedGlyph[]
} {
  const prep = outlinePrepForProject(project)
  const plainRecords = project.glyphs.filter((record) => !isLigatureGlyphRecord(record))
  const ligatureDefs: LigatureDef[] = ligaturesOf(project)
  const allocation = allocateGlyphMapSlots(
    plainRecords,
    ligatureDefs.map((def) => ({ sequence: def.sequence, glyphSequence: [...def.sequence] })),
  )
  // A def is EMBEDDED only when its clone record is fresh (not stale) and inked.
  const ligatureGlyphOf = (def: LigatureDef): ScannedGlyph | null => {
    if (isStaleLigature(def, project.glyphs)) return null
    const clone = project.glyphs.find((candidate) => candidate.id === def.fromGlyphRecordId)
    if (!clone || !bitmapHasInk(clone.bitmap, 1)) return null
    return clone
  }
  const sidecar = buildGlyphMapSidecar(
    sanitizeFamilyName(project.name),
    project.id, // replaced by the generated FontAsset id when persisted (see ExportStage)
    plainRecords,
    allocation,
    // only inked variants are actually embedded into the font
    (record) => bitmapHasInk(record.bitmap, 1),
    // only fresh + inked ligatures are actually embedded into the font
    (sequence) => {
      const def = ligatureDefs.find((candidate) => candidate.sequence === sequence)
      return def !== undefined && ligatureGlyphOf(def) !== null
    },
  )
  const entries: PreparedGlyph[] = []
  for (const [key, pua] of allocation.variantPua) {
    const char = key.slice(0, key.lastIndexOf(':'))
    const variantIndex = Number(key.slice(key.lastIndexOf(':') + 1))
    const record = project.glyphs.find(
      (candidate) => candidate.char === char && candidate.variantIndex === variantIndex,
    )
    if (!record || !bitmapHasInk(record.bitmap, 1)) continue
    entries.push(prepInkedRecord(record, pua, `uni${pua.toString(16).toUpperCase().padStart(4, '0')}`, prep))
  }
  const ligatureEntries: PreparedGlyph[] = []
  for (const [sequence, pua] of allocation.ligaturePua) {
    const def = ligatureDefs.find((candidate) => candidate.sequence === sequence)
    const clone = def === undefined ? null : ligatureGlyphOf(def)
    if (!clone) continue
    ligatureEntries.push(prepInkedRecord(clone, pua, `uni${pua.toString(16).toUpperCase().padStart(4, '0')}`, prep))
  }
  return { allocation, sidecar, entries, ligatureEntries }
}

export function buildHandwritingFont(project: FontMakerProject): BuiltFont {
  const family = sanitizeFamilyName(project.name)
  const { ascender, descender } = deriveFontMetrics(project.templateConfig.guides)
  const prep = outlinePrepForProject(project)
  const prepared = prepareGlyphOutlines(project.glyphs, prep)

  const glyphs: opentype.Glyph[] = [
    // gid 0: .notdef with an empty outline; never referenced by cmap
    new opentype.Glyph({
      name: '.notdef',
      path: new opentype.Path(),
      advanceWidth: 0,
    }),
  ]

  const missingChars: string[] = []

  for (const entry of prepared) {
    const path = new opentype.Path()
    // same command payload the TTF serializer consumes (SmoothCommand is the
    // PathCommand union minus Z; the prep never emits Z)
    path.commands = entry.outlines as unknown as opentype.PathCommand[]

    glyphs.push(new opentype.Glyph({
      name: entry.name,
      unicode: entry.codepoint,
      unicodes: [entry.codepoint],
      path,
      advanceWidth: entry.advanceWidthUnits,
      leftSideBearing: entry.leftSideBearingUnits,
    }))

    if (!entry.hasInk) missingChars.push(entry.char)
  }

  // --- W2 merge (RAND): embed EVERY inked non-primary variant at its
  // deterministic PUA cmap slot (same pipeline as primaries). Primary
  // codepoints and slots never collide (allocator skips real codepoints);
  // over-capacity surfaces as the typed PuaCapacityError. The TTF builder
  // consumes the identical embeds (see prepareVariantEmbeds).
  const variants = prepareVariantEmbeds(project)
  for (const entry of [...variants.entries, ...variants.ligatureEntries]) {
    const path = new opentype.Path()
    path.commands = entry.outlines as unknown as opentype.PathCommand[]

    glyphs.push(new opentype.Glyph({
      name: entry.name,
      unicode: entry.codepoint,
      unicodes: [entry.codepoint],
      path,
      advanceWidth: entry.advanceWidthUnits,
      leftSideBearing: entry.leftSideBearingUnits,
    }))
  }

  const font = new opentype.Font({
    familyName: family,
    styleName: SUBFAMILY,
    unitsPerEm: EM_SIZE,
    ascender,
    descender,
    createdTimestamp: project.updatedAt,
    fullName: `${family} ${SUBFAMILY}`,
    postScriptName: `${family.replace(/\s+/g, '')}-${SUBFAMILY}`,
    version: VERSION,
    copyright: COPYRIGHT,
    manufacturer: MANUFACTURER,
    description: 'Handwriting font built from traced scanned glyph bitmaps.',
    glyphs,
  })

  const bytes = font.toArrayBuffer()

  return {
    bytes,
    meta: {
      glyphCount: prepared.length,
      familyName: family,
      missingChars,
      /** W2 merge (RAND): sidecar contract emitted for the multi-variant project. */
      glyphMap: variants.sidecar,
      /** Non-primary variant glyphs actually embedded at PUA slots. */
      variantGlyphCount: variants.entries.length,
      /** W2-LIGA: ligature glyphs actually embedded at PUA slots. */
      ligatureGlyphCount: variants.ligatureEntries.length,
    },
  }
}

/**
 * Build the same handwriting font as a TRUE-GLYPH TTF container using the
 * hand-rolled zero-dependency serializer (builder/ttf.ts) — same shared
 * outline prep, same frame, same advances/metrics as buildHandwritingFont.
 * Throws a typed FontBuildError on empty projects instead of emitting a
 * corrupt file.
 */
export function buildHandwritingFontTtf(project: FontMakerProject): BuiltFont {
  const family = sanitizeFamilyName(project.name)
  const { ascender, descender } = deriveFontMetrics(project.templateConfig.guides)
  const prep = outlinePrepForProject(project)
  const prepared = prepareGlyphOutlines(project.glyphs, prep)
  // W2 merge (RAND): identical variant embeds in the TTF container as well.
  const variants = prepareVariantEmbeds(project)

  if (prepared.length === 0) {
    throw new FontBuildError(
      `Project "${project.name}" has no mappable characters; nothing to build a .ttf from.`,
    )
  }

  const missingChars = prepared.filter((entry) => !entry.hasInk).map((entry) => entry.char)

  const glyphs: TtfGlyphSpec[] = [
    { name: '.notdef', codepoint: null, advanceWidth: 0, leftSideBearing: 0, outlines: [] },
    ...prepared.map((entry) => ({
      name: entry.name,
      codepoint: entry.codepoint,
      advanceWidth: entry.advanceWidthUnits,
      leftSideBearing: entry.leftSideBearingUnits,
      outlines: entry.outlines,
    })),
    // W2 merge (RAND): PUA variant glyphs, same slots + sidecar as the OTF.
    ...variants.entries.map((entry) => ({
      name: entry.name,
      codepoint: entry.codepoint,
      advanceWidth: entry.advanceWidthUnits,
      leftSideBearing: entry.leftSideBearingUnits,
      outlines: entry.outlines,
    })),
    // W2 merge (LIGA): ligature glyphs at their allocator PUA slots — the
    // identical embeds the OTF builder carries.
    ...variants.ligatureEntries.map((entry) => ({
      name: entry.name,
      codepoint: entry.codepoint,
      advanceWidth: entry.advanceWidthUnits,
      leftSideBearing: entry.leftSideBearingUnits,
      outlines: entry.outlines,
    })),
  ]

  const spec: TtfFontSpec = {
    unitsPerEm: EM_SIZE,
    ascender,
    descender,
    lineGap: 0,
    createdAtMs: project.updatedAt,
    names: {
      copyright: COPYRIGHT,
      familyName: family,
      subfamilyName: SUBFAMILY,
      uniqueId: `${family}-${SUBFAMILY}; TraceForge Font Maker`,
      fullName: `${family} ${SUBFAMILY}`,
      versionString: VERSION,
      postScriptName: `${family.replace(/\s+/g, '')}-${SUBFAMILY}`,
      manufacturer: MANUFACTURER,
    },
    glyphs,
  }

  const bytes = buildTrueTypeFont(spec)

  return {
    bytes,
    meta: {
      glyphCount: prepared.length,
      familyName: family,
      missingChars,
      glyphMap: variants.sidecar,
      variantGlyphCount: variants.entries.length,
      ligatureGlyphCount: variants.ligatureEntries.length,
    },
  }
}

function mapCommands(
  commands: SmoothCommand[],
  transform: (x: number, y: number) => TracePoint,
): SmoothCommand[] {
  const out: SmoothCommand[] = []
  for (const cmd of commands) {
    if (cmd.type === 'M' || cmd.type === 'L') {
      const p = transform(cmd.x, cmd.y)
      out.push(cmd.type === 'M'
        ? { type: 'M' as const, x: p.x, y: p.y }
        : { type: 'L' as const, x: p.x, y: p.y })
    } else if (cmd.type === 'C') {
      const c1 = transform(cmd.x1, cmd.y1)
      const c2 = transform(cmd.x2, cmd.y2)
      const p = transform(cmd.x, cmd.y)
      out.push({
        type: 'C',
        x1: c1.x,
        y1: c1.y,
        x2: c2.x,
        y2: c2.y,
        x: p.x,
        y: p.y,
      })
    } else if (cmd.type === 'Q') {
      const c1 = transform(cmd.x1, cmd.y1)
      const p = transform(cmd.x, cmd.y)
      out.push({ type: 'Q', x1: c1.x, y1: c1.y, x: p.x, y: p.y })
    }
    // 'Z' commands are never emitted by smoothContour; skip anything else.
  }
  return out
}
