import type { PointerEvent, RefObject } from 'react'

import { formatMillimeters, formatMinutes, formatNumber } from '../lib/format'
import { ActionButton, Field, InfoRow, NumberField, Panel, Toggle } from '../components/ui'
import type { FontAsset, MachineProfile, MaterialPreset, PlotResult, ProjectState, TextBlock } from '../types'

type WorkspacePageProps = {
  deferredGcode: string
  /** W2-RAND: font ids whose glyphMap sidecar has multi-variant entries. */
  fontsWithVariantShuffle: string[]
  /** W2-LIGA: font ids whose glyphMap sidecar has ligaturePua entries. */
  fontsWithLigatures: string[]
  fonts: FontAsset[]
  getFontName: (fontId: string) => string
  handleBoundsPointerDown: (event: PointerEvent<SVGRectElement>) => void
  handlePreviewPointerMove: (event: PointerEvent<SVGSVGElement>) => void
  isComputing: boolean
  machineProfiles: MachineProfile[]
  materialPresets: MaterialPreset[]
  navigateToFontLab: () => void
  plotResult: PlotResult
  previewRef: RefObject<SVGSVGElement | null>
  printableArea: { x: number; y: number; width: number; height: number }
  project: ProjectState
  projectImportRef: RefObject<HTMLInputElement | null>
  selectedBlock: TextBlock | null
  selectedBlockBounds: PlotResult['blockBounds'][string] | null
  selectedBlockId: string | null
  selectedMachineProfile: MachineProfile
  setSelectedBlockId: (id: string | null) => void
  stopDragging: () => void
  updateMachine: <K extends keyof ProjectState['machine']>(key: K, value: ProjectState['machine'][K]) => void
  updateProject: (updater: (current: ProjectState) => ProjectState) => void
  updateSelectedBlock: <K extends keyof TextBlock>(key: K, value: TextBlock[K]) => void
  addBlock: () => void
  applyBatchFill: () => void
  applyMachineProfile: (profileId: string) => void
  applyMaterialPreset: (presetId: string) => void
  copyGcode: () => Promise<void>
  downloadGcode: () => void
  duplicateSelectedBlock: () => void
  exportProjectPreset: () => void
  loadCalibrationProject: () => void
  removeSelectedBlock: () => void
  resetProject: () => void
  saveCurrentMachineProfile: () => void
}

