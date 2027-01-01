/**
 * Template insert plumbing (lane rt-ui). Pure document transforms that map
 * render-endpoint entities into the editor document: entity ids and layerIds
 * are kept verbatim (entities land ON the returned l-frame / l-titleblock /
 * l-annotation layers, never re-assigned to existing layers), and template
 * layers that are absent from the current document are registered so the
 * existing layer-visibility / selection code paths accept them.
 *
 * Callers commit through useDocumentEditor().update — the optimistic document
 * PUT with history (undoable, 409-safe). No bespoke mutation path.
 */
import type { Entity, Layer } from '../api/types'
import { addEntities } from './documentSession'
import type { TraceDoc } from './documentSession'

const TEMPLATE_LAYER_KIND: Record<string, Layer['kind']> = {
  'l-frame': 'annotation',
  'l-titleblock': 'annotation',
  'l-annotation': 'annotation',
}

const TEMPLATE_LAYER_NAMES: Record<string, string> = {
  'l-frame': 'Frame',
  'l-titleblock': 'Title block',
  'l-annotation': 'Annotations',
}

const FALLBACK_TEMPLATE_KIND: Layer['kind'] = 'annotation'

/** Kind for a returned template layer (annotation styling drives the viewport). */
export function templateLayerKind(layerId: string): Layer['kind'] {
  return TEMPLATE_LAYER_KIND[layerId] ?? FALLBACK_TEMPLATE_KIND
}

function templateLayerName(layerId: string): string {
  return TEMPLATE_LAYER_NAMES[layerId] ?? layerId
}

function templateLayer(layerId: string): Layer {
  return {
    id: layerId,
    name: templateLayerName(layerId),
    kind: templateLayerKind(layerId),
    visible: true,
    exportable: true,
    locked: false,
  }
}

/** Local-suffix rename for a colliding native id (`line-1` → `line-1~i2`). */
export function uniqueTemplateId(entityId: string, taken: Set<string>): string {
  const match = /^(.*?)(~i(\d+))?$/.exec(entityId)
  const stem = match?.[1] ?? entityId
  // Start at 2: a collision means "1" is already occupied by the native id.
  for (let n = 2; n < Number.MAX_SAFE_INTEGER; n += 1) {
    const candidate = `${stem}~i${n}`
    if (!taken.has(candidate)) {
      return candidate
    }
  }
  return `${stem}-${Date.now()}`
}

/**
 * Pure insert transform: append the returned entities (native ids + layerIds
 * kept verbatim; collisions get a local `~i<n>` suffix instead of renumbers)
 * and register any returned template layer missing from the document.
 */
export function insertTemplateEntities(doc: TraceDoc, entities: Entity[]): TraceDoc {
  const returned = entities.filter((entity) => entity && typeof entity === 'object')
  if (returned.length === 0) {
    return doc
  }

  const layerIds = new Set(doc.layers.map((layer) => layer.id))
  const missingLayers = new Map<string, Layer>()
  const taken = new Set(doc.entities.map((entity) => entity.id))

  const staged = returned.map((raw) => {
    const entity: Entity = { ...raw }
    const layerId = entity.layerId ?? null
    if (layerId && !layerIds.has(layerId) && !missingLayers.has(layerId)) {
      missingLayers.set(layerId, templateLayer(layerId))
    }
    if (taken.has(entity.id)) {
      const localId = uniqueTemplateId(entity.id, taken)
      entity.id = localId
    }
    // Native ids stay unique after the staged pass too.
    taken.add(entity.id)
    return entity
  })

  let next = addEntities(doc, staged)
  if (missingLayers.size > 0) {
    next = { ...next, layers: [...next.layers, ...missingLayers.values()] }
  }
  return next
}
