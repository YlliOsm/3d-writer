/**
 * Pointer tool controller (lane F2): routes viewport pointer events through
 * the active tool — select/move/handle-drag with snapping, and add-line /
 * add-circle / add-arc drag creation with preview + snap markers. Rotate is
 * intentionally only available as numeric input (SPEC §7 "drag is never the
 * only edit path"); keyboard shortcuts (V/L/C/A, Del, Esc) live here too.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import type { Entity, Geometry, Layer } from '../../api/types'
import { isLayerShown, useEditorStore } from '../../plotforge-state/editorStore'
import { useToolsStore, type ToolId } from '../../plotforge-state/toolsStore'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { copyEntities, pasteEntities } from '../../plotforge-state/clipboard'
import { addEntities, nextId, withEntityGeometries } from '../../plotforge-state/documentSession'
import {
  snapCandidatesFor,
  snapPoint,
  tangentSnapCandidates,
  type SnapCandidate,
} from '../snapping'
import {
  entityEnds,
  freshId,
  makeArc,
  makeCircle,
  makeLine,
  makePoint,
  translateGeometry,
} from './operations'
import type { Point2 } from './operations'

interface HandleRef {
  entityId: string
  which: 1 | 2 | 'center' | 'radius'
  p: Point2
}

type Interaction =
  | { kind: 'move'; start: Point2; ids: string[]; originals: Entity[]; dx: number; dy: number; moved: boolean }
  | { kind: 'handle'; handle: HandleRef; entityId: string; original: Entity; moved: boolean }
  | { kind: 'draw'; start: Point2; current: Point2; moved: boolean }

export interface ToolController {
  activeTool: ToolId
  interaction: Interaction | null
  snapMarker: SnapCandidate | null
  showGrid: boolean
  gridSpacingMm: number
  /** Entities to ghost-render during an interaction (translated / reshaped). */
  previewEntities: Entity[]
  cursor: string
  handlePointerDown: (mm: Point2, event: PointerEvent | React.PointerEvent) => boolean
  handlePointerMove: (mm: Point2, event: PointerEvent | React.PointerEvent) => boolean
  handlePointerUp: (mm: Point2, event: PointerEvent | React.PointerEvent) => boolean
  /** Snap-marker hover update when no interaction is running. */
  hover: (mm: Point2) => void
  cancel: () => void
}

export interface ToolControllerInput {
  entities: Entity[]
  layers: Layer[]
  /** mm-per-svg-px scale for tolerance conversion; null disables interactions. */
  scale: number | null
  editor: DocumentEditor | null
}

