// FM-SCAN scan pipeline web worker ("template scan/photo -> per-cell glyph
// extraction"). Composes the pure image pipeline in lib/fontmaker/imageProc.ts
// (runScanStages) with the geometry helpers from lib/fontmaker/geometry.ts.
//
// Message contract (FROZEN for FM-UI, docs/LANE-FM-SCAN.md):
//   request : { type: 'scan-template'; requestId: string; templateConfig:
//              TemplateConfig; templateId: string; image: { width; height;
//              data: Uint8ClampedArray }; pageCells: Array<{ cell; char;
//              unicodePoint }> }         -- ONE image = ONE page with EXACTLY
//              that page's cells; pages are scanned sequentially by the wrapper.
//   progress: { type: 'scan-progress'; requestId; stage: 'warp' | 'extract';
//              cellIndex; cellCount }
//   result  : { type: 'scan-result'; requestId; glyphs: ScannedGlyph[];
//              debug: { fiducialDetections; meanInkRatio; page } }
//   failure : { type: 'scan-error'; requestId; error }
//
// variantIndex / primary SEMANTICS (lane decision, documented): the worker
// never merges or dedupes variants. Every scan of every page reports
// variantIndex 0 and primary true for each glyph; the main-thread wrapper /
// FM-UI that owns the fontmaker project store decides accumulation across
// multiple template uploads and which variant of each char stays primary.
//
// Error policy: any thrown or atypical message becomes a 'scan-error' post and
// the worker STAYS ALIVE (no self.close on errors) so the next scan request
// can reuse it.

/// <reference lib="webworker" />

import { runScanStages } from '../lib/fontmaker/imageProc'
import type { ScanErrorMessage, ScanResultMessage, ScanWorkerRequest } from '../lib/fontmaker/scanApi'
import type { ScanProgressMessage } from '../lib/fontmaker/imageProc'

const workerScope = self as DedicatedWorkerGlobalScope

type IncomingMessage = Partial<ScanWorkerRequest> & { type?: string; requestId?: string }

workerScope.onmessage = (event: MessageEvent<IncomingMessage>) => {
  const message = event.data
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
  if (message.type !== 'scan-template') {
    // Unknown message types get a scan-error only when they carry a requestId;
    // unidentifiable garbage is silently dropped so the worker stays responsive.
    if (typeof message.requestId === 'string') {
      postScanError(message.requestId, `unsupported message type: ${message.type}`)
    }
    return
  }
  const { requestId } = message
  if (typeof requestId !== 'string' || requestId.length === 0) return
  try {
    const outcome = runScanStages(message as ScanWorkerRequest, (progress: ScanProgressMessage) => {
      workerScope.postMessage(progress)
    })
    const result: ScanResultMessage = {
      type: 'scan-result',
      requestId,
      glyphs: outcome.glyphs,
      debug: outcome.debug,
    }
    workerScope.postMessage(result)
  } catch (error) {
    postScanError(requestId, error instanceof Error ? error.message : 'glyph scan failed')
  }
}

function postScanError(requestId: string, error: string): void {
  const message: ScanErrorMessage = { type: 'scan-error', requestId, error }
  workerScope.postMessage(message)
}
