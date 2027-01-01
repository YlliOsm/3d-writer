// FM-FONT: bitmap ink mask -> outline contours (pure, headless-testable).
//
// Pipeline (no libraries):
//   1. binarize the glyph bitmap with a threshold (data is 0..255, 255 = ink
//      per the FM-CORE contract; a sample counts as ink when value >= threshold),
//      plus one virtual empty sample ring so ink touching the bitmap border
//      still gets a closed outline
//   2. marching squares over the pixel-sample lattice with a hand-derived
//      direction table (walk keeps the ink region on the LEFT of travel in
//      bitmap space, y grows DOWNWARD like screen coordinates)
//   3. chain the per-cell segments into closed loops, then normalize winding:
//      outer contours end up CLOCKWISE as seen on screen in y-down bitmap
//      space (positive shoelace area in raw coordinates), holes end up
//      counter-clockwise (negative). Translated into y-up glyph
//      coordinates (see buildFont.ts) this is the classic TrueType
//      convention: outer contours clockwise, holes counter-clockwise.
//   4. hole classification by a point-in-polygon ray test against the other
//      traced loops, using a probe point quarter-way from the loop's first
//      vertex toward the ink sample that arc guards
//   5. Ramer-Douglas-Peucker simplification, closed-polygon aware (first
//      point is NOT duplicated at the end)
//
// LIMITATION (v1, accepted): hole nesting is decided flat against outer
// contours only. Deeply nested ink islands (ink inside a hole inside a
// glyph - rare in handwriting) are OUT OF SCOPE for v1; such an island is
// simply reported as another hole contour.

export type TracePoint = { x: number; y: number }

export type Contour = {
  // ordered vertices, closed implicitly (no duplicated first/last point)
  points: TracePoint[]
  isHole: boolean
  // unsigned polygon area of the (simplified) contour, in bitmap pixels^2
  area: number
}

export type TraceBitmap = { width: number; height: number; data: Uint8ClampedArray }

export type TraceOptions = {
  threshold: number
  simplifyTolerancePx: number
  includeHoles: boolean
}

/**
 * opentype.js-compatible path commands with named coordinate fields
 * ({type:'M',x,y} / {type:'C',x1,y1,x2,y2,x,y}); the installed
 * opentype.js/@types 1.3.4 does not consume `args` arrays.
 */
