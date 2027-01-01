// W2-STROKE: centerline (single-line) stroke extraction, pure + headless.
//
// Parallel mode to trace.ts (outline marching squares): a THRESHOLDED glyph
// bitmap (255 = ink, FM-CORE contract; binarized here with `threshold`) is
// skeletonized, turned into a pixel graph, spur-pruned and walked into
// stroke polylines that a pen plotter can draw as ONE centerline pen move
// per handwriting stroke (destined to become degenerate closed contours in
// buildFont.ts when project writingMode is 'single-line').
//
// Pipeline:
//   1. binarize (ink when data >= threshold)
//   2. Zhang-Suen thinning: the classic two-subiteration 8-neighbor
//      algorithm, cycled until stable. Deterministic (fixed scan order).
//   3. staircase suppression: ZS keeps 2px-wide diagonal runs ("ladders")
//      on thick diagonal strokes, which fragment the pixel graph into
//      micro-junctions. A SAFE deterministic deletion pass removes one
//      pixel of every horizontal/vertical ladder pair (q, r) when every
//      other neighbor of q stays connected to r through q's own
//      neighborhood (direct 8-adjacency to r, or one relay hop via
//      another neighbor of q - topologically safe: q's closed
//      neighborhood minus q stays connected). Straight runs survive
//      because their continuation pixels are NOT adjacent to the partner
//      (a vertical line's far neighbor sits 2 away) and lattice-junction
//      interiors carry counts > 4.
//   4. pixel-graph nodes classified by neighbor count: 0 isolated (dot),
//      1 endpoint, 2 chain interior, >=3 junction. Chains are maximal
//      runs between junctions/endpoints, consumed EDGE-BY-EDGE so that
//      junction pixels are shared between branches and cycles come out
//      closed once.
//   5. spur pruning (DETERMINISTIC, iterated): a chain that runs from a
//      junction to an endpoint and measures < minSpurLengthPx (Euclidean
//      chain length, default 2 px) is erased up to but NOT including the
//      junction pixel; erasing exposes new endpoints, so prune rounds
//      repeat until one round finds nothing. Chains with endpoints on
//      BOTH ends (an isolated short dash - a legit '.' skeleton) are NOT
//      spurs and survive.
//   6. stroke ASSEMBLY with junction THROUGH-PAIRING: chains meeting at
//      a junction (cluster: 8-connected group of junction pixels) are
//      paired greedily by most-opposite travel direction (min dot of the
//      unit vectors from the junction to each chain's far end, cutoff
//      -0.25; ties resolve to the lowest chain index), so a pen stroke
//      threads THROUGH crossings instead of stopping at every junction:
//      the plus sign yields exactly 2 through-strokes, one per bar.
//   7. strokes: assembled runs -> points ordered for minimal travel
//      (greedy nearest-end ordering across strokes, direction kept on
//      ties), RDP simplification (open-path aware; closed cycles are
//      simplified with the closing edge), optional Catmull-Rom
//      subdivision smoothing.
//
// DECISIONS (documented per the lane brief's ask):
// - Order of operations is prune -> RDP -> smooth. Simplifying first would
//   preserve spur stubs as real vertices; smoothing first would blur them.
// - RDP tolerance defaults to 0.5 px (the brief's "epsilon 0.5 px").
// - Smoothing IS applied by default with strength 0.5 at 3 sub-samples per
//   segment: pen plotter strokes read visually better slightly smoothed,
//   and the deterministic endpoint-clamped open Catmull-Rom (neighbor
//   samples duplicate the first/last control point, same control-point
//   construction family as trace.ts smoothContour) cannot overshoot the
//   stroke ends. strength 0 disables it.
// - W3-SMOOTH overshoot audit: stroke endpoints stay exactly on the
//   skeleton, and every interior sample lies inside the convex hull of the
//   four control points of its segment, all of which sit inside the ink
//   bbox EXCEPT for the k=(strength/6) control extrapolation, whose
//   per-segment excess is bounded by 3/4*k x the segment span. On real
//   skeleton chains (1-2px strides) that resolves to sub-0.1px jitter
//   (measured: max 0.093px beyond the strict ink bbox across jittered
//   probes) - four-plus times below the 0.5px centerline RDP tolerance and
//   a quantization artifact, not stroke drift. The geometry is therefore
//   left UNclamped (clamping to bbox + 0.5px would be a no-op on every
//   achievable value), and fontmaker-smooth.test.ts pins the containment
//   property (all smoothed stroke points within bbox + simplifyTolerancePx)
//   as the regression guard: if a future smoothing change pushes drift
//   past the RDP tolerance, that test fails and clamping becomes the fix.
// - Junction continuity: assembled strokes INCLUDE the junction pixels
//   (chains meeting at a junction share it, and cluster connectors are
//   8-connected BFS paths inside the cluster), so branches connect
//   exactly at that shared point (tested: plus-sign fixture).
// - Stroke ordering for minimal travel mirrors the plotter engine's
//   optimizeTravel idea at the bitmap level: greedy nearest-end walk from
//   the first chain, lowest-index tie-break, reversal allowed.
//
// LIMITATIONS (v1, accepted): an ink dot that thins to a single pixel is
// emitted as a degenerate 2-POINT stroke and is dropped by the plotter
// engine's >= 2 distinct-point filter; no stroke-length cap per the brief;
// multiBlob quality flags live in imageProc, not here.

