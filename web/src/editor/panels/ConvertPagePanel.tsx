/**
 * "Convert page" control (lane R1-web): scope select (regions/full) + run
 * button for POST /pages/{pageId}/convert. While the job runs the controls
 * are disabled and progress is shown by the existing jobs strip (tracked job,
 * 1 s polling); a terminal job imports its result's entities into the
 * convert review queue (see plotforge-state/convertSession.ts) for review in
 * the ReviewPanel — nothing auto-PUTs.
 *
 * The review section also hosts the lane rt-flow MANUAL SCALE OVERRIDE: an
 * honest px/mm value the user sets (numeric input, A4/A3 sheet pickers
 * feeding px/mm from the scanned sheet px size over the sheet mm size, and
 * 1:n ratio presets). No value = no override: entities commit as px exactly
 * as today. The override value lives in the convert session store and is
 * applied exactly once just before the commit PUT (see ReviewPanel).
 *
 * Lane R3-scale adds a "Scale consensus" card: it POSTs the LAST convert
 * job's dimension records to /pages/<n>/scale-consensus (pure, no
 * persistence) and mirrors the engine's decision states. Confirm-only UX:
 * Use buttons only prefill the override input above; nothing is ever
 * applied or auto-filled silently.
 *
 * Mount this next to the page rail with the active /pages/<n> row id:
 *   <ConvertPagePanel projectId={activeProjectId} pageRowId={rasterRowId} />
 */
import { useEffect, useState } from 'react'

import { ApiError } from '../../api/client'
import { useConvertPage, useJob, useScaleConsensus } from '../../api/hooks'
import type { JobRow, ScaleConsensusDecision, ScaleDimensionRecord } from '../../api/types'
import {
  SCALE_OVERRIDE_PRESETS,
  convertJobFinished,
  useConvertSessionStore,
  type ConvertResultPayload,
} from '../../plotforge-state/convertSession'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import './panels.css'

/** A-series sheet widths/heights in mm (landscape order; portrait swaps them). */
const A_SERIES_MM: Record<'A4' | 'A3', { w: number; h: number }> = {
  A4: { w: 297, h: 210 },
  A3: { w: 420, h: 297 },
}

// ---------------------------------------------------------------- scale consensus --
/**
 * Lane R3-scale: the LAST convert job's dimension records (frozen R2
 * DimensionRecord schema) straight out of its result sessions; the panel
 * never interprets them itself: they are POSTed verbatim to the
 * scale-consensus endpoint for the deterministic engine's decision block.
 */
function scaleSessionRecords(sessions: Record<string, unknown> | null): ScaleDimensionRecord[] {
  const dimensions = sessions?.['dimensions']
  if (!dimensions || typeof dimensions !== 'object') {
    return []
  }
  const records = (dimensions as { records?: unknown }).records
  return Array.isArray(records) ? (records as ScaleDimensionRecord[]) : []
}

/** Typed 404/422 surfacing, same "(status) detail" shape the templates lane uses. */
function apiErrorDetail(error: unknown): string {
  return error instanceof ApiError ? `(${error.status}) ${error.message}` : String(error)
}

/**
 * Decision-state view for the Scale consensus card (deliverable B): each
 * state has ONE confirm affordance and NOTHING auto-fills/applies: the
 * confirmed/ambiguous "Use" buttons only prefill the EXISTING manual scale
 * override input; unresolved shows the reason verbatim.
 */
