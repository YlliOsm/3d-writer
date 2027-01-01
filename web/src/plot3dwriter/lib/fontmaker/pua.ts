// W2-RAND: deterministic PUA allocator + glyphMap sidecar contract.
//
// Scanned handwriting characters may carry MULTIPLE traced variants. The
// primary variant is embedded at the char's real codepoint; every extra
// variant is embedded at a slot from the BMP Private Use Area (0xE000..
// 0xF8FF, 6400 slots). The allocator is fully deterministic so both the
// built font and the glyphMap sidecar stay byte-stable across rebuilds and
// machine restarts.
//
// Allocation order (frozen contract, W2-LIGA consumes it):
//   1. chars ascending codepoint, within a char variants ascending
//      variantIndex (variantIndex 0 == primary, NEVER allocated a slot)
//   2. ligature sequences lexicographic
// Every slot is the first free codepoint from 0xE000 upward; "free" means
// not used in this allocation AND not a primary codepoint of any record
// (a project may itself scan PUA chars - those stay untouched). The zone
// cap is a typed error: over-capacity never silently truncates and never
// leaves partially colliding slots.

import type { ScannedGlyph } from './types'
import type { GlyphMapInfo } from '../../types'

export const PUA_ZONE_START = 0xe000
export const PUA_ZONE_END = 0xf8ff
export const PUA_ZONE_SIZE = PUA_ZONE_END - PUA_ZONE_START + 1 // 6400 slots

/**
 * Key of a variant allocation inside the returned map: `<char>:<variantIndex>`
 * (variantIndex >= 1; the primary stays at its real codepoint).
 */
export function variantPuaKey(char: string, variantIndex: number): string {
  return `${char}:${variantIndex}`
}

/** Typed over-capacity error, displayable in the S5 export summary. */
export class PuaCapacityError extends Error {
  readonly neededSlots: number
  readonly freeSlots: number

  constructor(neededSlots: number, freeSlots: number) {
    super(
      `PUA over-capacity: ${neededSlots} slots needed but only ${freeSlots} free in ` +
        `0x${PUA_ZONE_START.toString(16)}..0x${PUA_ZONE_END.toString(16)}. ` +
        'Reduce the number of scanned variants or ligatures before building the font.',
    )
    this.name = 'PuaCapacityError'
    this.neededSlots = neededSlots
    this.freeSlots = freeSlots
  }
}

export type PuaLigatureDef = {
  sequence: string
  /** Glyphs to expand into at plot time (W2-LIGA decides semantics). */
  glyphSequence: string[]
}

export type PuaAllocation = {
  /** '<char>:<variantIndex>' -> PUA codepoint (variantIndex >= 1). */
  variantPua: Map<string, number>
  /** ligature sequence -> PUA codepoint. */
  ligaturePua: Map<string, number>
}

/**
 * Collect the codepoints already taken by primary variants; the allocator
 * never reuses a real codepoint, including PUA chars the project scans as
 * stand-alone characters.
 */
export function collectPrimaryCodepoints(records: readonly ScannedGlyph[]): Set<number> {
  const primary = new Set<number>()
  for (const record of records) {
    primary.add(record.unicodePoint)
  }
  return primary
}

/**
 * Deterministically allocate one PUA slot per non-primary variant record,
 * then one per ligature def. Throws PuaCapacityError when the BMP PUA zone
 * cannot hold every item (allocation aborts; no partial result).
 */
