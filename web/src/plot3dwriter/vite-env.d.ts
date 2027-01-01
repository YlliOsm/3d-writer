/// <reference types="vite/client" />

interface LocalFontData {
  readonly family: string
  readonly fullName: string
  readonly postscriptName: string
  readonly style: string
  blob(): Promise<Blob>
}

interface Window {
  queryLocalFonts?: () => Promise<LocalFontData[]>
  /** Set by the TraceForge app shell so the subpackage entry skips auto-mount. */
  __TRACEFORGE_APP_SHELL__?: boolean
}

declare const __APP_VERSION__: string
