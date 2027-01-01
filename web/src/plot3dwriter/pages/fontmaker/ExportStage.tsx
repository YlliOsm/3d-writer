// Export stage: readiness summary (buildFont.summarizeGlyphReadiness), two
// export actions — 'Download font (.ttf)' (true-glyf TTF via the hand-rolled
// serializer in lib/fontmaker/builder/ttf.ts, W2) and 'Download font (.otf)'
// (CFF-flavored OpenType via buildFont.buildHandwritingFont, sfntVersion
// OTTO). The auto-add-to-library stays a single entry and registers the TTF
// bytes; the .otf button only builds and downloads. Sample-text preview
// renders the LATEST built font bytes on canvas at the baseline with
// opentype.js (it parses both flavors).
// W2-STROKE: when the project writing mode is 'single-line' the readiness
// summary carries an explicit writing-mode note and the sample preview
// STROKES the parsed paths (canvas stroke) instead of filling - degenerate
// zero-area contours carry no fillable region.

import { useEffect, useMemo, useRef, useState } from 'react'

import * as opentype from 'opentype.js'

import { Panel, ActionButton, Field, InfoRow, Toggle } from '../../components/ui'
import {
  buildHandwritingFont,
  buildHandwritingFontTtf,
  summarizeGlyphReadiness,
  writingModeOf,
} from '../../lib/fontmaker/buildFont'
import type { BuiltFont } from '../../lib/fontmaker/buildFont'
import {
  DEFAULT_VARIANT_SEED,
  glyphMapHasMultiVariants,
  pickVariantByPosition,
  saveGlyphMapSidecar,
  substituteLigaturesInText,
} from '../../lib/fontmaker/pua'
import type { FontMakerProject } from '../../lib/fontmaker/types'
import type { GlyphMapInfo } from '../../types'
import { sanitizeFileName } from '../../lib/files'

import { downloadBytes, glyphChipLabel } from './stageUtils'

type ExportStageProps = {
  project: FontMakerProject
  /** App plumbing: registers the built font in the plotter library. */
  onExportedFont: (bytes: ArrayBuffer, name: string) => Promise<FontWrittenResult>
  onStatus: (message: string) => void
}

export type FontWrittenResult = { ok: boolean; source: string; fontId?: string }

const DEFAULT_SAMPLE = 'Hello e! 123'