export function allocateGlyphMapSlots(
  records: readonly ScannedGlyph[],
  ligatureDefs: readonly PuaLigatureDef[] = [],
): PuaAllocation {
  const primaryCodepoints = collectPrimaryCodepoints(records)

  // Sort: chars ascending codepoint, variants ascending variantIndex; only
  // non-primary records take a slot (variantIndex 0 is the embedded primary).
  const variantRecords = records
    .filter((record) => record.variantIndex >= 1)
    .sort((left, right) => {
      if (left.unicodePoint !== right.unicodePoint) {
        return left.unicodePoint - right.unicodePoint
      }
      return left.variantIndex - right.variantIndex
    })

  const neededSlots = variantRecords.length + ligatureDefs.length
  const freeSlots = PUA_ZONE_SIZE - [...primaryCodepoints]
    .filter((code) => code >= PUA_ZONE_START && code <= PUA_ZONE_END)
    .length
  if (neededSlots > freeSlots) {
    throw new PuaCapacityError(neededSlots, freeSlots)
  }

  const used = new Set<number>(primaryCodepoints)
  const variantPua = new Map<string, number>()
  let next = PUA_ZONE_START

  function claimSlot(): number {
    while (next <= PUA_ZONE_END) {
      const slot = next
      next += 1
      if (!used.has(slot)) {
        used.add(slot)
        return slot
      }
    }
    // Genuinely unreachable after the capacity check, but keep the failure
    // typed and loud so the zone cap can never degrade into silent errors.
    throw new PuaCapacityError(neededSlots, used.size === neededSlots + 1 ? freeSlots : used.size)
  }

  for (const record of variantRecords) {
    variantPua.set(variantPuaKey(record.char, record.variantIndex), claimSlot())
  }

  const ligaturePua = new Map<string, number>()
  for (const def of [...ligatureDefs].sort((left, right) =>
    left.sequence < right.sequence ? -1 : left.sequence > right.sequence ? 1 : 0,
  )) {
    ligaturePua.set(def.sequence, claimSlot())
  }

  return { variantPua, ligaturePua }
}

/**
 * Assemble the glyphMap sidecar document (format 1) from a completed
 * allocation. `variants` only lists characters that have at least one
 * embedded PUA variant; `count` includes the primary so consumers can pick
 * uniformly across all renderable variants (variant 0 == primary).
 *
 * The optional `include` predicate filters which variant records count as
 * EMBEDDED (buildFont only profiles variants that contain ink into the
 * font); slots still belong to their record, so uninked records keep their
 * allocation but are excluded from the selectable-variant lists.
 */
export function buildGlyphMapSidecar(
  family: string,
  familyId: string,
  records: readonly ScannedGlyph[],
  allocation: PuaAllocation,
  include: (record: ScannedGlyph) => boolean = () => true,
  /**
   * W2-LIGA: which ligature sequences are actually EMBEDDED into the built
   * font. Defaults to `keep all allocated`; buildFont passes a predicate that
   * resolves each def's ligature glyph record, so stale/uninked ligatures
   * keep their reserved slot but disappear from the selectable sidecar (same
   * rule as uninked variants above).
   */
  ligatureInclude: (sequence: string) => boolean = () => true,
): GlyphMapInfo {
  const variants: GlyphMapInfo['variants'] = {}

  // Group embedded variants by their char's primary codepoint.
  for (const record of records) {
    if (record.variantIndex < 1) continue
    if (!allocation.variantPua.has(variantPuaKey(record.char, record.variantIndex))) continue
    if (!include(record)) continue
    const pua = allocation.variantPua.get(variantPuaKey(record.char, record.variantIndex))!
    const key = String(record.unicodePoint)
    const entry = variants[key] ?? { pua: [] as number[], count: 1 }
    entry.pua.push(pua)
    entry.count += 1
    variants[key] = entry
  }

  // Keep pua arrays ordered by ascending slot so the sidecar never depends
  // on record input order.
  for (const entry of Object.values(variants)) {
    entry.pua.sort((left, right) => left - right)
  }

  const ligaturePua: GlyphMapInfo['ligaturePua'] = {}
  for (const [sequence, codepoint] of allocation.ligaturePua) {
    if (!ligatureInclude(sequence)) continue
    ligaturePua[sequence] = [codepoint]
  }

  return {
    family,
    familyId,
    variants,
    ligaturePua,
    format: 1,
  }
}

/** True when at least one entry has more than one selectable variant. */
export function glyphMapHasMultiVariants(glyphMap: GlyphMapInfo): boolean {
  for (const entry of Object.values(glyphMap.variants)) {
    if (entry.count > 1 && entry.pua.length > 0) return true
  }
  return false
}

// --- sidecar persistence (localStorage) --------------------------------

export const GLYPHMAP_SIDECAR_PREFIX = '3dwriter.fontmaker.glyphmap.'

export function glyphMapSidecarKey(familyId: string): string {
  return `${GLYPHMAP_SIDECAR_PREFIX}${familyId}`
}

