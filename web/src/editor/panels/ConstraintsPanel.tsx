/**
 * Constraints inspector (SPEC §7/S8): list constraints with type, entities,
 * residual, driving/reference + enabled toggles; create from the current
 * selection; run the solve-constraints job and show the solver status readout.
 * Applied solver adjustments land back in the document via the PUT flow.
 */
import { useEffect, useRef, useState } from 'react'

import type { ConstraintStatus, Entity } from '../../api/types'
import { useCreateJob, useJob } from '../../api/hooks'
import { applySolverResult, nextId, patchConstraint, removeConstraints, upsertConstraint } from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { useEditorStore } from '../../plotforge-state/editorStore'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import { coincidentConstraint } from '../tools/operations'
import './panels.css'

const CONSTRAINT_TYPES = [
  'coincident',
  'horizontal',
  'vertical',
  'parallel',
  'perpendicular',
  'tangent-line-arc',
  'tangent-arc-arc',
  'concentric',
  'equal-length',
  'equal-radius',
  'fixed-length',
  'radius',
  'diameter',
  'h-distance',
  'v-distance',
  'point-distance',
  'angle',
  'fixed-point',
] as const

export function ConstraintsPanel({
  editor,
  projectId,
}: {
  editor: DocumentEditor
  projectId: number | null
}): React.JSX.Element {
  const doc = editor.doc
  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const createJob = useCreateJob(projectId)
  const trackJob = useToolsStore((state) => state.trackJob)
  const lastSolveJobId = useToolsStore((state) => state.trackedJobs['solve'] ?? null)
  const solveJob = useJob(lastSolveJobId)
  const appliedJobRef = useRef<number | null>(null)

  const [newType, setNewType] = useState<string>('coincident')
  const [parameterValue, setParameterValue] = useState('')

  // Apply the finished solve once per job id: adjusted geometries + residuals.
  useEffect(() => {
    const job = solveJob.data
    if (!job || job.status !== 'completed' && job.status !== 'done') {
      return
    }
    if (appliedJobRef.current === job.id) {
      return
    }
    const result = job.result as {
      status?: string
      perConstraintResiduals?: Record<string, number>
      adjustedEntities?: Record<string, Record<string, unknown>>
    } | undefined
    if (!result) {
      return
    }
    appliedJobRef.current = job.id
    editor.update((doc_) => applySolverResult(doc_, result))
  }, [solveJob.data, editor])

  if (!doc) {
    return (
      <section className="tf-card" data-testid="constraints-panel">
        <h3>Constraints</h3>
        <p className="tf-muted">Open a project to inspect constraints.</p>
      </section>
    )
  }

  const constraints = doc.constraints ?? []

  function createFromSelection(): void {
    if (!doc) {
      return
    }
    const byId = new Map(doc.entities.map((entity) => [entity.id, entity]))
    const picked: Entity[] = selectedEntityIds
      .map((id) => byId.get(id))
      .filter((entity): entity is Entity => Boolean(entity))
    editor.update((doc_) => {
      if (newType === 'coincident' && picked.length === 2) {
        const constraint = coincidentConstraint(picked[0], picked[1], nextId(doc_, 'con'))
        return constraint ? upsertConstraint(doc_, constraint) : doc_
      }
      const parameter = parameterValue.trim() === '' ? null : guessParameter(newType, Number.parseFloat(parameterValue))
      return upsertConstraint(doc_, {
        id: nextId(doc_, 'con'),
        type: newType,
        entityIds: picked.map((entity) => entity.id),
        parameter,
        status: 'driving',
        enabled: true,
      })
    })
  }

  function solve(): void {
    if (!doc || !projectId) {
      return
    }
    const entities = Object.fromEntries(doc.entities.map((entity) => [entity.id, entity]))
    createJob.mutate(
      { kind: 'solve-constraints', params: { entities, constraints: doc.constraints ?? [] } },
      { onSuccess: (row) => trackJob('solve', row.id) },
    )
  }

  const solverReadout = solveJob.data
    ? `${String(solverJobStatus(solveJob.data.status))}${typeof solveJob.data.result?.status === 'string' ? ` · ${String(solveJob.data.result.status)}` : ''}`
    : 'no solve run yet'

  return (
    <section className="tf-card" data-testid="constraints-panel">
      <h3>Constraints</h3>

      <div className="tf-row" aria-label="Solver status">
        <button type="button" disabled={!projectId || createJob.isPending} onClick={solve}>
          {createJob.isPending ? 'Solving…' : 'Solve'}
        </button>
        <span className="tf-muted" data-testid="solver-readout">
          {solverReadout}
        </span>
        {createJob.isError ? <span className="tf-error">{String(createJob.error)}</span> : null}
        {solveJob.data?.status === 'failed' ? (
          <span className="tf-error" role="alert">
            solve job failed
          </span>
        ) : null}
      </div>

      <div className="tf-row tf-constraint-create">
        <select value={newType} aria-label="Constraint type" onChange={(event) => setNewType(event.target.value)}>
          {CONSTRAINT_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <input
          className="tf-num"
          type="number"
          step={0.1}
          placeholder="value (dist/angle…)"
          value={parameterValue}
          aria-label="Constraint parameter value"
          onChange={(event) => setParameterValue(event.target.value)}
        />
        <button type="button" disabled={selectedEntityIds.length === 0} onClick={createFromSelection}>
          Create from selection
        </button>
      </div>

      <ul className="tf-panel-list">
        {constraints.map((constraint) => (
          <li key={constraint.id} className="tf-constraint-row" data-constraint-id={constraint.id}>
            <input
              type="checkbox"
              checked={constraint.enabled ?? true}
              title="Enabled"
              aria-label={`Enabled state of ${constraint.id}`}
              onChange={(event) => editor.update((doc_) => patchConstraint(doc_, constraint.id, { enabled: event.target.checked }))}
            />
            <strong>{constraint.type}</strong>
            <span className="tf-muted">{constraint.entityIds.join(' + ')}</span>
            <select
              value={constraint.status ?? 'driving'}
              aria-label={`Driving/reference of ${constraint.id}`}
              onChange={(event) =>
                editor.update((doc_) =>
                  patchConstraint(doc_, constraint.id, { status: event.target.value as ConstraintStatus }),
                )
              }
            >
              <option value="driving">driving</option>
              <option value="reference">reference</option>
            </select>
            <span className="tf-muted">
              residual {typeof constraint.residual === 'number' ? constraint.residual.toPrecision(3) : '—'}
              {constraint.parameter ? ` · ${JSON.stringify(constraint.parameter)}` : ''}
            </span>
            <button
              type="button"
              className="tf-icon-btn"
              title="Delete constraint"
              onClick={() => editor.update((doc_) => removeConstraints(doc_, [constraint.id]))}
            >
              ✕
            </button>
          </li>
        ))}
        {constraints.length === 0 ? <li className="tf-muted">No constraints.</li> : null}
      </ul>
    </section>
  )
}

function guessParameter(type: string, value: number): Record<string, number> | null {
  if (!Number.isFinite(value)) {
    return null
  }
  if (type === 'angle') {
    return { angle: value }
  }
  if (type === 'h-distance' || type === 'v-distance' || type === 'point-distance') {
    return { distance: value }
  }
  if (type === 'fixed-length' || type === 'radius' || type === 'diameter') {
    return { length: value }
  }
  return { value }
}

function solverJobStatus(status: string | undefined): string {
  return status ?? '—'
}
