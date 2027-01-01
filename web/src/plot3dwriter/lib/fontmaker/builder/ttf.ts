// W2-TTF: hand-rolled TrueType (glyf) font serializer.
//
// ZERO runtime dependencies: opentype.js 1.3.4 cannot serialize a
// glyph-table font (it only emits OTTO/CFF containers), so the TTF flavor
// of the handwriting font is assembled here byte by byte, from a plain
// "font spec in -> sfnt bytes out" contract. The spec is fed from
// buildFont.ts (prepareGlyphOutlines), so BOTH serializers consume the
// exact same outline geometry.
//
// Cubic -> quadratic conversion (documented choice, per lane brief):
// every cubic segment (from the Catmull-Rom smoothing in trace.ts) is
// approximated by 1..N quadratics using midpoint de Casteljau subdivision
// with an error bound. For a cubic with endpoints P0/P3 and controls
// C1/C2, the best single-quadratic control point matching BOTH endpoints
// is
//     Q = (3*C1 + 3*C2 - P0 - P3) / 4
// (it interpolates the cubic midpoint); degree-elevating that quadratic
// back to a cubic gives control points P0 + 2/3*(Q - P0) and
// P3 + 2/3*(Q - P3), whose max deviation from C1/C2 is the
// approximation error. While that error exceeds
// CUBIC_TO_QUAD_TOLERANCE_UNITS the cubic is split at t = 0.5 (standard
// de Casteljau midpoint subdivision) and the halves recursed, capped at
// CUBIC_TO_QUAD_MAX_DEPTH so a pathological segment degrades to a
// best-effort approximation instead of exploding. The tolerance (0.25
// font units at em 1000) is far tighter than the "~1px of the writing
// sheet" the brief allows: 1 sheet px is `unitsPerEm / cellHeightPx`
// units (~19 for a 52px cell), and 0.25 units is ~1.3% of that.
//
// glyf points are rounded to the integer lattice when encoded; the golden
// round-trip test pins the resulting per-glyph bounding-box drift versus
// the OTF (CFF) path to <= 1 unit on the same PreparedGlyph outlines. The
// 0.25-unit conversion tolerance keeps the quadratic control points (which
// can sit slightly beyond the true curve, unlike opentype.js's curve-accurate
// bbox) inside that budget together with the +-0.5 rounding slack.
//
// Geometry/winding note: outlines arrive in the baseline-referenced,
// y-up glyph frame with outer contours clockwise and holes
// counter-clockwise (TrueType convention; see buildFont.ts header). They
// are consumed as-is; TrueType rasterizers apply the nonzero fill rule
// with the same winding interpretation as opentype.js/CFF here.

// --- outline command shape ----------------------------------------------

/**
 * Structural twin of the SmoothCommand/opentype.PathCommand union emitted
 * by the shared outline prep. Declared locally so this module stays
 * dependency-free (a type import from buildFont.ts would still be erased
 * at runtime, but the shape is what the writer actually consumes).
 */
export type TtfOutlineCommand =
  | { type: 'M'; x: number; y: number }
  | { type: 'L'; x: number; y: number }
  | { type: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { type: 'Q'; x1: number; y1: number; x: number; y: number }

export type TtfGlyphSpec = {
  /** Glyph name recorded in post; gid 0 must be '.notdef'. */
  name: string
  /** Mapped codepoint, or null for unmapped glyphs (.notdef). */
  codepoint: number | null
  /** Advance width in font units (0..65535). */
  advanceWidth: number
  /** Left side bearing in font units. */
  leftSideBearing: number
  /**
   * Cubic bezier contour commands in glyph space (y-up, baseline at 0),
   * starting with an M command and closing at the start point (the last
   * command ends at the M coordinate; no trailing Z). Outer contours
   * clockwise, holes counter-clockwise.
   */
  outlines: TtfOutlineCommand[]
}

export type TtfNameSet = {
  copyright: string
  familyName: string
  subfamilyName: string
  uniqueId: string
  fullName: string
  versionString: string
  postScriptName: string
  manufacturer: string
}

export type TtfFontSpec = {
  unitsPerEm: number
  /** Positive, baseline-referenced. */
  ascender: number
  /** Negative, baseline-referenced (mirrored to |descender| where needed). */
  descender: number
  lineGap: number
  /** JS epoch milliseconds of the build; stored as seconds since 1904. */
  createdAtMs: number
  names: TtfNameSet
  /** First glyph must be the empty '.notdef' (TrueType convention). */
  glyphs: TtfGlyphSpec[]
}

/** Typed error for font-assembly failures (empty project, bad spec). */
export class FontBuildError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FontBuildError'
  }
}

// --- constants -----------------------------------------------------------

const CUBIC_TO_QUAD_TOLERANCE_UNITS = 0.25
const CUBIC_TO_QUAD_MAX_DEPTH = 3

/** Modern Mac epoch offset: font ttx seconds since 1904-01-01. */
const MAC_EPOCH_OFFSET_SECONDS = 2082844800

