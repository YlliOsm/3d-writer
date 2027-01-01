/**
 * Overlay layers rendered inside the viewport SVG for the F2 tools: drag/draw
 * preview ghosts (dashed orange), the snap marker, the editing grid and the
 * difference-overlay (compare-overlay residuals) highlighting.
 */
import type { Entity, Layer } from '../../api/types'
import { useToolsStore } from '../../plotforge-state/toolsStore'
import { mmToSvg, type ViewTransform } from '../viewport/coords'
import { renderEntity } from '../viewport/entities'
import { snapMarkerLabel, type SnapCandidate } from '../snapping'

const PREVIEW_COLOR = '#f97316'
const DEVIATION_COLOR = '#dc2626'

/** Dashed ghost shapes for in-progress tool interactions. */
export function ToolPreviewLayer({
  previewEntities,
  layers,
  transform,
}: {
  previewEntities: Entity[]
  layers: Layer[]
  transform: ViewTransform | null
}): React.JSX.Element | null {
  const layerById = new Map(layers.map((layer) => [layer.id, layer]))
  if (!transform || previewEntities.length === 0) {
    return null
  }
  return (
    <g data-testid="tool-preview" pointerEvents="none">
      {previewEntities.map((entity) => {
        const item = renderEntity(entity, transform, layerById)
        if (!item) {
          return null
        }
        const style = {
          fill: 'none',
          stroke: PREVIEW_COLOR,
          strokeWidth: Math.max(item.strokeWidth, 1.5),
          strokeDasharray: '6 4',
          opacity: 0.9,
        }
        if (item.kind === 'path') {
          return <path key={entity.id} d={item.d ?? ''} {...style} />
        }
        if (item.kind === 'circle') {
          return (
            <circle
              key={entity.id}
              cx={num(item.props?.cx)}
              cy={num(item.props?.cy)}
              r={num(item.props?.r)}
              {...style}
            />
          )
        }
        if (item.kind === 'ellipse') {
          return (
            <ellipse
              key={entity.id}
              cx={num(item.props?.cx)}
              cy={num(item.props?.cy)}
              rx={num(item.props?.rx)}
              ry={num(item.props?.ry)}
              transform={strOrUndefined(item.props?.transform)}
              {...style}
            />
          )
        }
        return null
      })}
    </g>
  )
}

/** Visual snap marker: square + label (green); tangency gets its own look. */
export function SnapMarker({ marker, transform }: { marker: SnapCandidate | null; transform: ViewTransform | null }): React.JSX.Element | null {
  if (!marker || !transform) {
    return null
  }
  const p = mmToSvg(marker.x, marker.y, transform)
  if (marker.kind === 'tangency') {
    // distinct from endpoint/center snaps: dashed violet circle + label
    return (
      <g data-testid="snap-marker" data-snap-kind="tangency" pointerEvents="none">
        <circle cx={p.x} cy={p.y} r={7} fill="none" stroke="#9333ea" strokeWidth={1.5} strokeDasharray="3 2" />
        <circle cx={p.x} cy={p.y} r={1.5} fill="#9333ea" />
        <text x={p.x + 10} y={p.y - 8} fontSize={10} fill="#9333ea" stroke="none">
          {snapMarkerLabel(marker.kind)}
        </text>
      </g>
    )
  }
  const size = 5
  return (
    <g data-testid="snap-marker" data-snap-kind={marker.kind} pointerEvents="none">
      <rect
        x={p.x - size}
        y={p.y - size}
        width={size * 2}
        height={size * 2}
        fill="none"
        stroke="#16a34a"
        strokeWidth={1.5}
      />
      <text x={p.x + size + 3} y={p.y - size - 2} fontSize={10} fill="#16a34a" stroke="none">
        {snapMarkerLabel(marker.kind)}
      </text>
    </g>
  )
}

/** Light mm grid across the page (edit-visibility only; never exported). */
export function GridOverlay({
  pageWidthMm,
  pageHeightMm,
  spacingMm,
  transform,
}: {
  pageWidthMm: number
  pageHeightMm: number
  spacingMm: number
  transform: ViewTransform | null
}): React.JSX.Element | null {
  if (!transform || spacingMm <= 0) {
    return null
  }
  const verticals: number[] = []
  for (let x = 0; x <= pageWidthMm + 1e-9; x += spacingMm) {
    verticals.push(x)
  }
  const horizontals: number[] = []
  for (let y = 0; y <= pageHeightMm + 1e-9; y += spacingMm) {
    horizontals.push(y)
  }
  return (
    <g data-testid="grid-overlay" pointerEvents="none" stroke="#e2e8f0" strokeWidth={0.5}>
      {verticals.map((x) => {
        const a = mmToSvg(x, 0, transform)
        const b = mmToSvg(x, pageHeightMm, transform)
        return <line key={`v${x}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
      })}
      {horizontals.map((y) => {
        const a = mmToSvg(0, y, transform)
        const b = mmToSvg(pageWidthMm, y, transform)
        return <line key={`h${y}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
      })}
    </g>
  )
}

/**
 * Difference overlay (SPEC S9): red ghost strokes over entities whose
 * compare-overlay residual exceeds the tolerance; list markers come from the
 * review panel reading the same store slice.
 */
export function DeviationLayer({
  entities,
  layers,
  transform,
}: {
  entities: Entity[]
  layers: Layer[]
  transform: ViewTransform | null
}): React.JSX.Element | null {
  const deviations = useToolsStore((state) => state.deviations)
  const layerById = new Map(layers.map((layer) => [layer.id, layer]))
  if (!transform || !deviations) {
    return null
  }
  const flagged = entities.filter((entity) => deviations[entity.id]?.exceedsTolerance)
  if (flagged.length === 0) {
    return null
  }
  return (
    <g data-testid="deviation-overlay" pointerEvents="none">
      {flagged.map((entity) => {
        const item = renderEntity(entity, transform, layerById)
        if (!item) {
          return null
        }
        const style = {
          fill: 'none',
          stroke: DEVIATION_COLOR,
          strokeWidth: Math.max(item.strokeWidth + 1.5, 2.5),
          opacity: 0.85,
        }
        if (item.kind === 'path') {
          return <path key={entity.id} d={item.d ?? ''} {...style} />
        }
        if (item.kind === 'circle') {
          return (
            <circle key={entity.id} cx={num(item.props?.cx)} cy={num(item.props?.cy)} r={num(item.props?.r)} {...style} />
          )
        }
        return null
      })}
    </g>
  )
}

function num(value: number | string | undefined): number {
  return typeof value === 'number' ? value : Number.parseFloat(String(value ?? 0)) || 0
}

function strOrUndefined(value: number | string | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