import type { TraceBitmap } from './trace'

export type StrokePoint = { x: number; y: number }

export type StrokeOptions = {
  /** ink when data >= threshold (same contract as traceInkMask) */
  threshold: number
  /** RDP tolerance in bitmap pixels, applied AFTER spur pruning */
  simplifyTolerancePx: number
  /** spur chains shorter than this (px) between junction and endpoint are pruned */
  minSpurLengthPx: number
  /** Catmull-Rom strength; 0 disables subdivision smoothing */
  smoothing: number
}

export type StrokePath = {
  points: StrokePoint[]
  /** closed skeleton cycle (e.g. an 'o' ring) - consumed as a loop */
  closed: boolean
}

export type StrokeStats = {
  skeletonPixels: number
  junctions: number
  /** spur chains found while pruning (= attempted) */
  spursTotal: number
  /** spur chains whose length was under the limit and got erased */
  spursPruned: number
  strokes: number
}

export type StrokeTrace = { strokes: StrokePath[]; stats: StrokeStats }

export const DEFAULT_STROKE_OPTIONS: StrokeOptions = {
  threshold: 128,
  simplifyTolerancePx: 0.5,
  minSpurLengthPx: 2,
  smoothing: 0.5,
}

const NEIGHBOR_OFFSETS: Array<[number, number]> = [
  [1, 0],   // east
  [1, 1],   // south-east
  [0, 1],   // south
  [-1, 1],  // south-west
  [-1, 0],  // west
  [-1, -1], // north-west
  [0, -1],  // north
  [1, -1],  // north-east
]

// --- Zhang-Suen thinning -------------------------------------------------

type XiaoTest = (ring: number[], ones: number, transitions: number) => boolean

/**
 * Zhang-Suen thinning of a binary mask (1 = ink). Two classic
 * subiterations (marked/kept conditions per Zhang-Suen 1984) until a
 * pass deletes nothing. Deterministic.
 */
export function skeletonizeZhangSuen(
  binary: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  let current: Uint8Array<ArrayBuffer> = Uint8Array.from(binary)
  let next: Uint8Array<ArrayBuffer> = new Uint8Array(current.length)
  let stillGoing = true

  while (stillGoing) {
    stillGoing = false
    for (let sub = 0; sub < 2; sub += 1) {
      next.set(current)
      const deletionStep: XiaoTest = sub === 0
        ? (ring, ones, transitions) => ones >= 2 && ones <= 6 && transitions === 1 &&
          ring[0]! * ring[2]! * ring[4]! === 0 && ring[2]! * ring[4]! * ring[6]! === 0
        : (ring, ones, transitions) => ones >= 2 && ones <= 6 && transitions === 1 &&
          ring[0]! * ring[2]! * ring[6]! === 0 && ring[0]! * ring[4]! * ring[6]! === 0
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          if (current[y * width + x]! !== 1) continue
          // neighbor ring P2..P9 clockwise from north (Zhang-Suen indexing)
          const ring = [
            at(current, width, height, x, y - 1),     // P2 north
            at(current, width, height, x + 1, y - 1), // P3 north-east
            at(current, width, height, x + 1, y),     // P4 east
            at(current, width, height, x + 1, y + 1), // P5 south-east
            at(current, width, height, x, y + 1),     // P6 south
            at(current, width, height, x - 1, y + 1), // P7 south-west
            at(current, width, height, x - 1, y),     // P8 west
            at(current, width, height, x - 1, y - 1), // P9 north-west
          ] as number[]
          let ones = 0
          let transitions = 0
          for (let i = 0; i < 8; i += 1) {
            ones += ring[i]!
            if (ring[i] === 0 && ring[(i + 1) % 8] === 1) transitions += 1
          }
          if (!deletionStep(ring, ones, transitions)) continue
          next[y * width + x] = 0
          stillGoing = true
        }
      }
      const swap: Uint8Array<ArrayBuffer> = current
      current = next
      next = swap
    }
  }
  return current
}