export function ExportStage({ project, onExportedFont, onStatus }: ExportStageProps) {
  const [sample, setSample] = useState(DEFAULT_SAMPLE)
  const [built, setBuilt] = useState<BuiltFont | null>(null)
  const [randomizedDemo, setRandomizedDemo] = useState(false)
  const [busy, setBusy] = useState(false)
  const [libraryNote, setLibraryNote] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const writingMode = writingModeOf(project)
  const isSingleLine = writingMode === 'single-line'

  const readiness = useMemo(() => summarizeGlyphReadiness(project), [project])
  const hasMultiVariants = useMemo(
    () => (built ? glyphMapHasMultiVariants(built.meta.glyphMap) : false),
    [built],
  )
  // W2-LIGA: built-sidecar ligature list (deterministic order) + the number
  // of ligatures the PROJECT currently defines (info even before a build).
  const ligatureSequences = useMemo(
    () => (built ? Object.keys(built.meta.glyphMap.ligaturePua ?? {}).sort() : []),
    [built],
  )
  const projectLigatureCount = useMemo(
    () => (project.ligatures ?? []).length,
    [project.ligatures],
  )
  const missing = useMemo(
    () => [...new Set([...readiness.primaryMissing])].sort((a, b) => a.codePointAt(0)! - b.codePointAt(0)!),
    [readiness.primaryMissing],
  )
  const flaggedSamples = useMemo(
    () =>
      project.glyphs
        .filter((glyph) => glyph.quality.flags.length > 0)
        .slice(0, 8)
        .map((glyph) => `${glyphChipLabel(glyph.char, glyph.variantIndex)}: ${glyph.quality.flags.join(', ')}`),
    [project.glyphs],
  )

  useEffect(() => {
    if (!built) return
    const canvas = canvasRef.current
    if (!canvas) return
    const context = canvas.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = '#1a1a1a'
    let parsed: opentype.Font
    try {
      parsed = opentype.parse(built.bytes.slice(0))
    } catch {
      context.fillStyle = '#8a1f1f'
      context.font = '14px monospace'
      context.fillText('Built font bytes could not be reparsed for preview.', 8, 24)
      return
    }
    const fontSize = 64
    // W2-LIGA sample demonstration: when the built sidecar carries ligatures,
    // the sample text runs through the SAME longest-match-first substitution
    // the plot engine applies, so typing 'th' renders as the ligature glyph.
    let sampleText = substituteLigaturesInText(sample || '(empty)', built.meta.glyphMap.ligaturePua ?? {})
    if (randomizedDemo) {
      sampleText = randomizeSampleText(sampleText, built.meta.glyphMap, DEFAULT_VARIANT_SEED)
    }
    const path = parsed.getPath(sampleText, 8, Math.round(fontSize * 0.8), fontSize)
    // W2-STROKE: single-line fonts carry degenerate zero-area contours - no
    // fillable ink. Render the strokes (canvas stroke) so the preview shows
    // the pen move; outline projects keep the wave-1 nonzero fill.
    if (isSingleLine) {
      strokePath(context, path)
    } else {
      fillPath(context, path)
    }
  }, [built, sample, randomizedDemo, isSingleLine])

  const buildTtf = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setLibraryNote(null)
    try {
      const font = buildHandwritingFontTtf(project)
      setBuilt(font)
      const written = await onExportedFont(font.bytes, project.name)
      // W2 merge (TTF x RAND): persist the glyphMap sidecar under the generated
      // FontAsset id on the SAME call path that auto-adds the font to the
      // library. The plot engine re-reads it from localStorage when syncing.
      let sidecarNote = ''
      if (written.ok && written.fontId) {
        const sidecar: GlyphMapInfo = { ...font.meta.glyphMap, familyId: written.fontId }
        sidecarNote = saveGlyphMapSidecar(written.fontId, sidecar)
          ? `, ${font.meta.variantGlyphCount} variant glyphs at PUA slots stored as sidecar "3dwriter.fontmaker.glyphmap.${written.fontId}"`
          : ', but the glyphMap sidecar could not be saved, so variant mixing stays disabled for this font'
      }
      setLibraryNote(
        written.ok
          ? `Added to the plotter library as "${font.meta.familyName}" (true-glyf .ttf bytes; source: ${written.source})${sidecarNote}.`
          : 'The font could not be added to the plotter library; the download still succeeded.',
      )
      downloadBytes(
        `${sanitizeFileName(project.name)}.ttf`,
        font.bytes,
        'font/ttf',
      )
      onStatus(
        `Font built (TTF glyf): ${font.meta.glyphCount} glyphs, ${font.meta.missingChars.length} missing. Downloaded ${sanitizeFileName(project.name)}.ttf and registered it in the library.`,
      )
    } catch (error) {
      onStatus(error instanceof Error ? error.message : 'Font building failed.')
    } finally {
      setBusy(false)
    }
  }

  const buildOtf = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setLibraryNote(null)
    try {
      const font = buildHandwritingFont(project)
      setBuilt(font)
      // W2 merge (TTF x RAND): the .ttf build is the library/sidecar path
      // (see buildTtf); the .otf build here is a plain download.
      downloadBytes(
        `${sanitizeFileName(project.name)}.otf`,
        font.bytes,
        'font/otf',
      )
      onStatus(
        `Font built (OpenType CFF/OTTO): ${font.meta.glyphCount} glyphs, ${font.meta.missingChars.length} missing, ${font.meta.variantGlyphCount} variant glyphs embedded. Downloaded ${sanitizeFileName(project.name)}.otf (the .ttf export registers the library entry).`,
      )
    } catch (error) {
      onStatus(error instanceof Error ? error.message : 'Font building failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fontmaker-columns">
      <Panel
        title="Readiness"
        subtitle="Primary variants map at their real codepoints; every scanned extra variant is embedded at a PUA slot (W2-RAND). Missing primaries are reported below; flagged records may still build."
      >
        <div className="info-grid">
          <InfoRow label="Usable glyphs" value={String(readiness.present)} />
          <InfoRow label="Missing primaries" value={String(missing.length)} />
          <InfoRow label="Flagged records" value={String(readiness.flagged)} />
          <InfoRow label="Emitted containers" value=".ttf (glyf, W2) + .otf (CFF/OTTO)" />
          <InfoRow label="Variant glyphs (PUA)" value={busy ? '…' : 'built at export'} />
          <InfoRow
            label="Writing mode"
            value={isSingleLine ? 'single-line (centerline strokes)' : 'outline (filled contours)'}
          />
        </div>
        {isSingleLine ? (
          <p className="fontmaker-note">
            W2-STROKE single-line export: every glyph is one degenerate zero-area contour per
            handwriting stroke (fontTools-verified). The plotter engines collapse those contours to
            one open pen stroke each; notable: sample text plots as pen strokes, not fill.
          </p>
        ) : null}
        {projectLigatureCount > 0 ? (
          <p className="fontmaker-note">
            W2-LIGA: ligatures active: {projectLigatureCount}
            {project.ligatures?.length ? ` (${project.ligatures.map((def) => def.sequence).sort().join(', ')})` : ''}
            &mdash; plot-time substitution via the glyphMap sidecar. Ligature bitmaps come
            from the template scan kit's ligature cells (W3-LIGA-KIT) or from the review stage
            (&ldquo;Set as ligature&rdquo; duplicates of an existing scan).
          </p>
        ) : null}
        {missing.length > 0 ? (
          <p className="fontmaker-warning">
            MISSING (primary without ink): {missing.map((char) => glyphChipLabel(char, 0)).join(' ')} - these map
            into the font with advance 0 unless you scan them.
          </p>
        ) : (
          <p className="empty-state">Every character has an inked primary variant.</p>
        )}
        {flaggedSamples.length > 0 ? (
          <div className="warning-list">
            {flaggedSamples.map((entry) => (
              <p key={entry} className="fontmaker-warning">
                {entry}
              </p>
            ))}
          </div>
        ) : null}
      </Panel>

      <Panel
        title="Build + download"
        subtitle="Traces, winds and places the primary glyphs into the em box using the guide fractions baked into this template."
      >
        <div className="button-row">
          <ActionButton
            label="Download font (.ttf)"
            onClick={() => void buildTtf()}
            disabled={busy || readiness.present === 0}
          />
          <ActionButton
            label="Download font (.otf)"
            onClick={() => void buildOtf()}
            disabled={busy || readiness.present === 0}
          />
        </div>
        {readiness.present === 0 ? (
          <p className="fontmaker-warning">Nothing to build yet - no inked primary variants.</p>
        ) : null}
        {libraryNote ? <p className="fontmaker-note">{libraryNote}</p> : null}
        {built ? (
          <div className="info-grid">
            <InfoRow label="Family" value={built.meta.familyName} />
            <InfoRow label="Glyphs mapped" value={String(built.meta.glyphCount)} />
            <InfoRow label="Variant glyphs" value={String(built.meta.variantGlyphCount)} />
            <InfoRow label="Sidecar format" value={built.meta.variantGlyphCount > 0 ? 'glyphMap v1 (saved at export)' : 'none — no multi-variant chars'} />
            <InfoRow
              label="Ligatures"
              value={ligatureSequences.length > 0
                ? `Ligatures embedded: ${built.meta.ligatureGlyphCount} (sequences: ${ligatureSequences.join(', ')}) — plot-time substitution via sidecar`
                : 'none embedded (no fresh ligature defs with ink)'}
            />
            <InfoRow
              label="Missing chars"
              value={built.meta.missingChars.length === 0 ? 'none' : built.meta.missingChars.join(' ')}
            />
          </div>
        ) : null}
      </Panel>

      {built ? (
        <Panel
          title="Sample text preview"
          subtitle={
            isSingleLine
              ? 'Rendered from the BUILT font bytes with opentype.js at the baseline. Single-line mode: paths are STROKED (pen moves), degenerate contours carry no fill.'
              : 'Rendered from the BUILT font bytes with opentype.js at the baseline.'
          }
        >
          <Field label="Sample text">
            <input value={sample} onChange={(event) => setSample(event.target.value)} />
          </Field>
          {hasMultiVariants ? (
            <Field label="Demo mixing">
              <Toggle
                checked={randomizedDemo}
                label="Randomized demo"
                onChange={(checked) => setRandomizedDemo(checked)}
              />
            </Field>
          ) : null}
          {hasMultiVariants && randomizedDemo ? (
            <p className="fontmaker-note">
              Every multiplexed character is drawn through the same deterministic position hash the plot
              engine uses (seed {DEFAULT_VARIANT_SEED}); PUA slots come from the glyphMap sidecar.
            </p>
          ) : null}
          {ligatureSequences.length > 0 ? (
            <p className="fontmaker-note" data-testid="ligature-demo-note">
              Ligature demo: sequences ({ligatureSequences.join(', ')}) render as their embedded
              ligature glyphs directly from the built sidecar — the same substitution the plot engine
              performs on TextBlocks with the &quot;Ligatures&quot; toggle ON.
            </p>
          ) : null}
          <canvas
            ref={canvasRef}
            className="fontmaker-samplecanvas"
            width={720}
            height={140}
            aria-label="Built font sample preview"
          />
        </Panel>
      ) : null}
    </div>
  )
}

