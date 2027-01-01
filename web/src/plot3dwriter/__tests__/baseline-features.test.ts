import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SUBPACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_WEB_ROOT = resolve(SUBPACKAGE_ROOT, '..', '..')

const FEATURE_CARRIERS: Array<{ feature: string; carriers: string[] }> = [
  { feature: 'Live plot preview with draggable text blocks', carriers: ['pages/WorkspacePage.tsx', 'App.tsx'] },
  { feature: 'Uploaded font support for ttf, otf, woff, and woff2', carriers: ['lib/fonts.ts', 'App.tsx'] },
  {
    feature:
      'Local system font import through the browser Local Font Access API when available',
    carriers: ['App.tsx', 'pages/FontLabPage.tsx'],
  },
  { feature: 'Hatch fill, outline, and outline-plus-fill plotting modes', carriers: ['types.ts', 'core/plotter.ts', 'pages/WorkspacePage.tsx'] },
  { feature: 'Travel-order optimization handled in a Web Worker', carriers: ['workers/plotter.worker.ts', 'App.tsx'] },
  { feature: 'Versioned project document export/import with embedded custom fonts', carriers: ['lib/documents.ts', 'App.tsx', 'lib/files.ts'] },
  { feature: 'Autosave recovery with starter-project fallback instead of hard failure', carriers: ['App.tsx', 'components/RecoveryPanel.tsx', 'lib/indexedDb.ts'] },
  {
    feature: 'Validation and clamping for machine geometry, feed rates, and block geometry',
    carriers: ['lib/project.ts', 'types.ts'],
  },
  {
    feature: 'Strict macro safety mode with allowlisted pen macro commands on untrusted profiles',
    carriers: ['core/plotter.ts', 'types.ts'],
  },
  { feature: 'Bundled machine profiles and material presets', carriers: ['defaults.ts', 'lib/profileStore.ts', 'lib/project.ts'] },
  { feature: 'Calibration-sheet project generator', carriers: ['defaults.ts', 'App.tsx'] },
  { feature: 'Batch-fill generation using token replacement and vertical spacing controls', carriers: ['lib/project.ts', 'pages/WorkspacePage.tsx'] },
  { feature: 'Local diagnostics logging for runtime errors', carriers: ['lib/telemetry.ts', 'App.tsx'] },
]

const EXTRA_CARRIERS = [
  'App.css',
  'defaults.ts',
  'integration.md',
  'lib/profileSync.ts',
  'lib/appInfo.ts',
  'workers/plotter.worker.ts',
]

describe('README offline-baseline feature matrix', () => {
  const readme = readFileSync(resolve(REPO_WEB_ROOT, 'README.md'), 'utf8')
  const match = readme.match(/## Current offline product baseline\n\n((?:- .+\n)+)/)

  expect(match, 'README baseline section must be present').not.toBeNull()
  const baselineFeatures = (match![1] ?? '')
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.replace(/^- /, '').replace(/`/g, '').trim())

  it('every baseline bullet is mapped in the matrix and every carrier file exists in the subpackage', () => {
    const mapped = new Set(FEATURE_CARRIERS.map((entry) => entry.feature))

    for (const feature of baselineFeatures) {
      const found = FEATURE_CARRIERS.some(
        (entry) => entry.feature.toLowerCase() === feature.toLowerCase(),
      )

      expect(found, `unmapped README baseline feature: "${feature}"`).toBe(true)
      expect(mapped.has(feature), `matrix feature must match README verbatim: "${feature}"`).toBe(true)
    }

    expect(baselineFeatures.length).toBe(FEATURE_CARRIERS.length)

    for (const entry of FEATURE_CARRIERS) {
      for (const carrier of entry.carriers) {
        const file = resolve(SUBPACKAGE_ROOT, carrier)
        expect(() => readFileSync(file), `carrier missing: ${carrier}`).not.toThrow()
      }
    }

    for (const extra of EXTRA_CARRIERS) {
      const file = resolve(SUBPACKAGE_ROOT, extra)
      expect(() => readFileSync(file), `extra carrier missing: ${extra}`).not.toThrow()
    }
  })
})