const HEAD_CHECKSUM_BIAS = 0xb1b0afba

// --- byte writer ---------------------------------------------------------

/** Little growable big-endian byte sink with typed number writers. */
class ByteWriter {
  private buf: Uint8Array
  private view: DataView
  private n = 0

  constructor() {
    this.buf = new Uint8Array(256)
    this.view = new DataView(this.buf.buffer)
  }

  get offset(): number {
    return this.n
  }

  private reserve(need: number): void {
    if (this.n + need <= this.buf.length) return
    let size = this.buf.length * 2
    if (size < this.n + need) size = this.n + need
    const next = new Uint8Array(size)
    next.set(this.buf.subarray(0, this.n))
    this.buf = next
    this.view = new DataView(next.buffer)
  }

  u8(value: number): void {
    this.reserve(1)
    this.view.setUint8(this.n, value & 0xff)
    this.n += 1
  }

  int16(value: number): void {
    this.reserve(2)
    this.view.setInt16(this.n, value, false)
    this.n += 2
  }

  uint16(value: number): void {
    this.reserve(2)
    this.view.setUint16(this.n, value, false)
    this.n += 2
  }

  int32(value: number): void {
    this.reserve(4)
    this.view.setInt32(this.n, value, false)
    this.n += 4
  }

  uint32(value: number): void {
    this.reserve(4)
    this.view.setUint32(this.n, value >>> 0, false)
    this.n += 4
  }

  /** Font-wide timestamps: seconds since 1904 fit in uint32 until 2106. */
  fontDate(secondsSince1904: number): void {
    this.uint32(0)
    this.uint32(secondsSince1904)
  }

  raw(bytes: Uint8Array): void {
    this.reserve(bytes.length)
    this.buf.set(bytes, this.n)
    this.n += bytes.length
  }

  ascii(text: string): void {
    for (let i = 0; i < text.length; i += 1) this.u8(text.charCodeAt(i) & 0xff)
  }

  /** Windows platform name strings: UTF-16BE. */
  utf16be(text: string): void {
    for (const ch of Array.from(text)) {
      const code = ch.codePointAt(0) ?? 0
      if (code < 0x10000) {
        this.u8((code >> 8) & 0xff)
        this.u8(code & 0xff)
      } else {
        const surrogate = code - 0x10000
        const hi = 0xd800 + (surrogate >> 10)
        const lo = 0xdc00 + (surrogate & 0x3ff)
        this.u8((hi >> 8) & 0xff)
        this.u8(hi & 0xff)
        this.u8((lo >> 8) & 0xff)
        this.u8(lo & 0xff)
      }
    }
  }

  pascal(text: string): void {
    this.u8(text.length)
    this.ascii(text)
  }

  padTo(align: number, fill = 0): void {
    while (this.n % align !== 0) this.u8(fill)
  }

  toBytes(): Uint8Array {
    return this.buf.slice(0, this.n)
  }
}

// --- checksum ------------------------------------------------------------

/**
 * Standard sfnt checksum: sum of big-endian uint32 words over the byte
 * range zero-padded to a 4-byte boundary, mod 2^32.
 */
export function calculateTableChecksum(data: Uint8Array): number {
  let sum = 0
  const padded = data.length % 4 === 0 ? data.length : data.length + (4 - (data.length % 4))
  for (let i = 0; i < padded; i += 4) {
    const b0 = data[i] ?? 0
    const b1 = data[i + 1] ?? 0
    const b2 = data[i + 2] ?? 0
    const b3 = data[i + 3] ?? 0
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0
  }
  return sum >>> 0
}

// --- cubic -> quadratic --------------------------------------------------

type Pt2 = { x: number; y: number }

type QuadSegment = { x1: number; y1: number; x: number; y: number }

/**
 * Convert one cubic (pen at p0, controls c1/c2, endpoint p3) into a chain
 * of quadratic segments, all sharing the p0 pen start (not returned):
 * [ctrl1, end1, ctrl2, end2, ...] ending exactly at p3.
 */
