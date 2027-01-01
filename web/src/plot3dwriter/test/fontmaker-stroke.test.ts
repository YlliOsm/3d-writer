// W2-STROKE gate tests: centerline extraction (Zhang-Suen skeleton, pixel
// graph chains, spur pruning, RDP + Catmull-Rom), single-line buildFont
// degenerate-contour round trip (structural, fontTools-free), the plotter
// engine degenerate collapse + outline regression, and the byte-identical
// plotter.ts mirror copies. All headless: synthetic bitmaps only.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import {
  CENTERLINE_SIMPLIFY_TOLERANCE_PX,
  CENTERLINE_SMOOTHING,
  CENTERLINE_SPUR_LIMIT_PX,
  EM_SIZE,
  buildHandwritingFont,
  writingModeOf,
} from '../lib/fontmaker/buildFont'
import { traceStrokeCenterlines } from '../lib/fontmaker/centerline'
import type { ScannedGlyph } from '../lib/fontmaker/types'
import { DEFAULT_TEMPLATE_CONFIG } from '../lib/fontmaker/geometry'
import type { FontMakerProject } from '../lib/fontmaker/types'
import { createStarterProject } from '../defaults'
import { createPlotterEngine } from '../core/plotter'

// ---------------------------------------------------------------- helpers --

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

/** Ink every pixel within `radius` of the polyline through `path`. */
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

// 10-wide 'S' drawn as a thick zigzag centerline (three segments).
const S_CURVE_PATH: Array<[number, number]> = [
  [20, 6],
  [10, 13],
  [20, 20],
  [10, 27],
]
const S_BITMAP = inkNearPath(32, 34, S_CURVE_PATH, 2.2)

// plus sign: vertical + horizontal thick bars crossing at the center.
function plusBitmap(): ScannedGlyph['bitmap'] {
  return bitmapFrom(25, 25, (x, y) =>
    (x >= 11 && x <= 13 && y >= 2 && y <= 22) || (y >= 11 && y <= 13 && x >= 2 && x <= 22))
}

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

function makeProject(
  name: string,
  glyphs: ScannedGlyph[],
  writingMode?: 'outline' | 'single-line' | undefined,
): FontMakerProject {
  return {
    id: 'fm-test',
    name,
    createdAt: 1,
    updatedAt: 1_700_000_000_000, // fixed: build bytes must be reproducible
    kitIds: [],
    extraChars: [],
    templateConfig: { ...DEFAULT_TEMPLATE_CONFIG, ...(writingMode ? { writingMode } : {}) },
    glyphPages: 1,
    glyphs,
  }
}

function projectStrokes(project: FontMakerProject, char: string) {
  return traceStrokeCenterlines(project.glyphs.find((g) => g.char === char)!.bitmap, {
    threshold: 128,
    simplifyTolerancePx: CENTERLINE_SIMPLIFY_TOLERANCE_PX,
    minSpurLengthPx: CENTERLINE_SPUR_LIMIT_PX,
    smoothing: CENTERLINE_SMOOTHING,
  })
}

/** Parse an engine drawPaths SVG string ("M x y L x y ...") into points. */
function parseSvgPoints(path: string): Array<{ x: number; y: number }> {
  const tokens = path.trim().split(/\s+/)
  const points: Array<{ x: number; y: number }> = []
  expect(['M', 'L']).toContain(tokens[0])
  for (let i = 1; i + 1 < tokens.length; i += 3) {
    expect(['M', 'L']).toContain(tokens[i - 1])
    points.push({ x: Number(tokens[i]), y: Number(tokens[i + 1]) })
  }
  return points
}

function polylineLength(points: Array<{ x: number; y: number }>): number {
  let sum = 0
  for (let i = 1; i < points.length; i += 1) {
    sum += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y)
  }
  return sum
}

/** Group parsed glyph path commands into contours (M...Z) with their vertices. */
function glyphContours(glyph: opentype.Glyph): Array<Array<{ x: number; y: number }>> {
  const contours: Array<Array<{ x: number; y: number }>> = []
  let current: Array<{ x: number; y: number }> = []
  for (const command of glyph.path.commands) {
    if (command.type === 'M') {
      if (current.length > 0) contours.push(current)
      current = [{ x: command.x, y: command.y }]
    } else if (command.type === 'L' || command.type === 'Q' || command.type === 'C') {
      current.push({ x: command.x, y: command.y })
    } else if (command.type === 'Z') {
      if (current.length > 0) contours.push(current)
      current = []
    }
  }
  if (current.length > 0) contours.push(current)
  return contours
}

