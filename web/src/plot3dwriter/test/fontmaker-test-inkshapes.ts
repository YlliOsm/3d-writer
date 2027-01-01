// Shared synthetic ink-shape predicates for the FontMaker font-suite tests.
// All predicates take bitmap coordinates (x, y) and answer "is this pixel ink?".

/** Filled circle (solid disc). */
export function circleInk(cx: number, cy: number, radius: number) {
  return (x: number, y: number): boolean => {
    const dx = x - cx
    const dy = y - cy
    return dx * dx + dy * dy <= radius * radius
  }
}

/** Ring (annulus): disc minus inner hole. Exercisable with includeHoles. */
export function ringInk(cx: number, cy: number, outerRadius: number, innerRadius: number) {
  return (x: number, y: number): boolean => {
    const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy)
    return d2 <= outerRadius * outerRadius && d2 >= innerRadius * innerRadius
  }
}

/**
 * Filled ellipse spanning sample rows rowTop..rowBottom: trimmed extremes
 * land at rows rowTop - 0.5 / rowBottom + 0.5 via marching-squares edge
 * midpoints (the frame probes rely on this).
 */
export function ellipseInk(rows: { top: number; bottom: number }, cx = 29.5, halfWidth = 20) {
  const cy = (rows.top + rows.bottom) / 2 - 0.5
  const halfHeight = (rows.bottom - rows.top) / 2 + 0.5
  return (x: number, y: number): boolean => {
    const dy = (y - cy) / halfHeight
    const dx = (x - cx) / halfWidth
    return dx * dx + dy * dy <= 1
  }
}
