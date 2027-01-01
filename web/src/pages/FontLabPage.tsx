import { useState, type RefObject } from 'react'

import { FontPreviewCard } from '../components/FontPreviewCard'
import { ActionButton, Field, InfoRow, Panel } from '../components/ui'
// Font Maker (wave FM) lives in the plot3dwriter subpackage and is mounted here
// as the second Font Lab tab. Type mirrors (src/types.ts vs plot3dwriter/types.ts)
// are structurally identical, so the subpackage components interop without casts.
import { FontMakerPage } from '../plot3dwriter/pages/FontMakerPage'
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
  onExportedFont: (bytes: ArrayBuffer, name: string) => Promise<{ ok: boolean; source: string; fontId?: string }>
  removeCustomFont: (fontId: string) => Promise<void>
  scanLocalFonts: () => Promise<void>
  selectedLibraryFont: FontAsset | null
  selectedLibraryFontId: string | null
  selectedLocalFontName: string
  setLibraryFilter: (value: string) => void
  setLocalFontFilter: (value: string) => void
  setSelectedLibraryFontId: (id: string | null) => void
  setSelectedLocalFontName: (value: string) => void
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
  onExportedFont,
  removeCustomFont,
  scanLocalFonts,
  selectedLibraryFont,
  selectedLibraryFontId,
  selectedLocalFontName,
  setLibraryFilter,
  setLocalFontFilter,
  setSelectedLibraryFontId,
  setSelectedLocalFontName,
}: FontLabPageProps) {
  const [tab, setTab] = useState<'Fonts' | 'Font Maker'>('Fonts')
  return (
    <main className="fontmaker-labwrap">
      <div className="fontmaker-tabs">
        <button type="button" className={tab === 'Fonts' ? 'fontmaker-tab active' : 'fontmaker-tab'} onClick={() => setTab('Fonts')}>
          Fonts
        </button>
        <button type="button" className={tab === 'Font Maker' ? 'fontmaker-tab active' : 'fontmaker-tab'} onClick={() => setTab('Font Maker')}>
          Font Maker
        </button>
      </div>
      {tab === 'Font Maker' ? (
        <div className="fontmaker-shellmount">
          <FontMakerPage fonts={fonts} onExportedFont={onExportedFont} />
        </div>
      ) : (
      <>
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
      </>
      )}
    </main>
  )
}
