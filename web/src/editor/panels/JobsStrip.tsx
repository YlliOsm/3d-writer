/**
 * Right-side jobs strip: live progress (bar + stage + warnings) for the jobs
 * the panels tracked, plus the recent history. Active jobs poll at 1 s via
 * F1's useJob hook.
 */
import { useJob, useJobs } from '../../api/hooks'
import type { JobRow } from '../../api/types'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import './panels.css'

export function JobsStrip({ projectId }: { projectId: number | null }): React.JSX.Element {
  const trackedJobs = useToolsStore((state) => state.trackedJobs)
  const clearTrackedJobs = useToolsStore((state) => state.clearTrackedJobs)
  const jobsQuery = useJobs(projectId)

  const trackedIds = [...new Set(Object.values(trackedJobs).filter((id): id is number => id != null))]

  const recent: JobRow[] = []
  for (const rows of Object.values(jobsQuery.data ?? {})) {
    recent.push(...rows)
  }
  recent.sort((a, b) => Number(b.id) - Number(a.id))
  const recentSlice = recent.slice(0, 8)

  return (
    <section className="tf-card" data-testid="jobs-strip">
      <h3>Jobs</h3>

      {trackedIds.length > 0 ? (
        <ul className="tf-panel-list">
          {trackedIds.map((id) => (
            <li key={id}>
              <TrackedJobRow jobId={id} />
            </li>
          ))}
          <li>
            <button type="button" onClick={clearTrackedJobs}>
              Clear tracked
            </button>
          </li>
        </ul>
      ) : (
        <p className="tf-muted">Run solve / validation / compare to see live progress.</p>
      )}

      <ul className="tf-panel-list">
        {recentSlice.map((row) => (
          <li key={row.id} className="tf-item">
            <strong>{row.kind}</strong> <span className="tf-muted">{row.status}</span> {' · '}
            {Math.round((row.progress ?? 0) * 100)}%{row.stage ? ` · ${row.stage}` : ''}
          </li>
        ))}
        {recentSlice.length === 0 ? <li className="tf-muted">No jobs yet.</li> : null}
      </ul>
    </section>
  )
}

function TrackedJobRow({ jobId }: { jobId: number }): React.JSX.Element | null {
  const job = useJob(jobId)
  if (!job.data) {
    return null
  }
  const row = job.data
  const active = row.status === 'queued' || row.status === 'running' || row.status === 'pending' || row.status === 'started'
  const warnings = Array.isArray(row.warnings) ? row.warnings : []
  return (
    <div className="tf-job-row" data-job-id={row.id} data-status={row.status}>
      <div className="tf-job-head">
        <strong>#{row.id} {row.kind}</strong>
        <span className="tf-muted">{row.status}{row.stage ? ` · ${row.stage}` : ''}</span>
      </div>
      <div className="tf-progress" role="progressbar" aria-valuenow={Math.round((row.progress ?? 0) * 100)} aria-valuemin={0} aria-valuemax={100}>
        <div className="tf-progress-fill" style={{ width: `${Math.round((row.progress ?? 0) * 100)}%` }} />
      </div>
      {row.status === 'failed' && row.error ? (
        <span className="tf-error" role="alert">
          {String(row.error).split('\n')[0]}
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
      {active ? null : null}
    </div>
  )
}