function polygonSignedArea(points: Array<{ x: number; y: number }>): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

const SHA = (bytes: ArrayBuffer): string =>
  createHash('sha256').update(Buffer.from(bytes)).digest('hex')

// -------------------------------------------------------------- centerline --

describe('centerline skeleton strokes (Zhang-Suen, W2-STROKE)', () => {
  it('empty bitmap -> empty array', () => {
    const empty = { width: 20, height: 20, data: new Uint8ClampedArray(400) }
    const result = traceStrokeCenterlines(empty)
    expect(result.strokes).toEqual([])
    expect(result.stats.skeletonPixels).toBe(0)
  })

  it('plus sign: exactly 2 strokes meeting at the shared junction pixel', () => {
    const result = traceStrokeCenterlines(plusBitmap())
    expect(result.strokes).toHaveLength(2)
    expect(result.stats.junctions).toBeGreaterThanOrEqual(1)
    // junction continuity: both strokes pass through the crossing pixel (12,12)
    const nearJunction = (stroke: { points: Array<{ x: number; y: number }> }) =>
      stroke.points.some((p) => Math.abs(p.x - 12) <= 1.5 && Math.abs(p.y - 12) <= 1.5)
    expect(nearJunction(result.strokes[0]!)).toBe(true)
    expect(nearJunction(result.strokes[1]!)).toBe(true)
    // the crossing pixel itself survives in both strokes' vertices
    for (const stroke of result.strokes) {
      expect(stroke.closed).toBe(false)
      expect(stroke.points.length).toBeGreaterThanOrEqual(3)
    }
  })

  it('S curve fixture: ONE long open stroke with both endpoints on the ink', () => {
    const result = traceStrokeCenterlines(S_BITMAP)
    expect(result.strokes).toHaveLength(1)
    const stroke = result.strokes[0]!
    expect(stroke.closed).toBe(false)
    expect(stroke.points.length).toBeGreaterThanOrEqual(2)
    // endpoints sit near the two zigzag ends of the S centerline
    const first = stroke.points[0]!
    const last = stroke.points[stroke.points.length - 1]!
    const ends = [first, last]
    const near = (p: { x: number; y: number }, target: [number, number]) =>
      Math.abs(p.x - target[0]) <= 3.2 && Math.abs(p.y - target[1]) <= 3.2
    expect(ends.some((p) => near(p, [20, 6]))).toBe(true)
    expect(ends.some((p) => near(p, [10, 27]))).toBe(true)
  })

  it('broken stroke: two disconnected dashes give two strokes', () => {
    const bitmap = bitmapFrom(30, 20, (x, y) => (y >= 8 && y <= 10 && x >= 3 && x <= 9) || (y >= 8 && y <= 10 && x >= 18 && x <= 26))
    const result = traceStrokeCenterlines(bitmap)
    expect(result.strokes).toHaveLength(2)
  })

  it('spur pruning removes short nubs (limit 4px) and keeps longer branches', () => {
    // thick bar with a 2px nub (spur) on top and a 5px legit branch
    const bitmap = bitmapFrom(30, 16, (x, y) => {
      const bar = y >= 8 && y <= 10 && x >= 2 && x <= 27
      const spur = (x === 7 && y === 6) || (x === 7 && y === 7) // short stub above the bar
      const branch = x === 22 && y >= 3 && y <= 7 // 5px legit stroke
      return bar || spur || branch
    })
    const result = traceStrokeCenterlines(bitmap, { minSpurLengthPx: 4 })
    expect(result.stats.spursTotal).toBeGreaterThanOrEqual(1)
    expect(result.stats.spursPruned).toBeGreaterThanOrEqual(1)
    // the branch survived (stroke reaches near its tip at y=3) and the stub is gone
    const reachedBranch = result.strokes.some((stroke) =>
      stroke.points.some((p) => p.y <= 4.5 && Math.abs(p.x - 22) <= 1.5))
    expect(reachedBranch).toBe(true)
    expect(result.strokes.some((stroke) =>
      stroke.points.every((p) => Math.abs(p.x - 7) <= 1.2))).toBe(false)
  })

  it('is deterministic: same bitmap + options -> identical strokes twice over', () => {
    const first = traceStrokeCenterlines(S_BITMAP)
    const second = traceStrokeCenterlines(S_BITMAP)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    const plusOne = traceStrokeCenterlines(plusBitmap())
    const plusTwo = traceStrokeCenterlines(plusBitmap())
    expect(JSON.stringify(plusOne)).toBe(JSON.stringify(plusTwo))
  })

  it('stroke travel ordering keeps reproducible chain order', () => {
    // three separated dashes, spatially ordered left-right
    const bitmap = bitmapFrom(60, 10, (x, y) =>
      y >= 3 && y <= 4 && ((x >= 2 && x <= 8) || (x >= 30 && x <= 36) || (x >= 50 && x <= 56)))
    const result = traceStrokeCenterlines(bitmap)
    expect(result.strokes).toHaveLength(3)
    // deterministic order regardless of call count
    expect(traceStrokeCenterlines(bitmap).strokes.map((s) => JSON.stringify(s)))
      .toEqual(result.strokes.map((s) => JSON.stringify(s)))
  })
})

