// Template stage: charset kit browser, free-typed extra characters, template
// config controls (page format, columns, cell metrics, guide fractions,
// hint letters) and a LIVE SVG preview built purely from geometry.ts. The
// print-ready template PDF comes from pdfTemplate.buildTemplatePdf with
// opentype.js outlines injected from a library font chosen in the flow.

import { useMemo, useState } from 'react'

import { Panel, ActionButton, Field, NumberField, Toggle, InfoRow } from '../../components/ui'
import {
  HEADER_BAND_MM,
  FOOTER_STRIP_MM,
  computeTemplateLayout,
  ligatureCellWidthPt,
  paginateCells,
  paginateLigatureCells,
  rowsPerPage,
} from '../../lib/fontmaker/geometry'
import {
  buildSelectionStats,
  kitChars,
  kitsForGroup,
  listGroups,
} from '../../lib/fontmaker/charsets'
import type { CharsetGroup, CharsetKit } from '../../lib/fontmaker/charsetsData'
import { buildTemplatePdf } from '../../lib/fontmaker/pdfTemplate'
import { sanitizeFileName } from '../../lib/files'
import type { FontMakerProject, TemplateConfig } from '../../lib/fontmaker/types'
import { ligatureSequenceError, pendingLigaturesOf } from '../../lib/fontmaker/types'
import type { FontAsset } from '../../types'

import {
  TEMPLATE_CLAMP,
  clampGray,
  clampGuideValue,
  clampNumber,
  downloadBytes,
  glyphOutlineProvidersForFont,
  parseExtraChars,
  type GlyphOutlineProviderSet,
} from './stageUtils'

type TemplateStageProps = {
  project: FontMakerProject
  fonts: FontAsset[]
  onConfigChange: (next: TemplateConfig) => void
  onKitIdsChange: (kitIds: string[]) => void
  onExtraCharsChange: (extraChars: string[]) => void
  /** W3-LIGA-KIT: replace the project's pending ligature sequences. */
  onPendingLigaturesChange: (pendingLigatures: string[]) => void
  onStatus: (message: string) => void
}

const GUIDE_FALLBACK = { ascender: 0.15, xHeight: 0.35, descender: 0.85 } as const

