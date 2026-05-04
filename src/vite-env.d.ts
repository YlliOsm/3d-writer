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
}

declare const __APP_VERSION__: string