// --- W3-HARD: sidecar deep validation + sanitize --------------------------
//
// localStorage sidecars are HAND-EDITABLE and can be hand-corrupted: a
// wrong-typed VALUE inside an otherwise well-shaped document used to crash
// BOTH plotter mirrors at plot time (scalar `variants` entry -> TypeError,
// string `ligaturePua` value -> RangeError). The loader must therefore
// deep-validate and SANITIZE, never trust:
// - `variants` values must be a well-shaped GlyphMapVariantEntry: `pua` a
//   non-empty array of finite integers that are valid codepoints
//   (0..0x10FFFF); invalid ENTRIES are dropped (valid sibling keys survive)
// - `ligaturePua` follows the same value shape; sequence keys must be
//   non-empty strings; missing/empty normalizes to {}
// - `family` / `familyId` must be strings (anything else -> '')
// Only `format !== 1` or a non-plain-object `variants` kills the WHOLE
// sidecar (return null). Also: sanitize must never mangle a well-formed
// sidecar - a valid document round-trips deep-equal.

const MAX_UNICODE_CODEPOINT = 0x10ffff

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidCodepointList(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (codepoint) =>
        typeof codepoint === 'number' &&
        Number.isInteger(codepoint) &&
        codepoint >= 0 &&
        codepoint <= MAX_UNICODE_CODEPOINT,
    )
  )
}

/** Deep-validates + sanitizes an untrusted parsed sidecar document, or null. */
export function sanitizeGlyphMapInfo(parsed: unknown): GlyphMapInfo | null {
  if (!isPlainObject(parsed)) return null
  if (parsed.format !== 1) return null
  if (!isPlainObject(parsed.variants)) {
    return null
  }

  const variants: GlyphMapInfo['variants'] = {}
  for (const [key, value] of Object.entries(parsed.variants)) {
    if (typeof key !== 'string' || key.length === 0) continue
    if (!isPlainObject(value)) continue
    if (!isValidCodepointList(value.pua)) continue
    // Sanitize a missing/garbage `count` from the documented invariant
    // (count = pua.length + 1) instead of passing an unknown value through.
    const count =
      typeof value.count === 'number' && Number.isInteger(value.count) && value.count >= 1
        ? value.count
        : value.pua.length + 1
    variants[key] = { pua: [...value.pua], count }
  }

  const ligaturePua: GlyphMapInfo['ligaturePua'] = {}
  if (isPlainObject(parsed.ligaturePua)) {
    for (const [key, value] of Object.entries(parsed.ligaturePua)) {
      if (typeof key !== 'string' || key.length === 0) continue
      if (!isValidCodepointList(value)) continue
      ligaturePua[key] = [...value]
    }
  }

  return {
    family: typeof parsed.family === 'string' ? parsed.family : '',
    familyId: typeof parsed.familyId === 'string' ? parsed.familyId : '',
    variants,
    ligaturePua,
    format: 1,
  }
}

/** Validates the parsed JSON against the format-1 contract (deep + sanitize). */
export function loadGlyphMapSidecar(familyId: string | null | undefined): GlyphMapInfo | null {
  if (!familyId) return null
  try {
    const raw = window.localStorage.getItem(glyphMapSidecarKey(familyId))
    if (!raw) return null
    return sanitizeGlyphMapInfo(JSON.parse(raw))
  } catch {
    return null
  }
}

export function saveGlyphMapSidecar(familyId: string, glyphMap: GlyphMapInfo): boolean {
  try {
    window.localStorage.setItem(glyphMapSidecarKey(familyId), JSON.stringify(glyphMap))
    return true
  } catch {
    return false
  }
}

/**
 * W3-HARD: sidecar cleanup on font removal. Deletes the
 * `3dwriter.fontmaker.glyphmap.<familyId>` key for the DELETED font id
 * (the re-export path mints a new id, so it must not be touched).
 * Quota/SecurityError and a sidecar-less font are swallowed to false; true
 * only when the key existed and is now gone.
 */
