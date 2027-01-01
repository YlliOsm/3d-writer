// FM-FONT gate tests: marching-squares ink tracing, RDP simplification,
// Catmull-Rom smoothing and the opentype.js handwriting font build. All
// headless (no canvas): synthetic bitmaps only, and the built font is
// validated by round-tripping it through opentype.parse().
import { describe, expect, it } from 'vitest'

import * as opentype from 'opentype.js'

import {
  BASE_SPACING_EMS,
  EM_SIZE,
  buildHandwritingFont,
  deriveFontMetrics,
  sanitizeFamilyName,
  summarizeGlyphReadiness,
} from '../lib/fontmaker/buildFont'
import {
  type Contour,
  simplifyContour,
  smoothContour,
  traceInkMask,
} from '../lib/fontmaker/trace'
import type { FontMakerProject, ScannedGlyph } from '../lib/fontmaker/types'
import { DEFAULT_TEMPLATE_CONFIG } from '../lib/fontmaker/geometry'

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

function circleInk(cx: number, cy: number, radius: number) {
  return (x: number, y: number): boolean => {
    const dx = x - cx
    const dy = y - cy
    return dx * dx + dy * dy <= radius * radius
  }
}

const TRACE_OPTS = { threshold: 128, simplifyTolerancePx: 0.9, includeHoles: true }

function shoelace(points: Contour['points']): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

function glyphEntry(
  char: string,
  code: number,
  bitmap: ScannedGlyph['bitmap'],
  extra: Partial<ScannedGlyph> = {},
): ScannedGlyph {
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
    ...extra,
  }
}

/** A filled blob covering rows topY..bottomY, centered horizontally. */
function makeProject(name: string, glyphs: ScannedGlyph[]): FontMakerProject {
  return {
    id: 'fm-test',
    name,
    createdAt: 1,
    updatedAt: 2,
    kitIds: [],
    extraChars: [],
    templateConfig: { ...DEFAULT_TEMPLATE_CONFIG },
    glyphPages: 1,
    glyphs,
  }
}

// ------------------------------------------------------------------ trace --

