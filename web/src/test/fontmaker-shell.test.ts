// @vitest-environment node
// FM-SHELL wiring regression: the DEPLOYED shell font lab must carry the two-tab
// switcher mounting the plot3dwriter FontMakerPage, with App providing the export
// plumbing and the shell stylesheet carrying the .fontmaker-* rules. Static reads
// (same posture as fontmaker-ui-structure.test.ts), no DOM imports of the
// subpackage into the shell bundle test itself.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const lab = readFileSync('src/pages/FontLabPage.tsx', 'utf-8')
const app = readFileSync('src/App.tsx', 'utf-8')
const css = readFileSync('src/App.css', 'utf-8')

describe('font lab shell wiring (FM-SHELL)', () => {
  it('shell FontLabPage shows both tabs', () => {
    expect(lab).toContain("'Font Maker'")
    expect(lab).toContain('Fonts')
    expect(lab).toContain('fontmaker-tabs')
  })

  it('shell FontLabPage mounts the plot3dwriter FontMakerPage with the export contract', () => {
    expect(lab).toContain("from '../plot3dwriter/pages/FontMakerPage'")
    expect(lab).toContain('FontMakerPage fonts={fonts} onExportedFont={onExportedFont}')
  })

  it('App provides addGeneratedFont plumbing and passes it down', () => {
    expect(app).toContain('async function addGeneratedFont(')
    expect(app).toContain('onExportedFont={addGeneratedFont}')
  })

  it('shell App.css carries the namespaced .fontmaker rules (and stays additive)', () => {
    expect(css).toContain('.fontmaker-tabs {')
    expect(css).toContain('mirrored verbatim from plot3dwriter/App.css')
  })

  it('glyphScan worker URL in scanApi resolves to the real worker file (vite build regression)', () => {
    // The FM-SCAN lane shipped '../workers/glyphScan.worker.ts' from
    // lib/fontmaker/, which vite build can ONLY reject once the shell mounts
    // the subpackage (rollup worker-import-meta-url). Pin the depth.
    const scanApi = readFileSync('src/plot3dwriter/lib/fontmaker/scanApi.ts', 'utf-8')
    expect(scanApi).toContain("new URL('../../workers/glyphScan.worker.ts', import.meta.url)")
    // and the target really exists at that depth
    expect(() => readFileSync('src/plot3dwriter/workers/glyphScan.worker.ts', 'utf-8')).not.toThrow()
  })
})
