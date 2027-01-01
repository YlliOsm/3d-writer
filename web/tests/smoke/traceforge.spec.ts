/**
 * TraceForge e2e smoke (lane FX-F; VERIFY-T1 gap G1): mock-less round-trip
 * against the REAL backend. uvicorn is spawned by playwright.config.ts on
 * :8123 with TRACEFORGE_DATA_DIR=/tmp/tf-pw; the vite dev server points
 * VITE_API_URL at it.
 *
 * Flow: create project via UI → add a line + a circle through the numeric add
 * forms → save → reload → select the project again → entities still present
 * (proves persistence through POST/PUT/GET on the actual API + SQLite).
 */
import { expect, test } from '@playwright/test'

test('traceforge editor round-trips entities through the real backend', async ({ page }) => {
  test.setTimeout(90_000)
  // TraceForgeClient captures the raw `fetch` and later invokes it as
  // `this.fetchImpl(...)`; in Chromium that receiver throws "Illegal
  // invocation". Bind it in page context before app code runs — everything
  // else is real network, no mocks. (The proper fix belongs in web/src/api/,
  // which this lane must not touch — reported in the lane summary.)
  await page.addInitScript(() => {
    window.fetch = window.fetch.bind(window)
  })
  await page.goto('/traceforge')

  // -- create a project via the UI -------------------------------------------
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
  const title = `fx-f-smoke-${Date.now()}`
  await page.getByPlaceholder('New project title').fill(title)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  // document loads (ToolPalette only renders with a live doc); wait for tools
  const lineTool = page.getByRole('button', { name: '／ Line' })
  await expect(lineTool).toBeVisible({ timeout: 30_000 })

  const entityTree = page.locator('.tf-entity-tree')
  await expect(entityTree.getByRole('button', { name: /line line-\d+/ })).toHaveCount(0)

  // -- add a line via the numeric form ---------------------------------------
  await lineTool.click()
  const lineForm = page.getByRole('form', { name: 'Numeric add-line entry' })
  await expect(lineForm).toBeVisible()
  await lineForm.getByLabel('x1').fill('20')
  await lineForm.getByLabel('y1').fill('20')
  await lineForm.getByLabel('x2').fill('80')
  await lineForm.getByLabel('y2').fill('20')
  await lineForm.getByRole('button', { name: 'Add' }).click()
  await expect(entityTree.getByRole('button', { name: /line line-\d+/ })).toHaveCount(1)

  // -- add a circle via the numeric form -------------------------------------
  await page.getByRole('button', { name: '◯ Circle' }).click()
  const circleForm = page.getByRole('form', { name: 'Numeric add-circle entry' })
  await expect(circleForm).toBeVisible()
  await circleForm.getByLabel('cx').fill('50')
  await circleForm.getByLabel('cy').fill('50')
  await circleForm.getByLabel('r').fill('12')
  await circleForm.getByRole('button', { name: 'Add' }).click()
  await expect(entityTree.getByRole('button', { name: /circle circle-\d+/ })).toHaveCount(1)

  // -- save through the optimistic PUT ---------------------------------------
  await page.getByRole('button', { name: /Save document/ }).click()
  await expect(page.getByText(/Saved — server version \d+/)).toBeVisible({ timeout: 30_000 })

  // -- reload and verify persistence through the real API --------------------
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
  await page.getByRole('button', { name: new RegExp(`^#\\d+ ${title}$`) }).click()
  await expect(entityTree.getByRole('button', { name: /line line-\d+/ })).toHaveCount(1, { timeout: 30_000 })
  await expect(entityTree.getByRole('button', { name: /circle circle-\d+/ })).toHaveCount(1)
})