function at(
  mask: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  if (x < 0 || y < 0 || x >= width || y >= height) return 0
  return mask[y * width + x]!
}

// --- staircase suppression --------------------------------------------------

/**
 * Delete one pixel of every horizontal/vertical ladder pair (q, r) when the
 * removal is topologically safe: every other neighbor of q must reach r
 * without q (direct 8-adjacency, or one relay hop through another neighbor
 * of q). Guards keep straight runs and bulky interiors intact: q and r
 * carry at most 4 neighbors, q keeps at least one other neighbor, and r
 * owns at least one neighbor besides q. Deterministic ascending scan with
 * a counts recompute + restart after every deletion.
 */
function suppressStaircases(
  skeleton: Uint8Array,
  width: number,
  height: number,
): number {
  let totalDeleted = 0
  for (let round = 0; round < 64; round += 1) {
    let deleted = false
    const counts = neighborCounts(skeleton, width, height)
    for (let index = 0; index < skeleton.length && !deleted; index += 1) {
      if (skeleton[index]! !== 1) continue
      const count = counts[index]!
      if (count < 2 || count > 4) continue
      const x = index % width
      for (const offset of [1, width]) {
        if (offset === 1 && x + 1 >= width) continue
        const r = index + offset
        if (r >= skeleton.length || skeleton[r]! !== 1) continue
        if (!deletableLadderPixel(skeleton, width, height, index, r, counts)) continue
        skeleton[index] = 0
        deleted = true
        totalDeleted += 1
        break
      }
    }
    if (!deleted) break
  }
  return totalDeleted
}

function deletableLadderPixel(
  skeleton: Uint8Array,
  width: number,
  height: number,
  q: number,
  r: number,
  counts: Uint8Array,
): boolean {
  const rCount = counts[r]!
  if (rCount < 2 || rCount > 3) return false // a 4+-neighbor r is a crossing, not a ladder rung
  const qNeighbors = pixelNeighbors(skeleton, width, height, q)
  const others = qNeighbors.filter((n) => n !== r)
  if (others.length === 0) return false // straight-run tail: keep
  const rNeighbors = pixelNeighbors(skeleton, width, height, r)
  if (!rNeighbors.some((n) => n !== q)) return false // r hangs only on q: keep
  for (const n of others) {
    if (rNeighbors.includes(n)) continue
    // one relay hop through another neighbor of q keeps n connected to r
    const relayed = others.some(
      (m) => m !== n && areEightAdjacent(width, height, n, m) && rNeighbors.includes(m),
    )
    if (!relayed) return false
  }
  return true
}

function areEightAdjacent(width: number, height: number, a: number, b: number): boolean {
  const ax = a % width
  const ay = Math.floor(a / width)
  const bx = b % width
  const by = Math.floor(b / width)
  void height
  return Math.abs(ax - bx) <= 1 && Math.abs(ay - by) <= 1 && a !== b
}

// --- pixel-graph helpers ---------------------------------------------------

type Chain = {
  /** pixel indices in walk order; both terminals INCLUDED; cycles: no repeat */
  pixels: number[]
  closed: boolean
}

function neighborCounts(
  skeleton: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const counts = new Uint8Array(skeleton.length)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (skeleton[y * width + x]! !== 1) continue
      let count = 0
      for (const [dx, dy] of NEIGHBOR_OFFSETS) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
        if (skeleton[ny * width + nx]! === 1) count += 1
      }
      counts[y * width + x] = count
    }
  }
  return counts
}

function pixelNeighbors(
  skeleton: Uint8Array,
  width: number,
  height: number,
  index: number,
): number[] {
  const x = index % width
  const y = Math.floor(index / width)
  const out: number[] = []
  for (const [dx, dy] of NEIGHBOR_OFFSETS) {
    const nx = x + dx
    const ny = y + dy
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
    if (skeleton[ny * width + nx]! === 1) out.push(ny * width + nx)
  }
  return out
}

/** Walk a maximal degree-2 run starting at `start` (used by spur pruning). */
function walkDegreeTwoRun(
  skeleton: Uint8Array,
  width: number,
  height: number,
  counts: Uint8Array,
  start: number,
): number[] {
  const chain = [start]
  let previous = start
  let current = start
  for (;;) {
    const options = pixelNeighbors(skeleton, width, height, current).filter(
      (n) => n !== previous,
    )
    if (options.length === 0) break
    const next = Math.min(...options)
    if (counts[next]! !== 2 || chain.includes(next)) {
      chain.push(next) // keep the terminal so the caller can see the junction
      break
    }
    chain.push(next)
    previous = current
    current = next
  }
  return chain
}

