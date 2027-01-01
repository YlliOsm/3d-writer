import { ERROR_LOG_KEY, MAX_ERROR_LOG_ENTRIES } from '../defaults'
import { createId } from './id'

export interface ErrorLogEntry {
  id: string
  context: string
  message: string
  timestamp: string
}

function getStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function getErrorLog(): ErrorLogEntry[] {
  const storage = getStorage()

  if (!storage) {
    return []
  }

  try {
    const raw = storage.getItem(ERROR_LOG_KEY)
    return raw ? (JSON.parse(raw) as ErrorLogEntry[]) : []
  } catch {
    return []
  }
}

export function reportError(error: unknown, context: string): ErrorLogEntry {
  const entry: ErrorLogEntry = {
    id: createId('error'),
    context,
    message: error instanceof Error ? error.message : String(error),
    timestamp: new Date().toISOString(),
  }
  const storage = getStorage()

  if (!storage) {
    return entry
  }

  const currentEntries = getErrorLog()
  storage.setItem(ERROR_LOG_KEY, JSON.stringify([entry, ...currentEntries].slice(0, MAX_ERROR_LOG_ENTRIES)))
  return entry
}

export function clearErrorLog(): void {
  const storage = getStorage()
  storage?.removeItem(ERROR_LOG_KEY)
}

export function installGlobalErrorTracking(): () => void {
  const handleError = (event: ErrorEvent) => {
    reportError(event.error ?? event.message, 'window.error')
  }

  const handleRejection = (event: PromiseRejectionEvent) => {
    reportError(event.reason, 'window.unhandledrejection')
  }

  window.addEventListener('error', handleError)
  window.addEventListener('unhandledrejection', handleRejection)

  return () => {
    window.removeEventListener('error', handleError)
    window.removeEventListener('unhandledrejection', handleRejection)
  }
}
