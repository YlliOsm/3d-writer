/**
 * Editor viewport: raster underlay + SVG vector overlay, pan/zoom/fit and
 * pointer selection (S9 overlay behavior subset for lane F1 — snapping and
 * editing tools arrive with lane F2).
 *
 * All coordinate transformations go through ./coords.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { Entity, Layer, SourcePage } from '../../api/types'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import { isLayerShown, useEditorStore, type OverlayMode } from '../../plotforge-state/editorStore'
import { DeviationLayer, GridOverlay, SnapMarker, ToolPreviewLayer } from '../tools/ToolOverlays'
import { useToolController } from '../tools/useToolController'
import {
  clampScale,
  createFitTransform,
  mmToSvg,
  rasterCalibration,
  rasterSvgPlacement,
  svgToMm,
  type ViewTransform,
} from './coords'
import { renderEntity } from './entities'
import { pickEntity } from './selection'

const WHEEL_ZOOM_FACTOR = 1.1
const PAN_DRAG_THRESHOLD_PX = 4

export interface EditorViewportProps {
  entities: Entity[]
  layers: Layer[]
  /** Document source page for the raster underlay (null → no raster). */
  page: SourcePage | null
  /** Resolved preview URL for the raster underlay (already absolute). */
  rasterUrl: string | null
  /** F2 document editor session (tools commit through its optimistic PUT). */
  editor?: DocumentEditor | null
}

