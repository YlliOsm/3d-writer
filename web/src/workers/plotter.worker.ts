/// <reference lib="webworker" />

import { createPlotterEngine } from '../core/plotter'
import type { WorkerMessage, WorkerResponse } from '../types'

const workerScope = self as DedicatedWorkerGlobalScope
const engine = createPlotterEngine()

workerScope.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const message = event.data

  if (message.type === 'sync-fonts') {
    engine.syncFonts(message.fonts)
    return
  }

  try {
    const result = engine.buildPlot(message.project)
    postResponse({
      type: 'result',
      requestId: message.requestId,
      result,
    })
  } catch (error) {
    const messageText = error instanceof Error ? error.message : 'Unable to generate plot output.'
    postResponse({
      type: 'error',
      requestId: message.requestId,
      error: messageText,
    })
  }
}

function postResponse(response: WorkerResponse): void {
  workerScope.postMessage(response)
}