export function useToolController({ entities, layers, scale, editor }: ToolControllerInput): ToolController {
  const activeTool = useToolsStore((state) => state.activeTool)
  const setActiveTool = useToolsStore((state) => state.setActiveTool)
  const snapping = useToolsStore((state) => state.snapping)
  const snapTolerancePx = useToolsStore((state) => state.snapTolerancePx)
  const snapMarker = useToolsStore((state) => state.snapMarker)
  const setSnapMarker = useToolsStore((state) => state.setSnapMarker)
  const showGrid = useToolsStore((state) => state.showGrid)
  const gridSpacingMm = useToolsStore((state) => state.gridSpacingMm)
  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const setSelectedEntity = useEditorStore((state) => state.setSelectedEntity)
  const layerVisibility = useEditorStore((state) => state.layerVisibility)

  const [interaction, setInteraction] = useState<Interaction | null>(null)
  const interactionRef = useRef<Interaction | null>(null)
  const setBoth = useCallback((next: Interaction | null) => {
    interactionRef.current = next
    setInteraction(next)
  }, [])

  const entityById = useRef(new Map(entities.map((entity) => [entity.id, entity])))
  entityById.current = new Map(entities.map((entity) => [entity.id, entity]))

  const visibleEntities = entities.filter((entity) => {
    const layer = entity.layerId ? layers.find((l) => l.id === entity.layerId) : undefined
    return !layer || isLayerShown({ layerVisibility }, layer.id, layer.visible)
  })

  const toleranceMm = scale && scale > 0 ? snapTolerancePx / scale : 1.5

  const snapAt = useCallback(
    (mm: Point2, skipEntityId?: string): SnapCandidate | null => {
      const targets = visibleEntities.filter((entity) => entity.id !== skipEntityId)
      const candidates = snapCandidatesFor(
        targets,
        { endpoints: snapping.endpoints, centers: snapping.centers, intersections: snapping.intersections },
      )
      // tangency candidates depend on the pointer position (perpendicular foot
      // of the radius through it), so they are appended per-move, not cached
      if (snapping.tangencies) {
        candidates.push(...tangentSnapCandidates(targets, mm.x, mm.y))
      }
      return snapPoint(mm.x, mm.y, candidates, toleranceMm, snapping.grid ? gridSpacingMm : null)
    },
    [visibleEntities, snapping, toleranceMm, gridSpacingMm],
  )

  /** Nearest drag handle (endpoint/center) of the currently selected entities. */
  const findHandle = useCallback(
    (mm: Point2): HandleRef | null => {
      let best: HandleRef | null = null
      for (const id of selectedEntityIds) {
        const entity = entityById.current.get(id)
        if (!entity || entity.locked) {
          continue
        }
        const g = entity.geometry
        const handles: Array<{ which: 1 | 2 | 'center' | 'radius'; p: Point2 }> = entityEnds(entity).map((e) => ({ which: e.which, p: e.p }))
        if (g.type === 'circle') {
          handles.push({ which: 'center', p: { x: g.cx, y: g.cy } }, { which: 'radius', p: { x: g.cx + g.r, y: g.cy } })
        }
        if (g.type === 'arc') {
          handles.push({ which: 'center', p: { x: g.cx, y: g.cy } })
        }
        for (const h of handles) {
          const d2 = (h.p.x - mm.x) ** 2 + (h.p.y - mm.y) ** 2
          if (d2 <= toleranceMm * toleranceMm && (!best || d2 < (best.p.x - mm.x) ** 2 + (best.p.y - mm.y) ** 2)) {
            best = { entityId: id, which: h.which, p: h.p }
          }
        }
      }
      return best
    },
    [selectedEntityIds, toleranceMm],
  )

  const pickSelectedAt = useCallback(
    (mm: Point2): Entity | null => {
      const selected = new Set(selectedEntityIds)
      for (const entity of visibleEntities) {
        if (!selected.has(entity.id) || entity.locked) {
          continue
        }
        if (pointNearEntity(entity, mm, entityHitRadius(entity))) {
          return entity
        }
      }
      return null
    },
    [visibleEntities, selectedEntityIds],
  )

  const handlePointerDown = useCallback(
    (mm: Point2, event: PointerEvent | React.PointerEvent): boolean => {
      if (!scale) {
        return false
      }
      // add-point: a single click plants a construction point (snap-aware)
      if (activeTool === 'add-point') {
        const snap = snapAt(mm)
        const at = snap ? { x: snap.x, y: snap.y } : mm
        const currentDoc = editor?.doc
        if (currentDoc) {
          const point = makePoint(nextId(currentDoc, 'point'), at.x, at.y, currentDoc.layers[0]?.id ?? null)
          editor.update((doc_) => addEntities(doc_, [point]))
          setSelectedEntity([point.id])
        }
        setSnapMarker(snap)
        event.stopPropagation()
        return true
      }
      // active draw tools always claim the pointer
      if (activeTool === 'add-line' || activeTool === 'add-circle' || activeTool === 'add-arc') {
        const snap = snapAt(mm)
        const start = snap ? { x: snap.x, y: snap.y } : mm
        setBoth({ kind: 'draw', start, current: start, moved: false })
        setSnapMarker(snap)
        event.stopPropagation()
        return true
      }

      // select tool: handle drag of a selected entity first, then move-drag
      const handle = findHandle(mm)
      if (handle) {
        const original = entityById.current.get(handle.entityId)
        if (original) {
          setBoth({ kind: 'handle', handle, entityId: handle.entityId, original, moved: false })
          event.stopPropagation()
          return true
        }
      }
      const hit = pickSelectedAt(mm)
      if (hit) {
        const ids = selectedEntityIds
        const originals = ids
          .map((id) => entityById.current.get(id))
          .filter((entity): entity is Entity => Boolean(entity))
        if (originals.length > 0) {
          setBoth({ kind: 'move', start: mm, ids, originals, dx: 0, dy: 0, moved: false })
          event.stopPropagation()
          return true
        }
      }
      return false
    },
    [scale, activeTool, snapAt, setSnapMarker, findHandle, pickSelectedAt, selectedEntityIds, setBoth, editor, setSelectedEntity],
  )

  const handlePointerMove = useCallback(
    (mm: Point2, _event: PointerEvent | React.PointerEvent): boolean => {
      const current = interactionRef.current
      if (!current) {
        return false
      }
      if (current.kind === 'draw') {
        const snap = snapAt(mm)
        const point = snap ? { x: snap.x, y: snap.y } : mm
        setSnapMarker(snap)
        setBoth({ ...current, current: point, moved: current.moved || Math.hypot(point.x - current.start.x, point.y - current.start.y) > 1e-6 })
        return true
      }
      if (current.kind === 'move') {
        let dx = mm.x - current.start.x
        let dy = mm.y - current.start.y
        // snap the leader entity's first original anchor to the grid/snap
        const leader = current.originals[0]
        if (leader) {
          const anchor = entityAnchor(leader)
          const snap = snapAt({ x: anchor.x + dx, y: anchor.y + dy }, leader.id)
          if (snap) {
            dx = snap.x - anchor.x
            dy = snap.y - anchor.y
            setSnapMarker(snap)
          } else {
            setSnapMarker(null)
          }
        }
        setBoth({ ...current, dx, dy, moved: current.moved || Math.abs(dx) + Math.abs(dy) > 1e-9 })
        return true
      }
      // handle drag: reshape the entity live
      const snap = snapAt(mm, current.entityId)
      const point = snap ? { x: snap.x, y: snap.y } : mm
      setSnapMarker(snap)
      setBoth({ ...current, handle: { ...current.handle, p: point }, moved: true })
      return true
    },
    [snapAt, setSnapMarker, setBoth],
  )

  const handlePointerUp = useCallback(
    (_mm: Point2, _event: PointerEvent | React.PointerEvent): boolean => {
      const current = interactionRef.current
      if (!current) {
        return false
      }
      setBoth(null)
      setSnapMarker(null)
      if (current.kind === 'draw') {
        if (!current.moved || !editor?.doc) {
          return true // click without drag: no geometry yet (numeric form is the precise path)
        }
        const doc = editor.doc
        const layerId = doc.layers[0]?.id ?? null
        let added: Entity[] = []
        if (activeTool === 'add-line') {
          added = [makeLine(freshId('line', doc.entities.map((e) => e.id)), current.start.x, current.start.y, current.current.x, current.current.y, layerId)]
        } else if (activeTool === 'add-circle') {
          const r = Math.hypot(current.current.x - current.start.x, current.current.y - current.start.y)
          added = [makeCircle(freshId('circle', doc.entities.map((e) => e.id)), current.start.x, current.start.y, Number(r.toFixed(3)), layerId)]
        } else {
          const r = Math.hypot(current.current.x - current.start.x, current.current.y - current.start.y)
          const angleDeg = (Math.atan2(current.current.y - current.start.y, current.current.x - current.start.x) * 180) / Math.PI
          added = [
            makeArc(
              freshId('arc', doc.entities.map((e) => e.id)),
              current.start.x,
              current.start.y,
              Number(r.toFixed(3)),
              0,
              Number(angleDeg.toFixed(2)),
              'ccw',
              layerId,
            ),
          ]
        }
        if (added.length > 0) {
          editor.update((doc_) => addEntities(doc_, added))
          setSelectedEntity(added.map((e) => e.id))
        }
        return true
      }
      if (current.kind === 'move') {
        if (current.moved && editor?.doc && (Math.abs(current.dx) > 1e-9 || Math.abs(current.dy) > 1e-9)) {
          const geometries: Record<string, Geometry> = {}
          for (const original of current.originals) {
            geometries[original.id] = translateGeometry(original.geometry, current.dx, current.dy)
          }
          editor.update((doc_) => withEntityGeometries(doc_, geometries))
        }
        return true
      }
      // handle drag commit
      if (current.moved && editor?.doc) {
        const next = reshapeAtHandle(current.original, current.handle.which, current.handle.p)
        if (next) {
          editor.update((doc_) => withEntityGeometries(doc_, { [current.entityId]: next }))
        }
      }
      return true
    },
    [editor, activeTool, setSelectedEntity, setBoth, setSnapMarker],
  )

  const hover = useCallback(
    (mm: Point2) => {
      if (interactionRef.current) {
        return
      }
      if (activeTool === 'select') {
        const handle = findHandle(mm)
        setSnapMarker(handle ? { kind: 'endpoint', x: handle.p.x, y: handle.p.y } : null)
        return
      }
      setSnapMarker(snapAt(mm))
    },
    [activeTool, findHandle, snapAt, setSnapMarker],
  )

  const cancel = useCallback(() => {
    setBoth(null)
    setSnapMarker(null)
    setActiveTool('select')
  }, [setBoth, setSnapMarker, setActiveTool])

  const copySelected = useCallback(() => {
    if (!editor?.doc || selectedEntityIds.length === 0) {
      return
    }
    useEditorStore.getState().setClipboard(copyEntities(editor.doc.entities, selectedEntityIds))
  }, [editor, selectedEntityIds])

  const pasteClipboard = useCallback(() => {
    const payload = useEditorStore.getState().clipboard
    if (!editor?.doc || payload.length === 0) {
      return
    }
    let newIds: string[] = []
    editor.update((doc) => {
      const result = pasteEntities(doc, payload)
      newIds = result.newIds
      return result.doc
    })
    if (newIds.length > 0) {
      setSelectedEntity(newIds)
    }
  }, [editor, setSelectedEntity])

  // Keyboard: undo/redo + copy/paste combos, tool picks, escape, delete/
  // duplicate (never while typing in forms)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
        return
      }
      if (event.ctrlKey || event.metaKey) {
        const key = event.key.toLowerCase()
        if (key === 'z') {
          event.preventDefault()
          if (event.shiftKey) {
            editor?.redo()
          } else {
            editor?.undo()
          }
        } else if (key === 'y') {
          event.preventDefault()
          editor?.redo()
        } else if (key === 'c') {
          event.preventDefault()
          copySelected()
        } else if (key === 'v') {
          event.preventDefault()
          pasteClipboard()
        }
        return
      }
      if (event.key === 'Escape') {
        cancel()
        return
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedEntityIds.length > 0 && editor?.doc) {
        event.preventDefault()
        const ids = [...selectedEntityIds]
        editor.update((doc) => {
          const drop = new Set(ids)
          return { ...doc, entities: doc.entities.filter((e) => !drop.has(e.id)) }
        })
        setSelectedEntity([])
        return
      }
      if (event.key === 'v' || event.key === 'V') setActiveTool('select')
      if (event.key === 'l' || event.key === 'L') setActiveTool('add-line')
      if (event.key === 'c' || event.key === 'C') setActiveTool('add-circle')
      if (event.key === 'a' || event.key === 'A') setActiveTool('add-arc')
      if (event.key === 'p' || event.key === 'P') setActiveTool('add-point')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cancel, editor, selectedEntityIds, setActiveTool, setSelectedEntity, copySelected, pasteClipboard])

  // Preview entities: interaction-modified clones rendered dashed by the layer.
  let previewEntities: Entity[] = []
  if (interaction?.kind === 'move' && interaction.moved) {
    previewEntities = interaction.originals.map((original) => ({
      ...original,
      geometry: translateGeometry(original.geometry, interaction.dx, interaction.dy),
    }))
  } else if (interaction?.kind === 'handle' && interaction.moved) {
    const nextGeometry = reshapeAtHandle(interaction.original, interaction.handle.which, interaction.handle.p)
    if (nextGeometry) {
      previewEntities = [{ ...interaction.original, geometry: nextGeometry }]
    }
  } else if (interaction?.kind === 'draw' && interaction.moved && editor?.doc) {
    const ghost = ghostForTool(activeTool, interaction, editor.doc.layers[0]?.id ?? null)
    if (ghost) {
      previewEntities = [ghost]
    }
  }

  const cursor = activeTool === 'select' ? 'default' : 'crosshair'

  return {
    activeTool,
    interaction,
    snapMarker,
    showGrid,
    gridSpacingMm,
    previewEntities,
    cursor,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    hover,
    cancel,
  }
}

