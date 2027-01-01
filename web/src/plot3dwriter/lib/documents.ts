import { PROJECT_DOCUMENT_VERSION } from '../types'
import { createCustomMachineProfile, mergeMachineProfiles, normalizeProject, upsertFonts } from './project'
import type {
  ExportedProject,
  FontAsset,
  HydratedProject,
  MachineProfile,
  ProjectDocument,
  ProjectState,
  ValidationIssue,
} from '../types'

type LegacyImport = ExportedProject | ProjectState

function pushIssue(issues: ValidationIssue[], path: string, message: string, severity: ValidationIssue['severity'] = 'warning'): void {
  issues.push({ path, message, severity })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

export function serializeProjectDocument(
  project: ProjectState,
  machineProfile: MachineProfile,
  fonts: FontAsset[],
  appVersion: string,
): ProjectDocument {
  return {
    version: PROJECT_DOCUMENT_VERSION,
    appVersion,
    exportedAt: new Date().toISOString(),
    project,
    machineProfile,
    fontManifest: {
      version: 1,
      fonts: fonts.map((font) => ({
        id: font.id,
        name: font.name,
        family: font.family,
        style: font.style,
        source: font.source === 'local' ? 'local' : 'uploaded',
        bytesBase64: arrayBufferToBase64(font.bytes),
      })),
    },
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''

  for (let index = 0; index < bytes.length; index += 0x8000) {
    const chunk = bytes.subarray(index, index + 0x8000)
    binary += String.fromCharCode(...chunk)
  }

  return btoa(binary)
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }

  return bytes.buffer
}

function parseFontManifest(raw: unknown, issues: ValidationIssue[]): FontAsset[] {
  if (!isRecord(raw)) {
    pushIssue(issues, 'fontManifest', 'Font manifest was missing or invalid.')
    return []
  }

  const fonts = Array.isArray(raw.fonts) ? raw.fonts : []

  return fonts.flatMap((font, index) => {
    if (!isRecord(font) || typeof font.bytesBase64 !== 'string') {
      pushIssue(issues, `fontManifest.fonts[${index}]`, 'Skipped an invalid embedded font record.')
      return []
    }

    return [
      {
        id: typeof font.id === 'string' ? font.id : `font-import-${index}`,
        name: typeof font.name === 'string' ? font.name : 'Imported font',
        family: typeof font.family === 'string' ? font.family : 'Imported font',
        style: typeof font.style === 'string' ? font.style : 'Imported',
        source: font.source === 'local' ? 'local' : 'uploaded',
        bytes: base64ToArrayBuffer(font.bytesBase64),
      } satisfies FontAsset,
    ]
  })
}

function migrateLegacyImport(raw: LegacyImport, issues: ValidationIssue[]): { project: ProjectState; machineProfile?: MachineProfile; fonts: FontAsset[] } {
  if (isRecord(raw) && raw.version === 1 && isRecord(raw.project)) {
    pushIssue(issues, 'document.version', 'Imported a legacy preset and migrated it to the current document format.')
    const legacyExport = raw as ExportedProject
    const importedFonts = Array.isArray(legacyExport.fonts)
      ? legacyExport.fonts.map((font, index) => {
          const source = font.source === 'local' ? 'local' : 'uploaded'

          return {
            id: typeof font.id === 'string' ? font.id : `legacy-font-${index}`,
            name: typeof font.name === 'string' ? font.name : 'Legacy imported font',
            family: typeof font.family === 'string' ? font.family : 'Legacy imported font',
            style: typeof font.style === 'string' ? font.style : 'Imported',
            source,
            bytes: base64ToArrayBuffer(font.bytesBase64),
          } satisfies FontAsset
        })
      : []

    return {
      project: legacyExport.project,
      machineProfile: undefined,
      fonts: importedFonts,
    }
  }

  pushIssue(issues, 'document.version', 'Loaded a legacy autosave and migrated it to the current document format.')
  return {
    project: raw as ProjectState,
    machineProfile: undefined,
    fonts: [],
  }
}

export function deserializeProjectDocument(
  raw: unknown,
  existingFonts: FontAsset[],
  machineProfiles: MachineProfile[],
): HydratedProject {
  const issues: ValidationIssue[] = []

  if (!isRecord(raw)) {
    throw new Error('Project data is not a valid JSON object.')
  }

  let importedFonts: FontAsset[] = []
  let candidateProject: unknown
  let candidateMachineProfile: MachineProfile | undefined

  if (raw.version === PROJECT_DOCUMENT_VERSION && isRecord(raw.project)) {
    candidateProject = raw.project
      importedFonts = parseFontManifest(raw.fontManifest, issues)

    if (isRecord(raw.machineProfile) && typeof raw.machineProfile.name === 'string') {
      const normalizedMachineProfile = normalizeProject(
        {
          machine: isRecord(raw.machineProfile.machine) ? raw.machineProfile.machine : raw.project.machine,
          machineProfileId: machineProfiles[0]?.id,
          blocks: [],
        },
        existingFonts,
        machineProfiles,
      ).project.machine

      candidateMachineProfile = createCustomMachineProfile(raw.machineProfile.name, normalizedMachineProfile)

      candidateMachineProfile = {
        ...candidateMachineProfile,
        id: typeof raw.machineProfile.id === 'string' ? raw.machineProfile.id : candidateMachineProfile.id,
        description:
          typeof raw.machineProfile.description === 'string'
            ? raw.machineProfile.description
            : candidateMachineProfile.description,
        source: 'document',
        trusted: false,
      }
    }
  } else {
    const migrated = migrateLegacyImport(raw as unknown as LegacyImport, issues)
    candidateProject = migrated.project
    importedFonts = migrated.fonts
    candidateMachineProfile = migrated.machineProfile
  }

  const nextFonts = upsertFonts(existingFonts, importedFonts)
  const nextProfiles = candidateMachineProfile ? mergeMachineProfiles(machineProfiles, [candidateMachineProfile]) : machineProfiles
  const normalized = normalizeProject(candidateProject, nextFonts, nextProfiles)

  return {
    project: normalized.project,
    machineProfile: candidateMachineProfile ?? normalized.machineProfile,
    importedFonts,
    issues: [...issues, ...normalized.issues],
  }
}

export function parseProjectDocumentText(
  text: string,
  existingFonts: FontAsset[],
  machineProfiles: MachineProfile[],
): HydratedProject {
  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'Project JSON could not be parsed.')
  }

  return deserializeProjectDocument(parsed, existingFonts, machineProfiles)
}
