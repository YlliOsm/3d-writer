import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BUNDLED_MACHINE_PROFILES } from '../defaults'
import { BACKEND_PROFILES_PATH, ProfileSyncError, exportMachineProfileToBackend, importMachineProfilesFromBackend, validateMachineProfilePayload } from '../lib/profileSync'

const SAMPLE_PROFILE = BUNDLED_MACHINE_PROFILES[0]

// Field names the backend enforces (backend/traceforge/schema.py MachineProfile/Machine).
const BACKEND_PROFILE_FIELDS = ['id', 'name', 'description', 'source', 'trusted', 'machine']
const BACKEND_MACHINE_FIELDS = [
  'bedWidth',
  'bedHeight',
  'margin',
  'safeZ',
  'drawZ',
  'travelRate',
  'drawRate',
  'origin',
  'autoHome',
  'penUpCommand',
  'penDownCommand',
  'safeMode',
]

describe('profile-sync shim', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
  })

  it('POSTs the ancestor machine profile verbatim to /api/v1/profiles', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(SAMPLE_PROFILE), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )

    const stored = await exportMachineProfileToBackend(SAMPLE_PROFILE, fetchMock as unknown as typeof fetch)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]

    expect(url.endsWith(BACKEND_PROFILES_PATH)).toBe(true)
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')

    const sent = JSON.parse(init.body as string)
    expect(Object.keys(sent).sort()).toEqual([...BACKEND_PROFILE_FIELDS].sort())
    expect(Object.keys(sent.machine).sort()).toEqual([...BACKEND_MACHINE_FIELDS].sort())
    expect(sent).toEqual({
      id: SAMPLE_PROFILE.id,
      name: SAMPLE_PROFILE.name,
      description: SAMPLE_PROFILE.description,
      source: SAMPLE_PROFILE.source,
      trusted: SAMPLE_PROFILE.trusted,
      machine: { ...SAMPLE_PROFILE.machine },
    })

    expect(stored.id).toBe(SAMPLE_PROFILE.id)
  })

  it('round-trips a backend stored row (row id replaces payload id)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 7,
          trusted: true,
          name: SAMPLE_PROFILE.name,
          description: SAMPLE_PROFILE.description,
          source: SAMPLE_PROFILE.source,
          machine: { ...SAMPLE_PROFILE.machine },
        }),
        { status: 200 },
      ),
    )

    const stored = await exportMachineProfileToBackend(SAMPLE_PROFILE, fetchMock as unknown as typeof fetch)
    expect(stored.id).toBe(7)
    expect(stored.trusted).toBe(true)
  })

  it('pulls stored profiles back from the backend', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify([{ ...SAMPLE_PROFILE, id: 3, trusted: true }]), { status: 200 }),
    )

    const profiles = await importMachineProfilesFromBackend(fetchMock as unknown as typeof fetch)
    expect(profiles).toHaveLength(1)
    expect(profiles[0].machine.safeMode).toBe(true)
    expect(Object.keys(profiles[0] as unknown as Record<string, unknown>).sort()).toEqual(
      [...BACKEND_PROFILE_FIELDS].sort(),
    )
  })

  it('surfaces a typed error message on network failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(exportMachineProfileToBackend(SAMPLE_PROFILE, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      code: 'network',
      name: 'ProfileSyncError',
    })
  })

  it('surfaces a typed error message on a server error status', async () => {
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }))

    await expect(importMachineProfilesFromBackend(fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      code: 'server',
      status: 500,
    })
  })

  it('surfaces a typed error message on non-JSON responses', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>gateway</html>', { status: 200 }))

    await expect(exportMachineProfileToBackend(SAMPLE_PROFILE, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      code: 'invalid-response',
    })
  })

  it('rejects payloads that violate backend schema constraints', async () => {
    const bad = { ...SAMPLE_PROFILE, id: '', machine: { ...SAMPLE_PROFILE.machine, bedWidth: 0 } }
    await expect(exportMachineProfileToBackend(bad, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      code: 'invalid-payload',
    })
    expect(fetchMock).not.toHaveBeenCalled()

    expect(() => validateMachineProfilePayload({ ...SAMPLE_PROFILE, trusted: 'yes' })).toThrow(ProfileSyncError)
    expect(() => validateMachineProfilePayload({ ...SAMPLE_PROFILE, machine: { ...SAMPLE_PROFILE.machine, origin: 'center' } })).toThrow(
      ProfileSyncError,
    )
    expect(() => validateMachineProfilePayload({ ...SAMPLE_PROFILE, machine: { ...SAMPLE_PROFILE.machine, travelRate: -1 } })).toThrow(
      ProfileSyncError,
    )
  })
})
