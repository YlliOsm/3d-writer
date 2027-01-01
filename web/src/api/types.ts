/**
 * TraceForge API types — TypeScript mirror of the committed backend schema
 * (backend/traceforge/schema.py, SCHEMA_VERSION "1"). Backend is the source
 * of truth; this mirror is for the frontend only (no editing of web/src/types.ts,
 * which belongs to the 3d-writer baseline).
 *
 * Row shapes for /projects, /pages and /jobs follow the SQLite DAO rows
 * (store._row_to_dict): *_json blobs arrive parsed (`meta`, `params`,
 * `result`, `warnings`), booleans stay booleans.
 */
export type EntityType =
  | 'point'
  | 'line'
  | 'polyline'
  | 'arc'
  | 'circle'
  | 'ellipse'
  | 'spline'
  | 'text'

export type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'flagged'
export type ProvenanceOrigin = 'detect' | 'user' | 'solver' | 'manual'
export type DashStyle = 'solid' | 'dash' | 'dashdot' | 'dot'
export type ArcDirection = 'cw' | 'ccw'
export type ConstraintStatus = 'driving' | 'reference'
export type DimensionType = 'linear' | 'radius' | 'diameter' | 'angle' | 'tolerance'
export type CalibrationBasis = 'vector' | 'anisotropic'
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | string

export interface Position {
  x: number
  y: number
}

export interface Dims {
  w: number
  h: number
}

export interface Rect2 {
  x: number
  y: number
  width: number
  height: number
}

export interface SourceEvidence {
  pageId: string
  regionId?: string | null
  pixelRef?: number[] | null // [x_px, y_px] in source raster coords
}

export interface Provenance {
  origin: ProvenanceOrigin
  edited: boolean
  editedHistory: string[]
  // --- scale override (lane rt-flow): honest px-to-mm provenance --------------
  // The convert compiler (backend compile._rich_provenance) stamps units /
  // requiresCalibration here; the manual override appends scaledFrom/pxPerMm/
  // reason and flips units to 'mm'. Optional so both shapes typecheck.
  units?: string
  requiresCalibration?: boolean
  scaledFrom?: 'px'
  pxPerMm?: number
  reason?: string
}

export interface Stroke {
  width: number // mm
  dash: DashStyle
  color: string | null
}

export interface Layer {
  id: string
  name: string
  kind: string // main/hidden/centerline/construction/hatch/annotation
  visible: boolean
  exportable: boolean
  locked: boolean
}