describe('traceInkMask (marching squares)', () => {
  it('traces a filled circle as ONE outer contour with sensible area (CW, y-down)', () => {
    const bitmap = bitmapFrom(32, 32, circleInk(15.5, 15.5, 7))
    const contours = traceInkMask(bitmap, TRACE_OPTS)

    expect(contours).toHaveLength(1)
    const outer = contours[0]!
    expect(outer.isHole).toBe(false)
    expect(outer.points.length).toBeGreaterThan(5)

    // points live in y-down bitmap space inside the bitmap bounds
    for (const p of outer.points) {
      expect(p.x).toBeGreaterThanOrEqual(0)
      expect(p.x).toBeLessThanOrEqual(32)
      expect(p.y).toBeGreaterThanOrEqual(0)
      expect(p.y).toBeLessThanOrEqual(32)
    }
    // outer contour wound clockwise on screen in y-down space
    expect(shoelace(outer.points)).toBeGreaterThan(0)

    // area within 15% of pi*r^2 after simplification (midpoint marching
    // squares keeps the area of smooth blobs)
    expect(outer.area / (Math.PI * 49)).toBeGreaterThan(0.85)
    expect(outer.area / (Math.PI * 49)).toBeLessThan(1.15)
  })

  it('traces a ring as outer + isHole contour with opposite windings', () => {
    const bitmap = bitmapFrom(40, 40, (x, y) => {
      const dx = x - 19.5
      const dy = y - 19.5
      const d2 = dx * dx + dy * dy
      return d2 <= 12 * 12 && d2 >= 4 * 4
    })
    const contours = traceInkMask(bitmap, TRACE_OPTS)

    expect(contours).toHaveLength(2)
    const outer = contours[0]!
    const hole = contours[1]!
    expect(outer.isHole).toBe(false)
    expect(hole.isHole).toBe(true)
    expect(hole.area).toBeLessThan(outer.area)
    // holes wound counter-clockwise on screen in y-down space
    expect(shoelace(hole.points)).toBeLessThan(0)
    // hole encloses roughly the inner circle area
    expect(hole.area).toBeGreaterThan(Math.PI * 2 * 2)
    expect(hole.area).toBeLessThan(Math.PI * 6 * 6)
  })

  it('traces two separate blobs as two outer contours without holes', () => {
    const bitmap = bitmapFrom(60, 24, (x, y) =>
      ((x - 10) * (x - 10) + (y - 11) * (y - 11) <= 36) ||
      ((x - 46) * (x - 46) + (y - 13) * (y - 13) <= 64))
    const contours = traceInkMask(bitmap, TRACE_OPTS)

    expect(contours).toHaveLength(2)
    for (const c of contours) {
      expect(c.isHole).toBe(false)
      expect(c.area).toBeGreaterThan(10)
      expect(c.area).toBeLessThan(Math.PI * 8 * 8 * 1.15 + 10)
    }
  })

  it('includeHoles=false drops hole contours (solid glyph outlines)', () => {
    const bitmap = bitmapFrom(40, 40, (x, y) => {
      const dx = x - 19.5
      const dy = y - 19.5
      const d2 = dx * dx + dy * dy
      return d2 <= 12 * 12 && d2 >= 4 * 4
    })
    const contours = traceInkMask(bitmap, { ...TRACE_OPTS, includeHoles: false })
    expect(contours).toHaveLength(1)
    expect(contours.every((c) => !c.isHole)).toBe(true)
  })

  it('thresholds faint ink away', () => {
    const width = 24
    const height = 24
    const data = new Uint8ClampedArray(width * height)
    for (let y = 8; y < 16; y += 1) {
      for (let x = 8; x < 16; x += 1) data[y * width + x] = 60 // faint ink
    }
    const bitmap = { width, height, data }

    const faint = traceInkMask(bitmap, { threshold: 40, simplifyTolerancePx: 0, includeHoles: true })
    const gone = traceInkMask(bitmap, { threshold: 200, simplifyTolerancePx: 0, includeHoles: true })
    expect(faint).toHaveLength(1)
    expect(gone).toHaveLength(0)
  })
})

// ---------------------------------------------------------------- simplify --

describe('simplifyContour (RDP, closed-polygon aware)', () => {
  const square: Contour['points'] = [
    { x: 0, y: 0 },
    { x: 8, y: 0 },
    { x: 8, y: 1 },
    { x: 8, y: 2 },
    { x: 8, y: 8 }, // collinear chains that RDP should collapse
    { x: 5, y: 8 },
    { x: 0, y: 8 },
    { x: 0, y: 4 },
  ]

  it('tolerance 0 removes only collinear vertices (shape and area preserved)', () => {
    const areaBefore = Math.abs(shoelace(square))
    const out = simplifyContour(square, 0)
    // kept vertices are a subset of the input (only collinear points removed)
    for (const p of out) {
      expect(square.some((q) => q.x === p.x && q.y === p.y)).toBe(true)
    }
    expect(Math.abs(shoelace(out))).toBeCloseTo(areaBefore, 6)
    // no duplicate of the first point at the end
    expect(out[0]).not.toEqual(out[out.length - 1])
    // the actual corners survived
    for (const corner of [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 8 }, { x: 0, y: 8 }]) {
      expect(out.some((q) => q.x === corner.x && q.y === corner.y)).toBe(true)
    }
  })

  it('large tolerance reduces the point count while keeping the corner shape', () => {
    const out = simplifyContour(square, 2)
    expect(out.length).toBeLessThan(square.length)
    expect(out.length).toBeGreaterThanOrEqual(4) // still a square-ish ring
    // the kept vertices must be a subset of the input vertices
    for (const p of out) {
      expect(square.some((q) => q.x === p.x && q.y === p.y)).toBe(true)
    }
  })

  it('consecutive duplicate vertices are dropped even at tolerance 0', () => {
    const tri = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 8 }]
    const doubled = [tri[0]!, tri[0]!, tri[1]!, tri[2]!]
    const out = simplifyContour(doubled, 0)
    expect(out).toHaveLength(doubled.length - 1)
    expect(out[0]).not.toEqual(out[out.length - 1])
  })
})

