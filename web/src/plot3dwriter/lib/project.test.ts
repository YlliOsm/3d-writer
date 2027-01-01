import { describe, expect, it } from 'vitest'

import { BUNDLED_MACHINE_PROFILES } from '../defaults'
import { normalizeProject } from './project'
import type { FontAsset, MachineProfile } from '../types'

const fonts: FontAsset[] = [
  {
    id: 'font-space-grotesk-bold',
    name: 'Space Grotesk Bold',
    family: 'Space Grotesk',
    style: 'Bold',
    source: 'bundled',
    bytes: new ArrayBuffer(8),
  },
]

describe('normalizeProject', () => {
  it('clamps unsafe machine values into safe ranges', () => {
    const result = normalizeProject(
      {
        title: 'Unsafe project',
        machineProfileId: BUNDLED_MACHINE_PROFILES[0].id,
        machine: {
          bedWidth: 10,
          bedHeight: 5000,
          margin: 999,
          safeZ: 100,
          drawZ: -100,
          travelRate: 999999,
          drawRate: -1,
          safeMode: true,
        },
        blocks: [],
      },
      fonts,
    )

    expect(result.project.machine.bedWidth).toBe(50)
    expect(result.project.machine.bedHeight).toBe(1000)
    expect(result.project.machine.safeZ).toBe(50)
    expect(result.project.machine.drawZ).toBe(-20)
    expect(result.project.machine.travelRate).toBe(20000)
    expect(result.project.machine.drawRate).toBe(100)
    expect(result.issues.length).toBeGreaterThan(0)
  })

  it('forces strict safety mode for untrusted machine profiles', () => {
    const profiles: MachineProfile[] = [
      ...BUNDLED_MACHINE_PROFILES,
      {
        id: 'profile-untrusted',
        name: 'Imported custom',
        description: 'Document profile',
        source: 'document',
        trusted: false,
        machine: {
          ...BUNDLED_MACHINE_PROFILES[0].machine,
          safeMode: false,
        },
      },
    ]
    const result = normalizeProject(
      {
        title: 'Imported',
        machineProfileId: 'profile-untrusted',
        machine: {
          ...BUNDLED_MACHINE_PROFILES[0].machine,
          safeMode: false,
        },
        blocks: [],
      },
      fonts,
      profiles,
    )

    expect(result.project.machine.safeMode).toBe(true)
    expect(result.issues.some((issue) => issue.path === 'project.machine.safeMode')).toBe(true)
  })
})
