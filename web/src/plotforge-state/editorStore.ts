/**
 * TraceForge editor session state (Zustand). Lane F2 will extend this with
 * tools/panels/ui state; the shape below is what F1 needs: selection, layer
 * visibility overrides, raster underlay/overlay mode + opacity, and the active
 * source page. Viewport zoom/pan lives in the viewport component (numbers never
 * appear in the document; see editor/viewport/coords.ts for all transforms).
 */
import { create } from 'zustand'

import type { Entity } from '../api/types'

export type OverlayMode = 'full' | 'vector-only' | 'source-only'

export interface EditorStoreState {
  /** Strip the /pages/<n> raster id (numeric API page row) the viewport shows. */
  activePageRowId: number | null
  setActivePageRowId: (pageRowId: number | null) => void

  overlayMode: OverlayMode
  setOverlayMode: (mode: OverlayMode) => void

  rasterOpacity: number // 0..1
  setRasterOpacity: (opacity: number) => void

  /** layerId -> visible; absent entries fall back to the layer's own `visible`. */
  layerVisibility: Record<string, boolean>
  toggleLayerVisible: (layerId: string) => void
  setLayerVisible: (layerId: string, visible: boolean) => void

  selectedEntityIds: string[]
  setSelectedEntity: (ids: string[]) => void
  /** Toggle one id (click shift/add-to-selection convenience for the tree). */
  toggleEntitySelected: (entityId: string, additive?: boolean) => void
  clearSelection: () => void

  /** Copy/paste clipboard (SPEC §7): entity snapshots awaiting paste. */
  clipboard: Entity[]
  setClipboard: (entities: Entity[]) => void
}

export const useEditorStore = create<EditorStoreState>((set) => ({
  activePageRowId: null,
  setActivePageRowId: (pageRowId) => set({ activePageRowId: pageRowId }),

  overlayMode: 'full',
  setOverlayMode: (overlayMode) => set({ overlayMode }),

  rasterOpacity: 0.6,
  setRasterOpacity: (rasterOpacity) => set({ rasterOpacity }),

  layerVisibility: {},
  toggleLayerVisible: (layerId) =>
    set((current) => ({ layerVisibility: { ...current.layerVisibility, [layerId]: !isLayerShown(current, layerId) } })),
  setLayerVisible: (layerId, visible) =>
    set((current) => ({ layerVisibility: { ...current.layerVisibility, [layerId]: visible } })),

  selectedEntityIds: [],
  setSelectedEntity: (selectedEntityIds) => set({ selectedEntityIds }),
  toggleEntitySelected: (entityId, additive = false) =>
    set((current) => {
      const has = current.selectedEntityIds.includes(entityId)
      if (!has && !additive) {
        return { selectedEntityIds: [entityId] }
      }
      if (has) {
        return { selectedEntityIds: current.selectedEntityIds.filter((id) => id !== entityId) }
      }
      return { selectedEntityIds: [...current.selectedEntityIds, entityId] }
    }),
  clearSelection: () => set({ selectedEntityIds: [] }),

  clipboard: [],
  setClipboard: (clipboard) => set({ clipboard }),
}))

/** Resolve the effective visibility of a layer honouring user overrides. */
export function isLayerShown(state: Pick<EditorStoreState, 'layerVisibility'>, layerId: string, visible = true): boolean {
  const override = state.layerVisibility[layerId]
  return override ?? visible
}
