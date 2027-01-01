// FM-CORE gate tests: template geometry, charset catalog API and the Font
// Maker project store. The store suite runs against a hand-rolled in-memory
// IndexedDB shim (no fake-indexeddb dependency allowed in this lane) installed
// as the global `indexedDB`, so the store code is exercised through the SAME
// open/transaction/request code path it uses in the browser.
import { beforeAll, describe, expect, it } from 'vitest'

import {
  DEFAULT_TEMPLATE_CONFIG,
  FIDUCIAL_INSET_MM,
  FIDUCIAL_SIZE_MM,
  FOOTER_STRIP_MM,
  HEADER_BAND_MM,
  MM_TO_PT,
  computeTemplateLayout,
  pageFormatSize,
  paginateCells,
  rowsPerPage,
} from '../lib/fontmaker/geometry'
import {
  buildSelectionStats,
  charsForSelection,
  kitsForGroup,
  listGroups,
} from '../lib/fontmaker/charsets'
import { DEFERRED_KITS } from '../lib/fontmaker/charsetsData'
import {
  createFontMakerProject,
  deleteFontMakerProject,
  listFontMakerProjects,
  loadFontMakerProject,
  saveFontMakerProject,
} from '../lib/fontmaker/projectStore'

const EPS = 1e-6

// ---------------------------------------------------------------- IDB shim --

/**
 * Minimal event-asynchronous IndexedDB stand-in: supports open (+ upgrade),
 * transactions, object stores backed by Map<key, value>, and the request
 * methods the store code uses (get / getAll / put / delete / clear). Events
 * fire on later macrotasks, like real IDB.
 */
type FakeStore = Map<string, unknown>
type FakeDatabase = {
  name: string
  version: number
  stores: Map<string, FakeStore>
  closed: boolean
}
type AnyRequest = {
  result: unknown
  error: DOMException | null
  readyState: string
  onsuccess: ((ev: unknown) => void) | null
  onerror: ((ev: unknown) => void) | null
  onupgradeneeded: ((ev: unknown) => void) | null
}

const DATABASES = new Map<string, FakeDatabase>()

function makeRequest(): AnyRequest {
  return {
    result: undefined,
    error: null,
    readyState: 'pending',
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
  }
}

function completeRequest(request: AnyRequest, value: unknown): void {
  setTimeout(() => {
    request.result = value
    request.readyState = 'done'
    request.onsuccess?.({ target: request })
  }, 0)
}

function errorRequest(request: AnyRequest, error: DOMException): void {
  setTimeout(() => {
    request.error = error
    request.readyState = 'done'
    request.onerror?.({ target: request })
  }, 0)
}

function makeConnection(db: FakeDatabase) {
  return {
    get name(): string {
      return db.name
    },
    get version(): number {
      return db.version
    },
    objectStoreNames: { contains: (name: string): boolean => db.stores.has(name) },
    createObjectStore(name: string, _options?: { keyPath?: string }) {
      // Upgrade-time callback from the app's open() handlers; contents are
      // filled through normal put() calls afterwards.
      if (!db.stores.has(name)) db.stores.set(name, new Map())
      return { name, keyPath: _options?.keyPath ?? null }
    },
    close(): void {
      db.closed = true
    },
    transaction(storeName: string, _mode: IDBTransactionMode) {
      if (db.closed) throw new DOMException('database is closed', 'InvalidStateError')
      const store = db.stores.get(storeName)
      if (!store) throw new DOMException('no such object store', 'NotFoundError')

      const wrap = (operation: () => unknown): AnyRequest => {
        const request = makeRequest()
        setTimeout(() => {
          try {
            completeRequest(request, operation())
          } catch (error) {
            errorRequest(request, error as DOMException)
          }
        }, 0)
        return request
      }

      return {
        objectStore: () => ({
          get: (key: IDBValidKey) => wrap(() => store.get(String(key))),
          getAll: () => wrap(() => Array.from(store.values())),
          put: (value: { id: string }) =>
            wrap(() => {
              store.set(String(value.id), value)
              return value.id
            }),
          delete: (key: IDBValidKey) =>
            wrap(() => {
              store.delete(String(key))
            }),
          clear: () =>
            wrap(() => {
              store.clear()
            }),
        }),
      }
    },
  }
}