export function TemplateStage({
  project,
  fonts,
  onConfigChange,
  onKitIdsChange,
  onExtraCharsChange,
  onPendingLigaturesChange,
  onStatus,
}: TemplateStageProps) {
  const config = project.templateConfig
  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState('all')
  const [extraInput, setExtraInput] = useState(project.extraChars.join(''))
  const [pdfBusy, setPdfBusy] = useState(false)
  // W3-LIGA-KIT: pending ligature sequences (2-5 joined characters) + input state.
  const pendingLigatures = pendingLigaturesOf(project)
  const [ligatureInput, setLigatureInput] = useState('')
  const [ligatureError, setLigatureError] = useState<string | null>(null)

  const patchConfig = (patch: Partial<TemplateConfig>): void => {
    onConfigChange({ ...config, ...patch })
  }

  // --- charset kit data (charsets API) --------------------------------------
  const groups: CharsetGroup[] = listGroups()
  const visibleKits = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const rows: Array<{ kit: CharsetKit; group: CharsetGroup; count: number }> = []
    for (const group of groups) {
      if (groupFilter !== 'all' && group.id !== groupFilter) continue
      for (const kit of kitsForGroup(group.id)) {
        if (
          needle &&
          !kit.label.toLowerCase().includes(needle) &&
          !kit.desc.toLowerCase().includes(needle) &&
          !kit.id.toLowerCase().includes(needle)
        ) {
          continue
        }
        rows.push({ kit, group, count: kitChars(kit).length })
      }
    }
    return rows
  }, [groups, groupFilter, search])

  const selection = useMemo(
    () => buildSelectionStats(project.kitIds, project.extraChars),
    [project.kitIds, project.extraChars],
  )

  const toggleKit = (kitId: string): void => {
    if (project.kitIds.includes(kitId)) {
      onKitIdsChange(project.kitIds.filter((id) => id !== kitId))
    } else {
      onKitIdsChange([...project.kitIds, kitId])
    }
  }

  const commitExtras = (text: string): void => {
    setExtraInput(text)
    onExtraCharsChange(parseExtraChars(text))
  }

  // W3-LIGA-KIT: add a pending ligature sequence (same acceptance idiom as
  // extraChars: owner-contract 2-5 printable BMP chars, unique per project,
  // rejects rather than silently drops, message surfaced in the section).
  const addPendingLigature = (): void => {
    const candidate = ligatureInput.trim()
    const error = ligatureSequenceError(candidate, pendingLigatures)
    if (error) {
      setLigatureError(error)
      return
    }
    onPendingLigaturesChange([...pendingLigatures, candidate])
    setLigatureInput('')
    setLigatureError(null)
    onStatus(`Ligature cell "${candidate}" added - it will appear after the character cells in the template.`)
  }

  const removePendingLigature = (sequence: string): void => {
    onPendingLigaturesChange(pendingLigatures.filter((entry) => entry !== sequence))
    onStatus(`Ligature cell "${sequence}" removed from the template.`)
  }

  // --- live SVG preview (pure geometry.ts layout, no opentype.js) -----------
  const layout = useMemo(
    () => computeTemplateLayout(config, selection.chars.length),
    [config, selection.chars.length],
  )
  const firstPage = useMemo(() => paginateCells(config, selection.chars)[0] ?? [], [config, selection.chars])
  // W3-LIGA-KIT: wide ligature cells rendered after the character cells
  // (page 1 slice) so the preview mirrors what the scan will see.
  const firstLigaturePage = useMemo(
    () => paginateLigatureCells(config, pendingLigatures, selection.chars.length)[0] ?? [],
    [config, pendingLigatures, selection.chars.length],
  )
  const templatePages = Math.max(
    paginateCells(config, selection.chars).length,
    paginateLigatureCells(config, pendingLigatures, selection.chars.length).length,
  )

  const downloadPdf = async (): Promise<void> => {
    if (pdfBusy) return
    try {
      setPdfBusy(true)
      if (selection.chars.length === 0 && pendingLigatures.length === 0) {
        onStatus('Select at least one charset kit, type extra characters, or add a ligature sequence first.')
        return
      }
      if (config.hint.enabled && !config.hint.fontId) {
        onStatus('Pick a font for the faint hint letters, or turn hint letters off.')
        return
      }
      if (config.hint.enabled) {
        const hintBytes = fonts.find((font) => font.id === config.hint.fontId)?.bytes ?? null
        if (!hintBytes || !glyphOutlineProvidersForFont(hintBytes)) {
          onStatus('The chosen hint font could not be parsed for outline drawing. Pick another font.')
          return
        }
      }
      // The label/letter outline source: the hint font when hinting, else the
      // first library font; a provider of `null` falls back to tick marks.
      const providerBytes =
        (config.hint.enabled
          ? fonts.find((font) => font.id === config.hint.fontId)?.bytes
          : undefined) ?? fonts[0]?.bytes ?? null
      const providers: GlyphOutlineProviderSet | null = providerBytes
        ? glyphOutlineProvidersForFont(providerBytes)
        : null

      const built = await buildTemplatePdf({
        config,
        chars: selection.chars,
        templateId: project.id,
        ligatures: pendingLigatures,
        ...(providers
          ? {
              labelFontGlyphs: providers.label,
              hintGlyphPaths: providers.hint,
            }
          : {}),
      })
      if (providers === null && config.hint.enabled) {
        onStatus('Template PDF written with tick-mark cell labels (no library font outlines found).')
      }
      downloadBytes(
        `${sanitizeFileName(project.name)}.pdf`,
        built.bytes,
        'application/pdf',
      )
      onStatus(
        `Template PDF downloaded: ${built.pages} page${built.pages === 1 ? '' : 's'} for ${selection.chars.length} cells${pendingLigatures.length > 0 ? ` + ${pendingLigatures.length} ligature cell${pendingLigatures.length === 1 ? '' : 's'}` : ''}.`,
      )
    } catch (error) {
      onStatus(error instanceof Error ? error.message : 'Template PDF generation failed.')
    } finally {
      setPdfBusy(false)
    }
  }

  return (
    <div className="fontmaker-columns">
      <div>
        <Panel
          title="Charset kits"
          subtitle="Starter-kit browser: pick kits per script group, or search the catalog. Selected kits compose the sheet's character list."
        >
          <div className="toolbar-row">
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search kits (e.g. albanian, punctuation)"
              aria-label="Search kits"
            />
            <Field label="Group">
              <select value={groupFilter} onChange={(event) => setGroupFilter(event.target.value)}>
                <option value="all">All groups</option>
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="fontmaker-kitlist">
            {visibleKits.map(({ kit, group, count }) => (
              <label key={kit.id} className="fontmaker-kit">
                <input
                  type="checkbox"
                  checked={project.kitIds.includes(kit.id)}
                  onChange={() => toggleKit(kit.id)}
                />
                <span>
                  <strong>{kit.label}</strong>
                  <span>
                    {group.label} · {count} characters
                  </span>
                </span>
              </label>
            ))}
          {visibleKits.length === 0 ? (
              <p className="empty-state">No kits match that search.</p>
            ) : null}
          </div>
          <Field label="Extra characters (hand-typed, whitespace ignored)">
            <input
              value={extraInput}
              onChange={(event) => commitExtras(event.target.value)}
              placeholder="e.g. _ @ ~"
            />
          </Field>
          <Field label="Ligatures (2-5 joined characters, each gets a wide template cell after the character cells)">
            <div className="toolbar-row">
              <input
                value={ligatureInput}
                onChange={(event) => {
                  setLigatureInput(event.target.value)
                  setLigatureError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    addPendingLigature()
                  }
                }}
                placeholder="e.g. th ffl ch"
                aria-label="Ligature sequence"
              />
              <ActionButton label="Add ligature" onClick={addPendingLigature} />
            </div>
            {ligatureError ? <p className="fontmaker-warning">{ligatureError}</p> : null}
            {pendingLigatures.length > 0 ? (
              <div className="fontmaker-kitlist">
                {pendingLigatures.map((sequence) => (
                  <div key={sequence} className="fontmaker-kit">
                    <span>
                      <strong>{sequence}</strong>
                      <span>wide cell ({ligatureCellWidthPt(config, sequence).toFixed(0)}pt wide)</span>
                    </span>
                    <ActionButton
                      label="Remove"
                      variant="ghost"
                      onClick={() => removePendingLigature(sequence)}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <p className="empty-state">No ligature cells yet - scan them like the character cells.</p>
            )}
          </Field>
          <div className="info-grid">
            <InfoRow label="Kits selected" value={String(project.kitIds.length)} />
            <InfoRow label="Total cells" value={String(selection.totalChars + pendingLigatures.length)} />
            <InfoRow label="Extra chars" value={String(project.extraChars.length)} />
            <InfoRow label="Ligature cells" value={String(pendingLigatures.length)} />
            <InfoRow label="Rows per page" value={String(rowsPerPage(config))} />
          </div>
        </Panel>

        <Panel
          title="Template config"
          subtitle="Cell metrics in millimeters; guide slots as fractions of cell height (measured from the cell top); hint letters drawn from a library font at a gray level."
        >
          <div className="field-grid two-up">
            <Field label="Page format">
              <select
                value={config.page}
                onChange={(event) => patchConfig({ page: event.target.value as 'a4' | 'letter' })}
              >
                <option value="a4">A4</option>
                <option value="letter">Letter</option>
              </select>
            </Field>
            <Field label={`Columns: ${config.columns} (4..14)`}>
              <input
                type="range"
                min={TEMPLATE_CLAMP.columns.min}
                max={TEMPLATE_CLAMP.columns.max}
                step={1}
                value={clampNumber(config.columns, TEMPLATE_CLAMP.columns.min, TEMPLATE_CLAMP.columns.max)}
                onChange={(event) =>
                  patchConfig({
                    columns: clampNumber(
                      Number(event.target.value),
                      TEMPLATE_CLAMP.columns.min,
                      TEMPLATE_CLAMP.columns.max,
                    ),
                  })
                }
              />
            </Field>
            <NumberField
              label={`Cell width (mm, ${TEMPLATE_CLAMP.cellWidthMm.min}..${TEMPLATE_CLAMP.cellWidthMm.max})`}
              value={config.cellWidthMm}
              min={TEMPLATE_CLAMP.cellWidthMm.min}
              step={0.5}
              onChange={(value) =>
                patchConfig({
                  cellWidthMm: clampNumber(
                    value,
                    TEMPLATE_CLAMP.cellWidthMm.min,
                    TEMPLATE_CLAMP.cellWidthMm.max,
                  ),
                })
              }
            />
            <NumberField
              label={`Cell height (mm, ${TEMPLATE_CLAMP.cellHeightMm.min}..${TEMPLATE_CLAMP.cellHeightMm.max})`}
              value={config.cellHeightMm}
              min={TEMPLATE_CLAMP.cellHeightMm.min}
              step={0.5}
              onChange={(value) =>
                patchConfig({
                  cellHeightMm: clampNumber(
                    value,
                    TEMPLATE_CLAMP.cellHeightMm.min,
                    TEMPLATE_CLAMP.cellHeightMm.max,
                  ),
                })
              }
            />
            <NumberField
              label={`Gap (mm, ${TEMPLATE_CLAMP.gapMm.min}..${TEMPLATE_CLAMP.gapMm.max})`}
              value={config.gapMm}
              min={TEMPLATE_CLAMP.gapMm.min}
              step={0.5}
              onChange={(value) =>
                patchConfig({
                  gapMm: clampNumber(value, TEMPLATE_CLAMP.gapMm.min, TEMPLATE_CLAMP.gapMm.max),
                })
              }
            />
            <NumberField
              label={`Margin (mm, ${TEMPLATE_CLAMP.marginMm.min}..${TEMPLATE_CLAMP.marginMm.max})`}
              value={config.marginMm}
              min={TEMPLATE_CLAMP.marginMm.min}
              step={0.5}
              onChange={(value) =>
                patchConfig({
                  marginMm: clampNumber(
                    value,
                    TEMPLATE_CLAMP.marginMm.min,
                    TEMPLATE_CLAMP.marginMm.max,
                  ),
                })
              }
            />
          </div>

          <Field label="Writing mode (single-line = pen strokes, not filled outlines)">
            <select
              value={config.writingMode ?? 'outline'}
              onChange={(event) =>
                patchConfig({ writingMode: event.target.value as NonNullable<TemplateConfig['writingMode']> })
              }
            >
              <option value="outline">Outline (filled contours)</option>
              <option value="single-line">Single-line (centerline strokes)</option>
            </select>
          </Field>
          <Field label="Guide lines (top-edge fractions; clamped so ascender <= x-height <= baseline <= descender)">
            <div className="field-grid two-up">
              <GuideFractionControl
                label="Ascender"
                config={config}
                fallback={GUIDE_FALLBACK.ascender}
                showKey="showAscender"
                fractKey="ascender"
                patchConfig={patchConfig}
              />
              <GuideFractionControl
                label="X-height"
                config={config}
                fallback={GUIDE_FALLBACK.xHeight}
                showKey="showX"
                fractKey="xHeight"
                patchConfig={patchConfig}
              />
              <GuideFractionControl
                label="Baseline"
                config={config}
                fallback={0.67}
                showKey={null}
                fractKey="baseline"
                patchConfig={patchConfig}
              />
              <GuideFractionControl
                label="Descender"
                config={config}
                fallback={GUIDE_FALLBACK.descender}
                showKey="showDescender"
                fractKey="descender"
                patchConfig={patchConfig}
              />
            </div>
          </Field>

          <Field label="Hint letters (faint printed help inside every cell)">
            <div className="toggle-row">
              <Toggle
                checked={config.hint.enabled}
                label="Enable hint letters"
                onChange={(checked) => patchConfig({ hint: { ...config.hint, enabled: checked } })}
              />
              <Field label="Hint font (bundled and uploaded fonts)">
                <select
                  value={config.hint.fontId ?? ''}
                  onChange={(event) =>
                    patchConfig({ hint: { ...config.hint, fontId: event.target.value || null } })
                  }
                >
                  <option value="">- pick a library font -</option>
                  {fonts.map((font) => (
                    <option key={font.id} value={font.id}>
                      {font.name} ({font.source})
                    </option>
                  ))}
                </select>
              </Field>
              <div className="fontmaker-guidefield">
                <span className="fontmaker-guidebar">Gray level</span>
                <input
                  type="range"
                  min={TEMPLATE_CLAMP.hintGray.min}
                  max={TEMPLATE_CLAMP.hintGray.max}
                  step={0.01}
                  value={clampGray(config.hint.gray)}
                  onChange={(event) =>
                    patchConfig({ hint: { ...config.hint, gray: clampGray(Number(event.target.value)) } })
                  }
                />
                <code className="fontmaker-frac">{config.hint.gray.toFixed(2)}</code>
              </div>
            </div>
          </Field>
        </Panel>

        <Panel
          title="Print-ready template"
          subtitle="Download the vector PDF (outline text only, no embedded fonts) and print it to write with pen."
        >
          <div className="button-row compact">
            <ActionButton
              label={pdfBusy ? 'Building PDF...' : 'Download template PDF'}
              onClick={() => void downloadPdf()}
              disabled={pdfBusy}
            />
          </div>
          <p className="fontmaker-note">
            Footer carries template id <code>{project.id}</code>, which the scan stage links back to
            this configuration. The {HEADER_BAND_MM}mm header band and {FOOTER_STRIP_MM}mm footer strip
            are reserved automatically.
          </p>
        </Panel>
      </div>

      <Panel
        title="Live preview"
        subtitle="Pure geometry render of page 1: cells, guide slots, fiducial corner squares and per-cell labels."
      >
        <div className="fontmaker-preview">
          <svg
            className="fontmaker-preview-svg"
            viewBox={`0 0 ${layout.pageWidthPt} ${layout.pageHeightPt}`}
            role="img"
            aria-label="Template layout preview"
          >
            {layout.fiducials.map((fid, index) => (
              <rect
                key={`fid-${index}`}
                className="fontmaker-fiducial"
                x={fid.x}
                y={fid.y}
                width={fid.size}
                height={fid.size}
              />
            ))}
            {firstPage.map(({ cell, char }, index) => {
              const baselineY = cell.y + config.guides.baseline * cell.h
              const thinGuides: Array<['xHeight' | 'ascender' | 'descender', boolean]> = [
                ['xHeight', config.guides.showX && config.guides.xHeight !== undefined],
                ['ascender', config.guides.showAscender && config.guides.ascender !== undefined],
                ['descender', config.guides.showDescender && config.guides.descender !== undefined],
              ]
              return (
                <g key={`${cell.row}-${cell.col}`}>
                  <rect
                    className="fontmaker-cell"
                    x={cell.x}
                    y={cell.y}
                    width={cell.w}
                    height={cell.h}
                  />
                  <line
                    className="fontmaker-baseline"
                    x1={cell.x}
                    x2={cell.x + cell.w}
                    y1={baselineY}
                    y2={baselineY}
                  />
                  {thinGuides.map(([key, show]) =>
                    show ? (
                      <line
                        key={key}
                        className="fontmaker-guide"
                        x1={cell.x}
                        x2={cell.x + cell.w}
                        y1={cell.y + (config.guides[key] as number) * cell.h}
                        y2={cell.y + (config.guides[key] as number) * cell.h}
                      />
                    ) : null,
                  )}
                  <text className="fontmaker-label" x={cell.x + 2} y={cell.y + 9}>
                    {char || `#${index + 1}`}
                  </text>
                </g>
              )
            })}
            {firstLigaturePage.map(({ cell, sequence }) => {
              const baselineY = cell.y + config.guides.baseline * cell.h
              return (
                <g key={`liga-${sequence}`} data-testid={`liga-preview-${sequence}`}>
                  <rect
                    className="fontmaker-cell"
                    x={cell.x}
                    y={cell.y}
                    width={cell.w}
                    height={cell.h}
                  />
                  <line
                    className="fontmaker-baseline"
                    x1={cell.x}
                    x2={cell.x + cell.w}
                    y1={baselineY}
                    y2={baselineY}
                  />
                  <text className="fontmaker-label" x={cell.x + 2} y={cell.y + 9}>
                    {sequence}
                  </text>
                </g>
              )
            })}
          </svg>
          <InfoRow label="Pages for this selection" value={String(templatePages)} />
          <InfoRow label="Fiducial size" value="10mm squares in the page corners" />
        </div>
      </Panel>
    </div>
  )
}

type GuideFractionKey = 'ascender' | 'xHeight' | 'baseline' | 'descender'

type GuideFractionControlProps = {
  label: string
  config: TemplateConfig
  fallback: number
  showKey: 'showX' | 'showAscender' | 'showDescender' | null
  fractKey: GuideFractionKey
  patchConfig: (patch: Partial<TemplateConfig>) => void
}

function GuideFractionControl({
  label,
  config,
  fallback,
  showKey,
  fractKey,
  patchConfig,
}: GuideFractionControlProps) {
  const shown = config.guides[fractKey]
  const value = shown ?? fallback
  return (
    <div className="fontmaker-guidefield">
      <span className="fontmaker-guidebar">
        {label}
        {showKey ? (
          <Toggle
            checked={config.guides[showKey]}
            label=""
            onChange={(checked) => patchConfig({ guides: { ...config.guides, [showKey]: checked } })}
          />
        ) : null}
      </span>
      <input
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={value}
        onChange={(event) =>
          patchConfig({
            guides: {
              ...config.guides,
              [fractKey]: clampGuideValue(fractKey, Number(event.target.value), config.guides),
            },
          })
        }
      />
      <code className="fontmaker-frac">
        {value.toFixed(2)}
        {shown === undefined ? ' (default)' : ''}
      </code>
    </div>
  )
}
