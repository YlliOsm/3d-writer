/**
 * Validation panel: runs the run-validation job kind and renders the
 * severity-tiered issue list (fatal / warn / advisory, SPEC §10); clicking an
 * issue selects its entity in the viewport.
 */
import { useRef } from 'react'

import { useCreateJob, useJob } from '../../api/hooks'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { useEditorStore } from '../../plotforge-state/editorStore'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import './panels.css'

export interface ValidationIssue {
  severity: string
  check: string
  entityId: string
  message: string
}

export interface ValidationJobResult {
  issues: ValidationIssue[]
  tiers: Record<string, ValidationIssue[]>
  ok: boolean
}

const TIER_LABEL: Record<string, string> = {
  fatal: 'Fatal',
  warnings: 'Warnings',
  advisory: 'Advisory',
}

export function ValidationPanel({
  editor,
  projectId,
}: {
  editor: DocumentEditor
  projectId: number | null
}): React.JSX.Element {
  const createJob = useCreateJob(projectId)
  const trackJob = useToolsStore((state) => state.trackJob)
  const jobId = useToolsStore((state) => state.trackedJobs['validation'] ?? null)
  const job = useJob(jobId)
  const setSelectedEntity = useEditorStore((state) => state.setSelectedEntity)
  const listedRef = useRef<ValidationJobResult | null>(null)

  const result: ValidationJobResult | null =
    job.data && (job.data.status === 'completed' || job.data.status === 'done')
      ? (job.data.result as ValidationJobResult | undefined) ?? null
      : null
  if (result) {
    listedRef.current = result
  }

  function run(): void {
    if (!editor.doc || !projectId) {
      return
    }
    const doc = editor.doc
    createJob.mutate(
      {
        kind: 'run-validation',
        params: {
          entities: doc.entities,
          constraints: doc.constraints ?? [],
          dimensions: doc.dimensions ?? [],
          pageDims: doc.project?.pageDims ?? [],
        },
      },
      { onSuccess: (row) => trackJob('validation', row.id) },
    )
  }

  const shown = result ?? listedRef.current

  return (
    <section className="tf-card" data-testid="validation-panel">
      <h3>Validation</h3>
      <div className="tf-row">
        <button type="button" disabled={!projectId || createJob.isPending || !editor.doc} onClick={run}>
          {createJob.isPending ? 'Running…' : 'Run validation'}
        </button>
        {job.data ? (
          <span className="tf-muted">
            {String(job.data.status)} {typeof job.data.progress === 'number' ? `${Math.round(job.data.progress * 100)}%` : ''}
          </span>
        ) : null}
        {createJob.isError ? <span className="tf-error">{String(createJob.error)}</span> : null}
      </div>

      {shown ? (
        <>
          <p className={shown.ok ? 'tf-muted' : 'tf-error'} role={shown.ok ? undefined : 'alert'}>
            {shown.ok ? 'No fatal issues.' : `${shown.tiers?.fatal?.length ?? 0} fatal issue(s).`}
          </p>
          <ul className="tf-panel-list" data-testid="validation-issues">
            {(['fatal', 'warnings', 'advisory'] as const).map((tier) => {
              const issues = shown.tiers?.[tier] ?? []
              if (issues.length === 0) {
                return null
              }
              return (
                <li key={tier}>
                  <strong className={`tf-tier tf-tier-${tier}`}>{TIER_LABEL[tier]}</strong>
                  <ul className="tf-panel-list">
                    {issues.map((issue, index) => (
                      <li key={`${issue.check}-${issue.entityId}-${index}`}>
                        <button
                          type="button"
                          className="tf-issue-row"
                          onClick={() => setSelectedEntity([issue.entityId])}
                          title="Select entity in viewport"
                        >
                          <span className={`tf-badge tf-badge-${tier}`}>{issue.severity}</span> {issue.check}
                          <span className="tf-muted"> {issue.entityId}</span>
                          <br />
                          <span className="tf-muted">{issue.message}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </li>
              )
            })}
          </ul>
        </>
      ) : (
        <p className="tf-muted">Run validation to tier-check duplicates, zero-length, overlaps, conflicts…</p>
      )}
    </section>
  )
}

/** Hook helper re-exported for tests. */
export function useValidationResult(): ValidationJobResult | null {
  const jobId = useToolsStore((state) => state.trackedJobs['validation'] ?? null)
  const job = useJob(jobId)
  const done = job.data && (job.data.status === 'completed' || job.data.status === 'done')
  return done ? (job.data?.result as ValidationJobResult | undefined) ?? null : null
}
