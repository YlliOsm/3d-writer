// Projects stage: create / open / delete named handwriting-font projects.
// Defaults (metrics incl.) come from projectStore.createFontMakerProject,
// which itself starts every project from geometry.DEFAULT_TEMPLATE_CONFIG.

import { useState } from 'react'

import { Panel, ActionButton, StatBadge, InfoRow } from '../../components/ui'
import { sanitizeFileName } from '../../lib/files'
import type { FontMakerProject } from '../../lib/fontmaker/types'

type ProjectsStageProps = {
  projects: FontMakerProject[]
  activeProject: FontMakerProject | null
  onCreateProject: (name: string) => Promise<void>
  onOpenProject: (id: string) => Promise<void>
  onDeleteProject: (id: string) => Promise<void>
}

export function ProjectsStage({
  projects,
  activeProject,
  onCreateProject,
  onOpenProject,
  onDeleteProject,
}: ProjectsStageProps) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed || busy) return
    setBusy(true)
    try {
      await onCreateProject(trimmed)
      setName('')
    } finally {
      setBusy(false)
    }
  }

  const sorted = [...projects].sort((a, b) => b.updatedAt - a.updatedAt)

  return (
    <div className="fontmaker-grid">
      <Panel
        title="Font Maker projects"
        subtitle="A project keeps its template settings, scanned glyph variants and built font in your browser. Create one per handwriting font."
      >
        <div className="toolbar-row">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submit()
            }}
            placeholder="New project name (used as the font family)"
            aria-label="New project name"
          />
          <ActionButton label={busy ? 'Creating...' : 'Create project'} onClick={() => void submit()} disabled={busy} />
        </div>
        <div className="fontmaker-kitlist">
          {sorted.map((project) => (
            <div key={project.id} className="fontmaker-projectrow">
              <button
                type="button"
                className={`fontmaker-rowbtn ${project.id === activeProject?.id ? 'active' : ''}`}
                onClick={() => void onOpenProject(project.id)}
              >
                <span>
                  <strong>{project.name}</strong>
                  <span>
                    {project.glyphPages} scanned page{project.glyphPages === 1 ? '' : 's'} ·{' '}
                    {project.glyphs.length} glyph record{project.glyphs.length === 1 ? '' : 's'} ·{' '}
                    updated {new Date(project.updatedAt).toLocaleString()}
                  </span>
                </span>
              </button>
              <div className="button-row compact">
                <ActionButton label="Open project" onClick={() => void onOpenProject(project.id)} />
                <ActionButton
                  label="Delete"
                  onClick={() => void onDeleteProject(project.id)}
                  variant="ghost"
                />
              </div>
            </div>
          ))}
          {sorted.length === 0 ? (
            <p className="empty-state">No Font Maker projects yet. Name one above to get started.</p>
          ) : null}
        </div>
      </Panel>

      <Panel title="Lifecycle" subtitle="All state lives in your browser (IndexedDB). Nothing is uploaded anywhere.">
        {activeProject ? (
          <div className="info-grid">
            <InfoRow label="Active project" value={activeProject.name} />
            <InfoRow
              label="Download name stems"
              value={`${sanitizeFileName(activeProject.name)}.pdf / .otf`}
            />
            <InfoRow label="Glyphs so far" value={String(activeProject.glyphs.length)} />
            <InfoRow label="Scanned pages" value={String(activeProject.glyphPages)} />
          </div>
        ) : (
          <div className="info-grid">
            <StatBadge label="Projects" value={String(projects.length)} />
            <StatBadge
              label="Glyph records total"
              value={String(projects.reduce((sum, p) => sum + p.glyphs.length, 0))}
            />
            <StatBadge
              label="Scanned pages total"
              value={String(projects.reduce((sum, p) => sum + p.glyphPages, 0))}
            />
          </div>
        )}
      </Panel>
    </div>
  )
}
