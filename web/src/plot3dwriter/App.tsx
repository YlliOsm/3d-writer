import {
  startTransition,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent,
} from 'react'

import './App.css'

import {
  AUTOSAVE_KEY,
  BUNDLED_FONT_SOURCES,
  BUNDLED_MACHINE_PROFILES,
  EMPTY_PLOT_RESULT,
  MATERIAL_PRESETS,
  createCalibrationProject,
  createStarterProject,
  createTextBlock,
} from './defaults'
import { RecoveryPanel, type RecoveryAction } from './components/RecoveryPanel'
import { StatusBanner } from './components/StatusBanner'
import { NavButton, StatBadge } from './components/ui'
import { FontLabPage } from './pages/FontLabPage'
import { WorkspacePage } from './pages/WorkspacePage'
import { loadGlyphMapSidecar, removeGlyphMapSidecar, sidecarHasLigatures, sidecarHasMultiVariants } from './lib/fontmaker/pua'
import { APP_VERSION } from './lib/appInfo'
import { parseProjectDocumentText, serializeProjectDocument } from './lib/documents'
import { downloadTextFile, sanitizeFileName } from './lib/files'
import { parseFontAsset, loadBundledFonts, fromStoredFont, toStoredFontRecord } from './lib/fonts'
import { formatMinutes, formatMillimeters } from './lib/format'
import { clearStoredFonts, deleteStoredFont, getStoredFonts, saveStoredFont } from './lib/indexedDb'
import {
  applyMachineProfile as applyMachineProfileToProject,
  applyMaterialPreset as applyMaterialPresetToProject,
  buildBatchBlocks,
  getMachineProfile,
  mergeMachineProfiles,
  normalizeProject,
  upsertFonts,
} from './lib/project'
import { clearStoredMachineProfiles, getStoredMachineProfiles, saveMachineProfile, saveStoredMachineProfiles } from './lib/profileStore'
import { exportMachineProfileToBackend, importMachineProfilesFromBackend, ProfileSyncError } from './lib/profileSync'
import { clearErrorLog, getErrorLog, installGlobalErrorTracking, reportError } from './lib/telemetry'
import type { FontAsset, MachineProfile, PlotResult, ProjectState, TextBlock, ValidationIssue, WorkerResponse } from './types'

type DragState = {
  id: string
  startX: number
  startY: number
  originX: number
  originY: number
}

type AppRoute = 'workspace' | 'font-lab'
type ThemeMode = 'light' | 'dark'

const THEME_STORAGE_KEY = '3dwriter-studio.theme'
const REDIRECT_STORAGE_KEY = '3dwriter.redirect'
const BASE_PATH = normalizeBasePath(import.meta.env.BASE_URL)
const ABOUT_VIDEO_URLS = {
  original: 'https://youtu.be/yK_YGwMRR40',
}
const ABOUT_PROJECT_URL = 'https://github.com/boy1dr/3DWriter'
const ABOUT_PEN_HOLDER_URL = 'https://www.thingiverse.com/thing:2044609'