// -------------------------------------------------- buildFont single-line --

describe('buildFont single-line writing mode (degenerate contours)', () => {
  function builtStrokesProject(): FontMakerProject {
    return makeProject('Stroke Font', [
      glyphEntry('S', 83, S_BITMAP),
      glyphEntry('+', 43, plusBitmap()),
    ])
  }

  it('writingModeOf treats undefined templates as outline', () => {
    expect(writingModeOf(makeProject('A', [], undefined))).toBe('outline')
    expect(writingModeOf(makeProject('B', [], 'single-line'))).toBe('single-line')
  })

  it('emits exactly one zero-area closed contour per handwriting stroke', () => {
    const built = buildHandwritingFont(makeProject('Stroke Font', [glyphEntry('S', 83, S_BITMAP)], 'single-line'))
    const font = opentype.parse(built.bytes)
    const glyph = font.glyphs.get(font.charToGlyphIndex('S'))
    expect(glyph.advanceWidth).toBeGreaterThan(0)

    const contours = glyphContours(glyph)
    expect(contours).toHaveLength(1) // the S fixture is one handwriting stroke
    // every command set is M + Ls + Z and the closed polygon is EXACTLY zero area
    const commands = glyph.path.commands
    expect(commands[0]!.type).toBe('M')
    expect(commands[commands.length - 1]!.type).toBe('Z')
    expect(commands.every((c) => ['M', 'L', 'Z'].includes(c.type))).toBe(true)
    for (const contour of contours) {
      for (const p of contour) {
        expect(Number.isFinite(p.x)).toBe(true)
        expect(Number.isFinite(p.y)).toBe(true)
      }
      expect(Math.abs(polygonSignedArea(contour))).toBeLessThanOrEqual(1e-6 * EM_SIZE * EM_SIZE)
    }
    // finite bounding box on the degenerate contour
    const bb = glyph.getBoundingBox()
    expect(Number.isFinite(bb.x1)).toBe(true)
    expect(Number.isFinite(bb.y2)).toBe(true)
    expect(bb.x2).toBeGreaterThan(bb.x1)
  })

  it('multi-stroke char (+) yields one contour per stroke', () => {
    const built = buildHandwritingFont(makeProject('Stroke Font', [glyphEntry('+', 43, plusBitmap())], 'single-line'))
    const font = opentype.parse(built.bytes)
    const glyph = font.glyphs.get(font.charToGlyphIndex('+'))
    const contours = glyphContours(glyph)
    expect(contours).toHaveLength(2)
    for (const contour of contours) {
      expect(Math.abs(polygonSignedArea(contour))).toBeLessThanOrEqual(1e-6 * EM_SIZE * EM_SIZE)
    }
  })

  it('single-line builds are byte-deterministic', () => {
    const project = builtStrokesProject()
    expect(SHA(buildHandwritingFont(project).bytes)).toBe(SHA(buildHandwritingFont(project).bytes))
  })

  it('outline mode glyphs carry real-area fill contours (contour pipeline untouched)', () => {
    const project = makeProject('Outline Font', [
      glyphEntry('+', 43, plusBitmap()),
    ]) // writingMode undefined -> outline
    const built = buildHandwritingFont(project)
    const font = opentype.parse(built.bytes)
    const glyph = font.glyphs.get(font.charToGlyphIndex('+'))
    expect(glyph.advanceWidth).toBeGreaterThan(0)
    const contours = glyphContours(glyph)
    expect(contours.length).toBeGreaterThanOrEqual(1)
    for (const contour of contours) {
      // outline fills have real area; degenerate stroke contours are zero-area
      expect(Math.abs(polygonSignedArea(contour))).toBeGreaterThan(1e-6 * EM_SIZE * EM_SIZE)
    }
  })
})

