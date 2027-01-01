// FM-UI structural test (docs/LANE-FM-UI.md item 5):
//  - FontLabPage carries the exact two tab strings 'Fonts' | 'Font Maker'
//  - FontMakerPage carries all 5 stage ids
//  - the FM-UI source set imports NOTHING outside the allowed module set
//    (this also guarantees the glyphScan WORKER is never imported at UI
//    module load time - worker files cannot run under node vitest)
//  - the frozen contracts pdfTemplate / scanApi / buildFont / charsets /
//    projectStore / trace are all imported somewhere in the FM-UI set
//  - the frozen scan error string and the .otf export contract hold verbatim.
// Source-text assertions only: no DOM rendering, no worker spawn.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { LIGA_GLYPH_CHAR } from '../lib/fontmaker/types'

const here = dirname(fileURLToPath(import.meta.url))
const pageDir = join(here, '..', 'pages')
const subDir = join(pageDir, 'fontmaker')

const UI_FILE_TEXTS: Record<string, string> = {
  'pages/FontLabPage.tsx': readFileSync(join(pageDir, 'FontLabPage.tsx'), 'utf8'),
  'pages/FontMakerPage.tsx': readFileSync(join(pageDir, 'FontMakerPage.tsx'), 'utf8'),
  'pages/fontmaker/stageUtils.ts': readFileSync(join(subDir, 'stageUtils.ts'), 'utf8'),
  'pages/fontmaker/ProjectsStage.tsx': readFileSync(join(subDir, 'ProjectsStage.tsx'), 'utf8'),
  'pages/fontmaker/TemplateStage.tsx': readFileSync(join(subDir, 'TemplateStage.tsx'), 'utf8'),
  'pages/fontmaker/ScanStage.tsx': readFileSync(join(subDir, 'ScanStage.tsx'), 'utf8'),
  'pages/fontmaker/ReviewStage.tsx': readFileSync(join(subDir, 'ReviewStage.tsx'), 'utf8'),
  'pages/fontmaker/ExportStage.tsx': readFileSync(join(subDir, 'ExportStage.tsx'), 'utf8'),
}

const FONTMAKER_PAGES = Object.entries(UI_FILE_TEXTS).toSorted(
  (left, right) => right[1].length - left[1].length,
)

const UI_SOURCE = UI_FILE_TEXTS['pages/FontMakerPage.tsx']!
const ALL_UI_SOURCE = FONTMAKER_PAGES.map(([, text]) => text).join('\n')

// Allowed module specifiers for the FM-UI source files (pattern list; depth
// varies by directory level, covered by the two prefix groups).
const ALLOWED_IMPORT_PATTERN = new RegExp(
  [
    '^(react|react/jsx-runtime|opentype\\.js)$',
    '^(\\./|\\.\\./|\\.\\./\\.\\./)types$',
    '^(\\.\\./|\\.\\./\\.\\./)components/(ui|FontPreviewCard)$',
    '^(\\.\\./|\\.\\./\\.\\./)lib/files$',
    '^(\\.\\./|\\.\\./\\.\\./)lib/id$',
    '^\\./FontMakerPage$',
    '^(\\./fontmaker|\\.)\\/(stageUtils|ProjectsStage|TemplateStage|ScanStage|ReviewStage|ExportStage)(\\.ts|\\.tsx)?$',
    '^(\\./|\\.\\./|\\.\\./\\.\\./)lib/fontmaker/(types|geometry|charsets|charsetsData|projectStore|scanApi|trace|buildFont|pdfTemplate|pua)$',
  ].join('|'),
)

const IMPORT_SPECIFIER_RE = /import\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g

function importSpecifiers(text: string): string[] {
  const found: string[] = []
  IMPORT_SPECIFIER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = IMPORT_SPECIFIER_RE.exec(text)) !== null) {
    found.push(match[1]!)
  }
  return found
}