function App() {
  const [route, setRoute] = useState<AppRoute>(() => resolveRoute(window.location.pathname))
  const [theme, setTheme] = useState<ThemeMode>(() => readInitialTheme())
  const [isAboutOpen, setIsAboutOpen] = useState(false)
  const [fonts, setFonts] = useState<FontAsset[]>([])
  const [machineProfiles, setMachineProfiles] = useState<MachineProfile[]>(BUNDLED_MACHINE_PROFILES)
  const [project, setProject] = useState<ProjectState>(() => createStarterProject())
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null)
  const [plotResult, setPlotResult] = useState<PlotResult>(EMPTY_PLOT_RESULT)
  const [statusMessage, setStatusMessage] = useState(`TraceForge — Pen Plotter Studio v${APP_VERSION} ready.`)
  const [validationIssues, setValidationIssues] = useState<ValidationIssue[]>([])
  const [isReady, setIsReady] = useState(false)
  const [isComputing, setIsComputing] = useState(false)
  const [libraryFilter, setLibraryFilter] = useState('')
  const [localFonts, setLocalFonts] = useState<LocalFontData[]>([])
  const [localFontFilter, setLocalFontFilter] = useState('')
  const [selectedLocalFontName, setSelectedLocalFontName] = useState('')
  const [selectedLibraryFontId, setSelectedLibraryFontId] = useState<string | null>(null)
  const [isScanningLocalFonts, setIsScanningLocalFonts] = useState(false)
  const workerRef = useRef<Worker | null>(null)
  const latestRequestId = useRef(0)
  const fontUploadRef = useRef<HTMLInputElement | null>(null)
  const projectImportRef = useRef<HTMLInputElement | null>(null)
  const previewRef = useRef<SVGSVGElement | null>(null)
  const dragStateRef = useRef<DragState | null>(null)
  const deferredGcode = useDeferredValue(plotResult.gcode)
  const selectedBlock = project.blocks.find((block) => block.id === selectedBlockId) ?? null
  const selectedBlockBounds = selectedBlock ? plotResult.blockBounds[selectedBlock.id] : null
  const selectedMachineProfile = getMachineProfile(machineProfiles, project.machineProfileId)
  // W2-RAND: font ids whose localStorage glyphMap sidecar has a multi-variant
  // entry - the WorkspacePage inspector shows the shuffle toggle only for them.
  const fontsWithVariantShuffle = useMemo(
    () => fonts.filter((font) => sidecarHasMultiVariants(font.id)).map((font) => font.id),
    [fonts],
  )
  // W2-LIGA: font ids whose localStorage glyphMap sidecar has ligaturePua
  // entries - the WorkspacePage inspector shows the Ligatures toggle only
  // for them (per-block substitution default ON when the font has ligatures).
  const fontsWithLigatures = useMemo(
    () => fonts.filter((font) => sidecarHasLigatures(font.id)).map((font) => font.id),
    [fonts],
  )
  const filteredLibraryFonts = fonts.filter((font) => {
    const needle = libraryFilter.trim().toLowerCase()

    if (!needle) {
      return true
    }

    return (
      font.name.toLowerCase().includes(needle) ||
      font.family.toLowerCase().includes(needle) ||
      font.style.toLowerCase().includes(needle) ||
      font.source.toLowerCase().includes(needle)
    )
  })
  const filteredLocalFonts = localFonts
    .filter((font) => {
      const needle = localFontFilter.trim().toLowerCase()

      if (!needle) {
        return true
      }

      return (
        font.family.toLowerCase().includes(needle) ||
        font.fullName.toLowerCase().includes(needle) ||
        font.style.toLowerCase().includes(needle)
      )
    })
    .slice(0, 24)
  const selectedLibraryFont = fonts.find((font) => font.id === selectedLibraryFontId) ?? null

  useEffect(() => {
    const cleanup = installGlobalErrorTracking()

    return cleanup
  }, [])

  useEffect(() => {
    const pendingRedirect = sessionStorage.getItem(REDIRECT_STORAGE_KEY)

    if (!pendingRedirect) {
      return
    }

    sessionStorage.removeItem(REDIRECT_STORAGE_KEY)
    window.history.replaceState({}, '', pendingRedirect)
    setRoute(resolveRoute(new URL(pendingRedirect, window.location.origin).pathname))
  }, [])

  useEffect(() => {
    const handlePopState = () => {
      setRoute(resolveRoute(window.location.pathname))
    }

    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
    }
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.documentElement.style.colorScheme = theme
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  }, [theme])

  useEffect(() => {
    if (!isAboutOpen) {
      return undefined
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsAboutOpen(false)
      }
    }

    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKeyDown)

    return () => {
      document.body.style.overflow = ''
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isAboutOpen])

  useEffect(() => {
    const worker = new Worker(new URL('./workers/plotter.worker.ts', import.meta.url), { type: 'module' })
    workerRef.current = worker

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const message = event.data

      if (message.requestId !== latestRequestId.current) {
        return
      }

      if (message.type === 'error') {
        setIsComputing(false)
        setStatusMessage(message.error)
        reportError(message.error, 'worker.compute')
        return
      }

      startTransition(() => {
        setPlotResult(message.result)
        setIsComputing(false)
      })
    }

    return () => {
      worker.terminate()
      workerRef.current = null
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    const loadWorkspace = async () => {
      const issues: ValidationIssue[] = []
      let bundledFonts: FontAsset[] = []
      let storedFonts: FontAsset[] = []
      let nextMachineProfiles = mergeMachineProfiles(BUNDLED_MACHINE_PROFILES, getStoredMachineProfiles())

      try {
        bundledFonts = await loadBundledFonts(BUNDLED_FONT_SOURCES)
      } catch (error) {
        issues.push({
          path: 'bundled-fonts',
          message: 'Bundled fonts could not be loaded. The workspace recovered with whatever local fonts were still available.',
          severity: 'error',
        })
        reportError(error, 'loadWorkspace.bundledFonts')
      }

      try {
        storedFonts = (await getStoredFonts()).map(fromStoredFont)
      } catch (error) {
        issues.push({
          path: 'indexeddb.fonts',
          message: 'The local font cache could not be opened. You can clear it from the recovery panel.',
          severity: 'error',
        })
        reportError(error, 'loadWorkspace.storedFonts')
      }

      let mergedFonts = upsertFonts(bundledFonts, storedFonts)
      let nextProject = createStarterProject()

      const autosaved = localStorage.getItem(AUTOSAVE_KEY)

      if (autosaved) {
        try {
          const hydrated = parseProjectDocumentText(autosaved, mergedFonts, nextMachineProfiles)

          mergedFonts = upsertFonts(mergedFonts, hydrated.importedFonts)
          nextMachineProfiles = mergeMachineProfiles(nextMachineProfiles, [hydrated.machineProfile])
          nextProject = hydrated.project
          issues.push(...hydrated.issues)
        } catch (error) {
          issues.push({
            path: 'autosave',
            message: 'Autosave data was corrupted or out of date. The workspace was restored with the starter project.',
            severity: 'error',
          })
          reportError(error, 'loadWorkspace.autosave')
          const normalized = normalizeProject(createStarterProject(), mergedFonts, nextMachineProfiles)
          nextProject = normalized.project
        }
      } else {
        const normalized = normalizeProject(createStarterProject(), mergedFonts, nextMachineProfiles)
        nextProject = normalized.project
      }

      if (cancelled) {
        return
      }

      setMachineProfiles(nextMachineProfiles)
      setFonts(mergedFonts)
      setProject(nextProject)
      setSelectedBlockId(nextProject.blocks[0]?.id ?? null)
      setSelectedLibraryFontId(mergedFonts[0]?.id ?? null)
      setValidationIssues(issues)
      setStatusMessage(
        issues.length > 0
          ? 'Workspace recovered with validation warnings. Review the recovery panel before exporting.'
          : 'Autosave is on. Save a preset when you want a portable setup.',
      )
      setIsReady(true)
    }

    void loadWorkspace()

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!workerRef.current || fonts.length === 0) {
      return
    }

    workerRef.current.postMessage({
      type: 'sync-fonts',
      fonts: fonts.map((font) => ({
        id: font.id,
        bytes: font.bytes.slice(0),
        // W2-RAND: the sidecar arrives from localStorage on plot start; fonts
        // without mapped variants simply omit the field.
        glyphMap: loadGlyphMapSidecar(font.id) ?? undefined,
      })),
    })
  }, [fonts])

  useEffect(() => {
    if (!workerRef.current || !isReady || fonts.length === 0) {
      return
    }

    const requestId = latestRequestId.current + 1
    latestRequestId.current = requestId
    setIsComputing(true)

    workerRef.current.postMessage({
      type: 'compute',
      requestId,
      project,
    })
  }, [fonts, isReady, project])

  useEffect(() => {
    if (!isReady) {
      return
    }

    const usedCustomFonts = fonts.filter((font) => font.source !== 'bundled' && project.blocks.some((block) => block.fontId === font.id))
    const document = serializeProjectDocument(project, selectedMachineProfile, usedCustomFonts, APP_VERSION)
    localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(document))
  }, [fonts, isReady, project, selectedMachineProfile])

  useEffect(() => {
    const customProfiles = machineProfiles.filter((profile) => profile.source !== 'bundled')
    saveStoredMachineProfiles(customProfiles)
  }, [machineProfiles])

  useEffect(() => {
    if (!selectedBlockId && project.blocks[0]) {
      setSelectedBlockId(project.blocks[0].id)
      return
    }

    if (selectedBlockId && !project.blocks.some((block) => block.id === selectedBlockId)) {
      setSelectedBlockId(project.blocks[0]?.id ?? null)
    }
  }, [project.blocks, selectedBlockId])

  useEffect(() => {
    if (!selectedLibraryFontId && fonts[0]) {
      setSelectedLibraryFontId(fonts[0].id)
      return
    }

    if (selectedLibraryFontId && !fonts.some((font) => font.id === selectedLibraryFontId)) {
      setSelectedLibraryFontId(fonts[0]?.id ?? null)
    }
  }, [fonts, selectedLibraryFontId])

  function navigate(routeTarget: AppRoute): void {
    const path = buildRoutePath(routeTarget)

    if (window.location.pathname === path) {
      setRoute(routeTarget)
      return
    }

    window.history.pushState({}, '', path)
    setRoute(routeTarget)
  }

  function updateProject(updater: (current: ProjectState) => ProjectState): void {
    setProject((current) => updater(current))
  }

  function updateMachine<K extends keyof ProjectState['machine']>(key: K, value: ProjectState['machine'][K]): void {
    updateProject((current) => ({
      ...current,
      machine: {
        ...current.machine,
        [key]: value,
      },
    }))
  }

  function updateSelectedBlock<K extends keyof TextBlock>(key: K, value: TextBlock[K]): void {
    if (!selectedBlockId) {
      return
    }

    updateProject((current) => ({
      ...current,
      blocks: current.blocks.map((block) =>
        block.id === selectedBlockId
          ? {
              ...block,
              [key]: value,
            }
          : block,
      ),
    }))
  }

  function addBlock(): void {
    const nextFontId = selectedBlock?.fontId ?? fonts[0]?.id ?? BUNDLED_FONT_SOURCES[0].id
    const nextBlock = createTextBlock(nextFontId, {
      label: `Text block ${project.blocks.length + 1}`,
      x: 20,
      y: 20 + project.blocks.length * 18,
      text: 'NEW BLOCK',
    })

    updateProject((current) => ({
      ...current,
      blocks: [...current.blocks, nextBlock],
    }))
    setSelectedBlockId(nextBlock.id)
    setStatusMessage(`Added "${nextBlock.label}".`)
  }

  function duplicateSelectedBlock(): void {
    if (!selectedBlock) {
      return
    }

    const duplicate = {
      ...selectedBlock,
      id: `${selectedBlock.id}-copy-${Date.now()}`,
      label: `${selectedBlock.label} Copy`,
      x: selectedBlock.x + 10,
      y: selectedBlock.y + 10,
    }

    updateProject((current) => ({
      ...current,
      blocks: [...current.blocks, duplicate],
    }))
    setSelectedBlockId(duplicate.id)
    setStatusMessage(`Duplicated "${selectedBlock.label}".`)
  }

  function applyBatchFill(): void {
    if (!selectedBlock) {
      return
    }

    const generated = buildBatchBlocks(selectedBlock, project.batchFill)

    if (generated.length === 0) {
      setStatusMessage('Batch fill needs at least one non-empty line.')
      return
    }

    updateProject((current) => ({
      ...current,
      blocks: [...current.blocks.filter((block) => block.id !== selectedBlock.id), ...generated],
    }))
    setSelectedBlockId(generated[0]?.id ?? null)
    setStatusMessage(`Generated ${generated.length} batch blocks from "${selectedBlock.label}".`)
  }

  function removeSelectedBlock(): void {
    if (!selectedBlock || project.blocks.length === 1) {
      return
    }

    updateProject((current) => ({
      ...current,
      blocks: current.blocks.filter((block) => block.id !== selectedBlock.id),
    }))
    setStatusMessage(`Removed "${selectedBlock.label}".`)
  }

  async function handleFontUpload(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = [...(event.target.files ?? [])]

    if (files.length === 0) {
      return
    }

    try {
      const importedFonts = await Promise.all(
        files.map(async (file) => {
          const bytes = await file.arrayBuffer()
          const font = parseFontAsset(bytes, file.name.replace(/\.[^.]+$/, ''), 'uploaded', `font-${crypto.randomUUID()}`)
          await saveStoredFont(toStoredFontRecord(font))
          return font
        }),
      )

      setFonts((current) => upsertFonts(current, importedFonts))
      setSelectedLibraryFontId(importedFonts[0]?.id ?? null)
      setStatusMessage(`Imported ${importedFonts.length} font${importedFonts.length === 1 ? '' : 's'}.`)
    } catch (error) {
      reportError(error, 'fontUpload')
      setStatusMessage(error instanceof Error ? error.message : 'Unable to import those fonts.')
    } finally {
      event.target.value = ''
    }
  }

  async function scanLocalFonts(): Promise<void> {
    if (!window.queryLocalFonts) {
      setStatusMessage('Local font access needs a Chromium browser that supports the Local Font Access API.')
      return
    }

    setIsScanningLocalFonts(true)

    try {
      const discoveredFonts = await window.queryLocalFonts()
      const uniqueFonts = [...new Map(discoveredFonts.map((font) => [font.postscriptName, font])).values()]
      uniqueFonts.sort((left, right) => left.fullName.localeCompare(right.fullName))
      setLocalFonts(uniqueFonts)
      setSelectedLocalFontName(uniqueFonts[0]?.postscriptName ?? '')
      setStatusMessage(`Found ${uniqueFonts.length} local fonts. Pick one to import into the library.`)
    } catch (error) {
      reportError(error, 'scanLocalFonts')
      setStatusMessage(error instanceof Error ? error.message : 'Local font access was denied.')
    } finally {
      setIsScanningLocalFonts(false)
    }
  }

  async function importSelectedLocalFont(): Promise<void> {
    const fontHandle = localFonts.find((font) => font.postscriptName === selectedLocalFontName)

    if (!fontHandle) {
      return
    }

    try {
      const blob = await fontHandle.blob()
      const bytes = await blob.arrayBuffer()
      const imported = parseFontAsset(bytes, fontHandle.fullName, 'local', `font-${crypto.randomUUID()}`)
      await saveStoredFont(toStoredFontRecord(imported))
      setFonts((current) => upsertFonts(current, [imported]))
      setSelectedLibraryFontId(imported.id)
      setStatusMessage(`Imported local font "${imported.name}".`)
    } catch (error) {
      reportError(error, 'importSelectedLocalFont')
      setStatusMessage(error instanceof Error ? error.message : 'Unable to import that local font.')
    }
  }

  async function removeCustomFont(fontId: string): Promise<void> {
    const target = fonts.find((font) => font.id === fontId)

    if (!target || target.source === 'bundled') {
      return
    }

    const nextFonts = fonts.filter((font) => font.id !== fontId)

    try {
      await deleteStoredFont(fontId)
      // W3-HARD: sweep the font's glyphMap sidecar key when the font leaves
      // the library (deleted font id only — a re-export mints a NEW id).
      removeGlyphMapSidecar(fontId)
      setFonts(nextFonts)
      setProject((current) => normalizeProject(current, nextFonts, machineProfiles).project)
      setStatusMessage(`Removed "${target.name}" from the library.`)
    } catch (error) {
      reportError(error, 'removeCustomFont')
      setStatusMessage('That font could not be removed from the local cache.')
    }
  }

  function exportProjectPreset(): void {
    const usedCustomFonts = fonts.filter((font) => font.source !== 'bundled' && project.blocks.some((block) => block.fontId === font.id))
    const payload = serializeProjectDocument(project, selectedMachineProfile, usedCustomFonts, APP_VERSION)

    downloadTextFile(
      `${sanitizeFileName(project.title)}.3dwriter.json`,
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8',
    )
    setStatusMessage('Preset exported with versioned machine settings, validation-safe layout, and embedded custom fonts.')
  }

  async function handleProjectImport(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0]

    if (!file) {
      return
    }

    try {
      const hydrated = parseProjectDocumentText(await file.text(), fonts, machineProfiles)
      const importedProfiles = mergeMachineProfiles(machineProfiles, [hydrated.machineProfile])

      await Promise.all(hydrated.importedFonts.map(async (font) => saveStoredFont(toStoredFontRecord(font))))

      const nextFonts = upsertFonts(fonts, hydrated.importedFonts)
      setMachineProfiles(importedProfiles)
      setFonts(nextFonts)
      setProject(hydrated.project)
      setSelectedBlockId(hydrated.project.blocks[0]?.id ?? null)
      setSelectedLibraryFontId(nextFonts[0]?.id ?? null)
      setValidationIssues(hydrated.issues)
      setStatusMessage(`Loaded "${file.name}" with ${hydrated.issues.length} validation note${hydrated.issues.length === 1 ? '' : 's'}.`)
    } catch (error) {
      reportError(error, 'projectImport')
      setStatusMessage(error instanceof Error ? error.message : 'That preset file could not be loaded.')
    } finally {
      event.target.value = ''
    }
  }

  function resetProject(): void {
    const starter = normalizeProject(createStarterProject(), fonts, machineProfiles).project
    setProject(starter)
    setSelectedBlockId(starter.blocks[0]?.id ?? null)
    setValidationIssues([])
    setStatusMessage('Reset to the starter project.')
  }

  function loadCalibrationProject(): void {
    const calibration = normalizeProject(createCalibrationProject(fonts[0]?.id ?? BUNDLED_FONT_SOURCES[0].id, project.machineProfileId), fonts, machineProfiles).project
    setProject(calibration)
    setSelectedBlockId(calibration.blocks[0]?.id ?? null)
    setStatusMessage('Loaded the calibration sheet project.')
  }

  function applyMachineProfile(profileId: string): void {
    const profile = getMachineProfile(machineProfiles, profileId)
    setProject((current) => applyMachineProfileToProject(current, profile))
    setStatusMessage(`Applied machine profile "${profile.name}".`)
  }

  function applyMaterialPreset(presetId: string): void {
    const preset = MATERIAL_PRESETS.find((candidate) => candidate.id === presetId)

    if (!preset) {
      return
    }

    setProject((current) => applyMaterialPresetToProject(current, preset))
    setStatusMessage(`Applied material preset "${preset.name}".`)
  }

  function saveCurrentMachineProfile(): void {
    const defaultName = `${project.title || 'Workspace'} profile`
    const nextProfiles = saveMachineProfile(machineProfiles, defaultName, project.machine)
    const savedProfile = nextProfiles[nextProfiles.length - 1]

    setMachineProfiles(nextProfiles)
    setProject((current) => ({
      ...current,
      machineProfileId: savedProfile.id,
      machine: {
        ...current.machine,
        safeMode: true,
      },
    }))
    setStatusMessage(`Saved local machine profile "${savedProfile.name}" with strict safety enabled.`)
  }

  async function syncMachineProfileToBackend(): Promise<void> {
    if (!selectedMachineProfile) {
      setStatusMessage('No machine profile is selected to sync.')
      return
    }

    try {
      const stored = await exportMachineProfileToBackend(selectedMachineProfile)
      setStatusMessage(`Machine profile "${stored.name}" synced to the TraceForge backend.`)
    } catch (error) {
      reportError(error, 'profileSync.export')
      setStatusMessage(
        error instanceof ProfileSyncError
          ? error.message
          : 'Machine profile export failed for an unexpected reason.',
      )
    }
  }

  async function pullMachineProfilesFromBackend(): Promise<void> {
    try {
      const profiles = await importMachineProfilesFromBackend()

      if (profiles.length === 0) {
        setStatusMessage('The TraceForge backend has no stored machine profiles yet.')
        return
      }

      setMachineProfiles((current) => mergeMachineProfiles(current, profiles))
      setStatusMessage(`Pulled ${profiles.length} machine profile${profiles.length === 1 ? '' : 's'} from the TraceForge backend.`)
    } catch (error) {
      reportError(error, 'profileSync.import')
      setStatusMessage(
        error instanceof ProfileSyncError
          ? error.message
          : 'Machine profile import failed for an unexpected reason.',
      )
    }
  }

  async function copyGcode(): Promise<void> {
    try {
      await navigator.clipboard.writeText(plotResult.gcode)
      setStatusMessage('G-code copied to your clipboard.')
    } catch (error) {
      reportError(error, 'copyGcode')
      setStatusMessage(error instanceof Error ? error.message : 'Clipboard access was denied.')
    }
  }

  function downloadGcode(): void {
    downloadTextFile(
      `${sanitizeFileName(project.title)}.gcode`,
      plotResult.gcode || '; No drawable paths were generated.\n',
    )
    setStatusMessage('Downloaded the current G-code file.')
  }

  function getFontName(fontId: string): string {
    return fonts.find((font) => font.id === fontId)?.name ?? 'Missing font'
  }

  // FM-UI plumbing: Font Maker's built font enters the plotter library here.
  // parseFontAsset marks the source 'uploaded' - the only library path the
  // app already exposes (honest labeling is part of the lane contract).
  async function addGeneratedFont(bytes: ArrayBuffer, name: string): Promise<{ ok: boolean; source: string; fontId?: string }> {
    try {
      const font = parseFontAsset(bytes, name, 'uploaded', `font-${crypto.randomUUID()}`)
      await saveStoredFont(toStoredFontRecord(font))
      setFonts((current) => upsertFonts(current, [font]))
      setSelectedLibraryFontId(font.id)
      return { ok: true, source: 'uploaded', fontId: font.id }
    } catch (error) {
      reportError(error, 'fontMaker.addGeneratedFont')
      return { ok: false, source: 'uploaded', fontId: undefined }
    }
  }

  function pointFromPointer(event: PointerEvent<SVGSVGElement | SVGRectElement>): { x: number; y: number } | null {
    const svg = previewRef.current

    if (!svg) {
      return null
    }

    const bounds = svg.getBoundingClientRect()

    if (bounds.width === 0 || bounds.height === 0) {
      return null
    }

    return {
      x: ((event.clientX - bounds.left) / bounds.width) * project.machine.bedWidth,
      y: ((event.clientY - bounds.top) / bounds.height) * project.machine.bedHeight,
    }
  }

  function handleBoundsPointerDown(event: PointerEvent<SVGRectElement>): void {
    if (!selectedBlock) {
      return
    }

    const point = pointFromPointer(event)

    if (!point) {
      return
    }

    dragStateRef.current = {
      id: selectedBlock.id,
      startX: point.x,
      startY: point.y,
      originX: selectedBlock.x,
      originY: selectedBlock.y,
    }

    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function handlePreviewPointerMove(event: PointerEvent<SVGSVGElement>): void {
    const dragState = dragStateRef.current

    if (!dragState) {
      return
    }

    const point = pointFromPointer(event)

    if (!point) {
      return
    }

    updateProject((current) => ({
      ...current,
      blocks: current.blocks.map((block) =>
        block.id === dragState.id
          ? {
              ...block,
              x: dragState.originX + (point.x - dragState.startX),
              y: dragState.originY + (point.y - dragState.startY),
            }
          : block,
      ),
    }))
  }

  function stopDragging(): void {
    dragStateRef.current = null
  }

  async function clearFontCache(): Promise<void> {
    try {
      await clearStoredFonts()
      const nextFonts = await loadBundledFonts(BUNDLED_FONT_SOURCES)
      setFonts(nextFonts)
      setProject((current) => normalizeProject(current, nextFonts, machineProfiles).project)
      setValidationIssues((current) => current.filter((issue) => issue.path !== 'indexeddb.fonts'))
      setStatusMessage('Cleared the local font cache and restored bundled fonts.')
    } catch (error) {
      reportError(error, 'clearFontCache')
      setStatusMessage('The font cache could not be cleared.')
    }
  }

  function resetAutosave(): void {
    localStorage.removeItem(AUTOSAVE_KEY)
    const starter = normalizeProject(createStarterProject(), fonts, machineProfiles).project
    setProject(starter)
    setSelectedBlockId(starter.blocks[0]?.id ?? null)
    setValidationIssues((current) => current.filter((issue) => issue.path !== 'autosave'))
    setStatusMessage('Cleared autosave and restored the starter project.')
  }

  function clearRecoveryData(): void {
    clearStoredMachineProfiles()
    clearErrorLog()
    setMachineProfiles(BUNDLED_MACHINE_PROFILES)
    setValidationIssues([])
    setStatusMessage('Cleared saved diagnostics and custom profile metadata.')
  }

  const printableArea = {
    x: project.machine.margin,
    y: project.machine.margin,
    width: Math.max(project.machine.bedWidth - project.machine.margin * 2, 0),
    height: Math.max(project.machine.bedHeight - project.machine.margin * 2, 0),
  }

  const recoveryActions: RecoveryAction[] = [
    { id: 'reset-autosave', label: 'Reset autosave', onClick: resetAutosave },
    { id: 'clear-font-cache', label: 'Clear font cache', onClick: () => void clearFontCache() },
    { id: 'clear-recovery-data', label: 'Clear diagnostics', onClick: clearRecoveryData },
  ]

  const recentErrors = getErrorLog()
  const topbarTitle = route === 'workspace' ? project.title || 'Workspace' : 'Font Lab'
  const topbarLabel = route === 'workspace' ? 'Workspace' : 'Font Library'
  const topbarSummary =
    route === 'workspace'
      ? `${project.blocks.length} block${project.blocks.length === 1 ? '' : 's'} · ${formatMinutes(plotResult.stats.estimatedMinutes)} · ${isComputing ? 'Rebuilding preview' : 'Ready to export'}`
      : `${fonts.length} font${fonts.length === 1 ? '' : 's'} in library · ${fonts.filter((font) => font.source !== 'bundled').length} custom · ${recentErrors.length} diagnostics`

  return (
    <div className="app-shell">
      <input
        ref={fontUploadRef}
        className="hidden-input"
        type="file"
        accept=".ttf,.otf,.woff,.woff2"
        multiple
        onChange={(event) => {
          void handleFontUpload(event)
        }}
      />
      <input
        ref={projectImportRef}
        className="hidden-input"
        type="file"
        accept=".json"
        onChange={(event) => {
          void handleProjectImport(event)
        }}
      />

      <header className="app-topbar">
        <div className="topbar-brand">
          <div className="brand-mark">3D</div>
          <div>
            <strong>TraceForge — Pen Plotter Studio</strong>
            <span>Production-ready plotter workspace · v{APP_VERSION}</span>
          </div>
        </div>
        <div className="topbar-context" aria-live="polite">
          <p className="topbar-label">{topbarLabel}</p>
          <h1>{topbarTitle}</h1>
          <p className="topbar-summary">{topbarSummary}</p>
        </div>
        <div className="topbar-actions">
          <nav className="route-nav" aria-label="Primary">
            <NavButton label="Workspace" active={route === 'workspace'} onClick={() => navigate('workspace')} />
            <NavButton label="Font Lab" active={route === 'font-lab'} onClick={() => navigate('font-lab')} />
            <button className="nav-button" type="button" onClick={() => void syncMachineProfileToBackend()}>
              Sync profile → Backend
            </button>
            <button className="nav-button" type="button" onClick={() => void pullMachineProfilesFromBackend()}>
              Pull profiles ← Backend
            </button>
            <button className="nav-button" type="button" onClick={() => setIsAboutOpen(true)}>
              About
            </button>
          </nav>
          <button
            className="theme-toggle"
            type="button"
            onClick={() => setTheme((current) => (current === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? 'Dark' : 'Light'}
          </button>
        </div>
      </header>

      <div className="app-main">
        {route === 'workspace' ? (
          <section className="dashboard-strip" aria-label="Workspace overview">
            <StatBadge label="Paths" value={String(plotResult.stats.pathCount)} />
            <StatBadge label="Draw distance" value={formatMillimeters(plotResult.stats.drawDistance)} />
            <StatBadge label="Estimate" value={formatMinutes(plotResult.stats.estimatedMinutes)} />
            <StatBadge label="Warnings" value={String(plotResult.warnings.length + validationIssues.length)} />
          </section>
        ) : (
          <section className="dashboard-strip" aria-label="Font library overview">
            <StatBadge label="Library fonts" value={String(fonts.length)} />
            <StatBadge label="Custom fonts" value={String(fonts.filter((font) => font.source !== 'bundled').length)} />
            <StatBadge label="Bundled" value={String(fonts.filter((font) => font.source === 'bundled').length)} />
            <StatBadge label="Diagnostics" value={String(recentErrors.length)} />
          </section>
        )}

        <StatusBanner message={statusMessage} />

        {route === 'workspace' ? (
          <WorkspacePage
            deferredGcode={deferredGcode}
            fontsWithVariantShuffle={fontsWithVariantShuffle}
            fontsWithLigatures={fontsWithLigatures}
            fonts={fonts}
            getFontName={getFontName}
            handleBoundsPointerDown={handleBoundsPointerDown}
            handlePreviewPointerMove={handlePreviewPointerMove}
            isComputing={isComputing}
            machineProfiles={machineProfiles}
            materialPresets={MATERIAL_PRESETS}
            navigateToFontLab={() => navigate('font-lab')}
            plotResult={plotResult}
            previewRef={previewRef}
            printableArea={printableArea}
            project={project}
            projectImportRef={projectImportRef}
            selectedBlock={selectedBlock}
            selectedBlockBounds={selectedBlockBounds}
            selectedBlockId={selectedBlockId}
            selectedMachineProfile={selectedMachineProfile}
            setSelectedBlockId={setSelectedBlockId}
            stopDragging={stopDragging}
            updateMachine={updateMachine}
            updateProject={updateProject}
            updateSelectedBlock={updateSelectedBlock}
            addBlock={addBlock}
            applyBatchFill={applyBatchFill}
            applyMachineProfile={applyMachineProfile}
            applyMaterialPreset={applyMaterialPreset}
            copyGcode={copyGcode}
            downloadGcode={downloadGcode}
            duplicateSelectedBlock={duplicateSelectedBlock}
            exportProjectPreset={exportProjectPreset}
            loadCalibrationProject={loadCalibrationProject}
            removeSelectedBlock={removeSelectedBlock}
            resetProject={resetProject}
            saveCurrentMachineProfile={saveCurrentMachineProfile}
          />
        ) : (
          <FontLabPage
            filteredLibraryFonts={filteredLibraryFonts}
            filteredLocalFonts={filteredLocalFonts}
            fontUploadRef={fontUploadRef}
            fonts={fonts}
            importSelectedLocalFont={importSelectedLocalFont}
            isScanningLocalFonts={isScanningLocalFonts}
            libraryFilter={libraryFilter}
            localFontFilter={localFontFilter}
            navigateToWorkspace={() => navigate('workspace')}
            removeCustomFont={removeCustomFont}
            scanLocalFonts={scanLocalFonts}
            selectedLibraryFont={selectedLibraryFont}
            selectedLibraryFontId={selectedLibraryFontId}
            selectedLocalFontName={selectedLocalFontName}
            setLibraryFilter={setLibraryFilter}
            setLocalFontFilter={setLocalFontFilter}
            setSelectedLibraryFontId={setSelectedLibraryFontId}
            setSelectedLocalFontName={setSelectedLocalFontName}
            addGeneratedFont={addGeneratedFont}
          />
        )}

        <div className="app-footer-stack">
          <RecoveryPanel issues={validationIssues} actions={recoveryActions} />
        </div>
      </div>

      {isAboutOpen ? (
        <div className="modal-scrim" role="presentation" onClick={() => setIsAboutOpen(false)}>
          <section
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="about-dialog-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <p className="section-kicker">About</p>
                <h2 id="about-dialog-title">About 3DWriter</h2>
              </div>
              <button className="theme-toggle" type="button" onClick={() => setIsAboutOpen(false)}>
                Close
              </button>
            </div>
            <div className="modal-copy">
              <p>This website enables you to create written pages of text using your 3D Printer just by strapping a pen to it.</p>
              <p>
                The easiest way to attach a pen is by using a few rubber bands. Perhaps printing a{' '}
                <a href={ABOUT_PEN_HOLDER_URL} target="_blank" rel="noreferrer">
                  pen holder attachment
                </a>{' '}
                would be appropriate.
              </p>
              <p>
                Note: The GCode files generated by this site have only been tested on a Tevo Flash which is a cartesian style printer
                (Like the Prusa or Creality CR-10). If you have a delta please let me know if this works for you (perhaps there is an
                issue with my origin not being centered).
              </p>
              <p>
                Use at your own risk; I am not to be held liable for damages incured during the use of this software, my recomendation
                is to use Pronterface to preview your 3DWriter GCode files prior to printing and keep you finger on the OFF switch for
                the first few prints.
              </p>
              <p>
                Here's some YouTube videos of the original software doing it's thing. This version is much the same except there's no
                program to download, just use it for whatever you want, whenever you like.
              </p>
              <div className="modal-links">
                <a href={ABOUT_VIDEO_URLS.original} target="_blank" rel="noreferrer">
                  Watch the original video from 2017 here on YouTube
                </a>
                <p>The updated version that supports laser engraving</p>
                <p>Or watch it write some xmas cards</p>
                <a href={ABOUT_PROJECT_URL} target="_blank" rel="noreferrer">
                  Original code on GitHub
                </a>
              </div>
              <p>This right here is a brand new version of 3DWriter writen in HTML5/JavaScript. It's free to use and always will be.</p>
              <p>Check out my YouTube channel for lots of nerdy/fun projects.</p>
              <div className="modal-divider" />
              <p className="modal-heading">Privacy</p>
              <p>This site does not need or use any of your personal details for any reason.</p>
              <div className="modal-divider" />
              <p>
                If you like this site please consider donating some monies to help keep it maintained and hosted, even if it's only a
                couple of dollars.
              </p>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  )
}

function resolveRoute(pathname: string): AppRoute {
  const routePath = stripBasePath(pathname).replace(/\/+$/, '') || '/'
  return routePath === '/font-lab' ? 'font-lab' : 'workspace'
}

function readInitialTheme(): ThemeMode {
  const stored = localStorage.getItem(THEME_STORAGE_KEY)
  return stored === 'dark' ? 'dark' : 'light'
}

function buildRoutePath(route: AppRoute): string {
  if (route === 'workspace') {
    return BASE_PATH
  }

  return `${BASE_PATH.replace(/\/$/, '')}/font-lab`
}

function normalizeBasePath(basePath: string): string {
  const trimmed = basePath.trim()

  if (!trimmed || trimmed === '/') {
    return '/'
  }

  return `/${trimmed.replace(/^\/+|\/+$/g, '')}/`
}

function stripBasePath(pathname: string): string {
  if (BASE_PATH === '/') {
    return pathname
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`
  const withoutBase = normalizedPath.startsWith(BASE_PATH) ? normalizedPath.slice(BASE_PATH.length - 1) : normalizedPath

  return withoutBase || '/'
}

export default App