export function cubicToQuadraticSegments(
  p0: Pt2,
  c1: Pt2,
  c2: Pt2,
  p3: Pt2,
  tolerance: number = CUBIC_TO_QUAD_TOLERANCE_UNITS,
  depth: number = 0,
): QuadSegment[] {
  const qx = (3 * c1.x + 3 * c2.x - p0.x - p3.x) / 4
  const qy = (3 * c1.y + 3 * c2.y - p0.y - p3.y) / 4
  const e1x = p0.x + ((qx - p0.x) * 2) / 3 - c1.x
  const e1y = p0.y + ((qy - p0.y) * 2) / 3 - c1.y
  const e2x = p3.x + ((qx - p3.x) * 2) / 3 - c2.x
  const e2y = p3.y + ((qy - p3.y) * 2) / 3 - c2.y
  const err = Math.max(Math.hypot(e1x, e1y), Math.hypot(e2x, e2y))
  if (err <= tolerance || depth >= CUBIC_TO_QUAD_MAX_DEPTH) {
    return [{ x1: qx, y1: qy, x: p3.x, y: p3.y }]
  }
  const m01 = { x: (p0.x + c1.x) / 2, y: (p0.y + c1.y) / 2 }
  const m12 = { x: (c1.x + c2.x) / 2, y: (c1.y + c2.y) / 2 }
  const m23 = { x: (c2.x + p3.x) / 2, y: (c2.y + p3.y) / 2 }
  const m012 = { x: (m01.x + m12.x) / 2, y: (m01.y + m12.y) / 2 }
  const m123 = { x: (m12.x + m23.x) / 2, y: (m12.y + m23.y) / 2 }
  const mid = { x: (m012.x + m123.x) / 2, y: (m012.y + m123.y) / 2 }
  return [
    ...cubicToQuadraticSegments(p0, m01, m012, mid, tolerance, depth + 1),
    ...cubicToQuadraticSegments(mid, m123, m23, p3, tolerance, depth + 1),
  ]
}

// --- glyf ----------------------------------------------------------------

type GlyphPoint = { x: number; y: number; onCurve: boolean }

/**
 * One contour's point chain, rounded to the glyf integer lattice. The
 * contour closes implicitly: a final on-curve point that duplicates the
 * first point is dropped (glyf draws the closing edge by itself). A
 * trailing off-curve point is legal (the closure is drawn as a quadratic
 * whose second control is the first point).
 */
function contourGlyphPoints(commands: readonly TtfOutlineCommand[]): GlyphPoint[] {
  const pts: GlyphPoint[] = []
  let pen: Pt2 | null = null
  let started = false
  const push = (x: number, y: number, onCurve: boolean) => {
    pts.push({ x: Math.round(x), y: Math.round(y), onCurve })
  }
  for (const cmd of commands) {
    if (cmd.type === 'M') {
      if (started) throw new FontBuildError('A glyph contour contains more than one M command.')
      started = true
      pen = { x: cmd.x, y: cmd.y }
      push(cmd.x, cmd.y, true)
    } else if (cmd.type === 'L') {
      if (!started) throw new FontBuildError('A glyph outline segment appears before its M command.')
      pen = { x: cmd.x, y: cmd.y }
      push(cmd.x, cmd.y, true)
    } else if (cmd.type === 'Q') {
      if (!started) throw new FontBuildError('A glyph outline segment appears before its M command.')
      pen = { x: cmd.x, y: cmd.y }
      push(cmd.x1, cmd.y1, false)
      push(cmd.x, cmd.y, true)
    } else if (cmd.type === 'C') {
      if (!started || !pen) throw new FontBuildError('A glyph outline segment appears before its M command.')
      const quads = cubicToQuadraticSegments(pen, { x: cmd.x1, y: cmd.y1 }, { x: cmd.x2, y: cmd.y2 }, { x: cmd.x, y: cmd.y })
      for (let i = 0; i < quads.length; i += 1) {
        push(quads[i]!.x1, quads[i]!.y1, false)
        push(quads[i]!.x, quads[i]!.y, true)
      }
      pen = { x: cmd.x, y: cmd.y }
    } else {
      // no other command types exist in TtfOutlineCommand
    }
  }
  const first = pts[0]
  const last = pts[pts.length - 1]
  if (pts.length > 1 && first && last && last.onCurve && last.x === first.x && last.y === first.y) {
    pts.pop()
  }
  return pts
}

// --- glyph record assembly ----------------------------------------------

type GlyphBBox = { xMin: number; yMin: number; xMax: number; yMax: number }

type GlyphRecord = {
  /** Raw glyf record bytes; empty glyph -> zero length (loca[i+1] == loca[i]). */
  data: Uint8Array
  bbox: GlyphBBox
  contours: number
  points: number
}

const EMPTY_BBOX: GlyphBBox = { xMin: 0, yMin: 0, xMax: 0, yMax: 0 }