export function WorkspacePage({
  deferredGcode,
  fontsWithVariantShuffle,
  fontsWithLigatures,
  fonts,
  getFontName,
  handleBoundsPointerDown,
  handlePreviewPointerMove,
  isComputing,
  machineProfiles,
  materialPresets,
  navigateToFontLab,
  plotResult,
  previewRef,
  printableArea,
  project,
  projectImportRef,
  selectedBlock,
  selectedBlockBounds,
  selectedBlockId,
  selectedMachineProfile,
  setSelectedBlockId,
  stopDragging,
  updateMachine,
  updateProject,
  updateSelectedBlock,
  addBlock,
  applyBatchFill,
  applyMachineProfile,
  applyMaterialPreset,
  copyGcode,
  downloadGcode,
  duplicateSelectedBlock,
  exportProjectPreset,
  loadCalibrationProject,
  removeSelectedBlock,
  resetProject,
  saveCurrentMachineProfile,
}: WorkspacePageProps) {
  return (
    <main className="workspace-page">
      <section className="workspace-grid">
        <aside className="control-column">
          <Panel title="Text Blocks" subtitle="Edit the layout, switch fonts, and stamp out repeated lines from one selected block.">
            <div className="button-row">
              <ActionButton label="Add block" onClick={addBlock} />
              <ActionButton label="Duplicate" onClick={duplicateSelectedBlock} variant="ghost" />
              <ActionButton label="Remove" onClick={removeSelectedBlock} variant="ghost" disabled={!selectedBlock || project.blocks.length === 1} />
            </div>
            <div className="block-list">
              {project.blocks.map((block) => (
                <button
                  key={block.id}
                  className={`block-chip ${block.id === selectedBlockId ? 'active' : ''}`}
                  type="button"
                  onClick={() => setSelectedBlockId(block.id)}
                >
                  <strong>{block.label}</strong>
                  <span>{getFontName(block.fontId)}</span>
                </button>
              ))}
            </div>
            {selectedBlock ? (
              <>
                <Field label="Label">
                  <input value={selectedBlock.label} onChange={(event) => updateSelectedBlock('label', event.target.value)} />
                </Field>
                <Field label="Text">
                  <textarea
                    rows={4}
                    value={selectedBlock.text}
                    onChange={(event) => updateSelectedBlock('text', event.target.value)}
                    placeholder={`Use ${project.batchFill.token} to expand serials or names.`}
                  />
                </Field>
                <div className="field-grid two-up">
                  <Field label="Font">
                    <div className="inline-field-action">
                      <select value={selectedBlock.fontId} onChange={(event) => updateSelectedBlock('fontId', event.target.value)}>
                        {fonts.map((font) => (
                          <option key={font.id} value={font.id}>
                            {font.name}
                          </option>
                        ))}
                      </select>
                      <button className="mini-link" type="button" onClick={navigateToFontLab}>
                        Open Font Lab
                      </button>
                    </div>
                  </Field>
                  <Field label="Alignment">
                    <select
                      value={selectedBlock.align}
                      onChange={(event) => updateSelectedBlock('align', event.target.value as TextBlock['align'])}
                    >
                      <option value="left">Left</option>
                      <option value="center">Center</option>
                      <option value="right">Right</option>
                    </select>
                  </Field>
                  <NumberField label="X position" value={selectedBlock.x} step={1} onChange={(value) => updateSelectedBlock('x', value)} />
                  <NumberField label="Y position" value={selectedBlock.y} step={1} onChange={(value) => updateSelectedBlock('y', value)} />
                  <NumberField label="Font size" value={selectedBlock.fontSize} min={1} step={0.5} onChange={(value) => updateSelectedBlock('fontSize', value)} />
                  <NumberField label="Line height" value={selectedBlock.lineHeight} min={0.5} step={0.05} onChange={(value) => updateSelectedBlock('lineHeight', value)} />
                  <NumberField label="Letter spacing" value={selectedBlock.letterSpacing} step={0.1} onChange={(value) => updateSelectedBlock('letterSpacing', value)} />
                  <NumberField label="Rotation" value={selectedBlock.rotation} step={1} onChange={(value) => updateSelectedBlock('rotation', value)} />
                  <Field label="Plot mode">
                    <select
                      value={selectedBlock.plotMode}
                      onChange={(event) => updateSelectedBlock('plotMode', event.target.value as TextBlock['plotMode'])}
                    >
                      <option value="outline">Outline</option>
                      <option value="fill">Hatch fill</option>
                      <option value="outline-fill">Outline + fill</option>
                    </select>
                  </Field>
                  <NumberField label="Fill spacing" value={selectedBlock.fillSpacing} min={0.4} step={0.1} onChange={(value) => updateSelectedBlock('fillSpacing', value)} />
                </div>
                <div className="toggle-row">
                  <Toggle checked={selectedBlock.mirrorX} label="Mirror X" onChange={(checked) => updateSelectedBlock('mirrorX', checked)} />
                  <Toggle checked={selectedBlock.mirrorY} label="Mirror Y" onChange={(checked) => updateSelectedBlock('mirrorY', checked)} />
                </div>
                {fontsWithVariantShuffle.includes(selectedBlock.fontId) ? (
                  <>
                    <div className="toggle-row">
                      <Toggle
                        checked={selectedBlock.variantRnd?.enabled ?? false}
                        label="Variant shuffle"
                        onChange={(checked) =>
                          updateSelectedBlock('variantRnd', {
                            enabled: checked,
                            seed: selectedBlock.variantRnd?.seed ?? 7,
                          })
                        }
                      />
                    </div>
                    {selectedBlock.variantRnd?.enabled ? (
                      <NumberField
                        label="Shuffle seed"
                        value={selectedBlock.variantRnd.seed}
                        min={0}
                        step={1}
                        onChange={(value) =>
                          updateSelectedBlock('variantRnd', {
                            enabled: true,
                            seed: Math.max(0, Math.round(value)),
                          })
                        }
                      />
                    ) : null}
                  </>
                ) : null}
                {fontsWithLigatures.includes(selectedBlock.fontId) ? (
                  <div className="toggle-row">
                    <Toggle
                      checked={selectedBlock.liga ?? true}
                      label="Ligatures"
                      onChange={(checked) => updateSelectedBlock('liga', checked)}
                    />
                  </div>
                ) : null}
                <div className="divider" />
                <div className="field-grid two-up">
                  <Field label="Batch token">
                    <input
                      value={project.batchFill.token}
                      onChange={(event) =>
                        updateProject((current) => ({
                          ...current,
                          batchFill: {
                            ...current.batchFill,
                            token: event.target.value,
                          },
                        }))
                      }
                    />
                  </Field>
                  <NumberField
                    label="Batch spacing Y"
                    value={project.batchFill.spacingY}
                    min={4}
                    step={1}
                    onChange={(value) =>
                      updateProject((current) => ({
                        ...current,
                        batchFill: {
                          ...current.batchFill,
                          spacingY: value,
                        },
                      }))
                    }
                  />
                </div>
                <Field label="Batch values">
                  <textarea
                    rows={4}
                    value={project.batchFill.valuesText}
                    onChange={(event) =>
                      updateProject((current) => ({
                        ...current,
                        batchFill: {
                          ...current.batchFill,
                          valuesText: event.target.value,
                        },
                      }))
                    }
                    placeholder="One value per line"
                  />
                </Field>
                <div className="button-row compact">
                  <ActionButton label="Generate batch blocks" onClick={applyBatchFill} variant="ghost" />
                </div>
              </>
            ) : null}
          </Panel>

          <Panel title="Printer Setup" subtitle="Apply machine presets, check movement ranges, and keep safety filters on before export.">
            <div className="field-grid two-up">
              <Field label="Machine profile">
                <select value={project.machineProfileId} onChange={(event) => applyMachineProfile(event.target.value)}>
                  {machineProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Material preset">
                <select value={project.materialPresetId ?? ''} onChange={(event) => applyMaterialPreset(event.target.value)}>
                  {materialPresets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name}
                    </option>
                  ))}
                </select>
              </Field>
              <NumberField label="Bed width" value={project.machine.bedWidth} min={50} step={1} onChange={(value) => updateMachine('bedWidth', value)} />
              <NumberField label="Bed height" value={project.machine.bedHeight} min={50} step={1} onChange={(value) => updateMachine('bedHeight', value)} />
              <NumberField label="Margin" value={project.machine.margin} min={0} step={1} onChange={(value) => updateMachine('margin', value)} />
              <NumberField label="Safe Z" value={project.machine.safeZ} step={0.1} onChange={(value) => updateMachine('safeZ', value)} />
              <NumberField label="Draw Z" value={project.machine.drawZ} step={0.1} onChange={(value) => updateMachine('drawZ', value)} />
              <NumberField label="Travel feed" value={project.machine.travelRate} min={100} step={100} onChange={(value) => updateMachine('travelRate', value)} />
              <NumberField label="Draw feed" value={project.machine.drawRate} min={100} step={50} onChange={(value) => updateMachine('drawRate', value)} />
              <Field label="Machine origin">
                <select value={project.machine.origin} onChange={(event) => updateMachine('origin', event.target.value as ProjectState['machine']['origin'])}>
                  <option value="bottom-left">Bottom-left</option>
                  <option value="top-left">Top-left</option>
                </select>
              </Field>
            </div>
            <div className="toggle-row">
              <Toggle checked={project.optimizeTravel} label="Optimize toolpath order" onChange={(checked) => updateProject((current) => ({ ...current, optimizeTravel: checked }))} />
              <Toggle checked={project.showTravelPreview} label="Show travel lines" onChange={(checked) => updateProject((current) => ({ ...current, showTravelPreview: checked }))} />
              <Toggle checked={project.machine.autoHome} label="Auto-home before plotting" onChange={(checked) => updateMachine('autoHome', checked)} />
              <Toggle
                checked={project.machine.safeMode}
                label="Strict macro safety"
                onChange={(checked) => updateMachine('safeMode', checked || !selectedMachineProfile.trusted)}
                disabled={!selectedMachineProfile.trusted}
              />
            </div>
            <p className="hint-copy">
              Profile: {selectedMachineProfile.description}{' '}
              {selectedMachineProfile.trusted ? 'Raw macro override is available when strict safety is off.' : 'Custom and imported profiles stay in strict safety mode.'}
            </p>
            <Field label="Pen up command">
              <textarea rows={2} value={project.machine.penUpCommand} onChange={(event) => updateMachine('penUpCommand', event.target.value)} placeholder="Optional: safe macros such as M280, M300, or G4." />
            </Field>
            <Field label="Pen down command">
              <textarea rows={2} value={project.machine.penDownCommand} onChange={(event) => updateMachine('penDownCommand', event.target.value)} placeholder="Optional: safe macros such as M280, M300, or G4." />
            </Field>
            <div className="button-row compact">
              <ActionButton label="Save custom profile" onClick={saveCurrentMachineProfile} variant="ghost" />
              <ActionButton label="Load calibration sheet" onClick={loadCalibrationProject} variant="ghost" />
            </div>
          </Panel>
        </aside>

        <section className="preview-column">
          <Panel title="Live Preview" subtitle="Drag the selected block directly on the bed. Bounds warnings and macro safety warnings update automatically.">
            <div className="preview-summary">
              <InfoRow label="Print area" value={`${formatNumber(printableArea.width)} × ${formatNumber(printableArea.height)} mm`} />
              <InfoRow label="Blocks" value={String(project.blocks.length)} />
              <InfoRow label="Characters" value={String(plotResult.stats.charCount)} />
              <InfoRow label="Status" value={isComputing ? 'Rebuilding…' : 'Ready'} />
            </div>
            <div className="preview-frame" style={{ aspectRatio: `${project.machine.bedWidth} / ${project.machine.bedHeight}` }}>
              <svg
                ref={previewRef}
                className="plot-preview"
                viewBox={`0 0 ${project.machine.bedWidth} ${project.machine.bedHeight}`}
                onPointerMove={handlePreviewPointerMove}
                onPointerUp={stopDragging}
                onPointerLeave={stopDragging}
              >
                <defs>
                  <pattern id="bed-grid" width="10" height="10" patternUnits="userSpaceOnUse">
                    <path className="grid-line" d="M 10 0 L 0 0 0 10" fill="none" strokeWidth="0.35" />
                  </pattern>
                </defs>
                <rect className="bed-surface" x="0" y="0" width={project.machine.bedWidth} height={project.machine.bedHeight} rx="2" />
                <rect x="0" y="0" width={project.machine.bedWidth} height={project.machine.bedHeight} fill="url(#bed-grid)" rx="2" />
                <rect x={printableArea.x} y={printableArea.y} width={printableArea.width} height={printableArea.height} className="margin-guide" />
                {project.showTravelPreview
                  ? plotResult.travelPaths.map((path, index) => <path key={`travel-${index}`} d={path} className="travel-path" />)
                  : null}
                {plotResult.drawPaths.map((path, index) => (
                  <path key={`draw-${index}`} d={path} className="draw-path" />
                ))}
                {project.blocks.map((block) => {
                  const bounds = plotResult.blockBounds[block.id]

                  if (!bounds) {
                    return null
                  }

                  return (
                    <g key={block.id}>
                      <rect
                        x={bounds.x}
                        y={bounds.y}
                        width={bounds.width}
                        height={bounds.height}
                        className={`block-outline ${block.id === selectedBlockId ? 'active' : ''}`}
                        onClick={() => setSelectedBlockId(block.id)}
                      />
                      {block.id === selectedBlockId ? (
                        <rect x={bounds.x} y={bounds.y} width={bounds.width} height={bounds.height} className="drag-handle" onPointerDown={handleBoundsPointerDown} />
                      ) : null}
                    </g>
                  )
                })}
              </svg>
            </div>
            {selectedBlockBounds ? (
              <p className="selection-readout">
                Selected bounds: {formatNumber(selectedBlockBounds.width)} × {formatNumber(selectedBlockBounds.height)} mm
              </p>
            ) : null}
            {plotResult.warnings.length > 0 ? (
              <div className="warning-list">
                {plotResult.warnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
              </div>
            ) : (
              <p className="hint-copy">Strict safety mode filters unsafe macro lines until you switch to a trusted machine profile.</p>
            )}
          </Panel>

          <Panel title="G-code Output" subtitle="The export updates whenever the geometry, preset, or machine safety settings change.">
            <div className="preview-summary">
              <InfoRow label="Travel distance" value={formatMillimeters(plotResult.stats.travelDistance)} />
              <InfoRow label="Draw distance" value={formatMillimeters(plotResult.stats.drawDistance)} />
              <InfoRow label="Time estimate" value={formatMinutes(plotResult.stats.estimatedMinutes)} />
              <InfoRow label="Lines" value={String(deferredGcode ? deferredGcode.split('\n').length : 0)} />
            </div>
            <textarea className="gcode-preview" value={deferredGcode} readOnly spellCheck={false} />
          </Panel>
        </section>
      </section>

      <section className="workspace-footer">
        <Panel title="Backup & Export" subtitle="Keep presets portable, reload saved projects, and export plotting files from the bottom of the workspace.">
          <div className="workspace-footer-grid">
            <Field label="Project name">
              <input
                value={project.title}
                onChange={(event) => {
                  updateProject((current) => ({
                    ...current,
                    title: event.target.value,
                  }))
                }}
              />
            </Field>
            <div className="button-row">
              <ActionButton label="Export preset" onClick={exportProjectPreset} />
              <ActionButton
                label="Load preset"
                onClick={() => {
                  projectImportRef.current?.click()
                }}
                variant="ghost"
              />
              <ActionButton label="Reset demo" onClick={resetProject} variant="ghost" />
            </div>
            <div className="button-row">
              <ActionButton label="Download G-code" onClick={downloadGcode} />
              <ActionButton label="Copy G-code" onClick={() => void copyGcode()} variant="ghost" />
            </div>
          </div>
        </Panel>
      </section>
    </main>
  )
}