function chainLength(chain: number[], width: number): number {
  let length = 0
  for (let i = 1; i < chain.length; i += 1) {
    length += Math.sqrt(dist2Pixels(chain[i - 1]!, chain[i]!, width))
  }
  return length
}

function dist2Pixels(a: number, b: number, width: number): number {
  const dx = (a % width) - (b % width)
  const dy = Math.floor(a / width) - Math.floor(b / width)
  return dx * dx + dy * dy
}

function pruneSpurs(
  skeleton: Uint8Array,
  width: number,
  height: number,
  limit: number,
): { pruned: number; total: number } {
  let total = 0
  let pruned = 0
  for (let round = 0; round < 256; round += 1) {
    const counts = neighborCounts(skeleton, width, height)
    let prunedThisRound = 0
    for (let index = 0; index < skeleton.length; index += 1) {
      if (skeleton[index]! !== 1 || counts[index]! !== 1) continue
      const chain = walkDegreeTwoRun(skeleton, width, height, counts, index)
      const far = chain[chain.length - 1]!
      if (counts[far]! < 3) continue // endpoint-to-endpoint chain: a whole component, keep
      total += 1
      if (chainLength(chain, width) < limit) {
        for (let i = 0; i < chain.length - 1; i += 1) {
          skeleton[chain[i]!] = 0 // keep the junction pixel itself
        }
        pruned += 1
        prunedThisRound += 1
      }
    }
    if (prunedThisRound === 0) break
  }
  return { pruned, total }
}

/**
 * Consume every skeleton edge exactly once. Chains start at junctions
 * (one per remaining free incident edge), endpoints and cycle seeds; an
 * isolated degree-0 pixel is its own one-pixel chain.
 */
function extractChains(
  skeleton: Uint8Array,
  width: number,
  height: number,
  counts: Uint8Array,
  clusters: ClusterIndex | null,
): Chain[] {
  const size = width * height
  const usedEdges = new Set<number>()
  const edgeKey = (a: number, b: number): number => {
    const min = Math.min(a, b)
    const max = Math.max(a, b)
    return min * size + max
  }
  const edgeUsed = (a: number, b: number): boolean => usedEdges.has(edgeKey(a, b))
  const consumeEdge = (a: number, b: number): void => {
    usedEdges.add(edgeKey(a, b))
  }

  const walk = (startBranch: number, first: number): void => {
    consumeEdge(startBranch, first)
    const chain: number[] = [startBranch]
    let previous = startBranch
    let current = first
    let closed = false
    for (;;) {
      if (current === startBranch) {
        closed = true
        break
      }
      chain.push(current)
      if (counts[current]! !== 2) break // junction or endpoint terminal
      const options = pixelNeighbors(skeleton, width, height, current).filter(
        (n) => n !== previous && !edgeUsed(current, n),
      )
      if (options.length === 0) break
      const next = Math.min(...options)
      consumeEdge(current, next)
      previous = current
      current = next
    }
    chains.push({ pixels: chain, closed })
  }

  const chains: Chain[] = []

  // 1) endpoint-driven chains (degree-1 pixels; deterministic ascending scan)
  for (let index = 0; index < skeleton.length; index += 1) {
    if (skeleton[index]! !== 1) continue
    if (counts[index]! !== 1) continue
    const options = pixelNeighbors(skeleton, width, height, index).filter(
      (n) => !edgeUsed(index, n),
    )
    if (options.length === 0) continue
    walk(index, Math.min(...options))
  }

  // 2) isolated single pixels: their own dot chain
  for (let index = 0; index < skeleton.length; index += 1) {
    if (skeleton[index]! !== 1 || counts[index]! !== 0) continue
    chains.push({ pixels: [index], closed: false })
  }

  // 3) junction clusters: walk every remaining free incident edge; edges
  //    that stay INSIDE the same cluster are internal connectors (the
  //    assembler bridges through the cluster with BFS) - consume them
  //    without emitting a chain
  for (let index = 0; index < skeleton.length; index += 1) {
    if (skeleton[index]! !== 1 || counts[index]! < 3) continue
    const options = pixelNeighbors(skeleton, width, height, index)
    for (const first of options) {
      if (edgeUsed(index, first)) continue
      if (clusters) {
        const selfRoot = clusters.rootOf.get(index)
        const firstRoot = clusters.rootOf.get(first)
        if (selfRoot !== undefined && selfRoot === firstRoot) {
          consumeEdge(index, first)
          continue
        }
      }
      walk(index, first)
    }
  }

  // 4) whatever still holds free edges is a pure cycle component (all
  //    degree-2 pixels, no endpoints/junctions): walk each once, starting
  //    from the component's lowest untouched pixel
  for (let index = 0; index < skeleton.length; index += 1) {
    if (skeleton[index]! !== 1 || counts[index]! !== 2) continue
    const freeOptions = pixelNeighbors(skeleton, width, height, index).filter(
      (n) => !edgeUsed(index, n),
    )
    if (freeOptions.length === 0) continue // fully consumed already
    walk(index, Math.min(...freeOptions))
  }

  return chains
}