/** Encode one glyph's contours (W2 contract: outlines with >= 1 M command). */
function encodeGlyphRecord(glyph: TtfGlyphSpec): GlyphRecord {
  // Split the command stream at M commands into individual contours.
  const slices: TtfOutlineCommand[][] = []
  let current: TtfOutlineCommand[] = []
  for (const cmd of glyph.outlines) {
    if (cmd.type === 'M') {
      if (current.length > 0) slices.push(current)
      current = [cmd]
    } else if (current.length > 0) {
      current.push(cmd)
    } else {
      throw new FontBuildError(`Glyph ${glyph.name}: segment appears before its M command.`)
    }
  }
  if (current.length > 0) slices.push(current)

  if (slices.length === 0) {
    return { data: new Uint8Array(0), bbox: EMPTY_BBOX, contours: 0, points: 0 }
  }

  const contours = slices.map(contourGlyphPoints)
  let xMin = Infinity
  let yMin = Infinity
  let xMax = -Infinity
  let yMax = -Infinity
  let pointCount = 0
  for (const pts of contours) {
    for (const p of pts) {
      if (p.x < xMin) xMin = p.x
      if (p.y < yMin) yMin = p.y
      if (p.x > xMax) xMax = p.x
      if (p.y > yMax) yMax = p.y
    }
    pointCount += pts.length
  }

  const w = new ByteWriter()
  w.int16(contours.length)
  w.int16(xMin)
  w.int16(yMin)
  w.int16(xMax)
  w.int16(yMax)
  for (let done = 0, i = 0; i < contours.length; i += 1) {
    done += contours[i]!.length
    w.uint16(done - 1) // endPtsOfContours: CUMULATIVE point index
  }
  w.uint16(0) // instructionLength: no TrueType instructions
  // Simplest valid encoding: per-point flags without short vectors, then
  // int16 deltas (first point absolute, later points delta-coded). The
  // delta stream runs across the WHOLE glyph point list — per the glyf
  // spec the first point of each contour is delta-coded against the last
  // point of the previous contour, not reset per contour.
  const flat = contours.flat()
  for (const pts of contours) {
    for (const p of pts) w.u8(p.onCurve ? 0x01 : 0x00)
  }
  let prevX = 0
  for (const p of flat) {
    w.int16(p.x - prevX)
    prevX = p.x
  }
  let prevY = 0
  for (const p of flat) {
    w.int16(p.y - prevY)
    prevY = p.y
  }
  w.padTo(4) // 4-byte alignment keeps the short (offset/2) loca valid
  return { data: w.toBytes(), bbox: { xMin, yMin, xMax, yMax }, contours: contours.length, points: pointCount }
}

type GlyfLoca = {
  glyf: Uint8Array
  loca: Uint8Array // short (uint16 offsets/2), numGlyphs + 1 entries
  records: GlyphRecord[]
}

function buildGlyfAndLoca(glyphs: TtfGlyphSpec[]): GlyfLoca {
  const records = glyphs.map(encodeGlyphRecord)
  const locaW = new ByteWriter()
  const glyfChunks: Uint8Array[] = []
  let offset = 0
  for (const record of records) {
    if (offset / 2 > 0xffff) {
      throw new FontBuildError('Glyph data exceeds the short loca table limit (~128 KB).')
    }
    locaW.uint16(offset / 2)
    if (record.data.length > 0) {
      glyfChunks.push(record.data)
      offset += record.data.length
    }
  }
  locaW.uint16(offset / 2)
  return { glyf: concatBytes(glyfChunks), loca: locaW.toBytes(), records }
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, chunk) => n + chunk.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

// --- header tables -------------------------------------------------------

function buildHeadTable(
  spec: TtfFontSpec,
  globals: GlyphBBox,
  createdAtSeconds: number,
): Uint8Array {
  const w = new ByteWriter()
  w.uint32(0x00010000) // version 1.0
  w.uint32(0x00010000) // fontRevision 1.0
  w.uint32(0) // checkSumAdjustment, patched by assembleSfnt
  w.uint32(0x5f0f3cf5) // magicNumber
  w.uint16(0x0003) // flags: baseline at y=0, sidebearing point at x=0 (opentype.js parity)
  w.uint16(spec.unitsPerEm)
  w.fontDate(createdAtSeconds)
  w.fontDate(createdAtSeconds)
  w.int16(globals.xMin)
  w.int16(globals.yMin)
  w.int16(globals.xMax)
  w.int16(globals.yMax)
  w.uint16(0) // macStyle: Regular
  w.uint16(3) // lowestRecPPEM (opentype.js parity)
  w.int16(2) // fontDirectionHint: neutral
  w.int16(0) // indexToLocFormat: short
  w.int16(0) // glyphDataFormat
  // head is exactly 54 bytes; NO padding (extra bytes confuse parsers)
  return w.toBytes()
}

function buildHheaTable(
  spec: TtfFontSpec,
  advanceWidthMax: number,
  minLsb: number,
  minRsb: number,
  maxLsb: number,
  globals: GlyphBBox,
): Uint8Array {
  const w = new ByteWriter()
  w.uint32(0x00010000)
  w.int16(spec.ascender)
  w.int16(spec.descender)
  w.int16(spec.lineGap)
  w.uint16(advanceWidthMax)
  w.int16(minLsb)
  w.int16(minRsb)
  // opentype.js parity for xMaxExtent: maxLeftSideBearing + (xMax - xMin)
  w.int16(maxLsb + (globals.xMax - globals.xMin))
  w.int16(1) // caretSlopeRise
  w.int16(0) // caretSlopeRun
  w.int16(0) // caretOffset
  w.int16(0) // reserved x4
  w.int16(0)
  w.int16(0)
  w.int16(0)
  w.int16(0) // metricDataFormat
  w.uint16(spec.glyphs.length) // numberOfHMetrics: one pair per glyph
  return w.toBytes()
}

