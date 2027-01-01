import ibmPlexMonoMediumUrl from '@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff?url'
import spaceGroteskBoldUrl from '@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff?url'
import spaceGroteskRegularUrl from '@fontsource/space-grotesk/files/space-grotesk-latin-400-normal.woff?url'

import { createId } from './lib/id'
import type {
  BatchFillState,
  BundledFontSource,
  MachineConfig,
  MachineProfile,
  MaterialPreset,
  PlotResult,
  ProjectState,
  TextBlock,
} from './types'

export const AUTOSAVE_KEY = '3dwriter-studio.autosave'
export const MACHINE_PROFILE_LIBRARY_KEY = '3dwriter-studio.machine-profiles'
export const ERROR_LOG_KEY = '3dwriter-studio.error-log'
export const MAX_ERROR_LOG_ENTRIES = 40

export const BUNDLED_FONT_SOURCES: BundledFontSource[] = [
  {
    id: 'font-space-grotesk-bold',
    name: 'Space Grotesk Bold',
    family: 'Space Grotesk',
    style: 'Bold',
    url: spaceGroteskBoldUrl,
  },
  {
    id: 'font-space-grotesk-regular',
    name: 'Space Grotesk Regular',
    family: 'Space Grotesk',
    style: 'Regular',
    url: spaceGroteskRegularUrl,
  },
  {
    id: 'font-ibm-plex-mono',
    name: 'IBM Plex Mono Medium',
    family: 'IBM Plex Mono',
    style: 'Medium',
    url: ibmPlexMonoMediumUrl,
  },
]

export const DEFAULT_MACHINE: MachineConfig = {
  bedWidth: 220,
  bedHeight: 220,
  margin: 10,
  safeZ: 6,
  drawZ: 0,
  travelRate: 4200,
  drawRate: 1800,
  origin: 'bottom-left',
  autoHome: true,
  penUpCommand: '',
  penDownCommand: '',
  safeMode: true,
}

export const BUNDLED_MACHINE_PROFILES: MachineProfile[] = [
  {
    id: 'profile-ender3-pen-plotter',
    name: 'Ender 3 Pen Plotter',
    description: 'Safe defaults for a Cartesian bed-slinger conversion.',
    source: 'bundled',
    trusted: true,
    machine: {
      ...DEFAULT_MACHINE,
      bedWidth: 220,
      bedHeight: 220,
      margin: 10,
      travelRate: 4200,
      drawRate: 1800,
      safeMode: true,
    },
  },
  {
    id: 'profile-corexy-pen-plotter',
    name: 'CoreXY Pen Plotter',
    description: 'Higher travel rates tuned for a rigid CoreXY motion system.',
    source: 'bundled',
    trusted: true,
    machine: {
      ...DEFAULT_MACHINE,
      bedWidth: 300,
      bedHeight: 300,
      margin: 12,
      travelRate: 6000,
      drawRate: 2200,
      safeMode: true,
    },
  },
  {
    id: 'profile-safe-custom',
    name: 'Safe Custom',
    description: 'Editable local profile with strict macro safety enabled.',
    source: 'bundled',
    trusted: false,
    machine: {
      ...DEFAULT_MACHINE,
      safeMode: true,
    },
  },
]

export const MATERIAL_PRESETS: MaterialPreset[] = [
  {
    id: 'material-copy-paper-fine',
    name: 'Copy paper / fine liner',
    description: 'Balanced defaults for thin paper and low-force pens.',
    drawRate: 1800,
    travelRate: 4200,
    safeZ: 6,
    drawZ: 0,
    fillSpacing: 1.2,
  },
  {
    id: 'material-cardstock-bold',
    name: 'Cardstock / bold marker',
    description: 'Slightly slower drawing with wider hatch spacing.',
    drawRate: 1400,
    travelRate: 3600,
    safeZ: 6,
    drawZ: -0.2,
    fillSpacing: 1.6,
  },
  {
    id: 'material-poster-board-fill',
    name: 'Poster board / fill',
    description: 'Faster travel with fill-oriented defaults for larger lettering.',
    drawRate: 1600,
    travelRate: 4800,
    safeZ: 6,
    drawZ: -0.1,
    fillSpacing: 1.8,
  },
]

