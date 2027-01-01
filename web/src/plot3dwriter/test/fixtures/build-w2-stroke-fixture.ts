// W2-STROKE evidence generator (lane brief: fontTools proof via /tmp/ftvenv).
// Builds the single-line handwriting font from the same deterministic
// fixtures the lane tests use and writes the bytes to
// web/src/plot3dwriter/test/fixtures/w2-stroke-sample.otf plus a JSON
// summary to stdout (parsed further by the fontTools evidence script).
// Run: node --experimental-strip-types build-w2-stroke-fixture.ts (from web/)
import { mkdirSync, writeFileSync } from 'node:fs'

import { buildHandwritingFont } from '../../lib/fontmaker/buildFont'
import { DEFAULT_TEMPLATE_CONFIG } from '../../lib/fontmaker/geometry'
import type { FontMakerProject, ScannedGlyph } from '../../lib/fontmaker/types'

function bitmapFrom(
  width: number,
  height: number,
  predicate: (x: number, y: number) => boolean,
): ScannedGlyph['bitmap'] {
  const data = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = predicate(x, y) ? 255 : 0
    }
  }
  return { width, height, data }
}

function inkNearPath(width: number, height: number, path: Array<[number, number]>, radius: number) {
  return bitmapFrom(width, height, (x, y) => {
    for (let i = 0; i < path.length - 1; i += 1) {
      const a = path[i]!
      const b = path[i + 1]!
      const abx = b[0] - a[0]
      const aby = b[1] - a[1]
      const length2 = abx * abx + aby * aby || 1
      const t = Math.max(0, Math.min(1, ((x - a[0]) * abx + (y - a[1]) * aby) / length2))
      const dx = x - (a[0] + t * abx)
      const dy = y - (a[1] + t * aby)
      if (dx * dx + dy * dy <= radius * radius) return true
    }
    return false
  })
}

const S_CURVE_PATH: Array<[number, number]> = [
  [20, 6],
  [10, 13],
  [20, 20],
  [10, 27],
]
const S_BITMAP = inkNearPath(32, 34, S_CURVE_PATH, 2.2)
const PLUS_BITMAP = bitmapFrom(25, 25, (x, y) =>
  (x >= 11 && x <= 13 && y >= 2 && y <= 22) || (y >= 11 && y <= 13 && x >= 2 && x <= 22))

function glyphEntry(char: string, code: number, bitmap: ScannedGlyph['bitmap']): ScannedGlyph {
  return {
    id: `glyph-${char}`,
    char,
    unicodePoint: code,
    variantIndex: 0,
    primary: true,
    bitmap,
    cell: { page: 0, row: 0, col: 0 },
    baselineFrac: 0.67,
    xHeightFrac: 0.35,
    quality: { inkBytes: bitmap.data.reduce((n, v) => n + (v ? 1 : 0), 0), flags: [] },
  }
}

const project: FontMakerProject = {
  id: 'fm-w2-stroke-evidence',
  name: 'W2 Stroke Evidence',
  createdAt: 1,
  updatedAt: 1_700_000_000_000,
  kitIds: [],
  extraChars: [],
  templateConfig: { ...DEFAULT_TEMPLATE_CONFIG, writingMode: 'single-line' },
  glyphPages: 1,
  glyphs: [glyphEntry('S', 83, S_BITMAP), glyphEntry('+', 43, PLUS_BITMAP)],
}

const built = buildHandwritingFont(project)
mkdirSync(new URL('./fixtures', import.meta.url), { recursive: true })
const target = new URL('./fixtures/w2-stroke-sample.otf', import.meta.url)
writeFileSync(target as unknown as string, Buffer.from(built.bytes))

// summary for the fontTools python script
const parsed = await import('opentype.js')
const font = parsed.parse(built.bytes.slice(0))
const summary = {
  fixture: target.pathname,
  glyphs: built.meta.glyphCount,
  perGlyph: ['S', '+'].map((ch) => {
    const g = font.glyphs.get(font.charToGlyphIndex(ch))
    return {
      char: ch,
      commands: g.path.commands.length,
      mCount: g.path.commands.filter((c: { type: string }) => c.type === 'M').length,
      zCount: g.path.commands.filter((c: { type: string }) => c.type === 'Z').length,
    }
  }),
}
console.log(JSON.stringify(summary))