function buildMaxpTable(numGlyphs: number, records: GlyphRecord[]): Uint8Array {
  let maxPoints = 0
  let maxContours = 0
  for (const record of records) {
    if (record.points > maxPoints) maxPoints = record.points
    if (record.contours > maxContours) maxContours = record.contours
  }
  const w = new ByteWriter()
  w.uint32(0x00010000) // TrueType maxp requires version 1.0 (OTF/CFF uses 0.5)
  w.uint16(numGlyphs)
  w.uint16(maxPoints)
  w.uint16(maxContours)
  w.uint16(0) // maxCompositePoints
  w.uint16(0) // maxCompositeContours
  w.uint16(2) // maxZones (1 was rounded out; rasterizer convention)
  w.uint16(0) // maxTwilightPoints
  w.uint16(0) // maxStorage
  w.uint16(0) // maxFunctionDefs
  w.uint16(0) // maxInstructionDefs
  w.uint16(0) // maxStackElements
  w.uint16(0) // maxSizeOfInstructions
  w.uint16(0) // maxComponentElements
  w.uint16(0) // maxComponentDepth
  return w.toBytes()
}

function buildHmtxTable(glyphs: TtfGlyphSpec[]): Uint8Array {
  const w = new ByteWriter()
  for (const glyph of glyphs) {
    w.uint16(glyph.advanceWidth)
    w.int16(glyph.leftSideBearing)
  }
  return w.toBytes()
}

// --- cmap ----------------------------------------------------------------

type CmapGroup = { start: number; end: number; gid: number }

/**
 * Group mapped codepoints into ranges where codepoint AND glyph id both
 * increment by one (keeps every segment delta-coded with idRangeOffset 0).
 */
function cmapGroups(entries: Array<{ code: number; gid: number }>): CmapGroup[] {
  const sorted = [...entries].sort((a, b) => a.code - b.code)
  const groups: CmapGroup[] = []
  for (const entry of sorted) {
    const last = groups[groups.length - 1]
    if (last && entry.code === last.end + 1 && entry.gid === last.gid + (last.end - last.start) + 1) {
      last.end = entry.code
    } else {
      groups.push({ start: entry.code, end: entry.code, gid: entry.gid })
    }
  }
  return groups
}

/**
 * cmap with TWO subtables: format 4 (Windows Unicode BMP, required by
 * essentially every consumer) and format 12 (full Unicode, covers
 * astral-plane glyphs). Format 4 cannot address codepoints >= 0x10000.
 */
function buildCmapTable(mapped: Array<{ code: number; gid: number }>): Uint8Array {
  const bmpEntries = mapped.filter((entry) => entry.code < 0x10000)
  const bmpGroups = cmapGroups(bmpEntries)
  const segCount = bmpGroups.length + 1 // + sentinel segment 0xFFFF..0xFFFF
  const segCountX2 = segCount * 2

  const sub4 = new ByteWriter()
  sub4.uint16(4)
  sub4.uint16(0) // length, patched below
  sub4.uint16(0) // language
  sub4.uint16(segCountX2)
  let exponent = 0
  while (2 * 2 ** (exponent + 1) <= segCountX2) exponent += 1
  sub4.uint16(2 * 2 ** exponent) // searchRange
  sub4.uint16(exponent) // entrySelector
  sub4.uint16(segCountX2 - 2 * 2 ** exponent) // rangeShift
  for (const group of bmpGroups) sub4.uint16(group.end)
  sub4.uint16(0xffff) // sentinel endCode (maps char 0xFFFF via delta 1)
  sub4.uint16(0) // reservedPad (spec: must be 0)
  for (const group of bmpGroups) sub4.uint16(group.start)
  sub4.uint16(0xffff) // sentinel startCode
  for (const group of bmpGroups) sub4.int16((group.gid - group.start + 0x10000) & 0xffff)
  sub4.int16(1) // sentinel idDelta maps char 0xFFFF to glyph 0 (.notdef)
  for (let i = 0; i < bmpGroups.length; i += 1) sub4.uint16(0) // idRangeOffset
  sub4.uint16(0)
  const sub4Bytes = sub4.toBytes()
  sub4Bytes[2] = (sub4Bytes.length >> 8) & 0xff
  sub4Bytes[3] = sub4Bytes.length & 0xff

  const groups12 = cmapGroups(mapped)
  // format 12 header: uint16 format, uint16 reserved, uint32 length,
  // uint32 language, uint32 nGroups
  const sub12 = new ByteWriter()
  sub12.uint16(12)
  sub12.uint16(0) // reserved
  sub12.uint32(0) // length, patched below (bytes 4..7)
  sub12.uint32(0) // language
  sub12.uint32(groups12.length)
  for (const group of groups12) {
    sub12.uint32(group.start)
    sub12.uint32(group.end)
    sub12.uint32(group.gid) // startGlyphId
  }
  const sub12Bytes = sub12.toBytes()
  sub12Bytes[4] = (sub12Bytes.length >> 24) & 0xff
  sub12Bytes[5] = (sub12Bytes.length >> 16) & 0xff
  sub12Bytes[6] = (sub12Bytes.length >> 8) & 0xff
  sub12Bytes[7] = sub12Bytes.length & 0xff

  // outer cmap table: 2 subtable directory records + the subtables
  const header = new ByteWriter()
  header.uint16(0) // version
  header.uint16(2) // numTables
  const recordCount = 2
  const subtableOffsetsBase = 4 + 8 * recordCount
  const offset4 = subtableOffsetsBase
  const offset12 = subtableOffsetsBase + sub4Bytes.length
  header.uint16(3); header.uint16(1); header.uint32(offset4) // Windows Unicode BMP
  header.uint16(3); header.uint16(10); header.uint32(offset12) // Windows Unicode UCS-4
  header.raw(sub4Bytes)
  header.raw(sub12Bytes)
  return header.toBytes()
}

