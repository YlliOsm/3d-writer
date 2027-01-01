import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import Plot3DWriterApp from './App'
import './index.css'

/**
 * Standalone mount point for the carried-over 3d-writer subpackage. The
 * TraceForge app shell can mount <Plot3DWriterApp /> directly instead
 * (see integration.md); this file keeps the subpackage runnable on its own.
 */
export function mountPlotterStudio(target: HTMLElement = document.getElementById('root')!): void {
  createRoot(target).render(
    <StrictMode>
      <Plot3DWriterApp />
    </StrictMode>,
  )
}

// Auto-mount when served standalone (a non-inline hook context).
if (typeof window !== 'undefined' && !window.__TRACEFORGE_APP_SHELL__) {
  mountPlotterStudio()
}
