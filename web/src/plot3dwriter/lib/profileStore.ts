import { MACHINE_PROFILE_LIBRARY_KEY } from '../defaults'
import { createCustomMachineProfile, mergeMachineProfiles } from './project'
import type { MachineConfig, MachineProfile } from '../types'

function safeParseProfiles(raw: string | null): MachineProfile[] {
  if (!raw) {
    return []
  }

  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as MachineProfile[]) : []
  } catch {
    return []
  }
}

export function getStoredMachineProfiles(): MachineProfile[] {
  return safeParseProfiles(localStorage.getItem(MACHINE_PROFILE_LIBRARY_KEY))
}

export function saveStoredMachineProfiles(machineProfiles: MachineProfile[]): void {
  localStorage.setItem(MACHINE_PROFILE_LIBRARY_KEY, JSON.stringify(machineProfiles))
}

export function saveMachineProfile(machineProfiles: MachineProfile[], name: string, machine: MachineConfig): MachineProfile[] {
  const profile = createCustomMachineProfile(name, machine)
  const nextProfiles = mergeMachineProfiles(machineProfiles, [profile])
  saveStoredMachineProfiles(nextProfiles.filter((candidate) => candidate.source !== 'bundled'))
  return nextProfiles
}

export function clearStoredMachineProfiles(): void {
  localStorage.removeItem(MACHINE_PROFILE_LIBRARY_KEY)
}