// --- name ----------------------------------------------------------------

function buildNameTable(names: TtfNameSet): Uint8Array {
  const entries: Array<{ id: number; text: string }> = [
    { id: 0, text: names.copyright },
    { id: 1, text: names.familyName },
    { id: 2, text: names.subfamilyName },
    { id: 3, text: names.uniqueId },
    { id: 4, text: names.fullName },
    { id: 5, text: names.versionString },
    { id: 6, text: names.postScriptName },
    { id: 8, text: names.manufacturer },
  ]
  const platforms = [
    { id: 1, encoding: 0, language: 0 }, // Macintosh Roman (ASCII-safe names)
    { id: 3, encoding: 1, language: 0x0409 }, // Windows Unicode BMP, en-US
  ]
  // Strings first: both platforms store every string; byte length and offset
  // per (platform, nameId) are needed by the record fields.
  type Stored = { platformId: number; nameId: number; length: number; offset: number }
  const stringW = new ByteWriter()
  const stored: Stored[] = []
  for (const platform of platforms) {
    for (const entry of entries) {
      const offset = stringW.offset
      if (platform.id === 1) stringW.ascii(entry.text)
      else stringW.utf16be(entry.text)
      stored.push({
        platformId: platform.id,
        nameId: entry.id,
        length: stringW.offset - offset,
        offset,
      })
    }
  }
  const strings = stringW.toBytes()

  const w = new ByteWriter()
  const count = stored.length
  w.uint16(0) // format
  w.uint16(count)
  w.uint16(6 + 12 * count) // stringOffset: strings start after the records
  let rec = 0
  for (const platform of platforms) {
    for (const entry of entries) {
      const field = stored[rec]!
      w.uint16(platform.id)
      w.uint16(platform.encoding)
      w.uint16(platform.language)
      w.uint16(entry.id)
      w.uint16(field.length)
      w.uint16(field.offset)
      rec += 1
    }
  }
  w.raw(strings)
  return w.toBytes()
}

// --- post ----------------------------------------------------------------

/**
 * post v2.0 with glyph names (the brief asks for the named variant; the
 * OTF path from opentype.js writes v3.0, which only post script differs).
 */
function buildPostTable(glyphs: TtfGlyphSpec[]): Uint8Array {
  const w = new ByteWriter()
  w.uint32(0x00020000) // version 2.0
  w.uint32(0) // italicAngle (fixed)
  w.int16(0) // underlinePosition (opentype.js parity)
  w.int16(0) // underlineThickness (opentype.js parity)
  w.uint32(0) // isFixedPitch
  w.uint32(0) // minMemType42
  w.uint32(0) // maxMemType42
  w.uint32(0) // minMemType1
  w.uint32(0) // maxMemType1
  w.uint16(glyphs.length)
  const custom: string[] = []
  const customIndex = new Map<string, number>()
  for (const glyph of glyphs) {
    if (glyph.name === '.notdef') {
      w.uint16(0) // macintosh standard order entry 0 == '.notdef'
    } else {
      let at = customIndex.get(glyph.name)
      if (at === undefined) {
        at = custom.length
        customIndex.set(glyph.name, at)
        custom.push(glyph.name)
      }
      w.uint16(258 + at)
    }
  }
  for (const name of custom) w.pascal(name)
  return w.toBytes()
}

// --- OS/2 ----------------------------------------------------------------