function ScaleConsensusDecisionView({
  decision,
  onUseScale,
}: {
  decision: ScaleConsensusDecision
  onUseScale: (pxPerMm: number) => void
}): React.JSX.Element {
  if (decision.state === 'confirmed') {
    return (
      <div data-testid="scale-consensus-confirmed">
        <p className="tf-muted">
          residual {decision.residualPct}%
        </p>
        <button
          type="button"
          data-testid="scale-consensus-use"
          onClick={() => onUseScale(decision.pxPerMm)}
        >
          Use suggested scale ({decision.pxPerMm} px/mm, {decision.agreementCount} refs)
        </button>
      </div>
    )
  }
  if (decision.state === 'ambiguous') {
    return (
      <div data-testid="scale-consensus-ambiguous">
        {(decision.warnings ?? []).map((warning) => (
          <p key={warning} data-testid="scale-consensus-warning">
            warning: {warning}
          </p>
        ))}
        {decision.candidates.map((candidate, index) => (
          <label key={`${candidate.pxPerMm}-${index}`} className="tf-row">
            <input
              type="radio"
              name="scale-consensus-candidate"
              aria-label={`Scale candidate ${index + 1}`}
              data-testid={`scale-consensus-radio-${index}`}
            />
            <span>
              {candidate.pxPerMm} px/mm ({candidate.count} refs)
            </span>
            <button
              type="button"
              data-testid={`scale-consensus-candidate-${index}`}
              onClick={() => onUseScale(candidate.pxPerMm)}
            >
              Use scale
            </button>
          </label>
        ))}
      </div>
    )
  }
  return (
    <div data-testid="scale-consensus-unresolved">
      <p className="tf-muted" data-testid="scale-consensus-reason">
        {decision.reason}
      </p>
    </div>
  )
}

