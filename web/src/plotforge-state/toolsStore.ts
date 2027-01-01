/**
 * Tool + editing-session state (lane F2 additions to the F1 editor store).
 * Holds the active tool, snapping configuration, live snap marker, interaction
 * preview and the job-center ids the right-side strip and panels watch.
 */
import { create } from 'zustand'

import type { SnapCandidate, SnapConfig } from '../editor/snapping'
import { DEFAULT_SNAP_CONFIG, DEFAULT_SNAP_TOLERANCE_PX, DEFAULT_GRID_SPACING_MM } from '../editor/snapping'

export type ToolId = 'select' | 'add-line' | 'add-circle' | 'add-arc' | 'add-point'

export interface DeviationEntry {
  residualMm: number | null
  matchedSourceId: string | null
  exceedsTolerance: boolean
}

export interface ToolsState {
  activeTool: ToolId
  setActiveTool: (tool: ToolId) => void

  snapping: SnapConfig
  toggleSnap: (kind: keyof SnapConfig) => void
  snapTolerancePx: number
  setSnapTolerancePx: (px: number) => void

  showGrid: boolean
  toggleShowGrid: () => void
  gridSpacingMm: number
  setGridSpacingMm: (mm: number) => void

  /** Last hover/pointer snap position (viewport draws the marker). */
  snapMarker: SnapCandidate | null
  setSnapMarker: (marker: SnapCandidate | null) => void

  /** compare-overlay residuals per entity id (difference overlay mode). */
  differenceOverlay: boolean
  setDifferenceOverlay: (on: boolean) => void
  deviations: Record<string, DeviationEntry> | null
  setDeviations: (deviations: Record<string, DeviationEntry> | null) => void
  deviationToleranceMm: number
  setDeviationToleranceMm: (mm: number) => void

  /** Purpose → job id (validation/solve/compare) for 1 s-polled readouts. */
  trackedJobs: Record<string, number | null>
  trackJob: (purpose: string, jobId: number) => void
  clearTrackedJobs: () => void
}

export const useToolsStore = create<ToolsState>((set) => ({
  activeTool: 'select',
  setActiveTool: (activeTool) => set({ activeTool }),

  snapping: { ...DEFAULT_SNAP_CONFIG },
  toggleSnap: (kind) =>
    set((current) => ({ snapping: { ...current.snapping, [kind]: !current.snapping[kind] } })),
  snapTolerancePx: DEFAULT_SNAP_TOLERANCE_PX,
  setSnapTolerancePx: (snapTolerancePx) => set({ snapTolerancePx }),

  showGrid: false,
  toggleShowGrid: () => set((current) => ({ showGrid: !current.showGrid })),
  gridSpacingMm: DEFAULT_GRID_SPACING_MM,
  setGridSpacingMm: (gridSpacingMm) => set({ gridSpacingMm }),

  snapMarker: null,
  setSnapMarker: (snapMarker) => set({ snapMarker }),

  differenceOverlay: false,
  setDifferenceOverlay: (differenceOverlay) =>
    set((current) => ({
      differenceOverlay,
      deviations: differenceOverlay ? current.deviations : null,
    })),
  deviations: null,
  setDeviations: (deviations) => set({ deviations }),
  deviationToleranceMm: 0.5,
  setDeviationToleranceMm: (deviationToleranceMm) => set({ deviationToleranceMm }),

  trackedJobs: {},
  trackJob: (purpose, jobId) =>
    set((current) => ({ trackedJobs: { ...current.trackedJobs, [purpose]: jobId } })),
  clearTrackedJobs: () => set({ trackedJobs: {} }),
}))
