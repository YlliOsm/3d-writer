import { BUNDLED_MACHINE_PROFILES, DEFAULT_BATCH_FILL, MATERIAL_PRESETS, createStarterProject } from '../defaults'
import { createId } from './id'
import type {
  BatchFillState,
  FontAsset,
  MachineConfig,
  MachineProfile,
  MaterialPreset,
  ProjectState,
  TextBlock,
  ValidationIssue,
} from '../types'

function pushIssue(issues: ValidationIssue[], path: string, message: string, severity: ValidationIssue['severity'] = 'warning'): void {
  issues.push({ path, message, severity })
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function coerceString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function coerceNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  issues: ValidationIssue[],
  path: string,
): number {
  const parsed = typeof value === 'number' ? value : Number(value)

  if (!Number.isFinite(parsed)) {
    if (value !== undefined) {
      pushIssue(issues, path, `Expected a number and used ${fallback} instead.`)
    }

    return fallback
  }

  const clamped = Math.min(max, Math.max(min, parsed))

  if (clamped !== parsed) {
    pushIssue(issues, path, `Value ${parsed} was clamped into the safe range ${min} to ${max}.`)
  }

  return clamped
}

function createFallbackBlock(fontId: string): TextBlock {
  return {
    id: createId('block'),
    label: 'Text block',
    text: 'HELLO, PLOTTER',
    fontId,
    x: 16,
    y: 16,
    fontSize: 18,
    lineHeight: 1.15,
    letterSpacing: 0,
    rotation: 0,
    align: 'left',
    plotMode: 'outline',
    fillSpacing: 1.2,
    mirrorX: false,
    mirrorY: false,
  }
}

export function mergeMachineProfiles(existing: MachineProfile[], incoming: MachineProfile[]): MachineProfile[] {
  const machineProfiles = new Map(existing.map((profile) => [profile.id, profile]))

  incoming.forEach((profile) => {
    machineProfiles.set(profile.id, profile)
  })

  return [...machineProfiles.values()]
}

export function upsertFonts(existingFonts: FontAsset[], incomingFonts: FontAsset[]): FontAsset[] {
  const fontMap = new Map(existingFonts.map((font) => [font.id, font]))

  incomingFonts.forEach((font) => {
    fontMap.set(font.id, font)
  })

  return [...fontMap.values()]
}

export function getMachineProfile(machineProfiles: MachineProfile[], profileId: string | null | undefined): MachineProfile {
  return machineProfiles.find((profile) => profile.id === profileId) ?? machineProfiles[0] ?? BUNDLED_MACHINE_PROFILES[0]
}

export function getMaterialPreset(materialPresetId: string | null | undefined): MaterialPreset | null {
  return MATERIAL_PRESETS.find((preset) => preset.id === materialPresetId) ?? null
}

export function createCustomMachineProfile(name: string, machine: MachineConfig): MachineProfile {
  return {
    id: createId('profile'),
    name: name.trim() || 'Custom profile',
    description: 'Saved from the current workspace machine settings.',
    source: 'custom',
    trusted: false,
    machine: {
      ...machine,
      safeMode: true,
    },
  }
}

export function applyMachineProfile(current: ProjectState, profile: MachineProfile): ProjectState {
  return {
    ...current,
    machineProfileId: profile.id,
    machine: {
      ...profile.machine,
      safeMode: current.machine.safeMode || !profile.trusted,
    },
  }
}

export function applyMaterialPreset(current: ProjectState, materialPreset: MaterialPreset): ProjectState {
  return {
    ...current,
    materialPresetId: materialPreset.id,
    machine: {
      ...current.machine,
      drawRate: materialPreset.drawRate,
      travelRate: materialPreset.travelRate,
      safeZ: materialPreset.safeZ,
      drawZ: materialPreset.drawZ,
    },
    blocks: current.blocks.map((block) => ({
      ...block,
      fillSpacing: block.plotMode === 'outline' ? block.fillSpacing : materialPreset.fillSpacing,
    })),
  }
}