// ------------------------------------------------------------------ geometry --

function entityCentroid(entity: Entity): Point2 {
  const g = entity.geometry
  if (g.type === 'line') {
    return { x: (g.x1 + g.x2) / 2, y: (g.y1 + g.y2) / 2 }
  }
  if (g.type === 'circle' || g.type === 'arc' || g.type === 'ellipse') {
    return { x: g.cx, y: g.cy }
  }
  if (g.type === 'point') {
    return { x: g.x, y: g.y }
  }
  if (g.type === 'text') {
    return { x: g.x, y: g.y }
  }
  return { x: 0, y: 0 }
}

function entityHitRadius(entity: Entity): number {
  const g = entity.geometry
  if (g.type === 'circle') {
    return g.r
  }
  if (g.type === 'arc') {
    return g.r
  }
  return 5
}

function pointNearEntity(entity: Entity, mm: Point2, toleranceMm: number): boolean {
  const g = entity.geometry
  if (g.type === 'line') {
    return pointNearSegment(mm, { x: g.x1, y: g.y1 }, { x: g.x2, y: g.y2 }) <= toleranceMm
  }
  if (g.type === 'circle') {
    return Math.abs(Math.hypot(mm.x - g.cx, mm.y - g.cy) - g.r) <= toleranceMm
  }
  if (g.type === 'point' || g.type === 'text') {
    return Math.hypot(entityCentroid(entity).x - mm.x, entityCentroid(entity).y - mm.y) <= toleranceMm
  }
  // conservative bbox test for the remaining types
  return true
}

