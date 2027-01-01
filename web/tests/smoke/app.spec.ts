import { expect, test } from '@playwright/test'

test('workspace and font lab load', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('Live Preview')).toBeVisible()
  await page.getByRole('button', { name: 'Font Lab', exact: true }).click()
  await expect(page.getByText('Font Preview')).toBeVisible()
})