// ------------------------------------------------------------------ smooth --

describe('smoothContour (Catmull-Rom -> opentype path commands)', () => {
  it('emits M first, C segments for a closed ring, ending at the start point', () => {
    const points = simplifyContour(
      traceInkMask(bitmapFrom(32, 32, circleInk(15.5, 15.5, 7)), TRACE_OPTS)[0]!.points,
      0.8,
    )
    const cmds = smoothContour(points, 1)

    expect(cmds[0]!.type).toBe('M')
    for (let i = 1; i < cmds.length; i += 1) {
      expect(['C', 'L']).toContain(cmds[i]!.type)
    }
    const first = cmds[0] as { x: number; y: number }
    const lastCmd = cmds[cmds.length - 1] as { x: number; y: number }
    expect(lastCmd.x).toBe(first.x)
    expect(lastCmd.y).toBe(first.y)
    // every command carries named coordinate fields (opentype.js 1.3.4 form)
    for (const cmd of cmds) {
      if (cmd.type === 'C') {
        expect(Number.isFinite(cmd.x1)).toBe(true)
        expect(Number.isFinite(cmd.y2)).toBe(true)
      } else {
        expect(Number.isFinite(cmd.x)).toBe(true)
      }
    }
  })

  it('smoothness 0 degrades to straight L chords of the same polygon', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ]
    const cmds = smoothContour(points, 0)
    expect(cmds[0]!.type).toBe('M')
    expect(cmds.slice(1).every((c) => c.type === 'L')).toBe(true)
    const last = cmds[cmds.length - 1] as { x: number; y: number }
    expect(last.x).toBe(0)
    expect(last.y).toBe(0)
  })
})

// --------------------------------------------------------------- buildFont --

// Frame notes for the ink comments below: tracing walks marching-squares
// EDGE MIDPOINTS, so ink occupying sample rows a..b is bounded by traced
// vertices at (a - 0.5)..(b + 0.5) in bitmap coordinates; the frame maps
// those vertices with y = (baselineFrac - rowFrac) * EM_SIZE.

