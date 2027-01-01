/**
 * Machine-profile sync shim between the carried-over 3d-writer app and the
 * TraceForge backend (`backend/traceforge/schema.py`, `api/jobs.py`).
 *
 * The ancestor `MachineProfile` shape in `../types.ts` was ported verbatim into
 * the backend schema, so the POST payload is the profile object as-is — no
 * field renaming. The backend responds with its stored row (row id takes over
 * as the REST id), which we re-validate before handing back to the caller.
 */

import type { MachineProfile } from '../types'

export const BACKEND_PROFILES_PATH = 'api/v1/profiles'

export type ProfileSyncFailureCode = 'invalid-payload' | 'invalid-response' | 'network' | 'server' | 'not-found'

export class ProfileSyncError extends Error {
  readonly code: ProfileSyncFailureCode
  readonly status?: number

  constructor(code: ProfileSyncFailureCode, message: string, status?: number) {
    super(message)
    this.name = 'ProfileSyncError'
    this.code = code
    this.status = status
  }
}

type UnknownRecord = Record<string, unknown>

const PROFILE_SOURCES = new Set(['bundled', 'custom', 'document'])
const ORIGIN_MODES = new Set(['bottom-left', 'top-left'])

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNumber(value: unknown, path: string, mustBePositive: boolean): void {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new ProfileSyncError('invalid-payload', `Profile sync payload rejected: "${path}" must be a number.`)
  }

  if (mustBePositive && value <= 0) {
    throw new ProfileSyncError('invalid-payload', `Profile sync payload rejected: "${path}" must be greater than zero.`)
  }
}

function requireString(value: unknown, path: string): void {
  if (typeof value !== 'string') {
    throw new ProfileSyncError('invalid-payload', `Profile sync payload rejected: "${path}" must be a string.`)
  }
}

function requireBoolean(value: unknown, path: string): void {
  if (typeof value !== 'boolean') {
    throw new ProfileSyncError('invalid-payload', `Profile sync payload rejected: "${path}" must be a boolean.`)
  }
}

/**
 * Validates a payload against the backend ``MachineProfile`` constraints
 * (backend/traceforge/schema.py ``MachineProfile`` + ``Machine``).
 */
export function validateMachineProfilePayload(candidate: unknown): MachineProfile {
  if (!isRecord(candidate)) {
    throw new ProfileSyncError('invalid-payload', 'Profile sync payload rejected: expected a machine-profile object.')
  }

  if (typeof candidate.id === 'number') {
    // The backend stores rows with an integer REST id; accept it on import.
  } else if (typeof candidate.id !== 'string' || candidate.id.length < 1) {
    throw new ProfileSyncError('invalid-payload', 'Profile sync payload rejected: "id" must be a non-empty string or a row id.')
  }

  requireString(candidate.name, 'name')
  requireString(candidate.description, 'description')

  if (typeof candidate.source !== 'string' || !PROFILE_SOURCES.has(candidate.source)) {
    throw new ProfileSyncError(
      'invalid-payload',
      'Profile sync payload rejected: "source" must be one of bundled | custom | document.',
    )
  }

  requireBoolean(candidate.trusted, 'trusted')

  const machine = candidate.machine

  if (!isRecord(machine)) {
    throw new ProfileSyncError('invalid-payload', 'Profile sync payload rejected: "machine" must be an object.')
  }

  requireNumber(machine.bedWidth, 'machine.bedWidth', true)
  requireNumber(machine.bedHeight, 'machine.bedHeight', true)
  requireNumber(machine.margin, 'machine.margin', false)

  if ((machine.margin as number) < 0) {
    throw new ProfileSyncError('invalid-payload', 'Profile sync payload rejected: "machine.margin" must be >= 0.')
  }

  for (const field of ['safeZ', 'drawZ'] as const) {
    requireNumber(machine[field], `machine.${field}`, false)
  }

  requireNumber(machine.travelRate, 'machine.travelRate', true)
  requireNumber(machine.drawRate, 'machine.drawRate', true)

  if (typeof machine.origin !== 'string' || !ORIGIN_MODES.has(machine.origin)) {
    throw new ProfileSyncError(
      'invalid-payload',
      'Profile sync payload rejected: "machine.origin" must be bottom-left | top-left.',
    )
  }

  requireBoolean(machine.autoHome, 'machine.autoHome')
  requireString(machine.penUpCommand, 'machine.penUpCommand')
  requireString(machine.penDownCommand, 'machine.penDownCommand')
  requireBoolean(machine.safeMode, 'machine.safeMode')

  return candidate as unknown as MachineProfile
}

function buildUrl(baseUrl: string, path: string): string {
  const trimmedBase = baseUrl.replace(/\/+$/, '')
  return `${trimmedBase}/${path}`
}

async function readJsonOrThrow(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new ProfileSyncError(
      'invalid-response',
      'The backend returned a machine-profile response that is not valid JSON.',
      response.status,
    )
  }
}

/**
 * POSTs an ancestor machine profile to the backend. The payload is the
 * ancestor MachineProfile object verbatim (backend schema field names were
 * ported from it field-for-field).
 */
export async function exportMachineProfileToBackend(
  profile: MachineProfile,
  fetchImpl: typeof fetch = fetch,
  baseUrl = '',
): Promise<MachineProfile> {
  const validated = validateMachineProfilePayload(profile)
  const url = buildUrl(baseUrl, BACKEND_PROFILES_PATH)

  let response: Response

  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validated),
    })
  } catch (error) {
    throw new ProfileSyncError(
      'network',
      `Machine profile could not be exported to the TraceForge backend: ${error instanceof Error ? error.message : 'network failure'}`,
    )
  }

  if (!response.ok) {
    throw new ProfileSyncError(
      'server',
      `Machine profile export failed: the backend responded with status ${response.status}.`,
      response.status,
    )
  }

  return validateMachineProfilePayload(await readJsonOrThrow(response))
}

/**
 * Pulls all machine profiles stored in the backend back into the subpackage.
 */
export async function importMachineProfilesFromBackend(
  fetchImpl: typeof fetch = fetch,
  baseUrl = '',
): Promise<MachineProfile[]> {
  const url = buildUrl(baseUrl, BACKEND_PROFILES_PATH)

  let response: Response

  try {
    response = await fetchImpl(url, { method: 'GET' })
  } catch (error) {
    throw new ProfileSyncError(
      'network',
      `Machine profiles could not be pulled from the TraceForge backend: ${error instanceof Error ? error.message : 'network failure'}`,
    )
  }

  if (response.status === 404) {
    throw new ProfileSyncError('not-found', 'The machine-profile endpoint was not found on the TraceForge backend.', 404)
  }

  if (!response.ok) {
    throw new ProfileSyncError(
      'server',
      `Machine profile import failed: the backend responded with status ${response.status}.`,
      response.status,
    )
  }

  const raw = await readJsonOrThrow(response)

  if (!Array.isArray(raw)) {
    throw new ProfileSyncError(
      'invalid-response',
      'Machine profile import failed: the backend did not return a profile list.',
      response.status,
    )
  }

  return raw.map((entry) => validateMachineProfilePayload(entry))
}
