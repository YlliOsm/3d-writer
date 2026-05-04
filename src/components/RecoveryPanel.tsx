import { Panel, ActionButton } from './ui'
import type { ValidationIssue } from '../types'

export type RecoveryAction = {
  id: string
  label: string
  onClick: () => void
}

type RecoveryPanelProps = {
  issues: ValidationIssue[]
  actions: RecoveryAction[]
}

export function RecoveryPanel({ issues, actions }: RecoveryPanelProps) {
  if (issues.length === 0 && actions.length === 0) {
    return null
  }

  return (
    <Panel
      title="Recovery & Diagnostics"
      subtitle="This section stays at the bottom so backup resets and validation notes are out of the way until you need them."
    >
      {issues.length > 0 ? (
        <div className="warning-list">
          {issues.map((issue) => (
            <p key={`${issue.path}-${issue.message}`}>
              <strong>{issue.severity === 'error' ? 'Error' : 'Warning'}:</strong> {issue.message}
            </p>
          ))}
        </div>
      ) : null}
      {actions.length > 0 ? (
        <div className="button-row compact">
          {actions.map((action) => (
            <ActionButton key={action.id} label={action.label} onClick={action.onClick} variant="ghost" />
          ))}
        </div>
      ) : null}
    </Panel>
  )
}
