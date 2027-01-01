// Font Maker root: a project library plus a four-stage flow inside an opened
// project. Without an open project you see the library only; opening one
// switches to the stepper (dots + back / forward) and routes each stage
// component. Every project mutation autosaves into IndexedDB via projectStore.

import { useCallback, useEffect, useState } from 'react'

import type { FontAsset } from '../types'
import type { FontMakerProject, ScannedGlyph, TemplateConfig } from '../lib/fontmaker/types'
import {
  createFontMakerProject,
  deleteFontMakerProject,
  listFontMakerProjects,
  loadFontMakerProject,
  saveFontMakerProject,
} from '../lib/fontmaker/projectStore'

import {
  PROJECT_STAGES,
  STAGE_LABELS,
  type FontMakerStage,
} from './fontmaker/stageUtils'
import { ProjectsStage } from './fontmaker/ProjectsStage'
import { TemplateStage } from './fontmaker/TemplateStage'
import { ScanStage } from './fontmaker/ScanStage'
import { ReviewStage } from './fontmaker/ReviewStage'
import { ExportStage, type FontWrittenResult } from './fontmaker/ExportStage'

export type FontMakerPageProps = {
  fonts: FontAsset[]
  /** App plumbing: register built font bytes in the plotter library. */
  onExportedFont: (bytes: ArrayBuffer, name: string) => Promise<FontWrittenResult>
}

export function FontMakerPage({ fonts, onExportedFont }: FontMakerPageProps) {
  const [projects, setProjects] = useState<FontMakerProject[]>([])
  const [project, setProject] = useState<FontMakerProject | null>(null)
  const [stage, setStage] = useState<FontMakerStage>('projects')
  const [status, setStatus] = useState('')
  const [saveIssue, setSaveIssue] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void listFontMakerProjects().then((list) => {
      if (!cancelled) setProjects(list)
    }, () => {
      if (!cancelled) setStatus('Font Maker projects could not be listed from local storage.')
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Persist AFTER the caller-supplied mutated project is current.
  const persist = useCallback((next: FontMakerProject): void => {
    setProject(next)
    void saveFontMakerProject(next).then(
      () => {
        setSaveIssue(null)
        setProjects((current) => {
          const index = current.findIndex((entry) => entry.id === next.id)
          if (index < 0) return [...current, { ...next }]
          const copy = [...current]
          copy[index] = { ...next }
          return copy
        })
      },
      () => setSaveIssue('Autosave into local storage failed; changes are kept in memory.'),
    )
  }, [])

  const handleCreate = async (name: string): Promise<void> => {
    const created = await createFontMakerProject(name)
    setProjects((current) => [...current, created])
    setProject(created)
    setStage('template')
    setStatus(`Project "${name}" created.`)
  }

  const handleOpen = async (id: string): Promise<void> => {
    const loaded = await loadFontMakerProject(id)
    if (!loaded) {
      setStatus('That project could not be loaded.')
      return
    }
    setProject(loaded)
    setStage('template')
    setStatus('')
  }

  const handleClose = (): void => {
    setProject(null)
    setStage('projects')
    setStatus('')
  }

  const handleDelete = async (id: string): Promise<void> => {
    await deleteFontMakerProject(id)
    const next = projects.filter((entry) => entry.id !== id)
    setProjects(next)
    if (project?.id === id) {
      setProject(null)
      setStage('projects')
    }
    setStatus('Project deleted.')
  }

  if (!project) {
    return (
      <div className="fontmaker-wrap">
        {status ? <p className="fontmaker-note">{status}</p> : null}
        {saveIssue ? <p className="fontmaker-warning">{saveIssue}</p> : null}
        <ProjectsStage
          projects={projects}
          activeProject={null}
          onCreateProject={handleCreate}
          onOpenProject={handleOpen}
          onDeleteProject={handleDelete}
        />
      </div>
    )
  }

  const stageIndex = PROJECT_STAGES.indexOf(stage)
  const lastStage = PROJECT_STAGES.length - 1

  return (
    <div className="fontmaker-wrap">
      <header className="fontmaker-head">
        <div className="fontmaker-headname">
          <strong>{project.name}</strong>
          <span>{STAGE_LABELS[stage]}</span>
        </div>
        <button type="button" className="fontmaker-close" onClick={handleClose}>
          Close project
        </button>
      </header>

      <nav className="fontmaker-stepper" aria-label="Font maker stages">
        <button
          type="button"
          className="fontmaker-steparrow"
          aria-label="Previous stage"
          disabled={stageIndex <= 0}
          onClick={() => {
            setStage(PROJECT_STAGES[stageIndex - 1]!)
            setStatus('')
          }}
        >
          ‹
        </button>
        <ol className="fontmaker-steps">
          {PROJECT_STAGES.map((id, index) => (
            <li
              key={id}
              className={`${index === stageIndex ? 'active' : ''} ${index < stageIndex ? 'done' : ''}`}
            >
              <button type="button" onClick={() => {
                setStage(id)
                setStatus('')
              }}>
                <span className="fontmaker-dot" aria-hidden="true" />
                <span className="fontmaker-steplabel">{STAGE_LABELS[id]}</span>
              </button>
            </li>
          ))}
        </ol>
        <button
          type="button"
          className="fontmaker-steparrow"
          aria-label="Next stage"
          disabled={stageIndex >= lastStage}
          onClick={() => {
            setStage(PROJECT_STAGES[stageIndex + 1]!)
            setStatus('')
          }}
        >
          ›
        </button>
      </nav>

      {status ? <p className="fontmaker-note">{status}</p> : null}
      {saveIssue ? <p className="fontmaker-warning">{saveIssue}</p> : null}

      {stage === 'template' ? (
        <TemplateStage
          project={project}
          fonts={fonts}
          onConfigChange={(config: TemplateConfig) => persist({ ...project, templateConfig: config })}
          onKitIdsChange={(kitIds) => persist({ ...project, kitIds })}
          onExtraCharsChange={(extraChars) => persist({ ...project, extraChars })}
          onPendingLigaturesChange={(pendingLigatures) => persist({ ...project, pendingLigatures })}
          onStatus={setStatus}
        />
      ) : null}
      {stage === 'scan' ? (
        <ScanStage
          project={project}
          onGlyphsChange={(glyphs: ScannedGlyph[], pagesScanned: number, ligatureDefs) =>
            persist({
              ...project,
              glyphs,
              glyphPages: project.glyphPages + pagesScanned,
              // scanned ligature defs land in the SAME persist as their glyph
              // records (sequence + record id always consistent)
              ligatures: [...(project.ligatures ?? []), ...ligatureDefs],
            })
          }
          onStatus={setStatus}
        />
      ) : null}
      {stage === 'review' ? (
        <ReviewStage
          project={project}
          onGlyphsChange={(glyphs: ScannedGlyph[]) => persist({ ...project, glyphs })}
          onLigaturesChange={(ligatures) => persist({ ...project, ligatures })}
          onLigatureCreate={(glyphs, ligatures) => persist({ ...project, glyphs, ligatures })}
          onStatus={setStatus}
        />
      ) : null}
      {stage === 'export' ? (
        <ExportStage project={project} onExportedFont={onExportedFont} onStatus={setStatus} />
      ) : null}
    </div>
  )
}