export type Geometry =
  | { type: 'point'; x: number; y: number }
  | { type: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { type: 'polyline'; points: number[][] }
  | {
      type: 'arc'
      cx: number
      cy: number
      r: number
      startAngleDeg: number
      endAngleDeg: number
      direction: ArcDirection
    }
  | { type: 'circle'; cx: number; cy: number; r: number }
  | { type: 'ellipse'; cx: number; cy: number; rx: number; ry: number; rotationDeg?: number }
  | { type: 'spline'; points: number[][]; degree?: number; closed?: boolean }
  | { type: 'text'; x: number; y: number; text?: string; heightMm?: number; rotationDeg?: number }

export interface Entity {
  id: string
  type: EntityType
  geometry: Geometry
  layerId?: string | null
  stroke?: Stroke
  construction?: boolean
  locked?: boolean
  confidence?: number
  reviewStatus?: ReviewStatus
  sourceEvidence?: SourceEvidence | null
  provenance?: Provenance
  constraints?: string[]
}

export interface Constraint {
  id: string
  type: string
  entityIds: string[]
  parameter?: Record<string, number> | null
  status?: ConstraintStatus
  enabled?: boolean
  solverStatus?: string | null
  residual?: number | null
}

export interface Dimension {
  id: string
  type: DimensionType
  rawOcrText?: string | null
  parsedValue?: number | null
  unit?: string
  position: Position
  orientation?: number | null
  associatedEntityIds?: string[]
  confidence?: number
  verified?: boolean
  status?: ConstraintStatus
  sourceEvidence?: SourceEvidence | null
}

export interface Rectification {
  matrix3x3: number[][]
  method?: string
  quality?: number | null
}

export interface CalibrationReference {
  endpointsApx: number[][]
  endpointsBpx: number[][]
  declaredValueMm: number
  residualMm?: number | null
  status?: string
}

export interface Calibration {
  scaleUnits?: string
  basis?: CalibrationBasis
  scaleMmPerPx?: number | null
  scaleX?: number | null
  scaleY?: number | null
  references?: CalibrationReference[]
  residualsMm?: number[]
}

export interface ProcessionEventLite {
  stage: string
  at?: string | null
  params?: Record<string, unknown>
  warnings?: string[]
}

export interface SourcePage {
  id: string
  ref: string
  originalDims: Dims
  rasterDims: Dims
  rasterDpi?: number | null
  crop?: Rect2 | null
  rectification?: Rectification | null
  calibration?: Calibration | null
  preprocessingSettings?: Record<string, unknown>
  processingHistory?: ProcessionEventLite[]
}

export interface MachineProfile {
  id: string
  name: string
  description?: string
  source?: 'bundled' | 'custom' | 'document'
  trusted?: boolean
  machine: Record<string, unknown>
}

export interface Revision {
  version: number
  at: string
  summary?: string
}

export interface TraceProject {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  defaultUnits?: string
  pageDims?: Dims[]
  sourceRefs?: string[]
  revisionHistory?: Revision[]
}

export interface TraceDocument {
  schemaVersion: '1'
  document: {
    units?: string
    coordinateSystem?: 'drawing'
    sourcePageId?: string | null
    project: TraceProject
    pages: SourcePage[]
    layers: Layer[]
    entities: Entity[]
    constraints?: Constraint[]
    dimensions?: Dimension[]
    machineProfiles?: MachineProfile[]
  }
}

/** GET /api/v1/projects/{id}/document */
export interface DocumentEnvelope {
  project_id: number
  schemaVersion: '1'
  version: number
  document: TraceDocument['document']
}

/** PUT /api/v1/projects/{id}/document (+ optimistic version advance) */
export interface PutDocumentRequest {
  expectedVersion: number
  document: TraceDocument['document']
}

export interface PutDocumentResponse {
  project_id: number
  version: number
}

/** /projects rows */
export interface ProjectRow {
  id: number
  title: string
  created_at: string
  updated_at: string
  meta?: Record<string, unknown>
}

// --- rehydration (lane rt-flow): GET /api/v1/projects/{id}/pages --------------
export interface PageRow {
  id: number
  project_id: number
  source_ref: string
  dpi?: number | null
  created_at?: string
  meta?: {
    file_name?: string
    sha256?: string
    size?: number
    content_type?: string
    original_filename?: string
  }
  /** Raw meta JSON blob (row storage); `meta` above is the parsed twin. */
  meta_json?: string
}

/** Response of GET /api/v1/projects/{id}/pages (stored page rows). */
export interface ProjectPagesResponse {
  pages: PageRow[]
}

export interface UploadPagesResponse {
  pages: PageRow[]
}

/** /jobs rows */
export interface JobRow {
  id: number
  kind: string
  project_id?: number | null
  status: JobStatus
  progress: number
  stage?: string | null
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  warnings?: string[]
  error?: string | null
  created_at?: string
  updated_at?: string
}

/** GET /profiles response rows */
export interface ProfileRow {
  id: number
  trusted: boolean
  [key: string]: unknown
}

/** POST /api/v1/pages/{pageId}/convert body (Wave-C contract) */
export type ConvertScope = 'regions' | 'full'

export interface ConvertPageRequest {
  scope: ConvertScope
  /** runOcr defaults to false on the backend; the client always sets it. */
  runOcr?: boolean
}

export interface ConvertPageResponse {
  jobId: number
}

// --- templates (lane rt-ui) -------------------------------------------------

/** GET /api/v1/templates → sheetSizes[] entry (A-series, both orientations). */
export interface TemplateSheetSize {
  a: string
  w: number
  h: number
}

/** GET /api/v1/templates → tablePresets[] entry. */
export interface TemplateTablePreset {
  name: string
  rows: number
  cols: number
}

/** Frozen contract: GET /api/v1/templates catalog for the template composer. */
export interface TemplateCatalog {
  sheetSizes: TemplateSheetSize[]
  frames: string[]
  titleBlocks: string[]
  tablePresets: TemplateTablePreset[]
}

/** Frozen contract: POST /api/v1/projects/{id}/templates/render body. */
export type TemplateRenderKind = 'frame' | 'titleblock' | 'table'

export interface TemplateRenderRequest {
  kind: TemplateRenderKind
  name: string
  pageW: number
  pageH: number
  params?: Record<string, unknown>
}

/**
 * Frozen contract: render response. Entities are native document dicts whose
 * layerId is already l-frame | l-titleblock | l-annotation — the client keeps
 * those ids verbatim (never re-assigns them to existing layers).
 */
export interface TemplateRenderResponse {
  entities: Entity[]
  warnings: string[]
}

// --- scale consensus (lane R3-scale) ----------------------------------------

/**
 * One frozen R2 DimensionRecord as posted by the panel (verbatim from the
 * last convert job's sessions["dimensions"]["records"]); untouched here,
 * the backend owns the interpretation (processing/scale.py).
 */
export interface ScaleDimensionRecord {
  id?: string
  text?: string
  conf?: number
  value?: { magnitude?: number; unit?: string | null } | null
  associations?: { entityId?: string | null; measuredPx?: number | null; kind?: string }[]
  [key: string]: unknown
}

/** Committed sheet mm dims (pageDimsMm) or drawn-frame px dims (framePx). */
export interface ScaleConsensusFrameDims {
  w: number
  h: number
}

export interface ScaleConsensusRequest {
  records: ScaleDimensionRecord[]
  pageDimsMm?: ScaleConsensusFrameDims | null
  framePx?: ScaleConsensusFrameDims | null
}

export interface ScaleConsensusCandidate {
  pxPerMm: number
  count: number
  references: string[]
  residualPct?: number
  weight?: number
  axis?: string
}

/** Decision block from POST /pages/{pageId}/scale-consensus (three states). */
export type ScaleConsensusDecision =
  | {
      state: 'confirmed'
      /** Only set by the user's click in the panel; never auto-applied. */
      pxPerMm: number
      agreementCount: number
      residualPct: number
      references: string[]
      candidates?: ScaleConsensusCandidate[]
      rejected?: ScaleConsensusCandidate[]
    }
  | {
      state: 'ambiguous'
      candidates: ScaleConsensusCandidate[]
      reason?: string
      warnings?: string[]
      axes?: Record<string, unknown>
    }
  | {
      state: 'unresolved'
      reason: string
      candidates?: ScaleConsensusCandidate[]
    }

export interface ScaleConsensusResponse {
  pageId: number
  decision: ScaleConsensusDecision
}
