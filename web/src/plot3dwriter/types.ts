export type FontSource = 'bundled' | 'uploaded' | 'local'
export type TextAlignMode = 'left' | 'center' | 'right'
export type PlotMode = 'outline' | 'fill' | 'outline-fill'
export type OriginMode = 'bottom-left' | 'top-left'
export type ValidationSeverity = 'error' | 'warning'
export type ProfileSource = 'bundled' | 'custom' | 'document'

export const PROJECT_DOCUMENT_VERSION = 2 as const

export interface FontAsset {
  id: string
  name: string
  family: string
  style: string
  source: FontSource
  bytes: ArrayBuffer
}

export interface StoredFontRecord {
  id: string
  name: string
  family: string
  style: string
  source: Exclude<FontSource, 'bundled'>
  bytes: ArrayBuffer
  createdAt: string
}

export interface TextBlock {
  id: string
  label: string
  text: string
  fontId: string
  x: number
  y: number
  fontSize: number
  lineHeight: number
  letterSpacing: number
  rotation: number
  align: TextAlignMode
  plotMode: PlotMode
  fillSpacing: number
  mirrorX: boolean
  mirrorY: boolean
  /** W2-RAND: per-block randomized variant swapping (undefined = disabled). */
  variantRnd?: {
    enabled: boolean
    seed: number
  }
  /**
   * W2-LIGA: per-block ligature substitution toggle. `undefined` reads as
   * ON (when the block's font sidecar carries ligaturePua entries); OFF is
   * stored as an explicit `false` so plots return to the pre-liga gcode
   * byte-identically.
   */
  liga?: boolean
}

export interface MachineConfig {
  bedWidth: number
  bedHeight: number
  margin: number
  safeZ: number
  drawZ: number
  travelRate: number
  drawRate: number
  origin: OriginMode
  autoHome: boolean
  penUpCommand: string
  penDownCommand: string
  safeMode: boolean
}

export interface MachineProfile {
  id: string
  name: string
  description: string
  source: ProfileSource
  trusted: boolean
  machine: MachineConfig
}

export interface MaterialPreset {
  id: string
  name: string
  description: string
  drawRate: number
  travelRate: number
  safeZ: number
  drawZ: number
  fillSpacing: number
}

export interface BatchFillState {
  token: string
  valuesText: string
  spacingY: number
}

export interface ProjectState {
  title: string
  optimizeTravel: boolean
  showTravelPreview: boolean
  machineProfileId: string
  materialPresetId: string | null
  machine: MachineConfig
  batchFill: BatchFillState
  blocks: TextBlock[]
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface PlotStats {
  charCount: number
  blockCount: number
  pathCount: number
  drawDistance: number
  travelDistance: number
  estimatedMinutes: number
}

export interface PlotResult {
  drawPaths: string[]
  travelPaths: string[]
  blockBounds: Record<string, Rect>
  warnings: string[]
  stats: PlotStats
  gcode: string
}

export interface ExportedFont {
  id: string
  name: string
  family: string
  style: string
  source: Exclude<FontSource, 'bundled'>
  bytesBase64: string
}

export interface ExportedProject {
  version: 1
  project: ProjectState
  fonts: ExportedFont[]
}

export interface FontManifest {
  version: 1
  fonts: ExportedFont[]
}

export interface ProjectDocument {
  version: typeof PROJECT_DOCUMENT_VERSION
  appVersion: string
  exportedAt: string
  project: ProjectState
  machineProfile: MachineProfile
  fontManifest: FontManifest
}

export interface ValidationIssue {
  path: string
  message: string
  severity: ValidationSeverity
}

export interface HydratedProject {
  project: ProjectState
  machineProfile: MachineProfile
  importedFonts: FontAsset[]
  issues: ValidationIssue[]
}

export interface BundledFontSource {
  id: string
  name: string
  family: string
  style: string
  url: string
}

/** W2-RAND: one character's variant set in the glyphMap sidecar contract. */
export interface GlyphMapVariantEntry {
  /**
   * PUA codepoints of the embedded non-primary variants, in allocator order
   * (chars ascending codepoint, variants ascending variantIndex).
   */
  pua: number[]
  /** Total selectable variants including the primary (count = pua.length + 1). */
  count: number
}

/**
 * W2-RAND sidecar contract (persisted as
 * `3dwriter.fontmaker.glyphmap.<familyId>`, shipped to the plot engine inside
 * WorkerSyncFontPayload). Consumed by W2-LIGA for ligature encoding.
 */
export interface GlyphMapInfo {
  family: string
  /** The generated FontAsset id assigned when the font joins the library. */
  familyId: string
  /** Keyed by the decimal primary codepoint of the character. */
  variants: Record<string, GlyphMapVariantEntry>
  /** Keyed by ligature sequence; PUA codepoints of the encoded ligature. */
  ligaturePua: Record<string, number[]>
  format: 1
}

export interface WorkerSyncFontPayload {
  id: string
  bytes: ArrayBuffer
  /** Optional PUA variant map sidecar; fonts without variants omit it. */
  glyphMap?: GlyphMapInfo
}

export interface WorkerSyncFontsMessage {
  type: 'sync-fonts'
  fonts: WorkerSyncFontPayload[]
}

export interface WorkerComputeMessage {
  type: 'compute'
  requestId: number
  project: ProjectState
}

export interface WorkerResultMessage {
  type: 'result'
  requestId: number
  result: PlotResult
}

export interface WorkerErrorMessage {
  type: 'error'
  requestId: number
  error: string
}

export type WorkerMessage = WorkerSyncFontsMessage | WorkerComputeMessage
export type WorkerResponse = WorkerResultMessage | WorkerErrorMessage