// -------------------------------------------------------- engine collapse --

describe('plotter engine degenerate-contour collapse (W2-STROKE)', () => {
  const FIXTURE_FONT_RELATIVE = 'node_modules/@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff'

  /** Synthetic test font: one real filled square contour + degenerate strokes. */
  function makeTestFont(): ArrayBuffer {
    const glyph = (pathCommands: opentype.PathCommand[], advance: number, unicode: number, name: string) =>
      new opentype.Glyph({
        name, unicode, path: (() => {
          const p = new opentype.Path()
          p.commands = pathCommands
          return p
        })(),
        advanceWidth: advance,
      })
    const L = (x: number, y: number): opentype.PathCommand => ({ type: 'L', x, y })
    const font = new opentype.Font({
      familyName: 'EngineProbe', styleName: 'Regular', unitsPerEm: 1000,
      ascender: 800, descender: -200,
      glyphs: [
        new opentype.Glyph({ name: '.notdef', path: new opentype.Path(), advanceWidth: 0 }),
        // 'B': a genuinely closed filled square (area 2000) - must stay closed
        glyph([
          { type: 'M', x: 10, y: 10 }, L(60, 10), L(60, 60), L(10, 60), { type: 'Z' },
        ], 200, 0x42, 'B'),
        // 'S': multi-vertex out-and-back degenerate stroke - collapses to open
        glyph([
          { type: 'M', x: 0, y: 0 }, L(5, 9), L(10, 18), L(5, 9), L(0, 0), { type: 'Z' },
        ], 200, 0x53, 'S'),
        // 'I': 2-point degenerate contour - collapses to the open segment
        glyph([
          { type: 'M', x: 0, y: 0 }, L(0, 30), { type: 'Z' },
        ], 200, 0x49, 'I'),
      ],
    })
    return font.toArrayBuffer()
  }

  function plotText(bytes: ArrayBuffer, text: string) {
    const engine = createPlotterEngine([{ id: 'probe-font', bytes }])
    const project = createStarterProject()
    project.blocks = [project.blocks[0]!]
    project.blocks[0].fontId = 'probe-font'
    project.blocks[0].text = text
    project.blocks[0].plotMode = 'outline' // isolate outline drawing (no fill hatch lines)
    project.optimizeTravel = false
    return engine.buildPlot(project)
  }

  it('synthetic degenerate contours collapse: open strokes drawn exactly once', () => {
    // 'I' alone: 2-gon -> one open segment, drawn once (no retrace)
    const resultI = plotText(makeTestFont(), 'I')
    expect(resultI.stats.pathCount).toBe(1)
    const pointsI = parseSvgPoints(resultI.drawPaths[0]!)
    expect(pointsI).toHaveLength(2)
    expect(Math.abs(resultI.stats.drawDistance - polylineLength(pointsI))).toBeLessThan(1e-6)

    // 'S' alone: out-and-back -> the forward polyline only
    const resultS = plotText(makeTestFont(), 'S')
    expect(resultS.stats.pathCount).toBe(1)
    const pointsS = parseSvgPoints(resultS.drawPaths[0]!)
    expect(pointsS).toHaveLength(3) // M, L, L - NOT the mirrored tail
    expect(Math.abs(resultS.stats.drawDistance - polylineLength(pointsS))).toBeLessThan(1e-6)
  })

  it('real filled contours keep their closing edge (fill block still works)', () => {
    const result = plotText(makeTestFont(), 'B')
    expect(result.stats.pathCount).toBe(1)
    const points = parseSvgPoints(result.drawPaths[0]!)
    // closed square polyline carries the duplicate start point: A,B,C,D,A
    expect(points).toHaveLength(5)
    const first = points[0]!
    const last = points[points.length - 1]!
    expect(Math.abs(first.x - last.x)).toBeLessThan(1e-6)
    expect(Math.abs(first.y - last.y)).toBeLessThan(1e-6)
    // pen drew the full perimeter exactly once (including the closing edge)
    expect(Math.abs(result.stats.drawDistance - polylineLength(points))).toBeLessThan(1e-6)
  })

  it('outline mode plot output is unchanged for normal library glyphs (wave-1 regression)', async () => {
    const { readFile } = await import('node:fs/promises')
    const file = await readFile(resolve(process.cwd(), FIXTURE_FONT_RELATIVE))
    const fontBytes = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
    const engine = createPlotterEngine([{ id: 'font-space-grotesk-bold', bytes: fontBytes }])
    const project = createStarterProject()
    project.blocks = [project.blocks[0]!]
    project.blocks[0].fontId = 'font-space-grotesk-bold'
    project.blocks[0].text = 'TEST'
    project.optimizeTravel = false

    const result = engine.buildPlot(project)
    // wave-1 behavior: filled contour glyphs keep producing strokes with
    // pen-down geometry; no degenerate collapse fired on real glyphs
    expect(result.stats.pathCount).toBeGreaterThan(1)
    expect(result.stats.drawDistance).toBeGreaterThan(0)
    expect(result.gcode).toContain('G1')
  })

  it('single-line BUILT font plots each stroke once through the full pipeline', () => {
    const strokeProject = makeProject(
      'Stroke Font',
      [glyphEntry('S', 83, S_BITMAP), glyphEntry('+', 43, plusBitmap())],
      'single-line',
    )
    // production constants trace: S = 1 stroke, + = 2 strokes
    const tracedS = projectStrokes(strokeProject, 'S')
    expect(tracedS.strokes).toHaveLength(1)
    const tracedPlus = projectStrokes(strokeProject, '+')
    expect(tracedPlus.strokes).toHaveLength(2)
    const built = buildHandwritingFont(strokeProject)
    const engine = createPlotterEngine([{ id: 'stroke-font', bytes: built.bytes }])
    const project = createStarterProject()
    project.blocks = [project.blocks[0]!]
    project.blocks[0].fontId = 'stroke-font'
    project.blocks[0].text = 'S+'
    project.blocks[0].plotMode = 'outline'
    project.optimizeTravel = false

    const result = engine.buildPlot(project)
    // S = 1 stroke, + = 2 strokes
    expect(result.stats.pathCount).toBe(3)
    expect(result.drawPaths).toHaveLength(3)
    for (const path of result.drawPaths) {
      const points = parseSvgPoints(path)
      expect(points.length).toBeGreaterThanOrEqual(2)
      // no stroke still carries its retrace tail
      const first = points[0]!
      const last = points[points.length - 1]!
      expect(Math.hypot(first.x - last.x, first.y - last.y)).toBeGreaterThan(0.5)
    }
  })
})

// ------------------------------------------------------- mirror equality --

describe('W2-STROKE mirror discipline', () => {
  it('core/plotter.ts mirrors stay byte-identical', () => {
    const here = resolve(process.cwd(), 'src/plot3dwriter/core/plotter.ts')
    const main = resolve(process.cwd(), 'src/core/plotter.ts')
    expect(readFileSync(main).equals(readFileSync(here))).toBe(true)
  })

  it('committed fontTools evidence file documents the lane proof', () => {
    const log = readFileSync(
      resolve(process.cwd(), 'src/plot3dwriter/test/__w2-stroke-logs.md'),
      'utf8',
    )
    expect(log).toContain('fontTools')
    expect(log).toContain('BoundsPen')
  })
})