const fakeIndexedDB = {
  open(name: string, version?: number): AnyRequest {
    const request = makeRequest()
    setTimeout(() => {
      const existing = DATABASES.get(name)
      if (existing && version !== undefined && version < existing.version) {
        errorRequest(
          request,
          new DOMException('requested version below existing version', 'VersionError'),
        )
        return
      }

      let db = existing
      let upgrade = false
      if (!db) {
        db = { name, version: version ?? 1, stores: new Map(), closed: false }
        DATABASES.set(name, db)
        upgrade = true
      } else if (version !== undefined && version > db.version) {
        db.version = version
        upgrade = true
      }
      db!.closed = false

      const connection = makeConnection(db!)
      if (upgrade) {
        request.result = connection
        request.onupgradeneeded?.({ target: request })
      }
      request.result = connection
      request.readyState = 'done'
      request.onsuccess?.({ target: request })
    }, 0)
    return request
  },
}

beforeAll(() => {
  ;(globalThis as { indexedDB?: unknown }).indexedDB = fakeIndexedDB
})

// ------------------------------------------------------------------ tests --

describe('template layout geometry', () => {
  it('A4 layer with 8 columns fits 56 cells on page 1 (7 rows x 8 cols)', () => {
    const config = { ...DEFAULT_TEMPLATE_CONFIG }
    const layout = computeTemplateLayout(config, 62)

    expect(layout.pageWidthPt).toBeCloseTo(595.28, 2)
    expect(layout.pageHeightPt).toBeCloseTo(841.89, 2)
    expect(rowsPerPage(config)).toBe(7)
    expect(layout.cells.filter((cell) => cell.page === 0)).toHaveLength(56)
    expect(layout.cells).toHaveLength(62) // 56 full rows + 6 cells on page 2
  })

  it('cells stay inside the margins, below the header band and above the footer strip', () => {
    const config = { ...DEFAULT_TEMPLATE_CONFIG }
    const layout = computeTemplateLayout(config, 62)
    const marginPt = config.marginMm * MM_TO_PT
    const gridTopPt = marginPt + HEADER_BAND_MM * MM_TO_PT

    for (const cell of layout.cells) {
      expect(cell.x).toBeGreaterThanOrEqual(marginPt - EPS)
      expect(cell.y).toBeGreaterThanOrEqual(gridTopPt - EPS)
      expect(cell.x + cell.w).toBeLessThanOrEqual(
        layout.pageWidthPt - marginPt + EPS,
      )
      expect(cell.y + cell.h).toBeLessThanOrEqual(
        layout.pageHeightPt - marginPt + EPS,
      )
      expect(cell.w).toBeGreaterThan(0)
      expect(cell.h).toBeGreaterThan(0)
    }
  })

  it('letter format switches the page size', () => {
    const config = { ...DEFAULT_TEMPLATE_CONFIG, page: 'letter' as const }
    const layout = computeTemplateLayout(config, 0)

    expect(layout.pageWidthPt).toBe(612)
    expect(layout.pageHeightPt).toBe(792)
    expect(pageFormatSize('a4')).toEqual({ width: 595.28, height: 841.89 })
    expect(pageFormatSize('letter')).toEqual({ width: 612, height: 792 })
  })

  it('places ~10mm fiducial squares in the four corners', () => {
    const config = { ...DEFAULT_TEMPLATE_CONFIG }
    const layout = computeTemplateLayout(config, 0)
    const sizePt = FIDUCIAL_SIZE_MM * MM_TO_PT
    const insetPt = FIDUCIAL_INSET_MM * MM_TO_PT

    expect(layout.fiducials).toHaveLength(4)
    for (const fiducial of layout.fiducials) {
      expect(fiducial.size).toBeCloseTo(sizePt, 3)
      expect(fiducial.x).toBeGreaterThanOrEqual(0)
      expect(fiducial.y).toBeGreaterThanOrEqual(0)
      expect(fiducial.x + fiducial.size).toBeLessThanOrEqual(layout.pageWidthPt + EPS)
      expect(fiducial.y + fiducial.size).toBeLessThanOrEqual(layout.pageHeightPt + EPS)
      const nearLeft = Math.abs(fiducial.x - insetPt) < EPS
      const nearRight = Math.abs(fiducial.x + fiducial.size - (layout.pageWidthPt - insetPt)) < EPS
      const nearTop = Math.abs(fiducial.y - insetPt) < EPS
      const nearBottom = Math.abs(fiducial.y + fiducial.size - (layout.pageHeightPt - insetPt)) < EPS
      expect(nearLeft || nearRight).toBe(true)
      expect(nearTop || nearBottom).toBe(true)
    }
    // one per corner, mirrored
    expect(layout.fiducials.filter((f) => f.x < layout.pageWidthPt / 2)).toHaveLength(2)
    expect(layout.fiducials.filter((f) => f.y < layout.pageHeightPt / 2)).toHaveLength(2)
  })

  it('paginateCells assigns the 62 latin-basic chars across pages with no truncated cell', () => {
    const config = { ...DEFAULT_TEMPLATE_CONFIG }
    const chars = charsForSelection(['latin-basic'])
    expect(chars).toHaveLength(62)

    const pages = paginateCells(config, chars)
    expect(pages).toHaveLength(2)
    expect(pages[0]).toHaveLength(56)
    expect(pages[1]).toHaveLength(6)

    const flat = pages.flat()
    expect(flat).toHaveLength(62)
    for (const entry of flat) {
      expect(entry.cell.w).toBeGreaterThan(0)
      expect(entry.cell.h).toBeGreaterThan(0)
      expect(entry.cell.x).toBeLessThan(config.page === 'a4' ? 595.28 : 612)
    }
    expect(flat[0]!.char).toBe('A')
    expect(flat[55]!.char).toBe('3')
    expect(flat[56]!.cell.page).toBe(1)
    expect(flat[56]!.char).toBe('4')
    expect(flat[61]!.char).toBe('9')
    expect(new Set(flat.map((entry) => entry.char)).size).toBe(62)
  })

  it('layout is deterministic and exposes a footer baseline point', () => {
    const config = { ...DEFAULT_TEMPLATE_CONFIG }
    const first = computeTemplateLayout(config, 10)
    const second = computeTemplateLayout(config, 10)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(first.footer.x).toBeGreaterThan(0)
    expect(first.footer.y).toBeLessThan(first.pageHeightPt)
    expect(first.footer.y).toBeCloseTo(
      first.pageHeightPt - (config.marginMm + FOOTER_STRIP_MM / 2) * MM_TO_PT,
      3,
    )
  })
})