/**
 * W2-RAND demo rendering: replaces each multiplexed character with the PUA
 * variant chosen by the SAME deterministic position hash the plot engine
 * uses (pickVariantByPosition over the glyph map counts), so users SEE real
 * variant mixing before exporting. Single-variant characters pass through
 * untouched. Canonical hash lives in lib/fontmaker/pua.ts.
 */
function randomizeSampleText(text: string, glyphMap: GlyphMapInfo, seed: number): string {
  let out = ''
  ;[...text].forEach((char, index) => {
    const codepoint = char.codePointAt(0)
    const entry = codepoint !== undefined ? glyphMap.variants[`${codepoint}`] : undefined
    if (!entry || entry.count <= 1 || entry.pua.length === 0) {
      out += char
      return
    }
    const pick = pickVariantByPosition(entry.count, seed, 0, index)
    out += pick === 0 || entry.pua[pick - 1] === undefined ? char : String.fromCodePoint(entry.pua[pick - 1]!)
  })
  return out
}

/** Fill an opentype.js Path on a 2D context (fill rule nonzero). */
function fillPath(context: CanvasRenderingContext2D, path: opentype.Path): void {
  context.beginPath()
  for (const command of path.commands) {
    switch (command.type) {
      case 'M':
        context.moveTo(command.x, command.y)
        break
      case 'L':
        context.lineTo(command.x, command.y)
        break
      case 'C':
        context.bezierCurveTo(command.x1, command.y1, command.x2, command.y2, command.x, command.y)
        break
      case 'Q':
        context.quadraticCurveTo(command.x1, command.y1, command.x, command.y)
        break
      case 'Z':
        context.closePath()
        break
    }
  }
  context.fill()
}

/**
 * W2-STROKE: stroke an opentype.js Path on a 2D context (single-line mode
 * preview): the pen traces each degenerate contour once as a hairline.
 */
function strokePath(context: CanvasRenderingContext2D, path: opentype.Path): void {
  context.beginPath()
  for (const command of path.commands) {
    switch (command.type) {
      case 'M':
        context.moveTo(command.x, command.y)
        break
      case 'L':
        context.lineTo(command.x, command.y)
        break
      case 'C':
        context.bezierCurveTo(command.x1, command.y1, command.x2, command.y2, command.x, command.y)
        break
      case 'Q':
        context.quadraticCurveTo(command.x1, command.y1, command.x, command.y)
        break
      case 'Z':
        // degenerate contour: the closing edge is the retrace; do NOT stroke
        // it again - the open polyline already covers the pen move.
        context.closePath()
        break
    }
  }
  context.lineWidth = 1.5
  context.strokeStyle = context.fillStyle as unknown as string
  context.lineCap = 'round'
  context.stroke()
}