describe('fontmaker ui structure (docs/LANE-FM-UI.md)', () => {
  it('has the tab switcher with exactly the two tab strings', () => {
    const text = UI_FILE_TEXTS['pages/FontLabPage.tsx']!
    expect(text).toContain("'Fonts'")
    expect(text).toContain("'Font Maker'")
    expect(text).toContain('className="fontmaker-tabs"')
    expect(text).toContain('useState')
    expect((text.match(/fontmaker-tab\b/g) ?? []).length).toBeGreaterThanOrEqual(2)
    // The styled rule lives in App.css under the .fontmaker- namespace.
    const css = readFileSync(join(here, '..', 'App.css'), 'utf8')
    expect(css).toMatch(/^\.fontmaker-tabs\b/m)
  })

  it('keeps the fonts tab rendering the unchanged font-lab-grid markup', () => {
    const text = UI_FILE_TEXTS['pages/FontLabPage.tsx']!
    expect(text).toContain('className="font-lab-grid"')
    expect(text).toContain('<FontPreviewCard')
    expect(text).toContain('<FontMakerPage')
  })

  it('declares all five stage ids in the staged flow', () => {
    const stageIds = ['projects', 'template', 'scan', 'review', 'export']
    for (const stageId of stageIds) {
      expect(ALL_UI_SOURCE).toContain(`'${stageId}'`)
    }
    // The stepper renders the opened-project stages as dots; the stagebar is
    // gone (compact stage navigation only inside an opened project).
    expect(UI_SOURCE).toContain('fontmaker-stepper')
    expect(UI_SOURCE).toContain('fontmaker-steps')
    expect(UI_SOURCE).toContain('fontmaker-dot')
  })

  it('imports none outside the allowed set (worker never imported)', () => {
    const offenders: string[] = []
    for (const [name, text] of Object.entries(UI_FILE_TEXTS)) {
      for (const specifier of importSpecifiers(text)) {
        if (!ALLOWED_IMPORT_PATTERN.test(specifier)) {
          offenders.push(`${name}: ${specifier}`)
        }
      }
    }
    expect(offenders).toEqual([])
    // Belt and braces: no worker reference, no playwright, no node fs reads.
    expect(ALL_UI_SOURCE).not.toMatch(/workers\//)
    expect(ALL_UI_SOURCE).not.toMatch(/@playwright/)
    expect(ALL_UI_SOURCE).not.toMatch(/\brequire\(/)
  })

  it('imports the frozen contracts: pdfTemplate, scanApi, buildFont, charsets, projectStore, trace', () => {
    const required: Array<[string, RegExp]> = [
      ['pdfTemplate', /from ['"][^'"]*\/pdfTemplate['"]/],
      ['scanApi', /from ['"][^'"]*\/scanApi['"]/],
      ['buildFont', /from ['"][^'"]*\/(buildFont)['"]/],
      ['charsets', /from ['"][^'"]*\/(charsets)['"]/],
      ['projectStore', /from ['"][^'"]*\/(projectStore)['"]/],
      ['trace', /from ['"][^'"]*\/(trace)['"]/],
    ]
    for (const [label, pattern] of required) {
      expect(
        ALL_UI_SOURCE.match(pattern)?.[0] ?? null,
        `missing import of frozen contract: ${label}`,
      ).not.toBeNull()
    }
  })

  it('encodes the frozen scan error string and the .otf export contract', () => {
    expect(UI_FILE_TEXTS['pages/fontmaker/ScanStage.tsx']).toContain('need at least 3 corner markers')
    expect(UI_FILE_TEXTS['pages/fontmaker/ExportStage.tsx']).toContain('.otf')
    expect(UI_FILE_TEXTS['pages/fontmaker/ExportStage.tsx']).toContain('Download font (.otf)')
    expect(UI_FILE_TEXTS['pages/fontmaker/TemplateStage.tsx']).toContain('Download template PDF')
  })

  // W2-LIGA: the S4 'Set as ligature' flow + S5 ligature summary TM extension.
  describe('W2-LIGA stage flow (docs/LANE-W2-LIGA.md)', () => {
    const review = UI_FILE_TEXTS['pages/fontmaker/ReviewStage.tsx']!
    const exportStage = UI_FILE_TEXTS['pages/fontmaker/ExportStage.tsx']!

    it("ReviewStage carries the 'Set as ligature' flow with sequence input + PUA preview + Confirm", () => {
      expect(review).toContain('Set as ligature')
      expect(review).toContain('Target sequence')
      expect(review).toContain('PUA slot preview')
      expect(review).toContain('Confirm ligature')
      expect(review).toContain('data-testid="ligature-panel"')
      // clone contract: a NEW 'liga' glyph record, original untouched
      expect(review).toContain(`char: '${LIGA_GLYPH_CHAR}'`)
      expect(review).toContain('isLigatureGlyphRecord') // convention settles the identity
      // allocator drives the slot, never a hand-chosen slot
      expect(review).toContain('allocateGlyphMapSlots')
      expect(review).toContain('PuaCapacityError')
    })

    it('ReviewStage surfaces stale ligatures in a warning card with per-item Remove', () => {
      expect(review).toContain('data-testid="stale-ligatures"')
      expect(review).toContain('isStaleLigature')
      expect(review).toContain('Stale ligature')
      expect(review).toContain('will NOT substitute until restored')
      expect(review).toContain('onLigaturesChange')
      // defs + clone record persist in ONE ligature-create callback
      expect(review).toContain('onLigatureCreate')
    })

    it('The review stage reports the ligature count and the scan-kit provenance', () => {
      expect(review).toContain('Ligatures active')
      expect(review).toContain("ligature glyphs now ALSO arrive scanned from")
      // store shape extended on create: ligatures start as []
      expect(readFileSync(join(subDir, '..', 'FontMakerPage.tsx'), 'utf8')).toContain('onLigatureCreate')
    })

    it('ExportStage reports the ligature summary line and the sample ligature demo', () => {
      expect(exportStage).toContain('plot-time substitution via sidecar')
      expect(exportStage).toContain('ligatures active:')
      expect(exportStage).toContain('Ligature demo')
      expect(exportStage).toContain('substituteLigaturesInText')
    })
  })

  // The stage helper module is node-safe (no DOM at module scope), so its
  // pure contracts get exercised here alongside the source assertions.
  describe('stageUtils logic', () => {
    it('parses extra chars: unique printable codepoints in order', async () => {
      const { parseExtraChars } = await import('../pages/fontmaker/stageUtils')
      expect(parseExtraChars('ab bA!_!-#|-')).toEqual(['a', 'b', 'A', '!', '_', '-', '#', '|'])
    })

    it('merges scans with the variant-accumulation contract', async () => {
      const { mergeScannedGlyphs } = await import('../pages/fontmaker/stageUtils')
      const bitmap = { width: 2, height: 2, data: new Uint8ClampedArray(4) }
      const base = {
        id: 'w1', unicodePoint: 97, cell: { page: 0, row: 0, col: 0 },
        baselineFrac: 0.67, xHeightFrac: 0.35,
        quality: { inkBytes: 10, flags: [] },
        bitmap,
      }
      const first = mergeScannedGlyphs([], [{ ...base, char: 'a', variantIndex: 0, primary: true }])
      expect(first.addedChars).toBe(1)
      expect(first.glyphs).toHaveLength(1)
      expect(first.glyphs[0]!.primary).toBe(true)
      expect(first.glyphs[0]!.id).not.toBe('w1')

      const second = mergeScannedGlyphs(first.glyphs, [{ ...base, char: 'a', variantIndex: 0, primary: true }])
      expect(second.addedVariants).toBe(1)
      expect(second.glyphs).toHaveLength(2)
      const newest = second.glyphs[1]!
      expect(newest.variantIndex).toBe(1)
      expect(newest.primary).toBe(false)
      expect(second.glyphs.filter((glyph) => glyph.char === 'a' && glyph.primary)).toHaveLength(1)

      const other = mergeScannedGlyphs(second.glyphs, [{ ...base, char: 'b', variantIndex: 0, primary: true }])
      expect(other.addedChars).toBe(1)
      expect(other.glyphs[2]!.primary).toBe(true)
      expect(other.glyphs[2]!.variantIndex).toBe(0)
    })

    it('clamps guide fractions while preserving line order', async () => {
      const { clampGuideValue } = await import('../pages/fontmaker/stageUtils')
      const guides = { ascender: 0.15, xHeight: 0.35, baseline: 0.67, descender: 0.85, showX: true, showAscender: true, showDescender: true }
      expect(clampGuideValue('baseline', 0.1, guides)).toBeCloseTo(0.36)
      expect(clampGuideValue('baseline', 2, guides)).toBeCloseTo(0.84)
      expect(clampGuideValue('ascender', 0.9, guides)).toBeCloseTo(0.34)
      expect(clampGuideValue('descender', 0.2, guides)).toBeCloseTo(0.68)
    })
  })
})