function normalizeBatchFill(candidate: unknown, issues: ValidationIssue[]): BatchFillState {
  const batchFill = asRecord(candidate)

  if (!batchFill) {
    return { ...DEFAULT_BATCH_FILL }
  }

  return {
    token: coerceString(batchFill.token, DEFAULT_BATCH_FILL.token),
    valuesText: coerceString(batchFill.valuesText, DEFAULT_BATCH_FILL.valuesText),
    spacingY: coerceNumber(batchFill.spacingY, DEFAULT_BATCH_FILL.spacingY, 4, 120, issues, 'project.batchFill.spacingY'),
  }
}

function normalizeMachine(candidate: unknown, fallback: MachineConfig, issues: ValidationIssue[]): MachineConfig {
  const machine = asRecord(candidate) ?? {}
  const bedWidth = coerceNumber(machine.bedWidth, fallback.bedWidth, 50, 1000, issues, 'project.machine.bedWidth')
  const bedHeight = coerceNumber(machine.bedHeight, fallback.bedHeight, 50, 1000, issues, 'project.machine.bedHeight')
  const maxMargin = Math.max(Math.min(bedWidth, bedHeight) / 2 - 1, 0)
  const margin = coerceNumber(machine.margin, fallback.margin, 0, maxMargin, issues, 'project.machine.margin')

  return {
    bedWidth,
    bedHeight,
    margin,
    safeZ: coerceNumber(machine.safeZ, fallback.safeZ, -20, 50, issues, 'project.machine.safeZ'),
    drawZ: coerceNumber(machine.drawZ, fallback.drawZ, -20, 20, issues, 'project.machine.drawZ'),
    travelRate: coerceNumber(machine.travelRate, fallback.travelRate, 100, 20000, issues, 'project.machine.travelRate'),
    drawRate: coerceNumber(machine.drawRate, fallback.drawRate, 100, 12000, issues, 'project.machine.drawRate'),
    origin: machine.origin === 'top-left' ? 'top-left' : 'bottom-left',
    autoHome: coerceBoolean(machine.autoHome, fallback.autoHome),
    penUpCommand: coerceString(machine.penUpCommand, fallback.penUpCommand),
    penDownCommand: coerceString(machine.penDownCommand, fallback.penDownCommand),
    safeMode: coerceBoolean(machine.safeMode, fallback.safeMode),
  }
}

function normalizeTextBlock(candidate: unknown, index: number, fallbackFontId: string, issues: ValidationIssue[]): TextBlock {
  const block = asRecord(candidate) ?? {}

  return {
    id: coerceString(block.id, createId('block')),
    label: coerceString(block.label, `Text block ${index + 1}`),
    text: coerceString(block.text, ''),
    fontId: coerceString(block.fontId, fallbackFontId),
    x: coerceNumber(block.x, 10, -2000, 2000, issues, `project.blocks[${index}].x`),
    y: coerceNumber(block.y, 10, -2000, 2000, issues, `project.blocks[${index}].y`),
    fontSize: coerceNumber(block.fontSize, 16, 1, 300, issues, `project.blocks[${index}].fontSize`),
    lineHeight: coerceNumber(block.lineHeight, 1.15, 0.5, 4, issues, `project.blocks[${index}].lineHeight`),
    letterSpacing: coerceNumber(block.letterSpacing, 0, -10, 20, issues, `project.blocks[${index}].letterSpacing`),
    rotation: coerceNumber(block.rotation, 0, -360, 360, issues, `project.blocks[${index}].rotation`),
    align: block.align === 'center' || block.align === 'right' ? block.align : 'left',
    plotMode: block.plotMode === 'fill' || block.plotMode === 'outline-fill' ? block.plotMode : 'outline',
    fillSpacing: coerceNumber(block.fillSpacing, 1.2, 0.2, 20, issues, `project.blocks[${index}].fillSpacing`),
    mirrorX: coerceBoolean(block.mirrorX, false),
    mirrorY: coerceBoolean(block.mirrorY, false),
    // W2-RAND: keep the variant-shuffle toggle alive across reloads; absent or
    // disabled states normalize to undefined so disabled blocks behave exactly
    // like blocks from before this field existed.
    variantRnd: normalizeVariantRnd(block.variantRnd, issues, `project.blocks[${index}].variantRnd`),
    // W2-LIGA: keep the per-block ligature toggle across reloads. Absent or
    // non-boolean garbage normalizes to undefined, which reads as ON whenever
    // the font sidecar carries ligatures (the default the type declares);
    // `false` stays false so plots return to the pre-liga gcode exactly.
    liga: normalizeLiga(block.liga),
  }
}