describe('charset catalog API', () => {
  // Expected totals computed here from the DOC ranges, not from the data file.
  function expectedFromRanges(pairs: Array<[number, number]>): string[] {
    const out: string[] = []
    for (const [start, end] of pairs) {
      for (let code = start; code <= end; code += 1) {
        if (code >= 0xd800 && code <= 0xdfff) continue
        if (code === 0x7f) continue
        if (code < 0x20) continue
        out.push(String.fromCodePoint(code))
      }
    }
    return out
  }

  it('latin-basic totals 62 chars and matches the doc ranges', () => {
    const expected = expectedFromRanges([
      [65, 90],
      [97, 122],
      [48, 57],
    ])
    const chars = charsForSelection(['latin-basic'])
    expect(expected).toHaveLength(62)
    expect(chars).toEqual(expected) // insertion order A-Z, a-z, 0-9
    expect(chars[0]).toBe('A')
    expect(chars[26]).toBe('a')
    expect(chars[52]).toBe('0')
  })

  it('dedupes when selected kits overlap', () => {
    const stats = buildSelectionStats(['latin-basic', 'latin-numbers'])
    expect(stats.totalChars).toBe(62)
    expect(stats.chars).toEqual(charsForSelection(['latin-basic']))
    expect(charsForSelection(['latin-basic', 'latin-basic'])).toHaveLength(62)
  })

  it('includes the Albanian letters and the language exemplar kit', () => {
    const latin = kitsForGroup('latin')
    expect(latin.map((kit) => kit.id)).toContain('latin-basic')
    expect(latin).toHaveLength(10)

    const albanian = charsForSelection(['latin-albanian'])
    const expectedAlbanian = expectedFromRanges([
      [199, 199],
      [203, 203],
      [231, 231],
      [235, 235],
    ])
    expect(albanian).toEqual(expectedAlbanian) // C-cedilla, E-diaeresis, lowercase pair

    const sq = kitsForGroup('languages').find((kit) => kit.id === 'lang-sq')
    expect(sq).toBeDefined()
    expect(sq!.chars).toContain('\u00e7')
    expect(sq!.chars).toContain('\u00c7')
    expect(sq!.chars).toContain('\u00eb')
  })

  it('appends extra chars deduped to the kit selection', () => {
    const stats = buildSelectionStats(['latin-basic'], ['a', '\u2113', '\u2113'])
    expect(stats.totalChars).toBe(63)
    expect(stats.chars[62]).toBe('\u2113')
  })

  it('lists groups in catalog order and forgives unknown group ids', () => {
    const groups = listGroups()
    expect(groups.map((group) => group.id)).toEqual([
      'latin',
      'japanese',
      'greek',
      'cyrillic',
      'misc',
      'languages',
    ])
    expect(groups.map((group) => group.order)).toEqual([1, 2, 3, 4, 5, 6])
    expect(kitsForGroup('no-such-group')).toEqual([])
    expect(DEFERRED_KITS.map((kit) => kit.id)).toEqual([
      'misc-ligatures',
      'custom-ligature-entry',
    ])
  })
})