function buildOs2Table(
  spec: TtfFontSpec,
  mapped: TtfGlyphSpec[],
  records: GlyphRecord[],
  globals: GlyphBBox,
): Uint8Array {
  const advances = mapped.map((glyph) => glyph.advanceWidth)
  const avg = advances.length > 0
    ? Math.round(advances.reduce((s, v) => s + v, 0) / advances.length)
    : 0
  // opentype.js parity: sxHeight from 'x'-family glyphs, sCapHeight from caps
  const bboxOfInfo = (char: string): GlyphBBox | null => {
    const at = spec.glyphs.findIndex((glyph) => glyph.codepoint === (char.codePointAt(0) ?? 0))
    if (at < 0) return null
    const record = records[at]
    return record && record.contours > 0 ? record.bbox : null
  }
  const sxHeight =
    'xyvw'.split('').map(bboxOfInfo).find((b) => b !== null)?.yMax ??
    Math.round(spec.ascender / 2)
  const sCapHeight =
    'HIKLEFJMNTZBDPRAGOQSUVWXY'.split('').map(bboxOfInfo).find((b) => b !== null)?.yMax ??
    globals.yMax
  const codes = mapped.map((glyph) => glyph.codepoint ?? 0)

  const w = new ByteWriter()
  w.uint16(4) // version 4 (brief); OTF container writes v3 — numeric metrics match
  w.int16(avg)
  w.uint16(0) // usWeightClass (opentype.js parity)
  w.uint16(0) // usWidthClass (opentype.js parity)
  w.uint16(0) // fsType: installable
  w.int16(650) // ySubscriptXSize (opentype.js parity)
  w.int16(699) // ySubscriptYSize
  w.int16(0) // ySubscriptXOffset
  w.int16(140) // ySubscriptYOffset
  w.int16(650) // ySuperscriptXSize
  w.int16(699) // ySuperscriptYSize
  w.int16(0) // ySuperscriptXOffset
  w.int16(479) // ySuperscriptYOffset
  w.int16(49) // yStrikeoutSize
  w.int16(258) // yStrikeoutPosition
  w.int16(0) // sFamilyClass
  w.raw(new Uint8Array(10)) // panose: all zero
  w.uint32(0) // ulUnicodeRange1: skipped (cosmetic range bits)
  w.uint32(0) // ulUnicodeRange2
  w.uint32(0) // ulUnicodeRange3
  w.uint32(0) // ulUnicodeRange4
  w.ascii('XXXX') // achVendID (opentype.js parity)
  w.uint16(0) // fsSelection (opentype.js parity)
  w.uint16(codes.length > 0 ? Math.min(...codes) : 0) // usFirstCharIndex
  w.uint16(codes.length > 0 ? Math.max(...codes) : 0) // usLastCharIndex
  w.int16(spec.ascender) // sTypoAscender
  w.int16(spec.descender) // sTypoDescender
  w.int16(spec.lineGap) // sTypoLineGap
  w.uint16(Math.max(0, globals.yMax)) // usWinAscent (opentype.js parity)
  w.uint16(Math.abs(Math.min(0, globals.yMin))) // usWinDescent (opentype.js parity)
  w.uint32(1) // ulCodePageRange1: Latin 1 (opentype.js parity)
  w.uint32(0) // ulCodePageRange2
  w.int16(sxHeight)
  w.int16(sCapHeight)
  w.uint16(0) // usDefaultChar (opentype.js parity)
  w.uint16(0) // usBreakChar (opentype.js parity)
  w.uint16(0) // usMaxContext (v2+ tail; v4 size)
  return w.toBytes()
}

// --- sfnt assembly -------------------------------------------------------

type NamedTable = { tag: string; data: Uint8Array }

function assembleSfnt(tables: NamedTable[]): Uint8Array {
  const sorted = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : 1))
  const numTables = sorted.length
  const dirLength = 12 + 16 * numTables

  const directory = new ByteWriter()
  directory.uint32(0x00010000) // sfntVersion: TrueType outline
  directory.uint16(numTables)
  let exponent = 0
  while (16 * 2 ** (exponent + 1) <= numTables * 16) exponent += 1
  directory.uint16(16 * 2 ** exponent)
  directory.uint16(exponent)
  directory.uint16(numTables * 16 - 16 * 2 ** exponent)

  let offset = dirLength
  const slots: Array<{ tag: string; data: Uint8Array; offset: number }> = []
  for (const table of sorted) {
    slots.push({ tag: table.tag, data: table.data, offset })
    offset += table.data.length
    if ((offset % 4) !== 0) offset += 4 - (offset % 4)
  }
  for (const slot of slots) {
    directory.ascii(slot.tag)
    directory.uint32(calculateTableChecksum(slot.data))
    directory.uint32(slot.offset)
    directory.uint32(slot.data.length)
  }
  const dir = directory.toBytes()
  if (dir.length !== dirLength) throw new FontBuildError('sfnt directory size mismatch.')

  const head = slots.find((slot) => slot.tag === 'head')
  if (!head) throw new FontBuildError('head table missing from assembly.')

  const file = new Uint8Array(offset)
  file.set(dir)
  let at = dirLength
  for (const slot of slots) {
    file.set(slot.data, slot.offset)
    at = Math.max(at, slot.offset + slot.data.length)
  }
  void at

  // checkSumAdjustment: checksum over the file with the field zeroed, then
  // bias the field so the WHOLE-FILE checksum equals 0xB1B0AFBA.
  const whole = calculateTableChecksum(file)
  const adjustment = (HEAD_CHECKSUM_BIAS - whole) >>> 0
  file[head.offset + 8] = (adjustment >>> 24) & 0xff
  file[head.offset + 8 + 1] = (adjustment >>> 16) & 0xff
  file[head.offset + 8 + 2] = (adjustment >>> 8) & 0xff
  file[head.offset + 8 + 3] = adjustment & 0xff
  return file
}