describe('buildFont (opentype.js assembly)', () => {
  const CELL_W = 40
  const CELL_H = 52
  const BASELINE_FRAC = 0.67

  // ink in the cell: bottom edge at row 43 (ink bottom maps exactly onto the
  // baseline through the cell -> em placement contract)
  function glyphWithInk(char: string, code: number, radius: number): ScannedGlyph {
    const cx = CELL_W / 2 - 0.5
    const cy = 20
    const bitmap = bitmapFrom(CELL_W, CELL_H, (x, y) => {
      const dx = x - cx
      const dyTop = (y - cy) * 1.4
      const bottomGap = y - (BASELINE_FRAC * CELL_H)
      const inkTop = dyTop * dyTop + dx * dx <= radius * radius
      // keep the ink clear of the bottom edge by an explicit margin
      return inkTop && bottomGap < 0
    })
    return glyphEntry(char, code, bitmap, { baselineFrac: BASELINE_FRAC })
  }

  function squareDot(): ScannedGlyph['bitmap'] {
    return bitmapFrom(CELL_W, CELL_H, (x, y) => x >= 18 && x <= 21 && y >= 37 && y <= 43)
  }

  function emptyBitmap(): ScannedGlyph['bitmap'] {
    return { width: CELL_W, height: CELL_H, data: new Uint8ClampedArray(CELL_W * CELL_H) }
  }

  const glyphs: ScannedGlyph[] = [
    glyphWithInk('a', 97, 6),
    glyphWithInk('A', 65, 7),
    glyphWithInk('5', 53, 6),
    glyphWithInk('+', 43, 6),
    glyphEntry('.', 46, squareDot(), { baselineFrac: BASELINE_FRAC }),
    glyphEntry('!', 33, emptyBitmap(), { baselineFrac: BASELINE_FRAC }),
  ]
  const project = makeProject('  My Font!!  ', glyphs)

  it('sanitizes the family name (letters/digits/space/hyphen, trim, max 32)', () => {
    expect(sanitizeFamilyName('  My Font!!  ')).toBe('My Font')
    expect(sanitizeFamilyName('Gran_i Dita')).toBe('Gran i Dita')
    expect(sanitizeFamilyName('x'.repeat(40))).toHaveLength(32)
    expect(sanitizeFamilyName('   ')).toBe('TraceForge Handwriting')
  })

  it('derives font metrics in the baseline-referenced frame', () => {
    const metrics = deriveFontMetrics(DEFAULT_TEMPLATE_CONFIG.guides)
    expect(EM_SIZE).toBe(1000)
    // baseline row is font y == 0: ascender row 0.15 sits (0.67 - 0.15) * 1000
    // = 520 units ABOVE the baseline, descender row 0.85 sits 180 below it
    expect(metrics.ascender).toBe(520)
    expect(metrics.descender).toBe(-180)
  })

  it('builds a font that opentype.parse() accepts with every char mapped', () => {
    const built = buildHandwritingFont(project)
    expect(built.meta.familyName).toBe('My Font')
    expect(built.meta.glyphCount).toBe(6)
    expect(built.meta.missingChars).toEqual(['!'])

    let parsed: opentype.Font | null = null
    expect(() => { parsed = opentype.parse(built.bytes) }).not.toThrow()
    expect(parsed).not.toBeNull()
    const font = parsed!

    // .notdef + 6 mapped chars
    expect(font.glyphs.length).toBeGreaterThanOrEqual(7)
    expect(font.getEnglishName('fontFamily') ?? font.names.fontFamily.en).toBe('My Font')
    expect(font.unitsPerEm).toBe(EM_SIZE)
    expect(font.ascender).toBe(deriveFontMetrics(DEFAULT_TEMPLATE_CONFIG.guides).ascender)
    expect(font.descender).toBe(deriveFontMetrics(DEFAULT_TEMPLATE_CONFIG.guides).descender)
    expect(font.names.copyright.en).toBe('Generated with TraceForge Font Maker')

    // 'A' maps through the cmap and has positive advance
    const gidA = font.charToGlyphIndex('A')
    expect(gidA).toBeGreaterThan(0)
    const glyphA = font.glyphs.get(gidA)!
    expect(glyphA.advanceWidth).toBeGreaterThan(0)

    // 'a' has a real outline with ink below and above the baseline
    const gidA_low = font.charToGlyphIndex('a')
    expect(gidA_low).toBeGreaterThan(0)
    const glyph_a = font.glyphs.get(gidA_low)!
    expect(glyph_a.advanceWidth).toBeGreaterThan(0)
    expect(glyph_a.advanceWidth).toBeGreaterThan(BASE_SPACING_EMS * EM_SIZE)
    expect(glyph_a.advanceWidth).toBeLessThan(CELL_W * (EM_SIZE / CELL_H) + 2 * BASE_SPACING_EMS * EM_SIZE + 1)
    const bb = glyph_a.getBoundingBox()
    expect(bb.x2).toBeGreaterThan(bb.x1)
    expect(bb.y2).toBeGreaterThan(bb.y1)
    const px2em = EM_SIZE / CELL_H
    // baseline-referenced frame check: 'a' ink occupies sample rows ..24, so
    // its traced bottom edge sits at bitmap row 24.5 and the frame maps it to
    // (0.67 - 24.5/52) * 1000 with the traced bottom edge exact
    const expectedAbottom = (BASELINE_FRAC - 24.5 / CELL_H) * EM_SIZE
    expect(Math.abs(bb.y1 - expectedAbottom)).toBeLessThanOrEqual(px2em)

    // empty-glyph failsafe: '!' still in cmap with advance 0
    const gidBang = font.charToGlyphIndex('!')
    expect(gidBang).toBeGreaterThan(0)
    const glyphBang = font.glyphs.get(gidBang)!
    expect(glyphBang.advanceWidth).toBe(0)
    expect(glyphBang.path.commands).toHaveLength(0)

    // '.' ink sits strictly BELOW the baseline guide row (samples rows
    // 37..43 under baseline row 0.67*52 = 34.84), so the frame keeps the
    // below-baseline dot negative: its traced bottom edge (row 43.5) maps to
    // (0.67 - 43.5/52) * 1000 ≈ -166. Catmull-Rom corner rounding on the
    // square dot can dip a couple of bitmap pixels further down.
    const gidDot = font.charToGlyphIndex('.')
    const dot = font.glyphs.get(gidDot)!
    const dotBounds = dot.getBoundingBox()
    const expectedDotBottom = (BASELINE_FRAC - 43.5 / CELL_H) * EM_SIZE
    expect(dotBounds.y1).toBeLessThanOrEqual(expectedDotBottom + 0.5 * px2em)
    expect(dotBounds.y1).toBeGreaterThan(expectedDotBottom - 2 * px2em)

    // advance width contract for the square dot: ink bbox 4 px wide
    const dotInkWidth = 4 * px2em
    expect(dot.advanceWidth).toBe(Math.round(dotInkWidth + 2 * BASE_SPACING_EMS * EM_SIZE))
  })

  it('deterministic builds (same project -> same bytes)', () => {
    expect(Buffer.from(buildHandwritingFont(project).bytes).toString('hex'))
      .toBe(Buffer.from(buildHandwritingFont(project).bytes).toString('hex'))
  })

  it('skips chars below 0x20', () => {
    const ctrl = glyphEntry('\u0001', 1, emptyBitmap())
    const built = buildHandwritingFont(makeProject('Ctrl', [glyphWithInk('a', 97, 6), ctrl]))
    expect(built.meta.glyphCount).toBe(1)
    expect(opentype.parse(built.bytes).charToGlyphIndex('\u0001')).toBe(0)
  })
})