function pointNearSegment(p: Point2, a: Point2, b: Point2): number {
  const length2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2
  if (length2 === 0) {
    return Math.hypot(p.x - a.x, p.y - a.y)
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / length2))
  return Math.hypot(p.x - (a.x + t * (b.x - a.x)), p.y - (a.y + t * (b.y - a.y)))
}

function entityAnchor(entity: Entity): Point2 {
  return entityCentroid(entity)
}

/** New geometry when dragging handle `which` of the entity to point `p`. */
function reshapeAtHandle(entity: Entity, which: 1 | 2 | 'center' | 'radius', p: Point2): Geometry | null {
  const g = entity.geometry
  if (g.type === 'line') {
    return which === 1 ? { ...g, x1: p.x, y1: p.y } : { ...g, x2: p.x, y2: p.y }
  }
  if (g.type === 'circle') {
    if (which === 'center') {
      return { ...g, cx: p.x, cy: p.y }
    }
    return { ...g, r: Number(Math.hypot(p.x - g.cx, p.y - g.cy).toFixed(3)) }
  }
  if (g.type === 'arc') {
    if (which === 'center') {
      return { ...g, cx: p.x, cy: p.y }
    }
    const angleDeg = (Math.atan2(p.y - g.cy, p.x - g.cx) * 180) / Math.PI
    const r = Number(Math.hypot(p.x - g.cx, p.y - g.cy).toFixed(3))
    return which === 1
      ? { ...g, r, startAngleDeg: Number(angleDeg.toFixed(2)) }
      : { ...g, r, endAngleDeg: Number(angleDeg.toFixed(2)) }
  }
  return null
}

function ghostForTool(tool: ToolId, interaction: Extract<Interaction, { kind: 'draw' }>, layerId: string | null): Entity | null {
  const { start, current } = interaction
  if (tool === 'add-line') {
    return makeLine('__preview', start.x, start.y, current.x, current.y, layerId)
  }
  if (tool === 'add-circle') {
    return makeCircle('__preview', start.x, start.y, Math.hypot(current.x - start.x, current.y - start.y), layerId)
  }
  if (tool === 'add-arc') {
    const angleDeg = (Math.atan2(current.y - start.y, current.x - start.x) * 180) / Math.PI
    return makeArc('__preview', start.x, start.y, Math.hypot(current.x - start.x, current.y - start.y), 0, angleDeg, 'ccw', layerId)
  }
  return null
}