// --- entry point ---------------------------------------------------------

/**
 * Serialize the font spec into a TrueType (glyf) container. Throws
 * FontBuildError (typed) instead of producing a corrupt file.
 */
export function buildTrueTypeFont(spec: TtfFontSpec): ArrayBuffer {
  if (spec.glyphs.length < 2) {
    throw new FontBuildError(
      `Cannot build a font from an empty glyph set (got ${spec.glyphs.length} glyphs; needs a .notdef plus at least one mapped character).`,
    )
  }
  if (spec.glyphs[0]!.name !== '.notdef') {
    throw new FontBuildError('The first glyph must be .notdef (TrueType convention, gid 0).')
  }
  for (const glyph of spec.glyphs) {
    if (!Number.isInteger(glyph.advanceWidth) || glyph.advanceWidth < 0 || glyph.advanceWidth > 0xffff) {
      throw new FontBuildError(`Glyph ${glyph.name}: advanceWidth must be an integer in 0..65535.`)
    }
    if (!Number.isInteger(glyph.leftSideBearing) || Math.abs(glyph.leftSideBearing) > 0x7fff) {
      throw new FontBuildError(`Glyph ${glyph.name}: leftSideBearing must be an int16.`)
    }
  }
  for (const { glyph, code } of spec.glyphs.flatMap((glyph) =>
    glyph.codepoint === null ? [] : [{ glyph, code: glyph.codepoint }])) {
    if (!Number.isInteger(code) || code < 0x20 || code > 0x10ffff) {
      throw new FontBuildError(`Glyph ${glyph.name}: codepoint ${code} is not a mappable character.`)
    }
    void glyph
  }

  const { glyf, loca, records } = buildGlyfAndLoca(spec.glyphs)
  const mapped = spec.glyphs.filter((glyph) => glyph.codepoint !== null)

  // globals: ink extents across INKED glyphs only (empty outlines contribute nothing)
  let xMin = Infinity
  let yMin = Infinity
  let xMax = -Infinity
  let yMax = -Infinity
  for (const record of records) {
    if (record.contours === 0) continue
    xMin = Math.min(xMin, record.bbox.xMin)
    yMin = Math.min(yMin, record.bbox.yMin)
    xMax = Math.max(xMax, record.bbox.xMax)
    yMax = Math.max(yMax, record.bbox.yMax)
  }
  if (!Number.isFinite(xMin)) {
    xMin = 0; yMin = 0; xMax = 0; yMax = 0
  }
  const globals: GlyphBBox = { xMin, yMin, xMax, yMax }

  let advanceWidthMax = 0
  let minLsb = Infinity
  let minRsb = Infinity
  let maxLsb = -Infinity
  for (const glyph of spec.glyphs) {
    if (glyph.advanceWidth === 0 && glyph.outlines.length === 0) continue
    advanceWidthMax = Math.max(advanceWidthMax, glyph.advanceWidth)
    minLsb = Math.min(minLsb, glyph.leftSideBearing)
    maxLsb = Math.max(maxLsb, glyph.leftSideBearing)
    const record = records[spec.glyphs.indexOf(glyph)]!
    const rsb = glyph.advanceWidth - record.bbox.xMax - glyph.leftSideBearing
    minRsb = Math.min(minRsb, rsb)
  }
  if (!Number.isFinite(minLsb)) minLsb = 0
  if (!Number.isFinite(minRsb)) minRsb = 0
  if (!Number.isFinite(maxLsb)) maxLsb = 0

  const createdAtSeconds = Math.max(
    0,
    Math.floor(spec.createdAtMs / 1000) + MAC_EPOCH_OFFSET_SECONDS,
  )
  const head = buildHeadTable(spec, globals, createdAtSeconds)
  const hhea = buildHheaTable(spec, advanceWidthMax, minLsb, minRsb, maxLsb, globals)
  const maxp = buildMaxpTable(spec.glyphs.length, records)
  const hmtx = buildHmtxTable(spec.glyphs)
  const cmapEntries = mapped.flatMap((glyph, index) =>
    glyph.codepoint === null ? [] : [{ code: glyph.codepoint, gid: index + 1 }],
  )
  const cmap = buildCmapTable(cmapEntries)
  const name = buildNameTable(spec.names)
  const post = buildPostTable(spec.glyphs)
  const os2 = buildOs2Table(spec, mapped, records, globals)

  const bytes = assembleSfnt([
    { tag: 'OS/2', data: os2 },
    { tag: 'cmap', data: cmap },
    { tag: 'glyf', data: glyf },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'hmtx', data: hmtx },
    { tag: 'loca', data: loca },
    { tag: 'maxp', data: maxp },
    { tag: 'name', data: name },
    { tag: 'post', data: post },
  ])
  // Return a standalone ArrayBuffer (slice() copies out of the growable sink).
  const out = new Uint8Array(bytes.length)
  out.set(bytes)
  return out.buffer
}
