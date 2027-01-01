// Mirror-sync structural test (docs/LANE-W2-FIX.md item 2): the plotter
// module set is mirrored between the standalone app (src/) and the embedded
// plot3dwriter package (src/plot3dwriter/). Wave-2 lanes patch both sides in
// lockstep; this test catches drift the moment it appears. Byte-equality via
// readFileSync, same posture as fontmaker-ui-structure.test.ts.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const srcDir = join(here, '..')

const MIRROR_PAIRS: Array<[string, string]> = [
  ['core/plotter.ts', 'plot3dwriter/core/plotter.ts'],
  ['workers/plotter.worker.ts', 'plot3dwriter/workers/plotter.worker.ts'],
  ['types.ts', 'plot3dwriter/types.ts'],
]

describe('plotter mirror sync (docs/LANE-W2-FIX.md item 2)', () => {
  it('keeps each mirror pair byte-equal', () => {
    for (const [srcPath, mirrorPath] of MIRROR_PAIRS) {
      const src = readFileSync(join(srcDir, srcPath), 'utf8')
      const mirror = readFileSync(join(srcDir, mirrorPath), 'utf8')
      expect(mirror, `mirror drift between src/${srcPath} and src/${mirrorPath}`).toBe(src)
    }
  })
})