// ---------------------------------------------------------------- frame ------

// Regression pin for the baseline frame fix: the glyph baseline guide row
// MUST map to font y == 0 (ink above positive, ink below negative), matching
// the metrics frame (ascender/descender relative to y=0) so hhea and OS/2
// describe the same geometry the outlines live in.
describe('buildFont baseline frame regression (baseline row == font y 0)', () => {
  // Bitmap height 1000 px makes px2em exactly 1, so the half-pixel lattice of
  // marching-squares edge-midpoint vertices contributes at most 0.5 units of
  // tracing quantization - inside the +-2-unit tolerance this suite pins.
  // Ink shapes are smooth ellipses: Catmull-Rom overshoot at
  // tangent-discontinuous corners (rectangles) can dwarf that tolerance,
  // smooth convex outlines do not.
  const H_PX = 1000
  const BASE_FRAC = 0.67

  /** Ellipse ink whose traced extremes land at rows rowTop - 0.5 / rowBottom + 0.5. */
  function ellipseInk(rowTop: number, rowBottom: number) {
    const cy = (rowTop + rowBottom) / 2 - 0.5
    const ry = (rowBottom - rowTop) / 2 + 0.5
    return (x: number, y: number): boolean => {
      const dy = (y - cy) / ry
      const dx = (x - 29.5) / 20
      return dx * dx + dy * dy <= 1
    }
  }

  function frameGlyph(char: string, code: number, rowTop: number, rowBottom: number): ScannedGlyph {
    return glyphEntry(char, code, bitmapFrom(60, H_PX, ellipseInk(rowTop, rowBottom)), {
      baselineFrac: BASE_FRAC,
    })
  }

  // 'H'-like ink spanning the ascender row (0.15) down to the baseline row
  // (0.67); ink samples rows 150..669 -> traced extreme vertices 149.5/669.5.
  // 'p'-like ink spanning exactly the baseline row down to the descender row
  // (0.85); ink samples rows 670..849 -> traced extremes 669.5/849.5.
  const frameProject = makeProject('Frame Probe', [
    frameGlyph('H', 0x48, 0.15 * H_PX, 0.67 * H_PX - 1),
    frameGlyph('p', 0x70, 0.67 * H_PX + 1, 0.85 * H_PX - 1),
  ])

  it('H-span probe: ink bottom ON the baseline row maps to yMin == 0 (+-2 units) with the ink top at the ascender offset', () => {
    const font = opentype.parse(buildHandwritingFont(frameProject).bytes)
    const gid = font.charToGlyphIndex('H')
    expect(gid).toBeGreaterThan(0)
    const bb = font.glyphs.get(gid)!.getBoundingBox()
    // ink bottom edge ON the baseline row -> yMin == 0 (+-2 tracing quantization)
    expect(bb.y1).toBeGreaterThanOrEqual(-2)
    expect(bb.y1).toBeLessThanOrEqual(2)
    // ink top edge at the ascender row -> yMax == (0.67 - 0.15) * 1000 +- 2%
    const yMaxExpected = (BASE_FRAC - 0.15) * EM_SIZE
    expect(bb.y2).toBeCloseTo(yMaxExpected, -1)
    expect(Math.abs(bb.y2 - yMaxExpected)).toBeLessThanOrEqual(0.02 * yMaxExpected)
  })

  it('descender probe: ink reaching below the baseline row maps to a negative yMin (+-2%), ink top == 0', () => {
    const font = opentype.parse(buildHandwritingFont(frameProject).bytes)
    const gid = font.charToGlyphIndex('p')
    expect(gid).toBeGreaterThan(0)
    const bb = font.glyphs.get(gid)!.getBoundingBox()
    const yMinExpected = (BASE_FRAC - 0.85) * EM_SIZE // -180, must stay NEGATIVE
    expect(Math.abs(bb.y1 - yMinExpected)).toBeLessThanOrEqual(0.02 * Math.abs(yMinExpected))
    // ink top edge ON the baseline row -> yMax == 0 (same +-2 slack as the H probe)
    expect(bb.y2).toBeGreaterThanOrEqual(-2)
    expect(bb.y2).toBeLessThanOrEqual(2)
  })

  it('hhea and OS/2 vertical metrics agree with the baseline frame constants', () => {
    const font = opentype.parse(buildHandwritingFont(frameProject).bytes)
    // frame constants: baseline 0.67 - ascender 0.15 -> +520; baseline - descender 0.85 -> -180
    expect(font.ascender).toBe(520)
    expect(font.descender).toBe(-180)
    const hhea = font.tables.hhea
    expect(hhea.ascender).toBe(520)
    expect(hhea.descender).toBe(-180)
    const os2 = font.tables.os2
    expect(os2.sTypoAscender).toBe(520)
    expect(os2.sTypoDescender).toBe(-180)
    // usWin* are ink-extent based (H spans ascender..baseline, p spans
    // baseline..descender), measured in the SAME frame -> consistent +-
    // tracing quantization with the frame values
    expect(os2.usWinAscent).toBeGreaterThanOrEqual(520 - 0.02 * 520)
    expect(os2.usWinAscent).toBeLessThanOrEqual(520 + 0.02 * 520)
    expect(os2.usWinDescent).toBeGreaterThanOrEqual(180 - 0.02 * 180)
    expect(os2.usWinDescent).toBeLessThanOrEqual(180 + 0.02 * 180)
  })
})

// ---------------------------------------------------------------- readiness --

describe('summarizeGlyphReadiness', () => {
  it('counts present chars and lists chars missing their primary variant', () => {
    const inked = glyphEntry('a', 97, bitmapFrom(20, 20, circleInk(9, 9, 5)))
    const orphan: ScannedGlyph = {
      ...glyphEntry('q', 113, bitmapFrom(20, 20, circleInk(9, 9, 5))),
      variantIndex: 1,
      primary: false,
      quality: { inkBytes: 10, flags: ['faint'] },
    }
    const empty = glyphEntry('!', 33, { width: 10, height: 10, data: new Uint8ClampedArray(100) })
    const readiness = summarizeGlyphReadiness(makeProject('R', [inked, orphan, empty]))

    expect(readiness.present).toBe(1)
    expect(readiness.primaryMissing).toContain('q')
    expect(readiness.primaryMissing).toContain('!')
    expect(readiness.primaryMissing).not.toContain('a')
    expect(readiness.flagged).toBe(1)
  })
})
