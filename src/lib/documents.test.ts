import { describe, expect, it } from 'vitest'

import { BUNDLED_MACHINE_PROFILES, createStarterProject } from '../defaults'
import { deserializeProjectDocument, serializeProjectDocument } from './documents'
import type { FontAsset } from '../types'

const customFont: FontAsset = {
  id: 'font-custom',
  name: 'Custom Plotter Font',
  family: 'Custom Plotter Font',
  style: 'Regular',
  source: 'uploaded',
  bytes: new Uint8Array([0, 1, 2, 3]).buffer,
}

describe('project documents', () => {
  it('round-trips the current project document format', () => {
    const project = createStarterProject()
    const document = serializeProjectDocument(project, BUNDLED_MACHINE_PROFILES[0], [customFont], '0.1.0')
    const hydrated = deserializeProjectDocument(document, [], BUNDLED_MACHINE_PROFILES)

    expect(hydrated.project.title).toBe(project.title)
    expect(hydrated.importedFonts).toHaveLength(1)
    expect(hydrated.importedFonts[0]?.name).toBe(customFont.name)
  })

  it('migrates legacy export payloads', () => {
    const project = createStarterProject()
    const legacyPayload = {
      version: 1,
      project,
      fonts: [],
    }
    const hydrated = deserializeProjectDocument(legacyPayload, [], BUNDLED_MACHINE_PROFILES)

    expect(hydrated.project.title).toBe(project.title)
    expect(hydrated.issues.some((issue) => issue.path === 'document.version')).toBe(true)
  })
})
