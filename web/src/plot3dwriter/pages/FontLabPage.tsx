import { useState, type RefObject } from 'react'

import { FontPreviewCard } from '../components/FontPreviewCard'
import { ActionButton, Field, InfoRow, Panel } from '../components/ui'
import { FontMakerPage, type FontMakerPageProps } from './FontMakerPage'
import type { FontAsset } from '../types'

type FontLabPageProps = {
  filteredLibraryFonts: FontAsset[]
  filteredLocalFonts: LocalFontData[]
  fontUploadRef: RefObject<HTMLInputElement | null>
  fonts: FontAsset[]
  importSelectedLocalFont: () => Promise<void>
  isScanningLocalFonts: boolean
  libraryFilter: string
  localFontFilter: string
  navigateToWorkspace: () => void
  removeCustomFont: (fontId: string) => Promise<void>
  scanLocalFonts: () => Promise<void>
  selectedLibraryFont: FontAsset | null
  selectedLibraryFontId: string | null
  selectedLocalFontName: string
  setLibraryFilter: (value: string) => void
  setLocalFontFilter: (value: string) => void
  setSelectedLibraryFontId: (id: string | null) => void
  setSelectedLocalFontName: (value: string) => void
  /** New (FM-UI): App plumbing so a built font lands in the plotter library. */
  addGeneratedFont: FontMakerPageProps['onExportedFont']
}

export function FontLabPage({
  filteredLibraryFonts,
  filteredLocalFonts,
  fontUploadRef,
  fonts,
  importSelectedLocalFont,
  isScanningLocalFonts,
  libraryFilter,
  localFontFilter,
  navigateToWorkspace,
  removeCustomFont,
  scanLocalFonts,
  selectedLibraryFont,
  selectedLibraryFontId,
  selectedLocalFontName,
  setLibraryFilter,
  setLocalFontFilter,
  setSelectedLibraryFontId,
  setSelectedLocalFontName,
  addGeneratedFont,
}: FontLabPageProps) {
  // Internal tab switcher (FM-UI): 'Fonts' keeps the original markup, 'Font
  // Maker' swaps in the staged FontMakerPage. The tab lives here only - no new
  // URL route.
  const [tab, setTab] = useState<'Fonts' | 'Font Maker'>('Fonts')

  if (tab === 'Font Maker') {
    return (
      <main className="fontmaker-labwrap">
        <div className="fontmaker-tabs" role="tablist" aria-label="Font Lab sections">
          <button
            className="fontmaker-tab"
            type="button"
            role="tab"
            aria-selected={false}
            onClick={() => setTab('Fonts')}
          >
            Fonts
          </button>
          <button
            className="fontmaker-tab active"
            type="button"
            role="tab"
            aria-selected={true}
            onClick={() => setTab('Font Maker')}
          >
            Font Maker
          </button>
        </div>
        <FontMakerPage fonts={fonts} onExportedFont={addGeneratedFont} />
      </main>
    )
  }

  return (
    <div className="fontmaker-labwrap">
      <div className="fontmaker-tabs" role="tablist" aria-label="Font Lab sections">
        <button
          className="fontmaker-tab active"
          type="button"
          role="tab"
          aria-selected={true}
          onClick={() => setTab('Fonts')}
        >
          Fonts
        </button>
        <button
          className="fontmaker-tab"
          type="button"
          role="tab"
          aria-selected={false}
          onClick={() => setTab('Font Maker')}
        >
          Font Maker
        </button>
      </div>
      <main className="font-lab-grid">
      <section className="font-lab-main">
        <Panel title="Library" subtitle="Everything available to the workspace lives here. Bundled fonts stay fixed and custom fonts can be removed.">
          <div className="toolbar-row">
            <input value={libraryFilter} onChange={(event) => setLibraryFilter(event.target.value)} placeholder="Search library" />
            <ActionButton
              label="Upload fonts"
              onClick={() => {
                fontUploadRef.current?.click()
              }}
            />
          </div>
          <div className="font-list large">
            {filteredLibraryFonts.map((font) => (
              <button
                key={font.id}
                className={`library-item ${font.id === selectedLibraryFontId ? 'active' : ''}`}
                type="button"
                onClick={() => setSelectedLibraryFontId(font.id)}
              >
                <div>
                  <strong>{font.name}</strong>
                  <span>
                    {font.style} · {font.source}
                  </span>
                </div>
                {font.source === 'bundled' ? <span className="pill-tag">Default</span> : <span className="pill-tag subtle">Custom</span>}
              </button>
            ))}
            {filteredLibraryFonts.length === 0 ? <p className="empty-state">No fonts match that filter.</p> : null}
          </div>
        </Panel>

        <Panel title="Font Preview" subtitle="Preview the selected library font before using it in the workspace or exporting a bundled document.">
          <FontPreviewCard font={selectedLibraryFont} />
          {selectedLibraryFont ? (
            <div className="info-grid">
              <InfoRow label="Family" value={selectedLibraryFont.family} />
              <InfoRow label="Style" value={selectedLibraryFont.style} />
              <InfoRow label="Source" value={selectedLibraryFont.source} />
              <InfoRow label="Use in workspace" value="Available now" />
            </div>
          ) : null}
          <div className="button-row compact">
            <ActionButton label="Go to workspace" onClick={navigateToWorkspace} variant="ghost" />
            {selectedLibraryFont && selectedLibraryFont.source !== 'bundled' ? (
              <ActionButton label="Remove font" onClick={() => void removeCustomFont(selectedLibraryFont.id)} variant="ghost" />
            ) : null}
          </div>
        </Panel>
      </section>

      <aside className="font-lab-side">
        <Panel title="Import from Device" subtitle="Add standalone font files to the library. Supported: ttf, otf, woff, and woff2.">
          <ActionButton
            label="Choose files"
            onClick={() => {
              fontUploadRef.current?.click()
            }}
          />
        </Panel>

        <Panel title="Import Local Fonts" subtitle="Scan system fonts in supported Chromium browsers, then import the one you want to keep in the library.">
          <div className="button-row compact">
            <ActionButton label={isScanningLocalFonts ? 'Scanning…' : 'Scan local fonts'} onClick={() => void scanLocalFonts()} />
          </div>
          <Field label="Filter scanned fonts">
            <input value={localFontFilter} onChange={(event) => setLocalFontFilter(event.target.value)} placeholder="Search scanned fonts" />
          </Field>
          <Field label="Choose local font">
            <select value={selectedLocalFontName} onChange={(event) => setSelectedLocalFontName(event.target.value)}>
              {filteredLocalFonts.length > 0 ? (
                filteredLocalFonts.map((font) => (
                  <option key={font.postscriptName} value={font.postscriptName}>
                    {font.fullName}
                  </option>
                ))
              ) : (
                <option value="">No scanned fonts yet</option>
              )}
            </select>
          </Field>
          <ActionButton label="Import selected local font" onClick={() => void importSelectedLocalFont()} />
        </Panel>

        <Panel title="Library Summary" subtitle="Quick totals for what is currently available across all local projects.">
          <div className="info-grid">
            <InfoRow label="Total fonts" value={String(fonts.length)} />
            <InfoRow label="Bundled fonts" value={String(fonts.filter((font) => font.source === 'bundled').length)} />
            <InfoRow label="Uploaded fonts" value={String(fonts.filter((font) => font.source === 'uploaded').length)} />
            <InfoRow label="Local imports" value={String(fonts.filter((font) => font.source === 'local').length)} />
          </div>
        </Panel>
      </aside>
      </main>
    </div>
  )
}