// --- junction clustering + stroke assembly ----------------------------------

type ClusterIndex = {
  /** junction pixel -> cluster root pixel (root = lowest pixel of the group) */
  rootOf: Map<number, number>
  /** cluster root pixel -> member junction pixels */
  members: Map<number, number[]>
}

/** Group junction pixels (count >= 3) into 8-connected clusters via union-find. */
function buildJunctionClusters(
  skeleton: Uint8Array,
  counts: Uint8Array,
  width: number,
  height: number,
): ClusterIndex {
  const parent = new Map<number, number>()
  const find = (p: number): number => {
    let root = p
    while (parent.get(root) !== root) root = parent.get(root)!
    let cursor = p
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)!
      parent.set(cursor, root)
      cursor = next
    }
    return root
  }
  const unite = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    parent.set(Math.max(ra, rb), Math.min(ra, rb)) // min pixel stays the root
  }
  for (let index = 0; index < skeleton.length; index += 1) {
    if (skeleton[index]! === 1 && counts[index]! >= 3) parent.set(index, index)
  }
  for (const pixel of parent.keys()) {
    for (const neighbor of pixelNeighbors(skeleton, width, height, pixel)) {
      if (parent.has(neighbor) && find(neighbor) !== find(pixel)) unite(pixel, neighbor)
    }
  }
  const rootOf = new Map<number, number>()
  const members = new Map<number, number[]>()
  for (const pixel of parent.keys()) {
    const root = find(pixel)
    rootOf.set(pixel, root)
    const list = members.get(root)
    if (list) list.push(pixel)
    else members.set(root, [pixel])
  }
  return { rootOf, members }
}

/** Shortest 8-connected path inside a junction cluster from `from` to `to`. */
function clusterPath(
  from: number,
  to: number,
  members: number[],
  width: number,
): number[] {
  if (from === to) return [from]
  const queue: number[] = [from]
  const came = new Map<number, number>([[from, from]])
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const neighbor of memberNeighbors(members, current, width)) {
      if (came.has(neighbor)) continue
      came.set(neighbor, current)
      if (neighbor === to) {
        const path = [to]
        let cursor = to
        while (came.get(cursor) !== cursor) {
          cursor = came.get(cursor)!
          path.unshift(cursor)
        }
        return path
      }
      queue.push(neighbor)
    }
  }
  return [from] // unreachable: fall back to the direct pixel
}

/** 8-neighbors restricted to cluster member pixels (ascending). */
function memberNeighbors(members: number[], pixel: number, width: number): number[] {
  const set = new Set(members)
  const x = pixel % width
  const y = Math.floor(pixel / width)
  const out: number[] = []
  for (const [dx, dy] of NEIGHBOR_OFFSETS) {
    const candidate = (y + dy) * width + (x + dx)
    if (set.has(candidate)) out.push(candidate)
  }
  return out.sort((a, b) => a - b)
}

// --- stroke assembly (junction through-pairing) ------------------------------

type ThreadTarget = {
  chainIndex: number
  /** the chain terminal INSIDE the cluster the thread arrives at */
  clusterPixel: number
  /** the chain's other terminal (the direction the stroke continues into) */
  farPixel: number
}

type AssembledRun = { pixels: number[]; closed: boolean }

/**
 * Thread chains through junction clusters: at every cluster the arriving
 * chain continues into the partner whose far terminal best continues the
 * incoming direction (max dot of unit vectors, cutoff 0.25, lowest chain
 * index on ties). Endpoint chains start the threads; leftover chains and
 * skeleton cycles are emitted on their own. Deterministic.
 */
