// FM-SCAN main-thread wrapper around the glyphScan web worker. The page-scan
// API is frozen for FM-UI (quoted verbatim in docs/LANE-FM-SCAN.md):
//
//   const scanner = createGlyphScanner()
//   const outcome = await scanner.scan({ config, templateId, page }, onProgress?)
//   scanner.dispose()
//
// with PageInput = { width, height, rgba: Uint8ClampedArray, page: number,
// cells: Array<{ cell; char; unicodePoint }> } and PagedScanOutcome =
// { glyphs: ScannedGlyph[]; debug: {...} }. Pages are scanned SEQUENTIALLY:
// one scan() call carries ONE page image with exactly that page's cells; the
// caller pages through an upload page by page. Every glyph from the worker
// carries variantIndex 0 / primary true - the UI lane owning the project store
// resolves variant accumulation and which variant stays primary.

import type { ScannedGlyph, TemplateConfig } from './types'

export type {
  ScanDebug,
  ScanPageCell,
  ScanProgressMessage,
  ScanStageRequest,
} from './imageProc'

export type ScanImage = { width: number; height: number; data: Uint8ClampedArray }

export type ScanResultMessage = {
  type: 'scan-result'
  requestId: string
  glyphs: ScannedGlyph[]
  debug: import('./imageProc').ScanDebug
  error?: string
}

export type ScanErrorMessage = {
  type: 'scan-error'
  requestId: string
  error: string
}

export type ScanWorkerRequest = { type: 'scan-template' } & import('./imageProc').ScanStageRequest

export type PageInput = {
  width: number
  height: number
  rgba: Uint8ClampedArray
  page: number
  cells: import('./imageProc').ScanPageCell[]
}

export type PagedScanOutcome = { glyphs: ScannedGlyph[]; debug: import('./imageProc').ScanDebug }
export type ScanOutcome = PagedScanOutcome

export type ScanProgressHandler = (message: import('./imageProc').ScanProgressMessage) => void

let scanRequestSequence = 0

export function createGlyphScanner(): {
  scan: ScanFunction
  dispose: () => void
} {
  const worker = new Worker(new URL('../../workers/glyphScan.worker.ts', import.meta.url), {
    type: 'module',
  })
  const pending = new Map<
    string,
    {
      resolve: (outcome: PagedScanOutcome) => void
      reject: (error: Error) => void
      onProgress?: ScanProgressHandler
    }
  >()
  const failAll = (error: string): void => {
    pending.forEach((entry) => entry.reject(new Error(error)))
    pending.clear()
  }

  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as
      | import('./imageProc').ScanProgressMessage
      | ScanResultMessage
      | ScanErrorMessage
    if (!message || typeof message !== 'object') return
    const entry = pending.get(message.requestId)
    if (!entry) return // reply for a request we no longer await: drop it
    if (message.type === 'scan-progress') {
      entry.onProgress?.(message)
      return
    }
    pending.delete(message.requestId)
    if (message.type === 'scan-result') {
      entry.resolve({ glyphs: message.glyphs, debug: message.debug })
    } else {
      entry.reject(new Error(message.error))
    }
  }
  worker.onerror = (event: ErrorEvent) => {
    failAll(event.message || 'glyph scan worker failed')
  }

  const scan: ScanFunction = (args, onProgress) =>
    new Promise<PagedScanOutcome>((resolve, reject) => {
      scanRequestSequence += 1
      const requestId = `fm-scan-${args.templateId}-${args.page.page}-${scanRequestSequence}`
      pending.set(requestId, { resolve, reject, onProgress })
      const request: ScanWorkerRequest = {
        type: 'scan-template',
        requestId,
        templateConfig: args.config,
        templateId: args.templateId,
        page: args.page.page,
        image: { width: args.page.width, height: args.page.height, data: args.page.rgba },
        pageCells: args.page.cells,
      }
      worker.postMessage(request)
    })

  return {
    scan,
    dispose: (): void => {
      failAll('glyph scanner disposed while scanning')
      worker.terminate()
    },
  }
}

export type ScanFunction = (
  args: { config: TemplateConfig; templateId: string; page: PageInput },
  onProgress?: ScanProgressHandler,
) => Promise<PagedScanOutcome>
