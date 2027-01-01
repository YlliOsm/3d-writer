/**
 * Lane rt-ui smoke: template composer insert-panel happy path.
 *
 * Project creation/document persistence runs against the REAL backend
 * (spawned by playwright.config.ts on :8123). The frozen-contract template
 * endpoints (GET /api/v1/templates, POST /projects/{id}/templates/render) are
 * mocked here at the network layer because the backend templates module
 * belongs to the parallel rt-back lane — this spec proves the web side end to
 * end: render POST → optimistic document PUT (real backend, persisted) →
 * entities on the returned template layers appear in the editor tree.
 */
import { expect, test } from '@playwright/test'

const CATALOG = {
  sheetSizes: [{ a: 'A4', w: 210, h: 297 }],
  frames: ['iso-5457-basic'],
  titleBlocks: ['iso-7200-compact', 'generic-3row'],
  tablePresets: [{ name: 'rows_x_cols', rows: 4, cols: 8 }],
}

const RENDER = {
  entities: [
    {
      id: 'poly-frame-1',
      type: 'polyline',
      geometry: { type: 'polyline', points: [[0, 0], [210, 0], [210, 297], [0, 297], [0, 0]] },
      layerId: 'l-frame',
    },
    {
      id: 'text-tb-1',
      type: 'text',
      geometry: { type: 'text', x: 20, y: 20, text: 'TITLE BLOCK', heightMm: 5 },
      layerId: 'l-titleblock',
    },
  ],
  warnings: [],
}

test('insert-panel inserts frame + title-block templates through the render endpoint', async ({ page }) => {
  test.setTimeout(120_000)
  // The client captures the raw `fetch` at import time; bind it in page context
  // before app code runs (same workaround as traceforge.spec.ts).
  await page.addInitScript(() => {
    window.fetch = window.fetch.bind(window)
  })
  // Mock ONLY the template endpoints; projects/documents stay on the real API.
  await page.route('**/api/v1/templates', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(CATALOG) }),
  )
  let renderCalls = 0
  await page.route('**/api/v1/projects/*/templates/render', (route) => {
    renderCalls += 1
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(RENDER) })
  })

  await page.goto('/traceforge')
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()

  const title = `rt-ui-smoke-${Date.now()}`
  await page.getByPlaceholder('New project title').fill(title)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  // document loads (ToolPalette only renders with a live doc)
  await expect(page.getByRole('button', { name: '／ Line' })).toBeVisible({ timeout: 30_000 })

  // the template panel shows the mock catalog's presets
  const panel = page.getByTestId('insert-template-panel')
  await expect(panel.getByLabel('Frame preset')).toBeVisible({ timeout: 30_000 })

  // insert the frame through the frozen render contract
  await panel.getByTestId('insert-frame').click()
  await expect(panel.getByTestId('insert-template-toast')).toContainText('Inserted 2 frame entities', {
    timeout: 30_000,
  })
  expect(renderCalls).toBe(1)

  // entities landed in the store/PUT: the tree reflects the round trip
  const entityTree = page.locator('.tf-entity-tree')
  await expect(entityTree.getByRole('button', { name: /polyline poly-frame-1/ })).toHaveCount(1, {
    timeout: 30_000,
  })
  await expect(entityTree.getByRole('button', { name: /text text-tb-1/ })).toHaveCount(1)

  // persisted server-side (the insert PUT rode the real backend) — reload and
  // reopen the project; the template layers + entities must still be there.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
  await page.getByRole('button', { name: new RegExp(`^#\\d+ ${title}$`) }).click()
  const treeAfter = page.locator('.tf-entity-tree')
  await expect(treeAfter.getByRole('button', { name: /polyline poly-frame-1/ })).toHaveCount(1, {
    timeout: 30_000,
  })
  await expect(treeAfter.getByRole('button', { name: /text text-tb-1/ })).toHaveCount(1)
})