function assembleStrokes(
  chains: Chain[],
  width: number,
  clusters: ClusterIndex,
): AssembledRun[] {
  const cluster = (pixel: number): { isCluster: boolean; root: number } => {
    const root = clusters.rootOf.get(pixel)
    return root === undefined ? { isCluster: false, root: -1 } : { isCluster: true, root }
  }
  const incidentChains = (root: number): number[] => {
    const out: number[] = []
    const memberPixels = clusters.members.get(root) ?? []
    chains.forEach((chain, index) => {
      if (chain.closed || chain.pixels.length === 0) return
      const first = chain.pixels[0]!
      const last = chain.pixels[chain.pixels.length - 1]!
      if (memberPixels.includes(first) || memberPixels.includes(last)) out.push(index)
    })
    return out
  }
  const clusterSideOf = (chainIndex: number, root: number): ThreadTarget | null => {
    const chain = chains[chainIndex]!
    const memberPixels = clusters.members.get(root) ?? []
    const touches: Array<[number, number]> = [] // [position index, pixel]
    const first = chain.pixels[0]!
    const last = chain.pixels[chain.pixels.length - 1]!
    if (memberPixels.includes(first)) touches.push([0, first])
    if (memberPixels.includes(last)) touches.push([chain.pixels.length - 1, last])
    if (touches.length === 0) return null
    const [position, clusterPixel] = touches[0]!
    // orientation: continue AWAY from the cluster pixel
    const startAtClusterEnd = position === chain.pixels.length - 1
    const farPixel = startAtClusterEnd ? chain.pixels[0]! : chain.pixels[chain.pixels.length - 1]!
    return { chainIndex, clusterPixel, farPixel }
  }
  const visited = new Uint8Array(chains.length)
  const strokes: AssembledRun[] = []

  const thread = (chainIndex: number, startAtReverse: boolean): AssembledRun => {
    const chain = chains[chainIndex]!
    visited[chainIndex] = 1
    const seq: number[] = startAtReverse
      ? [...chain.pixels].reverse()
      : chain.pixels.slice()
    // the far terminal of the consumed chain (front of the walk)
    let frontPixel = startAtReverse ? chain.pixels[0]! : chain.pixels[chain.pixels.length - 1]!
    let entry = chainIndex
    while (cluster(frontPixel).isCluster) {
      const root = cluster(frontPixel).root
      const memberPixels = clusters.members.get(root) ?? []
      // incoming direction: from the previous pixel into the cluster pixel
      const prevPixel = seq.length >= 2 ? seq[seq.length - 2]! : frontPixel
      const vin = unitVector(prevPixel, frontPixel, width)
      let best: ThreadTarget | null = null
      let bestScore = 0.25
      for (const candidate of incidentChains(root)) {
        if (visited[candidate]) continue
        const target = clusterSideOf(candidate, root)
        if (!target || target.chainIndex === entry) continue
        // only threads whose incidence pixel matches the walk context are
        // clean continuations, but accept any incidence pixel and bridge
        // through the cluster with BFS
        const vout = unitVector(target.clusterPixel, target.farPixel, width)
        const score = vin.x * vout.x + vin.y * vout.y
        if (score > bestScore) {
          bestScore = score
          best = target
        }
      }
      if (!best) break // stroke ends at this junction (unpaired branch)
      visited[best.chainIndex] = 1
      const partner = chains[best.chainIndex]!
      // bridge inside the cluster: front pixel -> partner's cluster pixel
      const bridge = clusterPath(frontPixel, best.clusterPixel, memberPixels, width)
      for (let i = 1; i < bridge.length; i += 1) seq.push(bridge[i]!)
      // partner pixels oriented from its cluster pixel outward
      if (partner.pixels[0] === best.clusterPixel) {
        for (const pixel of partner.pixels.slice(1)) seq.push(pixel)
      } else {
        for (const pixel of [...partner.pixels].reverse().slice(1)) seq.push(pixel)
      }
      entry = best.chainIndex
      frontPixel = best.farPixel
    }
    return { pixels: seq, closed: false }
  }

  // phase 1: threads anchored at endpoint chains
  chains.forEach((chain, index) => {
    if (visited[index] || chain.closed || chain.pixels.length < 2) return
    const first = chain.pixels[0]!
    const last = chain.pixels[chain.pixels.length - 1]!
    if (!cluster(first).isCluster) {
      strokes.push(thread(index, false))
    } else if (!cluster(last).isCluster) {
      strokes.push(thread(index, true))
    }
  })
  // phase 2: leftover open chains + closed skeleton cycles
  chains.forEach((chain, index) => {
    if (!visited[index] && chain.pixels.length >= 2) {
      if (chain.closed) {
        visited[index] = 1
        strokes.push({ pixels: chain.pixels.slice(), closed: true })
      } else {
        strokes.push(thread(index, false))
      }
    }
  })
  return strokes
}

function unitVector(from: number, to: number, width: number): { x: number; y: number } {
  const dx = (to % width) - (from % width)
  const dy = Math.floor(to / width) - Math.floor(from / width)
  const length = Math.hypot(dx, dy) || 1
  return { x: dx / length, y: dy / length }
}

