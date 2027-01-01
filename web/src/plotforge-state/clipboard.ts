/**
 * Copy/paste (SPEC §7) for the editor selection. Clipboard entries are plain
 * entity snapshots; paste clones them with fresh stable ids at a +5 mm/+5 mm
 * offset.
 *
 * Constraints are intentionally NOT copied: pasted clones get new ids, so
 * carrying `constraints` references would either dangle (resolver drop) or
 * silently re-constrain unrelated geometry. Re-join / re-constrain pasted
 * geometry explicitly with the Join tool / constraints panel when needed.
 */
import type { Entity, Geometry } from '../api/types'
import { addEntities, nextId, type TraceDoc } from './documentSession'

/** Paste offset applied to every clipboard entity (drawing mm). */
export const PASTE_OFFSET_MM = 5

/** Snapshot of the selected entities for the clipboard (geometry + metadata). */
export function copyEntities(entities: Entity[], ids: string[]): Entity[] {
  const selected = new Set(ids)
  return entities
    .filter((entity) => selected.has(entity.id))
    .map((entity) => ({ ...entity, geometry: { ...entity.geometry } }))
}

// local translate (same shape as documentSession/tools/operations copies —
// kept local to avoid cross-layer circular imports)
function translateGeometry(geometry: Geometry, dx: number, dy: number): Geometry {
  switch (geometry.type) {
    case 'point':
      return { ...geometry, x: geometry.x + dx, y: geometry.y + dy }
    case 'line':
      return { ...geometry, x1: geometry.x1 + dx, y1: geometry.y1 + dy, x2: geometry.x2 + dx, y2: geometry.y2 + dy }
    case 'circle':
      return { ...geometry, cx: geometry.cx + dx, cy: geometry.cy + dy }
    case 'arc':
      return { ...geometry, cx: geometry.cx + dx, cy: geometry.cy + dy }
    case 'ellipse':
      return { ...geometry, cx: geometry.cx + dx, cy: geometry.cy + dy }
    case 'polyline':
    case 'spline':
      return { ...geometry, points: geometry.points.map(([px, py]) => [px + dx, py + dy]) }
    case 'text':
      return { ...geometry, x: geometry.x + dx, y: geometry.y + dy }
    default:
      return geometry
  }
}

/**
 * Paste clipboard entities into the document: new stable ids (per-type
 * sequence), +offset mm position, pending review, manual provenance.
 * Constraints are not copied — see module docstring.
 */
export function pasteEntities(
  doc: TraceDoc,
  clipboard: Entity[],
  offsetDx = PASTE_OFFSET_MM,
  offsetDy = PASTE_OFFSET_MM,
): { doc: TraceDoc; newIds: string[] } {
  const clones: Entity[] = []
  for (const entry of clipboard) {
    const cloneId = nextId({ ...doc, entities: [...doc.entities, ...clones] }, entry.type)
    clones.push({
      ...entry,
      id: cloneId,
      geometry: translateGeometry(entry.geometry, offsetDx, offsetDy),
      reviewStatus: 'pending',
      provenance: { origin: 'user', edited: false, editedHistory: ['paste'] },
    })
  }
  return { doc: addEntities(doc, clones), newIds: clones.map((clone) => clone.id) }
}