describe('fontmaker project store (in-memory IndexedDB shim)', () => {
  it('creates a project with default metrics and lists + loads it back', async () => {
    await expect(listFontMakerProjects()).resolves.toEqual([])

    const project = await createFontMakerProject('My Hand')
    expect(project.id).toContain('fm-project')
    expect(project.name).toBe('My Hand')
    expect(project.templateConfig.columns).toBe(8)
    expect(project.templateConfig.guides.baseline).toBe(0.67)
    expect(project.kitIds).toEqual([])
    expect(project.glyphs).toEqual([])

    await expect(loadFontMakerProject(project.id)).resolves.toMatchObject({
      id: project.id,
      name: 'My Hand',
    })
    await expect(loadFontMakerProject('missing-id')).resolves.toBeNull()
  })

  it('save bumps updatedAt, persists edits and glyphs, list reflects them', async () => {
    const project = await createFontMakerProject('Round trip')
    const loaded = await loadFontMakerProject(project.id)
    expect(loaded).not.toBeNull()
    loaded!.name = 'Edited'
    loaded!.kitIds = ['latin-basic', 'latin-albanian']
    loaded!.extraChars = ['\u2113']
    loaded!.glyphs = [
      {
        id: 'glyph-1',
        char: 'A',
        unicodePoint: 65,
        variantIndex: 0,
        primary: true,
        bitmap: { width: 2, height: 2, data: new Uint8ClampedArray([255, 0, 0, 255]) },
        cell: { page: 0, row: 0, col: 0 },
        baselineFrac: 0.67,
        xHeightFrac: 0.35,
        quality: { inkBytes: 2, flags: [] },
      },
    ]

    const beforeUpdated = loaded!.updatedAt
    expect(beforeUpdated).toBeGreaterThan(0)

    await expect(saveFontMakerProject(loaded!)).resolves.toBeUndefined()
    const reloaded = await loadFontMakerProject(project.id)
    expect(reloaded!.name).toBe('Edited')
    expect(reloaded!.kitIds).toEqual(['latin-basic', 'latin-albanian'])
    expect(reloaded!.updatedAt).toBeGreaterThanOrEqual(beforeUpdated)
    expect(reloaded!.glyphs).toHaveLength(1)
    expect(reloaded!.glyphs[0]!.bitmap.data).toEqual(new Uint8ClampedArray([255, 0, 0, 255]))

    const listed = await listFontMakerProjects()
    expect(listed.map((entry) => entry.id)).toContain(project.id)
  })

  it('save stamps updatedAt via the store (internal clock override)', async () => {
    const project = await createFontMakerProject('Stamp check')
    const loaded = await loadFontMakerProject(project.id)
    const realNow = Date.now
    const fakeNow = realNow() + 10_000
    Date.now = () => fakeNow
    try {
      await saveFontMakerProject({ ...loaded!, name: 'Stamped' })
    } finally {
      Date.now = realNow
    }
    const reloaded = await loadFontMakerProject(project.id)
    expect(reloaded!.updatedAt).toBe(fakeNow)
  })

  it('delete removes the project', async () => {
    const project = await createFontMakerProject('Doomed')
    await expect(deleteFontMakerProject(project.id)).resolves.toBeUndefined()
    await expect(loadFontMakerProject(project.id)).resolves.toBeNull()
  })

  // Regression (docs/LANE-W2-FIX.md item 1): createFontMakerProject used to
  // shallow-copy DEFAULT_TEMPLATE_CONFIG, so a fresh project's nested
  // guides/hint objects aliased the shared default. Mutating a created
  // project's guides must never touch the module-level default.
  it('deep-clones templateConfig: nested mutation does not move the shared default', async () => {
    const before = structuredClone(DEFAULT_TEMPLATE_CONFIG)

    const first = await createFontMakerProject('Alias probe A')
    first.templateConfig.guides.baseline = 0.5
    first.templateConfig.guides.showX = false
    first.templateConfig.hint.enabled = true
    first.templateConfig.hint.gray = 0.9
    first.templateConfig.footerText = 'mutated'

    const second = await createFontMakerProject('Alias probe B')
    // The second creation sees the pristine default, not the first's edits...
    expect(second.templateConfig.guides.baseline).toBe(0.67)
    expect(second.templateConfig.guides.showX).toBe(true)
    expect(second.templateConfig.hint.enabled).toBe(false)
    expect(second.templateConfig.hint.gray).toBe(0.15)
    expect(second.templateConfig.footerText).toBe(before.footerText)
    // ...and the shared default itself is untouched after multiple creations.
    expect(DEFAULT_TEMPLATE_CONFIG).toEqual(before)
  })
})