function normalizeLiga(candidate: unknown): TextBlock['liga'] {
  return typeof candidate === 'boolean' ? candidate : undefined
}

function normalizeVariantRnd(
  candidate: unknown,
  issues: ValidationIssue[],
  path: string,
): TextBlock['variantRnd'] {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return undefined
  }

  const record = candidate as Record<string, unknown>
  if (typeof record.enabled === 'boolean' && record.enabled === false) {
    return undefined
  }

  const enabled = coerceBoolean(record?.enabled, false)
  if (!enabled) {
    return undefined
  }

  const seed = coerceNumber(record?.seed, 7, 0, 2147483647, issues, path)
  return {
    enabled,
    seed: Math.max(0, Math.round(seed)),
  }
}

export function normalizeProject(
  candidate: unknown,
  fonts: FontAsset[],
  machineProfiles: MachineProfile[] = BUNDLED_MACHINE_PROFILES,
): { project: ProjectState; issues: ValidationIssue[]; machineProfile: MachineProfile } {
  const issues: ValidationIssue[] = []
  const starterProject = createStarterProject()
  const project = asRecord(candidate)
  const fallbackFontId = fonts[0]?.id ?? ''
  const profileId = coerceString(project?.machineProfileId, starterProject.machineProfileId)
  const machineProfile = getMachineProfile(machineProfiles, profileId)
  const machine = normalizeMachine(project?.machine, machineProfile.machine, issues)
  const normalizedBlocksSource = Array.isArray(project?.blocks) && project.blocks.length > 0 ? project.blocks : starterProject.blocks
  const blocks = normalizedBlocksSource.map((block, index) => normalizeTextBlock(block, index, fallbackFontId, issues))
  const materialPresetId = coerceString(project?.materialPresetId, starterProject.materialPresetId ?? '') || null
  const batchFill = normalizeBatchFill(project?.batchFill, issues)
  const safeMode = machine.safeMode || !machineProfile.trusted

  if (!machineProfile.trusted && !machine.safeMode) {
    pushIssue(issues, 'project.machine.safeMode', 'Unsafe raw macros were disabled because the machine profile is not trusted.')
  }

  return {
    project: {
      title: coerceString(project?.title, starterProject.title),
      optimizeTravel: coerceBoolean(project?.optimizeTravel, true),
      showTravelPreview: coerceBoolean(project?.showTravelPreview, false),
      machineProfileId: machineProfile.id,
      materialPresetId,
      machine: {
        ...machine,
        safeMode,
      },
      batchFill,
      blocks: blocks.length > 0 ? blocks : [createFallbackBlock(fallbackFontId)],
    },
    issues,
    machineProfile,
  }
}

export function buildBatchBlocks(baseBlock: TextBlock, batchFill: BatchFillState): TextBlock[] {
  const values = batchFill.valuesText
    .split(/\r?\n/g)
    .map((value) => value.trim())
    .filter(Boolean)

  return values.map((value, index) => ({
    ...baseBlock,
    id: createId('block'),
    label: `${baseBlock.label} ${index + 1}`,
    text: baseBlock.text.includes(batchFill.token) ? baseBlock.text.replaceAll(batchFill.token, value) : value,
    y: baseBlock.y + index * batchFill.spacingY,
  }))
}
