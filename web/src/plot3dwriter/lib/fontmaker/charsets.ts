// Kit query / filter API over the generated charsetsData.ts catalog.
//
// Charset semantics: a kit with `ranges` is range-authoritative (its `chars`
// array keeps extra Calligraphr fold-in bookkeeping, but the expanded range is
// the contract so kit totals stay arithmetically checkable); a kit without
// ranges is char-authored. Range expansion is START..END inclusive and skips
// surrogates, 0x7F (DEL) and C0 control characters so every emitted item is a
// usable single-codepoint glyph.
import { CHARSET_GROUPS } from './charsetsData'
import type { CharsetGroup, CharsetKit } from './charsetsData'

function groupsByOrder(): CharsetGroup[] {
  return [...CHARSET_GROUPS].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

/** All script groups in catalog order. */
export function listGroups(): CharsetGroup[] {
  return groupsByOrder()
}

/** Kits of one group (forgiving lookup by group id), in kit order. */
export function kitsForGroup(groupId: string): CharsetKit[] {
  const group = CHARSET_GROUPS.find((entry) => entry.id === groupId)
  if (!group) return []
  return [...group.kits].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

/**
 * Expand one inclusive codepoint range, skipping surrogates, DEL and C0
 * controls, so every emitted item is a usable single-codepoint BMP glyph (or a
 * real astral print char when the range reaches beyond U+FFFF).
 */
function expandRange(start: number, end: number): string[] {
  const out: string[] = []
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  for (let code = lo; code <= hi; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue // surrogates
    if (code === 0x7f) continue // DEL
    if (code < 0x20) continue // C0 control range
    out.push(String.fromCodePoint(code))
  }
  return out
}

/** The usable characters of one kit (ranges expanded when present). */
export function kitChars(kit: CharsetKit): string[] {
  if (kit.ranges && kit.ranges.length > 0) {
    return kit.ranges.flatMap((pair) => expandRange(pair[0], pair[1]))
  }
  return kit.chars
}

function allKits(): Map<string, { kit: CharsetKit; group: CharsetGroup }> {
  const map = new Map<string, { kit: CharsetKit; group: CharsetGroup }>()
  for (const group of CHARSET_GROUPS) {
    for (const kit of group.kits) map.set(kit.id, { kit, group })
  }
  return map
}

/**
 * Ordered, deduped character list for a kit selection plus optional extra
 * hand-typed characters. Insertion order follows the kit order given, then the
 * extras; duplicates keep their first position.
 */
export function charsForSelection(kitIds: string[], extraChars: string[] = []): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const kits = allKits()
  for (const kitId of kitIds) {
    const entry = kits.get(kitId)
    if (!entry) continue
    for (const char of kitChars(entry.kit)) {
      if (seen.has(char)) continue
      seen.add(char)
      out.push(char)
    }
  }
  for (const char of extraChars) {
    if (seen.has(char)) continue
    seen.add(char)
    out.push(char)
  }
  return out
}

/** Selection statistics used by the S2 template screen. */
export function buildSelectionStats(
  kitIds: string[],
  extraChars: string[] = [],
): { totalChars: number; chars: string[] } {
  const chars = charsForSelection(kitIds, extraChars)
  return { totalChars: chars.length, chars }
}