export function EditorViewport({ entities, layers, page, rasterUrl, editor }: EditorViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [viewSize, setViewSize] = useState({ width: 0, height: 0 })
  /** User pan/zoom state; null = the derived fit transform applies. */
  const [override, setOverride] = useState<ViewTransform | null>(null)
  const transformRef = useRef<ViewTransform | null>(null)

  const overlayMode = useEditorStore((state) => state.overlayMode)
  const rasterOpacity = useEditorStore((state) => state.rasterOpacity)
  const layerVisibility = useEditorStore((state) => state.layerVisibility)
  const selectedEntityIds = useEditorStore((state) => state.selectedEntityIds)
  const setSelectedEntity = useEditorStore((state) => state.setSelectedEntity)
  const clearSelection = useEditorStore((state) => state.clearSelection)

  // Measure the available viewport (rAF-batched ResizeObserver).
  useEffect(() => {
    const element = containerRef.current
    if (!element) {
      return
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) {
        setViewSize((current) =>
          Math.abs(current.width - rect.width) < 0.5 && Math.abs(current.height - rect.height) < 0.5
            ? current
            : { width: rect.width, height: rect.height },
        )
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const pageWidthMm = page ? page.calibration?.scaleMmPerPx != null
    ? page.rasterDims.w * page.calibration.scaleMmPerPx
    : 297 : 297
  const pageHeightMm = page ? page.calibration?.scaleMmPerPx != null
    ? page.rasterDims.h * page.calibration.scaleMmPerPx
    : 210 : 210

  // Fit is DERIVED (override ?? fit): no setState in an effect is needed —
  // the fit recomputes automatically whenever the page/viewport sizes change.
  const fit = createFitTransform(pageWidthMm, pageHeightMm, viewSize.width, viewSize.height)
  const transform = override ?? fit

  // Mirror the derived transform for imperative consumers (wheel handler).
  useEffect(() => {
    transformRef.current = transform
  }, [transform])

  // F2 tools: pointer routing through the active tool (select/move/handle-drag
  // with snapping, add-line/circle/arc drag creation).
  const tool = useToolController({
    entities,
    layers,
    scale: transform ? transform.scale : null,
    editor: editor ?? null,
  })

  const fitToPage = useCallback(() => {
    setOverride(null)
  }, [])

  const applyZoom = useCallback(
    (current: ViewTransform, factor: number, anchor?: { x: number; y: number }): ViewTransform => {
      const next = zoomTransform(current, factor)
      if (!anchor) {
        return next
      }
      const rect = containerRef.current?.getBoundingClientRect()
      const svgX = anchor.x - (rect?.left ?? 0)
      const svgY = anchor.y - (rect?.top ?? 0)
      const effective = next.scale / current.scale
      return {
        ...next,
        tx: svgX - (svgX - current.tx) * effective,
        ty: svgY - (svgY - current.ty) * effective,
      }
    },
    [],
  )

  const zoomBy = useCallback(
    (factor: number) => {
      const current = transformRef.current
      if (!current) {
        return
      }
      setOverride(applyZoom(current, factor))
    },
    [applyZoom],
  )

  // Wheel zoom (plain wheel zooms like the 3d-writer preview does).
  useEffect(() => {
    const element = containerRef.current
    if (!element) {
      return
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const current = transformRef.current
      if (!current) {
        return
      }
      const rect = element.getBoundingClientRect()
      const factor = Math.pow(WHEEL_ZOOM_FACTOR, -event.deltaY / 100)
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      setOverride(applyZoom(current, factor, anchor))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [applyZoom])

  // Pan drag with pointer; click (no drag) = selection hit-test. When the F2
  // tool layer claims the pointer (draw/handle/move drag) the pan is skipped.
  const dragState = useRef<{ startX: number; startY: number; origin: ViewTransform; moved: boolean } | null>(null)

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!transform || event.button !== 0) {
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    const rect = containerRef.current?.getBoundingClientRect()
    const mmPoint = rect
      ? svgToMm(event.clientX - rect.left, event.clientY - rect.top, transform)
      : null
    if (mmPoint && tool.handlePointerDown(mmPoint, event)) {
      dragState.current = null
      return
    }
    dragState.current = { startX: event.clientX, startY: event.clientY, origin: transform, moved: false }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!transform) {
      return
    }
    const rect = containerRef.current?.getBoundingClientRect()
    const mmPoint = rect
      ? svgToMm(event.clientX - rect.left, event.clientY - rect.top, transform)
      : null
    if (mmPoint && tool.handlePointerMove(mmPoint, event)) {
      return
    }
    if (mmPoint) {
      tool.hover(mmPoint)
    }
    const drag = dragState.current
    if (!drag) {
      return
    }
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < PAN_DRAG_THRESHOLD_PX) {
      return
    }
    drag.moved = true
    setOverride({ ...drag.origin, tx: drag.origin.tx + dx, ty: drag.origin.ty + dy })
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!transform) {
      return
    }
    const rect = containerRef.current?.getBoundingClientRect()
    const mmPoint = rect
      ? svgToMm(event.clientX - rect.left, event.clientY - rect.top, transform)
      : null
    if (mmPoint && tool.handlePointerUp(mmPoint, event)) {
      dragState.current = null
      return
    }
    const drag = dragState.current
    dragState.current = null
    if (!drag || drag.moved) {
      return
    }
    if (!mmPoint) {
      return
    }
    const pointPx = mmPoint
    const toleranceMm = HIT_TOLERANCE_PX / transform.scale
    const hit = pickEntity(viewEntities(), pointPx.x, pointPx.y, toleranceMm)
    if (hit) {
      setSelectedEntity([hit.entity.id])
    } else {
      clearSelection()
    }
    function viewEntities(): Entity[] {
      return entities.filter((entity) => {
        const layer = layerById.get(entity.layerId ?? '')
        return !layer || isLayerShownRaw(layer)
      })
    }
    function isLayerShownRaw(layer: Layer): boolean {
      const override = layerVisibility[layer.id]
      return override ?? layer.visible
    }
  }

  const layerById = new Map(layers.map((layer) => [layer.id, layer]))

  // Recomputed per render — entity counts here are prototype-scale; the memo
  // layer is deliberately dropped so React Compiler can optimize freely.
  const rendered = overlayMode === 'source-only'
    ? []
    : entities
        .filter((entity) => {
          const layer = entity.layerId ? layerById.get(entity.layerId) : undefined
          if (layer && !isLayerShown({ layerVisibility }, layer.id, layer.visible)) {
            return false
          }
          return true
        })
        .map((entity) => (transform ? renderEntity(entity, transform, layerById) : null))
        .filter((item): item is NonNullable<typeof item> => item != null)

  const selectedSet = useMemo(() => new Set(selectedEntityIds), [selectedEntityIds])

  const raster = useMemo(() => {
    if (!page || !transform) {
      return null
    }
    const cal = rasterCalibration(page)
    if (!cal) {
      return null
    }
    return { cal, placement: rasterSvgPlacement(cal, transform) }
  }, [page, transform])

  const transformState = transform
  const showRaster = raster && rasterUrl !== null && overlayMode !== 'vector-only'

  return (
    <div className="viewport-shell" data-overlay-mode={overlayMode}>
      <div className="viewport-toolbar">
        <button type="button" onClick={fitToPage} disabled={!transformState}>
          Fit page
        </button>
        <button type="button" onClick={() => zoomBy(WHEEL_ZOOM_FACTOR)} disabled={!transformState}>
          Zoom +
        </button>
        <button type="button" onClick={() => zoomBy(1 / WHEEL_ZOOM_FACTOR)} disabled={!transformState}>
          Zoom −
        </button>
        <OverlayModeSelect />
        <span className="viewport-zoom-label" aria-live="polite">
          {transformState ? `${Math.round(transformState.scale * 100 * 25.4) / 100}× (${transformState.scale.toFixed(3)} px/mm)` : '—'}
        </span>
      </div>
      <div
        ref={containerRef}
        className="viewport-canvas"
        role="application"
        aria-label="TraceForge drawing viewport"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        {transformState ? (
          <svg
            className="viewport-svg"
            width={viewSize.width}
            height={viewSize.height}
            xmlns="http://www.w3.org/2000/svg"
          >
            {/* page frame (drawing space ground truth) */}
            {(() => {
              const bl = mmToSvg(0, 0, transformState)
              const tr = mmToSvg(pageWidthMm, pageHeightMm, transformState)
              return (
                <rect
                  x={bl.x}
                  y={tr.y}
                  width={tr.x - bl.x}
                  height={bl.y - tr.y}
                  fill="var(--viewport-page-bg, #ffffff)"
                  stroke="var(--viewport-page-border, #cbd5e1)"
                />
              )
            })()}
            {tool.showGrid ? (
              <GridOverlay
                pageWidthMm={pageWidthMm}
                pageHeightMm={pageHeightMm}
                spacingMm={tool.gridSpacingMm}
                transform={transformState}
              />
            ) : null}
            {showRaster && raster && rasterUrl ? (
              <image
                href={rasterUrl}
                x={raster.placement.x}
                y={raster.placement.y}
                width={raster.placement.width}
                height={raster.placement.height}
                opacity={overlayMode === 'source-only' ? 1 : rasterOpacity}
                preserveAspectRatio="none"
                data-testid="raster-underlay"
              />
            ) : null}
            <g data-testid="vector-overlay">
              {rendered.map((item) =>
                item.kind === 'path' ? (
                  <path
                    key={item.entity.id}
                    d={item.d ?? ''}
                    fill="none"
                    stroke={item.strokeColor}
                    strokeWidth={item.strokeWidth}
                    strokeDasharray={item.dashArray}
                    opacity={entityOpacity(item.entity)}
                    data-entity-id={item.entity.id}
                    aria-hidden="true"
                  />
                ) : item.kind === 'circle' ? (
                  <circle
                    key={item.entity.id}
                    cx={num(item.props?.cx)}
                    cy={num(item.props?.cy)}
                    r={num(item.props?.r)}
                    fill="none"
                    stroke={item.strokeColor}
                    strokeWidth={item.strokeWidth}
                    strokeDasharray={item.dashArray}
                    opacity={entityOpacity(item.entity)}
                    transform={str(item.props?.transform)}
                    data-entity-id={item.entity.id}
                    aria-hidden="true"
                  />
                ) : item.kind === 'ellipse' ? (
                  <ellipse
                    key={item.entity.id}
                    cx={num(item.props?.cx)}
                    cy={num(item.props?.cy)}
                    rx={num(item.props?.rx)}
                    ry={num(item.props?.ry)}
                    fill="none"
                    stroke={item.strokeColor}
                    strokeWidth={item.strokeWidth}
                    strokeDasharray={item.dashArray}
                    opacity={entityOpacity(item.entity)}
                    transform={str(item.props?.transform)}
                    data-entity-id={item.entity.id}
                    aria-hidden="true"
                  />
                ) : item.kind === 'point' ? (
                  <path
                    key={item.entity.id}
                    d={pointCrossPath(num(item.props?.cx), num(item.props?.cy), 4)}
                    fill="none"
                    stroke={item.strokeColor}
                    strokeWidth={1.5}
                    opacity={entityOpacity(item.entity)}
                    data-entity-id={item.entity.id}
                    aria-hidden="true"
                  />
                ) : (
                  <text
                    key={item.entity.id}
                    x={num(item.props?.x)}
                    y={num(item.props?.y)}
                    fontSize={num(item.props?.fontSize)}
                    fill={item.strokeColor}
                    stroke="none"
                    transform={str(item.props?.transform)}
                    opacity={entityOpacity(item.entity)}
                    data-entity-id={item.entity.id}
                    aria-hidden="true"
                  >
                    {item.label}
                  </text>
                ),
              )}
              {/* selection highlights (svg-space outline pass) */}
              {[...selectedSet].map((id) =>
                rendered
                  .filter((item) => item.entity.id === id)
                  .map((item) =>
                    item.kind === 'path' ? (
                      <path
                        key={`sel-${id}`}
                        d={item.d ?? ''}
                        fill="none"
                        stroke="#f97316"
                        strokeWidth={Math.max(item.strokeWidth + 3, 5)}
                        strokeOpacity={0.8}
                        pointerEvents="none"
                      />
                    ) : item.kind === 'circle' ? (
                      <circle
                        key={`sel-${id}`}
                        cx={num(item.props?.cx)}
                        cy={num(item.props?.cy)}
                        r={num(item.props?.r)}
                        fill="none"
                        stroke="#f97316"
                        strokeWidth={4}
                        strokeOpacity={0.8}
                        pointerEvents="none"
                      />
                    ) : null,
                  ),
              )}
              {/* F2 overlays: difference highlighting, tool preview, snap marker */}
              <DeviationLayer entities={entities} layers={layers} transform={transformState} />
              <ToolPreviewLayer previewEntities={tool.previewEntities} layers={layers} transform={transformState} />
              <SnapMarker marker={tool.snapMarker} transform={transformState} />
            </g>
          </svg>
        ) : (
          <p className="viewport-empty">Initializing viewport…</p>
        )}
      </div>
      <RasterOpacitySlider />
    </div>
  )
}

const HIT_TOLERANCE_PX = 8

/** Small SVG-space cross for point entities (SPEC §7 construction points). */
function pointCrossPath(cx: number, cy: number, size: number): string {
  return `M ${cx - size} ${cy} H ${cx + size} M ${cx} ${cy - size} V ${cy + size}`
}

function entityOpacity(entity: Entity): number {
  if (entity.reviewStatus === 'rejected') {
    return 0.25
  }
  return 1
}

function num(value: number | string | undefined): number {
  return typeof value === 'number' ? value : Number.parseFloat(String(value ?? 0)) || 0
}

function str(value: number | string | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function zoomTransform(current: ViewTransform, factor: number): ViewTransform {
  return { ...current, scale: clampScale(current.scale * factor) }
}

function OverlayModeSelect() {
  const overlayMode = useEditorStore((state) => state.overlayMode)
  const setOverlayMode = useEditorStore((state) => state.setOverlayMode)
  return (
    <label className="viewport-overlay-mode">
      <span className="hidden-visually">Overlay</span>
      <select
        value={overlayMode}
        onChange={(event) => setOverlayMode(event.target.value as OverlayMode)}
        aria-label="Overlay mode"
      >
        <option value="full">Full (raster + vectors)</option>
        <option value="vector-only">Vector only</option>
        <option value="source-only">Source only</option>
      </select>
    </label>
  )
}

function RasterOpacitySlider() {
  const rasterOpacity = useEditorStore((state) => state.rasterOpacity)
  const setRasterOpacity = useEditorStore((state) => state.setRasterOpacity)
  const overlayMode = useEditorStore((state) => state.overlayMode)
  return (
    <label className="raster-opacity-slider" style={{ visibility: overlayMode === 'vector-only' ? 'hidden' : 'visible' }}>
      <span>Source opacity</span>
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={rasterOpacity}
        onChange={(event) => setRasterOpacity(Number(event.target.value))}
        aria-label="Raster underlay opacity"
      />
      <output>{Math.round(rasterOpacity * 100)}%</output>
    </label>
  )
}
