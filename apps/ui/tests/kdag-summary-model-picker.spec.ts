import { expect, test } from '@playwright/test'

test('Kdag settings groups aliases and persists custom IDs as specific choices', async ({ page }) => {
  test.setTimeout(45000)
  let savedModel = 'sonnet'
  let savedModels: string[] = []
  let savedCodexModel = 'gpt-6.1-sol'
  let savedCodexModels = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna']
  await page.route('**/api/settings', route => {
    if (route.request().method() === 'PATCH') {
      const updates = route.request().postDataJSON()
      savedModel = updates['summary.defaultModel']
      savedModels = JSON.parse(updates['claude.models'])
      savedCodexModel = updates['summary.codexDefaultModel']
      savedCodexModels = JSON.parse(updates['codex.models'])
    }
    return route.fulfill({
      json: { settings: {
        'summary.defaultModel': savedModel,
        'claude.models': JSON.stringify(savedModels),
        'summary.codexDefaultModel': savedCodexModel,
        'codex.models': JSON.stringify(savedCodexModels),
      }, metadata: {} },
    })
  })
  await page.route('**/api/kdag/backends', route => route.fulfill({
    json: {
      backends: [{
        key: 'claude-code',
        name: 'Claude Code',
        available: true,
        models: ['opus', 'sonnet', 'claude-opus-4-8', 'claude-sonnet-4-6'],
      }],
    },
  }))

  await page.goto('/settings/kdag')

  const picker = page.getByTestId('kdag-section--summary-default-model')
  await expect(picker).toBeEnabled()
  await expect(picker).toHaveValue('sonnet')
  await expect(picker.locator('optgroup[label="Model families"] option')).toHaveText(['opus', 'sonnet', 'haiku', 'fable'])
  await expect(picker.locator('option').filter({ hasText: 'Claude CLI default' })).toHaveCount(0)
  await expect(picker.locator('optgroup[label="Specific model IDs"]')).toHaveCount(0)

  await picker.selectOption('opus')
  await expect(picker).toHaveValue('opus')
  await page.getByRole('button', { name: 'Save Settings' }).click()
  await expect.poll(() => savedModel).toBe('opus')
  await expect(page.getByText('Settings saved successfully')).toBeVisible()

  await picker.selectOption('__custom__')
  const custom = page.getByRole('textbox', { name: 'Custom session summary model ID' })
  await expect(page.getByRole('button', { name: 'Save Settings' })).toBeDisabled()
  await custom.fill('sonnet5')
  await expect(page.getByRole('button', { name: 'Save Settings' })).toBeEnabled()
  await page.getByRole('button', { name: 'Save Settings' }).click()
  await expect.poll(() => savedModel).toBe('sonnet5')
  await expect.poll(() => savedModels).toEqual(['sonnet5'])

  await page.reload()
  await expect(picker).toHaveValue('sonnet5')
  await expect(picker.locator('optgroup[label="Specific model IDs"] option')).toHaveText(['sonnet5'])

  await page.getByRole('button', { name: 'Remove sonnet5' }).click()
  await expect(picker).toHaveValue('sonnet')
  await page.getByRole('button', { name: 'Save Settings' }).click()
  await expect.poll(() => savedModels).toEqual([])
  await expect.poll(() => savedModel).toBe('sonnet')
  await page.reload()
  await expect(picker.locator('optgroup[label="Specific model IDs"]')).toHaveCount(0)

  await page.getByTestId('kdag-section--summary-assistant').selectOption('codex-cli')
  await expect(picker).toHaveValue('gpt-6.1-sol')
  await expect(picker.locator('optgroup[label="Model families"] option')).toHaveText(['sol', 'astra', 'luna'])
  await picker.selectOption('gpt-6-astra')
  await page.getByRole('button', { name: 'Save Settings' }).click()
  await expect.poll(() => savedCodexModel).toBe('gpt-6-astra')
  await expect(page.getByRole('button', { name: 'Saving...' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Save Settings' })).toHaveCount(0)

  await picker.selectOption('__custom__')
  await expect(custom).toBeVisible()
  await custom.fill('gpt-7-custom')
  await page.getByRole('button', { name: 'Save Settings' }).click()
  await expect.poll(() => savedCodexModels).toContain('gpt-7-custom')
  await expect(picker.locator('optgroup[label="Specific model IDs"] option')).toHaveText(['gpt-7-custom'])
  await page.getByRole('button', { name: 'Remove gpt-7-custom' }).click()
  await page.getByRole('button', { name: 'Save Settings' }).click()
  await expect.poll(() => savedCodexModels).not.toContain('gpt-7-custom')
})
