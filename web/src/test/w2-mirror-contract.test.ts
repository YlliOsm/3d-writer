// W2-RAND mirror contract: the pairs of files that must stay byte-identical
// between the shell app copy and the plot3dwriter app copy. The plotter
// mirror ships through the worker on BOTH apps, so a one-sided edit would
// silently diverge plot behaviour.
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

function read(relativePath: string): string {
  return readFileSync(`${process.cwd()}/${relativePath}`, 'utf8')
}
const MIRROR_PAIRS: Array<[string, string]> = [
  ['src/core/plotter.ts', 'src/plot3dwriter/core/plotter.ts'],
  ['src/types.ts', 'src/plot3dwriter/types.ts'],
  ['src/lib/project.ts', 'src/plot3dwriter/lib/project.ts'],
  ['src/workers/plotter.worker.ts', 'src/plot3dwriter/workers/plotter.worker.ts'],
  ['src/pages/WorkspacePage.tsx', 'src/plot3dwriter/pages/WorkspacePage.tsx'],
]

describe('W2-RAND mirror contract (byte-identical app copies)', () => {
  it('keeps every touched mirror pair byte-identical', () => {
    const offenders: string[] = []
    for (const [left, right] of MIRROR_PAIRS) {
      if (read(left) !== read(right)) {
        offenders.push(`${left} vs ${right}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the engine hook fields exist symmetrically in both types mirrors', () => {
    const types = read('src/types.ts')
    const mirrorTypes = read('src/plot3dwriter/types.ts')
    expect(types === mirrorTypes).toBe(true)
    expect(types).toContain('glyphMap?: GlyphMapInfo')
    expect(types).toContain('variantRnd?: {')
    expect(types).toContain('GlyphMapVariantEntry')
  })

  it('both plotter mirrors carry the variant-selection hook', () => {
    const hook = read('src/core/plotter.ts')
    expect(hook).toContain('resolveVariantGlyph')
    expect(hook).toContain('hashVariantPosition')
    expect(hook).toContain('mulberry32')
  })

  it('W2-LIGA: both plotter mirrors carry the ligature substitution hook', () => {
    const hook = read('src/core/plotter.ts')
    expect(hook).toContain('activeLigaturesForBlock')
    expect(hook).toContain('applyLigatureSubstitution')
    expect(hook).toContain('longest-match-first')
  })

  it('W2-LIGA: the liga field exists symmetrically in both types + project mirrors', () => {
    const types = read('src/types.ts')
    expect(types).toContain('liga?: boolean')
    expect(read('src/lib/project.ts')).toContain('normalizeLiga')
  })
})
