/**
 * Entity → SVG element data conversion. Pure functions: geometry (drawing mm,
 * y-up) in, absolute SVG d-strings / element props out. Uses ONLY coords.ts
 * transforms; no private ad-hoc math.
 */
import type {
  Entity,
  Geometry,
  Layer,
} from '../../api/types'
import { mmToSvg, type ViewTransform } from './coords'
import { arcPoint, arcSweep } from './selection'

export const DEFAULT_STROKE_COLOR = '#2563eb'

const LAYER_COLORS: Record<string, string> = {
  main: '#2563eb',
  hidden: '#a16207',
  centerline: '#dc2626',
  construction: '#6b7280',
  hatch: '#0d9488',
  annotation: '#7c3aed',
}

export function strokeColorFor(entity: Entity, layerById: Map<string, Layer>): string {
  return entity.stroke?.color ?? (entity.layerId ? LAYER_COLORS[layerById.get(entity.layerId)?.kind ?? ''] : undefined) ?? DEFAULT_STROKE_COLOR
}

export function dashArrayFor(dash: string | undefined, strokeWidthMm: number, scale: number): string {
  const width = Math.max(strokeWidthMm * scale, 0.5)
  switch (dash) {
    case 'dash':
      return `${width * 3} ${width * 2}`
    case 'dashdot':
      return `${width * 3} ${width} ${width / 2} ${width}`
    case 'dot':
      return `${width / 2} ${width}`
    default:
      return 'none'
  }
}

/** Numeric stroke width in SVG px, never thinner than 0.5px hairline. */
export function strokeWidthPx(entity: Entity, scale: number): number {
  return Math.max((entity.stroke?.width ?? 0.35) * scale, 0.5)
}

function P(xMm: number, yMm: number, t: ViewTransform): { x: number; y: number } {
  return mmToSvg(xMm, yMm, t)
}

const fmt = (value: number): string => Number(value.toFixed(3)).toString()

/** Render an arc as an SVG A-command path (mm space, y-up → svg y-down). */
export function arcPathD(g: Extract<Geometry, { type: 'arc' }>, t: ViewTransform): string | null {
  if (!(g.r > 0)) {
    return null
  }
  const start = arcPoint(g.cx, g.cy, g.r, g.startAngleDeg)
  const end = arcPoint(g.cx, g.cy, g.r, g.endAngleDeg)
  const sweepDeg = arcSweep(g.startAngleDeg, g.endAngleDeg, g.direction)
  const largeArc = sweepDeg > 180 ? 1 : 0
  // mm-ccw traversals are visually ccw on screen → SVG sweep-flag 0
  // (SVG sweep-flag 1 draws the "positive-angle" clockwise direction).
  const sweepFlag = g.direction === 'ccw' ? 0 : 1
  const startPx = P(start.x, start.y, t)
  const endPx = P(end.x, end.y, t)
  return `M ${fmt(startPx.x)} ${fmt(startPx.y)} A ${fmt(g.r * t.scale)} ${fmt(g.r * t.scale)} 0 ${largeArc} ${sweepFlag} ${fmt(endPx.x)} ${fmt(endPx.y)}`
}

/** Polyline/spline path through mm point pairs. */
export function polylinePathD(points: number[][], t: ViewTransform, closed = false): string | null {
  if (points.length < 2) {
    return null
  }
  const segments = points.map((p) => {
    const px = P(p[0], p[1], t)
    return `${fmt(px.x)} ${fmt(px.y)}`
  })
  const d = `M ${segments.join(' L ')}`
  return closed ? `${d} Z` : d
}

export interface RenderedEntity {
  entity: Entity
  kind: 'path' | 'circle' | 'ellipse' | 'point' | 'text'
  /** Path data for path-kind entities. */
  d?: string
  /** Element props (cx/cy/r etc.) for circle/ellipse; x/y for point; x/y/text for text. */
  props?: Record<string, number | string>
  strokeColor: string
  strokeWidth: number
  dashArray: string
  label?: string
}

/** Convert one entity into drawable SVG data for the current transform. */
export function renderEntity(entity: Entity, t: ViewTransform, layerById: Map<string, Layer>): RenderedEntity | null {
  const geometry = entity.geometry
  const strokeColor = strokeColorFor(entity, layerById)
  const strokeWidth = strokeWidthPx(entity, t.scale)
  const dashArray = dashArrayFor(entity.stroke?.dash ?? 'solid', entity.stroke?.width ?? 0.35, t.scale)
  const base = { entity, strokeColor, strokeWidth, dashArray }

  switch (geometry.type) {
    case 'point': {
      const px = P(geometry.x, geometry.y, t)
      return { ...base, kind: 'point', props: { cx: fmt(px.x), cy: fmt(px.y), r: fmt(Math.max(strokeWidth * 1.5, 2)) } }
    }
    case 'line': {
      const a = P(geometry.x1, geometry.y1, t)
      const b = P(geometry.x2, geometry.y2, t)
      return { ...base, kind: 'path', d: `M ${fmt(a.x)} ${fmt(a.y)} L ${fmt(b.x)} ${fmt(b.y)}` }
    }
    case 'polyline':
    case 'spline':
      return { ...base, kind: 'path', d: polylinePathD(geometry.points, t, geometry.type === 'spline' && geometry.closed) ?? undefined }
    case 'arc':
      return { ...base, kind: 'path', d: arcPathD(geometry, t) ?? undefined }
    case 'circle': {
      const c = P(geometry.cx, geometry.cy, t)
      return {
        ...base,
        kind: 'circle',
        props: { cx: fmt(c.x), cy: fmt(c.y), r: fmt(Math.max(geometry.r * t.scale, 0.5)) },
      }
    }
    case 'ellipse': {
      const c = P(geometry.cx, geometry.cy, t)
      return {
        ...base,
        kind: 'ellipse',
        props: {
          cx: fmt(c.x),
          cy: fmt(c.y),
          rx: fmt(Math.max(geometry.rx * t.scale, 0.5)),
          ry: fmt(Math.max(geometry.ry * t.scale, 0.5)),
          transform: `rotate(${fmt(-(geometry.rotationDeg ?? 0))} ${fmt(c.x)} ${fmt(c.y)})`,
        },
      }
    }
    case 'text': {
      const px = P(geometry.x, geometry.y, t)
      return {
        ...base,
        kind: 'text',
        props: {
          x: fmt(px.x),
          y: fmt(px.y),
          fontSize: fmt(Math.max((geometry.heightMm ?? 3.5) * t.scale, 1)),
          transform: geometry.rotationDeg ? `rotate(${fmt(-geometry.rotationDeg)} ${fmt(px.x)} ${fmt(px.y)})` : '',
        },
        label: geometry.text ?? '',
      }
    }
    default:
      return null
  }
}