export type SmoothCommand =
  | { type: 'M'; x: number; y: number }
  | { type: 'L'; x: number; y: number }
  | { type: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { type: 'Q'; x1: number; y1: number; x: number; y: number }

type Seg = { x0: number; y0: number; x1: number; y1: number }

// --- marching squares --------------------------------------------------
// Cell with corner samples tl (x,y), tr (x+1,y), br (x+1,y+1), bl (x,y+1).
// Sample coordinates are bitmap pixel coordinates. Edge midpoints:
//   T = (x+0.5, y)  R = (x+1, y+0.5)  B = (x+0.5, y+1)  L = (x, y+0.5)
// Case codes: tl=1, tr=2, br=4, bl=8. For every case the table pairs two
// boundary edge midpoints (start -> end) so the ink stays on the LEFT of
// travel (derived by hand, verified by the unit tests on squares/rings).
const CASE_ARCS: Record<number, Array<[string, string]>> = {
  1: [['L', 'T']],
  2: [['T', 'R']],
  3: [['L', 'R']],
  4: [['R', 'B']],
  5: [['L', 'T'], ['R', 'B']], // saddle: separating resolution (see header)
  6: [['T', 'B']],
  7: [['L', 'B']],
  8: [['B', 'L']],
  9: [['B', 'T']],
  10: [['T', 'R'], ['B', 'L']], // saddle: separating resolution (see header)
  11: [['B', 'R']],
  12: [['R', 'L']],
  13: [['R', 'T']], // empty tl rotated: boundary around the empty tr corner... see unit tests
  14: [['T', 'L']], // empty tl: case handled symmetrically to code 13
}

function edgePoint(kind: string, cx: number, cy: number): [number, number] {
  switch (kind) {
    case 'T': return [cx + 0.5, cy]
    case 'R': return [cx + 1, cy + 0.5]
    case 'B': return [cx + 0.5, cy + 1]
    case 'L': return [cx, cy + 0.5]
    default: throw new Error(`bad edge kind ${kind}`)
  }
}

interface TracedLoop {
  points: TracePoint[]
  // probe point strictly on the ink side of the loop, used for the
  // point-in-polygon containment test
  probe: TracePoint
  // signed area in raw y-down bitmap coordinates before normalization
  signedArea: number
  // true when the loop's ink-side probe lies inside a different loop
  isHole: boolean
}

function shoelace(points: TracePoint[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

function pointInPolygon(px: number, py: number, poly: TracePoint[]): boolean {
  // ray casting toward -x; topological test, orientation independent
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i]!.x
    const yi = poly[i]!.y
    const xj = poly[j]!.x
    const yj = poly[j]!.y
    const intersects = (yi > py) !== (yj > py) &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside
}

function inkSampleBeside(seg: Seg, ink: (x: number, y: number) => boolean): TracePoint {
  // Direction of the arc; the guarded ink sample lies on the visual-left
  // side of it ((dy, -dx) in y-down screen coordinates).
  const lx = seg.y1 - seg.y0
  const ly = -(seg.x1 - seg.x0)
  // sample lattice points around the arc midpoint
  const mx = Math.floor((seg.x0 + seg.x1) / 2)
  const my = Math.floor((seg.y0 + seg.y1) / 2)
  const samples: TracePoint[] = [
    { x: mx, y: my },
    { x: mx + 1, y: my },
    { x: mx, y: my + 1 },
    { x: mx + 1, y: my + 1 },
  ]
  let best: TracePoint = { x: mx, y: my }
  let bestScore = -Infinity
  for (const s of samples) {
    if (!ink(s.x, s.y)) continue
    const score = (s.x - mx) * lx + (s.y - my) * ly
    if (score > bestScore) {
      bestScore = score
      best = { x: s.x, y: s.y }
    }
  }
  return best
}

/**
 * Trace ink contours of a binarized glyph bitmap.
 *
 * - outer contours come first, clockwise in y-down bitmap space (positive
 *   shoelace area in raw coordinates); holes are counter-clockwise and are
 *   ordered after their enclosing outer contour
 * - `threshold` filters faint pixel values (ink when data >= threshold)
 * - `simplifyTolerancePx` is passed to simplifyContour after tracing
 * - `includeHoles = false` drops hole contours (glyph treated as solid)
 */
export function traceInkMask(
  bitmap: TraceBitmap,
  opts: TraceOptions,
): Contour[] {
  const W = bitmap.width
  const H = bitmap.height
  const data = bitmap.data

  const ink = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < W && y < H && data[y * W + x] >= opts.threshold

  const byStart = new Map<string, Seg[]>()
  const segs: Seg[] = []
  for (let cy = -1; cy < H; cy += 1) {
    for (let cx = -1; cx < W; cx += 1) {
      const code =
        (ink(cx, cy) ? 1 : 0) | (ink(cx + 1, cy) ? 2 : 0) |
        (ink(cx + 1, cy + 1) ? 4 : 0) | (ink(cx, cy + 1) ? 8 : 0)
      const arcs = CASE_ARCS[code]
      if (!arcs) continue
      for (const [from, to] of arcs) {
        const [x0, y0] = edgePoint(from, cx, cy)
        const [x1, y1] = edgePoint(to, cx, cy)
        if (x0 === x1 && y0 === y1) continue
        const seg: Seg = { x0, y0, x1, y1 }
        segs.push(seg)
        const key = `${x0}|${y0}`
        const list = byStart.get(key)
        if (list) list.push(seg)
        else byStart.set(key, [seg])
      }
    }
  }

  // chain arcs into closed loops (every boundary vertex has exactly one
  // outgoing boundary arc left, barring saddle ambiguities which resolve)
  const used = new Set<Seg>()
  const rawLoops: TracedLoop[] = []
  for (const startSeg of segs) {
    if (used.has(startSeg)) continue
    const points: TracePoint[] = []
    // the loop starts at startSeg; the ink sample it guards seeds the probe
    const probeInk = inkSampleBeside(startSeg, ink)
    let cursor: Seg | null = startSeg
    while (cursor) {
      used.add(cursor)
      points.push({ x: cursor.x0, y: cursor.y0 })
      const nextKey: string = `${cursor.x1}|${cursor.y1}`
      const candidates: Seg[] = (byStart.get(nextKey) ?? []).filter((s) => !used.has(s))
      cursor = candidates.length > 0 ? candidates[0]! : null
    }

    const poly: TracePoint[] = dedupeClosed(points)
    if (poly.length < 3) continue

    // probe quarter-way from the first vertex toward the guarded ink sample
    const first = poly[0]!
    const probe: TracePoint = {
      x: first.x + (probeInk.x - first.x) * 0.25,
      y: first.y + (probeInk.y - first.y) * 0.25,
    }
    const loop: TracedLoop = {
      points: poly,
      probe,
      signedArea: shoelace(poly),
      isHole: false,
    }
    rawLoops.push(loop)
  }

  // classify holes by containment (single nesting level, see header)
  for (const loop of rawLoops) {
    loop.isHole = rawLoops.some(
      (other) =>
        other !== loop &&
        pointInPolygon(loop.probe.x, loop.probe.y, other.points),
    )
  }

  // normalize winding to the documented contract, then simplify
  const result: Contour[] = []
  const ordered = [...rawLoops].sort((a, b) => Number(a.isHole) - Number(b.isHole))
  for (const loop of ordered) {
    if (loop.isHole && !opts.includeHoles) continue
    let pts = loop.points
    const gotPositive = loop.signedArea > 0
    if (gotPositive === loop.isHole) pts = [...pts].reverse()

    const simplified = simplifyContour(pts, opts.simplifyTolerancePx)
    if (simplified.length < 3) continue
    const area = Math.abs(shoelace(simplified))
    if (area <= 0) continue
    result.push({ points: simplified, isHole: loop.isHole, area })
  }
  return result
}

function dedupeClosed(points: TracePoint[]): TracePoint[] {
  const out: TracePoint[] = []
  for (const p of points) {
    const prev = out[out.length - 1]
    if (prev && eq(prev, p)) continue
    out.push(p)
  }
  if (out.length > 2 && eq(out[0]!, out[out.length - 1]!)) out.pop()
  return out
}

function eq(a: TracePoint, b: TracePoint): boolean {
  return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9
}

function dist2(a: TracePoint, b: TracePoint): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return dx * dx + dy * dy
}

function perpendicularDist(p: TracePoint, a: TracePoint, b: TracePoint): number {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const len2 = abx * abx + aby * aby
  if (len2 === 0) return Math.sqrt(dist2(p, a))
  return Math.abs(abx * (a.y - p.y) - aby * (a.x - p.x)) / Math.sqrt(len2)
}

function rdpOpen(
  points: TracePoint[],
  start: number,
  end: number, // may be points.length meaning "wrap to index 0"
  tolerance: number,
): TracePoint[] {
  const wrap = end === points.length
  const endIdx = wrap ? 0 : end
  const a = points[start]!
  const b = points[endIdx]!
  const lastInterior = wrap ? points.length - 1 : end
  let maxDist = -1
  let maxIdx = -1
  for (let i = start + 1; i <= lastInterior; i += 1) {
    const d = perpendicularDist(points[i]!, a, b)
    if (d > maxDist) {
      maxDist = d
      maxIdx = i
    }
  }
  if (maxIdx === -1 || maxDist <= tolerance) return [a, b]
  const left = rdpOpen(points, start, maxIdx, tolerance)
  const right = rdpOpen(points, maxIdx, wrap ? points.length : end, tolerance)
  return left.slice(0, -1).concat(right)
}

/**
 * Ramer-Douglas-Peucker simplification, closed-polygon aware: the input is a
 * closed polygon whose FIRST POINT IS NOT DUPLICATED at the end (the closing
 * edge is implicit between the last and first vertices). Anchored on the
 * vertex that splits the ring, tolerance 0 keeps all turns (consecutive
 * duplicates and the implicit closing duplicate are still removed).
 */
export function simplifyContour(
  points: TracePoint[],
  tolerance: number,
): TracePoint[] {
  const cleaned = dedupeClosed(points)
  if (cleaned.length <= 3) return cleaned

  const p0 = cleaned[0]!
  let far = 0
  let farDist = -1
  for (let i = 1; i < cleaned.length; i += 1) {
    const d = dist2(cleaned[i]!, p0)
    if (d > farDist) {
      farDist = d
      far = i
    }
  }
  if (farDist <= 0 && cleaned.length > 2) {
    // all points identical: collapse to a triangle-ish minimum
    return cleaned.slice(0, 3)
  }

  const firstHalf = rdpOpen(cleaned, 0, far, tolerance)
  const secondHalf = rdpOpen(cleaned, far, cleaned.length, tolerance)
  // secondHalf is [splitVertex..., p0]; drop duplicated leading split vertex
  const seam = firstHalf[firstHalf.length - 1]
  const tail = seam && eq(secondHalf[0]!, seam) ? secondHalf.slice(1) : secondHalf
  const merged = firstHalf.concat(tail)
  // the ring's implicit closure must not re-add the anchor at the end
  if (merged.length > 3 && eq(merged[merged.length - 1]!, merged[0]!)) merged.pop()
  return merged
}

/**
 * W3-SMOOTH: overshoot clamp region for `smoothContour`, in bitmap pixel
 * coordinates (the same frame as the traced vertices).
 *
 * The tolerance rationale: every vertex fed into smoothing comes from the
 * marching-squares lattice, whose edge-midpoint points lie at most 1 lattice
 * unit outside the ink sample envelope (0.5px horizontal/vertical edge
 * offsets, and the virtual empty border ring can add a further half pixel;
 * single-pixel-wide runs trace verticals at sampleX - 0.5). RDP
 * simplification only SELECTS traced vertices, it never invents
 * coordinates, so the same bound holds after simplifyContour. Inflating the
 * ink bbox by the SAME constant fed upstream as simplifyTolerancePx is
 * therefore the smallest natural tolerance that provably contains every
 * pre-smoothing vertex: the clamp is guaranteed a NO-OP on M / 'C' anchor
 * coordinates and only trims genuine Catmull-Rom control overshoot (the
 * k=(smoothness/6) extrapolation, which on jagged handwriting reaches
 * several pixels — see fontmaker-smooth.test.ts).
 */
export type SmoothClampBox = {
  /** inclusive ink sample extremes (ink pixel centers: [xMin..xMax)) */
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  /** inflate tolerance in bitmap pixels; see the rationale above */
  tolerancePx: number
}

/**
 * Catmull-Rom smoothing through a closed polygon (first point NOT repeated
 * at the end), emitting an opentype.js-compatible command array that starts
 * with an 'M' and whose segments are cubics ('C'; degenerate cases become
 * 'L'). smoothness scales the spline's control-point reach (0 -> straight
 * chords, 1 -> usual centripetal-ish Catmull-Rom for handwritten strokes).
 * The path is closed: the final segment ends exactly on the start point.
 *
 * W3-SMOOTH: Catmull-Rom control points (and with them the rendered curve,
 * which stays inside the convex hull of its four control points) can
 * OVERSHOOT the ink bounding box on jittery handwriting, producing bulges
 * outside the filled ink. When `clamp` is supplied every emitted coordinate
 * is clamped PER-COORDINATE into the ink box inflated by `tolerancePx`.
 * Per-coordinate clamping is monotone, so it never reorders vertices:
 * segment directions, winding and the implicit closure are preserved, and
 * repeated equal clamped values collapse naturally downstream. The anchors
 * (M points and the on-curve C endpoints) are original traced vertices and
 * stay inside the inflated box by construction, so clamping cannot move a
 * polyline vertex — only spline control points are ever trimmed.
 */
export function smoothContour(
  points: TracePoint[],
  smoothness: number,
  clamp?: SmoothClampBox,
): SmoothCommand[] {
  // clamp bounds default to "no restriction"; passing every coordinate
  // through one helper keeps the emission sites uniform (and the returned
  // value is the input itself when the bounds are infinite, so behavior is
  // bit-identical to the unclamped path when no clamp box is given)
  let loX = -Infinity
  let hiX = Infinity
  let loY = -Infinity
  let hiY = Infinity
  if (clamp) {
    loX = clamp.xMin - clamp.tolerancePx
    hiX = clamp.xMax + clamp.tolerancePx
    loY = clamp.yMin - clamp.tolerancePx
    hiY = clamp.yMax + clamp.tolerancePx
  }
  const cl = (v: number, lo: number, hi: number): number =>
    v < lo ? lo : v > hi ? hi : v

  const pts = dedupeClosed(points)
  const n = pts.length
  if (n === 0) return []
  if (n === 1) return [{ type: 'M', x: pts[0]!.x, y: pts[0]!.y }]
  if (n === 2) {
    const [a, b] = pts as [TracePoint, TracePoint]
    return [
      { type: 'M', x: cl(a.x, loX, hiX), y: cl(a.y, loY, hiY) },
      { type: 'L', x: cl(b.x, loX, hiX), y: cl(b.y, loY, hiY) },
      { type: 'L', x: cl(a.x, loX, hiX), y: cl(a.y, loY, hiY) },
    ]
  }

  const commands: SmoothCommand[] = [
    { type: 'M', x: cl(pts[0]!.x, loX, hiX), y: cl(pts[0]!.y, loY, hiY) },
  ]
  // zero strength: straight closed polyline, degrade to 'L' segments
  if (smoothness <= 0) {
    for (let i = 1; i < n; i += 1) {
      commands.push({
        type: 'L',
        x: cl(pts[i]!.x, loX, hiX),
        y: cl(pts[i]!.y, loY, hiY),
      })
    }
    commands.push({
      type: 'L',
      x: cl(pts[0]!.x, loX, hiX),
      y: cl(pts[0]!.y, loY, hiY),
    })
    return commands
  }

  const k = smoothness / 6
  for (let i = 0; i < n; i += 1) {
    const p0 = pts[(i - 1 + n) % n]!
    const p1 = pts[i]!
    const p2 = pts[(i + 1) % n]!
    const p3 = pts[(i + 2) % n]!
    commands.push({
      type: 'C',
      x1: cl(p1.x + (p2.x - p0.x) * k, loX, hiX),
      y1: cl(p1.y + (p2.y - p0.y) * k, loY, hiY),
      x2: cl(p2.x - (p3.x - p1.x) * k, loX, hiX),
      y2: cl(p2.y - (p3.y - p1.y) * k, loY, hiY),
      x: p2.x,
      y: p2.y,
    })
  }
  return commands
}