export function ConvertPagePanel({
  projectId,
  pageRowId,
  rasterDimsPx,
}: {
  projectId: number | null
  pageRowId: number | null
  /** Scanned sheet px size (SourcePage.rasterDims) for the A-series presets. */
  rasterDimsPx?: { w: number; h: number } | null
}): React.JSX.Element {
  const [scope, setScope] = useState<'regions' | 'full'>('regions')
  // --- manual scale override (lane rt-flow) ---------------------------------
  const [overrideInput, setOverrideInput] = useState('')
  const [sheetFormat, setSheetFormat] = useState<'' | 'A4' | 'A3'>('')
  const [presetKey, setPresetKey] = useState('')
  const setScaleOverride = useConvertSessionStore((state) => state.setScaleOverride)
  const convert = useConvertPage(projectId)
  const trackJob = useToolsStore((state) => state.trackJob)

  const phase = useConvertSessionStore((state) => state.phase)
  const convertError = useConvertSessionStore((state) => state.convertError)
  const convertJobId = useConvertSessionStore((state) => state.convertJobId)
  const warnings = useConvertSessionStore((state) => state.convertWarnings)

  // --- scale consensus (lane R3-scale) ---------------------------------------
  /** The terminal convert job's result sessions, kept after the poll settles. */
  const [lastSessions, setLastSessions] = useState<Record<string, unknown> | null>(null)
  const scaleConsensus = useScaleConsensus()
  const consensusRecords = scaleSessionRecords(lastSessions)
  const consensusDecision = scaleConsensus.isError ? null : (scaleConsensus.data?.decision ?? null)

  const job = useJob(phase === 'running' ? convertJobId : null)

  // Terminal convert job → stop tracking and import the result into the
  // review queue (one undo entry; the commit PUT stays a user decision).
  useEffect(() => {
    if (phase !== 'running') {
      return
    }
    const row: JobRow | undefined = job.data
    if (!row || !convertJobFinished(row)) {
      return
    }
    const store = useConvertSessionStore.getState()
    if (row.status === 'failed') {
      store.failConvertJob(String(row.error ?? `convert job #${row.id} ${row.status}`))
      return
    }
    store.finishConvertJob(Array.isArray(row.warnings) ? row.warnings : [])
    const result = (row.result ?? {}) as ConvertResultPayload & { sessions?: Record<string, unknown> }
    // keep the job's sessions for the Scale consensus card (records of the
    // frozen R2 schema live at sessions["dimensions"]["records"], R2 land)
    setLastSessions(result.sessions ?? null)
    const outcome = store.importConvertedEntities(result)
    if (!outcome.ok) {
      // Refused while running cannot happen here (finished first) — surface anyway.
      store.failConvertJob('import refused: another convert job is in flight')
    }
  }, [job.data, phase, convertJobId])

  function runConvert(): void {
    if (!projectId || !pageRowId || convert.isPending || useConvertSessionStore.getState().phase === 'running') {
      return
    }
    useConvertSessionStore.getState().clearConflict()
    convert.mutate(
      { pageId: pageRowId, scope },
      {
        onSuccess: (result) => {
          const jobId = Number(result.jobId)
          if (Number.isFinite(jobId)) {
            useConvertSessionStore.getState().beginConvertJob(jobId)
            // live progress in the existing jobs strip
            trackJob('convert', jobId)
          } else {
            useConvertSessionStore.getState().failConvertJob(String(result.jobId))
          }
        },
        onError: (error) => {
          useConvertSessionStore.getState().failConvertJob(String(error))
        },
      },
    )
  }

  const running = phase === 'running' || convert.isPending
  const blocked = !projectId || !pageRowId || running

  // --- manual scale override (lane rt-flow) -----------------------------------
  /** Free-text → px/mm value; anything non-positive/non-finite disables it. */
  function applyOverrideInput(text: string): void {
    setOverrideInput(text)
    const parsed = Number.parseFloat(text)
    setScaleOverride(Number.isFinite(parsed) && parsed > 0 ? parsed : null)
  }

  /**
   * A4/A3 picker: feeds px/mm from the SCANNED sheet px size over the sheet
   * mm size. The mm dims follow the sheet's orientation (portrait when the
   * scan is taller than wide); the two axis densities are averaged because
   * scan pixel dims only approximate the paper size.
   */
  function handleSheetFormat(next: string): void {
    setSheetFormat(next === 'A4' || next === 'A3' ? next : '')
    if (!next || !rasterDimsPx || !(rasterDimsPx.w > 0) || !(rasterDimsPx.h > 0)) {
      return
    }
    const { w: mmW, h: mmH } = A_SERIES_MM[next as 'A4' | 'A3']
    const portrait = rasterDimsPx.h > rasterDimsPx.w
    const sheetW = portrait ? mmH : mmW
    const sheetH = portrait ? mmW : mmH
    const density = (rasterDimsPx.w / sheetW + rasterDimsPx.h / sheetH) / 2
    applyOverrideInput(String(Math.round(density * 1000) / 1000))
  }

  /** 1:n preset: divides the CURRENT px/mm by n (1 mm on paper = n mm real). */
  function handlePreset(nextKey: string): void {
    setPresetKey('') // reset so the same preset can be applied again
    if (nextKey && overrideInput) {
      const base = Number.parseFloat(overrideInput)
      if (Number.isFinite(base) && base > 0) {
        const preset = SCALE_OVERRIDE_PRESETS.find((entry) => entry.label === nextKey)
        if (preset) {
          applyOverrideInput(String(Math.round((base / preset.ratio) * 1e6) / 1e6))
        }
      }
    }
  }

  /**
   * Scale consensus (lane R3-scale): ask the backend engine for a decision on
   * the LAST convert job's dimension records. Evaluation is read-only: the
   * only mutation it performs is caching the decision; APPLYING a suggestion
   * stays with the user via the per-state Use buttons below.
   */
  function evaluateScaleConsensus(): void {
    if (!pageRowId || consensusRecords.length === 0 || scaleConsensus.isPending) {
      return
    }
    scaleConsensus.mutate({ pageId: pageRowId, body: { records: consensusRecords } })
  }

  /** Pre-fill (verbatim) the EXISTING manual scale override input (state only). */
  function useScaleSuggestion(pxPerMm: number): void {
    applyOverrideInput(Number.isFinite(pxPerMm) && pxPerMm > 0 ? String(pxPerMm) : '')
  }

  return (
    <section className="tf-card" data-testid="convert-panel">
      <h3>Convert page</h3>
      <div className="tf-row" role="group" aria-label="Convert page controls">
        <label className="tf-snap-toggle">
          <span>scope</span>
          <select
            aria-label="Convert scope"
            value={scope}
            disabled={running}
            onChange={(event) => setScope(event.target.value === 'full' ? 'full' : 'regions')}
          >
            <option value="regions">regions</option>
            <option value="full">full</option>
          </select>
        </label>
        <button
          type="button"
          data-testid="convert-run"
          disabled={blocked}
          onClick={runConvert}
        >
          {running ? 'Converting…' : 'Convert page'}
        </button>
      </div>
      {/* ------------------------------------------- manual scale override */}
      <div className="tf-row" role="group" aria-label="Manual scale override" data-testid="scale-override-group">
        <label className="tf-snap-toggle">
          <span>Scale (px/mm) override</span>
          <input
            className="tf-num"
            type="number"
            step={0.001}
            min={0}
            placeholder="px/mm"
            value={overrideInput}
            onChange={(event) => applyOverrideInput(event.target.value)}
            aria-label="Scale (px/mm) override"
            data-testid="scale-override-input"
          />
        </label>
        <label className="tf-snap-toggle">
          <span>Sheet</span>
          <select
            aria-label="Sheet format (A4/A3)"
            value={sheetFormat}
            onChange={(event) => handleSheetFormat(event.target.value)}
          >
            <option value="">—</option>
            <option value="A4">A4</option>
            <option value="A3">A3</option>
          </select>
        </label>
        <label className="tf-snap-toggle">
          <span>1:n preset</span>
          <select
            aria-label="Drawing scale preset (1:n)"
            value={presetKey}
            onChange={(event) => handlePreset(event.target.value)}
          >
            <option value="">—</option>
            {SCALE_OVERRIDE_PRESETS.map((preset) => (
              <option key={preset.label} value={preset.label}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        <p className="tf-muted">
          Manual px/mm scaling for the committed convert entities (no rotation —
          display-only first step). Leave empty to commit honest px entities.
          Sheet pickers feed px/mm from the scanned sheet px size over the sheet
          mm size; it only applies when the drawn sheet is physically A-series
          (A4/A3). The 1:n preset divides the current px/mm by n (1 mm on the
          paper = n mm in the drawing, e.g. a 1:50 style plan).
        </p>
      </div>
      {/* ------------------------------------------- scale consensus (R3-scale) */}
      <div role="group" aria-label="Scale consensus" data-testid="scale-consensus-card">
        <h3>Scale consensus</h3>
        {consensusRecords.length === 0 ? (
          <p className="tf-muted" data-testid="scale-consensus-neutral">
            not yet decided
          </p>
        ) : null}
        {consensusRecords.length > 0 ? (
          <>
            <button
              type="button"
              data-testid="scale-consensus-evaluate"
              disabled={scaleConsensus.isPending}
              onClick={evaluateScaleConsensus}
            >
              {scaleConsensus.isPending ? 'Evaluating...' : 'Evaluate scale consensus'}
            </button>
            {scaleConsensus.isError ? (
              <span className="tf-error" role="alert" data-testid="scale-consensus-error">
                {apiErrorDetail(scaleConsensus.error)}
              </span>
            ) : null}
            {consensusDecision ? (
              <ScaleConsensusDecisionView decision={consensusDecision} onUseScale={useScaleSuggestion} />
            ) : null}
            {!consensusDecision && !scaleConsensus.isError && !scaleConsensus.isPending ? (
              <p className="tf-muted" data-testid="scale-consensus-neutral">
                not yet decided
              </p>
            ) : null}
          </>
        ) : null}
      </div>
      {!pageRowId ? <p className="tf-muted">Select a source page to convert.</p> : null}
      {convert.isError ? (
        <span className="tf-error" role="alert">
          {String(convert.error)}
        </span>
      ) : null}
      {convertError ? (
        <span className="tf-error" role="alert">
          {convertError}
        </span>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="tf-job-warnings">
          {warnings.map((warning, index) => (
            <li key={index} className="tf-muted">
              ⚠ {warning}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