// --- RDP / smoothing -------------------------------------------------------

/** Ramer-Douglas-Peucker for an OPEN polyline (first and last kept). */
export function simplifyOpenPolyline(
  points: StrokePoint[],
  tolerance: number,
): StrokePoint[] {
  if (points.length <= 2) return [...points]
  const keep = new Uint8Array(points.length)
  keep[0] = 1
  keep[points.length - 1] = 1
  const stack: Array<[number, number]> = [[0, points.length - 1]]
  while (stack.length > 0) {
    const [start, end] = stack.pop()!
    if (end - start < 2) continue
    const a = points[start]!
    const b = points[end]!
    let maxDist = -1
    let maxIndex = -1
    for (let i = start + 1; i < end; i += 1) {
      const d = perpendicularDistance(points[i]!, a, b)
      if (d > maxDist) {
        maxDist = d
        maxIndex = i
      }
    }
    if (maxIndex >= 0 && maxDist > tolerance) {
      keep[maxIndex] = 1
      stack.push([start, maxIndex], [maxIndex, end])
    }
  }
  return points.filter((_, i) => keep[i] === 1)
}

function perpendicularDistance(
  p: StrokePoint,
  a: StrokePoint,
  b: StrokePoint,
): number {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const length2 = abx * abx + aby * aby
  if (length2 === 0) return Math.hypot(p.x - a.x, p.y - a.y)
  return Math.abs(abx * (a.y - p.y) - aby * (a.x - p.x)) / Math.sqrt(length2)
}

/**
 * Subdivide a polyline through Catmull-Rom splines: 3 sub-samples per
 * segment; open chains clamp neighbor samples to their endpoints, closed
 * ones wrap. Same control-point construction family as trace.ts
 * smoothContour (k = strength/6). Deterministic; returns polyline points.
 */
export function catmullRomOpenSampled(
  points: StrokePoint[],
  closed: boolean,
  strength: number,
): StrokePoint[] {
  const pts = dedupePoints(points)
  const n = pts.length
  if (n < 3) return pts
  const k = strength / 6
  const sample = (i: number): StrokePoint => {
    if (closed) return pts[((i % n) + n) % n]!
    return pts[Math.max(0, Math.min(n - 1, i))]!
  }
  const out: StrokePoint[] = []
  const segmentCount = closed ? n : n - 1
  for (let i = 0; i < segmentCount; i += 1) {
    const p0 = sample(i - 1)
    const p1 = sample(i)
    const p2 = sample(i + 1)
    const p3 = sample(i + 2)
    for (let s = 0; s <= 3; s += 1) {
      const t = s / 3
      out.push(s === 0 ? p1 : catmullPoint(p0, p1, p2, p3, t, k))
    }
  }
  if (closed) out.push(pts[0]!)
  else out.push(pts[n - 1]!)
  return dedupePoints(out)
}

function catmullPoint(
  p0: StrokePoint,
  p1: StrokePoint,
  p2: StrokePoint,
  p3: StrokePoint,
  t: number,
  k: number,
): StrokePoint {
  const c1x = p1.x + (p2.x - p0.x) * k
  const c1y = p1.y + (p2.y - p0.y) * k
  const c2x = p2.x - (p3.x - p1.x) * k
  const c2y = p2.y - (p3.y - p1.y) * k
  const mt = 1 - t
  const mt2 = mt * mt
  const t2 = t * t
  return {
    x: mt2 * mt * p1.x + 3 * mt2 * t * c1x + 3 * mt * t2 * c2x + t2 * t * p2.x,
    y: mt2 * mt * p1.y + 3 * mt2 * t * c1y + 3 * mt * t2 * c2y + t2 * t * p2.y,
  }
}

function dedupePoints(points: StrokePoint[]): StrokePoint[] {
  const out: StrokePoint[] = []
  for (const p of points) {
    const prev = out[out.length - 1]
    if (prev && Math.abs(prev.x - p.x) < 1e-9 && Math.abs(prev.y - p.y) < 1e-9) continue
    out.push(p)
  }
  return out
}

// --- public entry ----------------------------------------------------------

/**
 * Extract single-line stroke polylines from a thresholded glyph bitmap.
 * Deterministic: identical bitmap + options produce identical strokes.
 */