export function removeGlyphMapSidecar(familyId: string): boolean {
  if (!familyId) return false
  const key = glyphMapSidecarKey(familyId)
  try {
    if (window.localStorage.getItem(key) === null) return false
    window.localStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/** Font ids whose sidecar has at least one multi-variant character. */
export function sidecarHasMultiVariants(familyId: string | null | undefined): boolean {
  const sidecar = loadGlyphMapSidecar(familyId)
  return sidecar !== null && glyphMapHasMultiVariants(sidecar)
}

// --- W2-LIGA: ligature sidecar helpers -----------------------------------

/** True when the sidecar carries at least one embedded ligature sequence. */
export function glyphMapHasLigatures(glyphMap: GlyphMapInfo): boolean {
  return Object.keys(glyphMap.ligaturePua ?? {}).length > 0
}

/** Font ids whose sidecar has at least one embedded ligature sequence. */
export function sidecarHasLigatures(familyId: string | null | undefined): boolean {
  const sidecar = loadGlyphMapSidecar(familyId)
  return sidecar !== null && glyphMapHasLigatures(sidecar)
}

/**
 * W2-LIGA canonical plot-time substitution scan (the plotter.ts mirrors
 * inline the SAME algorithm because the mirror contract pins their import
 * graph): replace every ligature sequence in `text` with its PUA codepoint.
 *
 * Determinism contract (documented + tested):
 * - left-to-right, position-stable: the scan never revisits an index, so the
 *   OUTPUT has the same glyph order guarantees the engine relies on
 * - longest-match-first at every position: at each index the longest
 *   matching sequence wins; compounds like 'ffl' beat 'ff' which beats 'f'
 * - exact-length ties are lexicographic (a same-length tie at the same index
 *   is impossible for distinct sequences, the sort only pins determinism)
 * - a replace never re-scans replaced codepoints, so 'tth' with ligature
 *   'th' yields 't' + <PUA th>: only the FIRST 'th' matches
 */
export function substituteLigaturesInText(
  text: string,
  ligaturePua: GlyphMapInfo['ligaturePua'],
): string {
  const entries: Array<{ codepoint: number; sequence: string }> = []
  for (const sequence of Object.keys(ligaturePua ?? {})) {
    const codepoint = (ligaturePua[sequence] ?? [])[0]
    if (sequence.length > 0 && codepoint !== undefined) {
      entries.push({ sequence, codepoint })
    }
  }
  if (entries.length === 0) {
    return text
  }
  // Longest first; equal lengths lexicographic. Longest-first is what makes
  // the greedy left-to-right scan a longest-match scan at each position.
  entries.sort((left, right) =>
    right.sequence.length - left.sequence.length ||
    (left.sequence < right.sequence ? -1 : left.sequence > right.sequence ? 1 : 0),
  )

  let out = ''
  let index = 0
  while (index < text.length) {
    let matched = false
    for (const { sequence, codepoint } of entries) {
      if (sequence.length <= text.length - index && text.startsWith(sequence, index)) {
        out += String.fromCodePoint(codepoint)
        index += sequence.length
        matched = true
        break
      }
    }
    if (!matched) {
      out += text[index]!
      index += 1
    }
  }
  return out
}

// --- deterministic position hash ---------------------------------------
//
// The plot engine selects a variant per GLYPH POSITION, not per drawing
// order: mulberry32(hash(seed, lineIndex, glyphIndex))() -> [0, 1). Editing
// text upstream (inserting/deleting glyphs on an EARLIER line or glyph)
// reshuffles only the glyphs after it by design, but a glyph's own pick
// never depends on a global sequence counter, so later glyphs keep their
// picks when content is edited upstream of them. This module is the
// canonical implementation; the two byte-identical plotter mirrors inline
// the same math (see buildFont.ts note) because the mirror contract pins
// their import graph.

export function hashGlyphPosition(seed: number, lineIndex: number, glyphIndex: number): number {
  let h = (seed ^ 0x9e3779b9) >>> 0
  h = Math.imul(h ^ (lineIndex >>> 0), 0xc2b2ae35) >>> 0
  h = Math.imul(h >>> 15, 0x27d4eb2f) >>> 0
  h = Math.imul(h ^ (glyphIndex >>> 0), 0x85ebca77) >>> 0
  return (h ^ (h >>> 13)) >>> 0
}

export function mulberry32(state: number): () => number {
  let a = state >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const DEFAULT_VARIANT_SEED = 7

/** Uniform pick in 0..count-1 (0 = primary). Deterministic per position. */
export function pickVariantByPosition(
  count: number,
  seed: number,
  lineIndex: number,
  glyphIndex: number,
): number {
  const roll = mulberry32(hashGlyphPosition(seed, lineIndex, glyphIndex))()
  return Math.min(count - 1, Math.floor(roll * count))
}