export const DEFAULT_BATCH_FILL: BatchFillState = {
  token: '{{value}}',
  valuesText: 'A-001\nA-002\nA-003',
  spacingY: 18,
}

export function createTextBlock(fontId: string, overrides: Partial<TextBlock> = {}): TextBlock {
  return {
    id: createId('block'),
    label: 'Text block',
    text: 'HELLO, PLOTTER',
    fontId,
    x: 16,
    y: 18,
    fontSize: 18,
    lineHeight: 1.15,
    letterSpacing: 0,
    rotation: 0,
    align: 'left',
    plotMode: 'outline',
    fillSpacing: 1.2,
    mirrorX: false,
    mirrorY: false,
    ...overrides,
  }
}

export function createCalibrationProject(fontId: string, machineProfileId = BUNDLED_MACHINE_PROFILES[0].id): ProjectState {
  return {
    title: 'Calibration Sheet',
    optimizeTravel: true,
    showTravelPreview: true,
    machineProfileId,
    materialPresetId: MATERIAL_PRESETS[0].id,
    machine: { ...BUNDLED_MACHINE_PROFILES[0].machine },
    batchFill: { ...DEFAULT_BATCH_FILL },
    blocks: [
      createTextBlock(fontId, {
        label: 'Calibration title',
        text: 'CALIBRATION',
        x: 18,
        y: 18,
        fontSize: 18,
        plotMode: 'outline',
      }),
      createTextBlock(fontId, {
        label: 'Speed ladder',
        text: '800\n1200\n1600\n2000',
        x: 18,
        y: 56,
        fontSize: 10,
        lineHeight: 1.4,
        plotMode: 'outline',
      }),
      createTextBlock(fontId, {
        label: 'Hatch ladder',
        text: '0.8 mm\n1.2 mm\n1.6 mm',
        x: 92,
        y: 56,
        fontSize: 10,
        lineHeight: 1.45,
        plotMode: 'outline-fill',
        fillSpacing: 1.2,
      }),
    ],
  }
}

export function createStarterProject(): ProjectState {
  return {
    title: 'Desk sign',
    optimizeTravel: true,
    showTravelPreview: false,
    machineProfileId: BUNDLED_MACHINE_PROFILES[0].id,
    materialPresetId: MATERIAL_PRESETS[0].id,
    machine: { ...BUNDLED_MACHINE_PROFILES[0].machine },
    batchFill: { ...DEFAULT_BATCH_FILL },
    blocks: [
      createTextBlock(BUNDLED_FONT_SOURCES[0].id, {
        label: 'Headline',
        text: 'MAKE YOUR\n3D PRINTER\nWRITE',
        x: 18,
        y: 18,
        fontSize: 24,
        lineHeight: 1.05,
        plotMode: 'outline-fill',
        fillSpacing: 1.4,
      }),
      createTextBlock(BUNDLED_FONT_SOURCES[2].id, {
        label: 'Caption',
        text: 'Upload fonts, import local fonts,\nand export ready-to-run G-code.',
        x: 18,
        y: 134,
        fontSize: 9,
        lineHeight: 1.4,
        plotMode: 'outline',
      }),
    ],
  }
}

export const EMPTY_PLOT_RESULT: PlotResult = {
  drawPaths: [],
  travelPaths: [],
  blockBounds: {},
  warnings: [],
  stats: {
    charCount: 0,
    blockCount: 0,
    pathCount: 0,
    drawDistance: 0,
    travelDistance: 0,
    estimatedMinutes: 0,
  },
  gcode: '',
}