export function traceStrokeCenterlines(
  bitmap: TraceBitmap,
  options: Partial<StrokeOptions> = {},
): StrokeTrace {
  const opts: StrokeOptions = { ...DEFAULT_STROKE_OPTIONS, ...options }
  const width = bitmap.width
  const height = bitmap.height
  const data = bitmap.data

  const binary = new Uint8Array(width * height)
  for (let i = 0; i < binary.length; i += 1) {
    binary[i] = data[i]! >= opts.threshold ? 1 : 0
  }

  const skeleton = skeletonizeZhangSuen(binary, width, height)
  suppressStaircases(skeleton, width, height)

  const stats: StrokeStats = {
    skeletonPixels: 0,
    junctions: 0,
    spursTotal: 0,
    spursPruned: 0,
    strokes: 0,
  }
  for (const value of skeleton) {
    if (value === 1) stats.skeletonPixels += 1
  }
  if (stats.skeletonPixels === 0) {
    return { strokes: [], stats }
  }

  const spurResult = pruneSpurs(skeleton, width, height, opts.minSpurLengthPx)
  stats.spursTotal = spurResult.total
  stats.spursPruned = spurResult.pruned

  const counts = neighborCounts(skeleton, width, height)
  for (const count of counts) {
    if (count >= 3) stats.junctions += 1
  }

  const clusters = buildJunctionClusters(skeleton, counts, width, height)
  const chains = extractChains(skeleton, width, height, counts, clusters)
  const assembled = assembleStrokes(chains, width, clusters)
  const strokes = assembled
    .map((run) => runToStroke(run, width, opts))
    .filter((stroke) => stroke.points.length >= 2)
  const ordered = orderStrokesForTravel(strokes)
  stats.strokes = ordered.length
  return { strokes: ordered, stats }
}

function runToStroke(
  run: { pixels: number[]; closed: boolean },
  width: number,
  opts: StrokeOptions,
): StrokePath {
  const points: StrokePoint[] = run.pixels.map((pixel) => ({
    x: pixel % width,
    y: Math.floor(pixel / width),
  }))
  if (points.length === 1) {
    // single-pixel dot: degenerate 2-point run (engine drops <2-point strokes)
    const p = points[0]!
    return { points: [p, { ...p }], closed: false }
  }
  if (run.closed) {
    // closed cycle: RDP on the ring (append the closing point, then drop it)
    const ring = simplifyOpenPolyline([...points, points[0]!], opts.simplifyTolerancePx)
    const simplified = ring.length >= 2 ? ring.slice(0, -1) : ring
    return {
      points: opts.smoothing > 0 && simplified.length >= 3
        ? dedupePoints(catmullRomOpenSampled(simplified, true, opts.smoothing))
        : dedupePoints(simplified),
      closed: true,
    }
  }
  const simplified = simplifyOpenPolyline(points, opts.simplifyTolerancePx)
  const smoothed = opts.smoothing > 0 && simplified.length >= 3
    ? catmullRomOpenSampled(simplified, false, opts.smoothing)
    : simplified
  return { points: dedupePoints(smoothed), closed: false }
}

/**
 * Greedy minimal-travel ordering across strokes (bitmap-level analogue of
 * the plotter engine's optimizeTravel): from the previous stroke's far end
 * pick the nearest next stroke end, reversing when that is closer; exact
 * ties keep the earlier stroke and its original direction.
 */
function orderStrokesForTravel(strokes: StrokePath[]): StrokePath[] {
  const remaining: Array<{ points: StrokePoint[]; closed: boolean }> =
    strokes.map((stroke) => ({ points: stroke.points.slice(), closed: stroke.closed }))
  const ordered: Array<{ points: StrokePoint[]; closed: boolean }> = []
  let cursor: StrokePoint | null = null
  while (remaining.length > 0) {
    let bestIndex = 0
    let bestReverse = false
    let bestDistance = Number.POSITIVE_INFINITY
    for (let i = 0; i < remaining.length; i += 1) {
      const points = remaining[i]!.points
      const first = points[0]!
      const last = points[points.length - 1]!
      if (cursor) {
        const startDistance = distance(cursor, first)
        const endDistance = distance(cursor, last)
        if (startDistance < bestDistance) {
          bestDistance = startDistance
          bestIndex = i
          bestReverse = false
        }
        if (endDistance < bestDistance) {
          bestDistance = endDistance
          bestIndex = i
          bestReverse = true
        }
      }
    }
    const picked = remaining.splice(bestIndex, 1)[0]!
    const strokePoints: StrokePoint[] = cursor && bestReverse
      ? picked.points.slice().reverse()
      : picked.points.slice()
    ordered.push({ points: strokePoints, closed: picked.closed })
    cursor = strokePoints[strokePoints.length - 1] ?? cursor
  }
  return ordered
}

function distance(a: StrokePoint, b: StrokePoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y)
}
