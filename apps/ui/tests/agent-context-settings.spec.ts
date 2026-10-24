import { expect, test } from '@playwright/test'

test.describe('Agent Context settings', () => {
  test('edits the canonical glossary and surfaces all context sections', async ({ page }) => {
    let savedContent = [
      '# User Glossary',
      '',
      'M2 - work computer',
      '',
      ...Array.from({ length: 80 }, (_, index) => `term-${index} - definition ${index}`),
      '',
    ].join('\n')

    await page.route('**/api/agent-context/glossary', async (route) => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { content: string }
        savedContent = body.content
      }
      await route.fulfill({
        json: {
          path: '/Users/test/.khef/KF-GLOSSARY.md',
          content: savedContent,
          sync_results: [],
        },
      })
    })

    await page.goto('/settings/agent-glossary')

    await expect(page.getByRole('link', { name: 'Glossary', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Rules', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Knowledge', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Sync Status', exact: true })).toBeVisible()

    await expect(page.getByTestId('agent-glossary-preview')).toContainText('M2 - work computer')
    await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible()
    await page.keyboard.press('Meta+e')

    const editor = page.getByLabel('Glossary content')
    await expect(editor).toHaveValue(savedContent)
    await editor.fill(`${savedContent}\nM1 - personal computer\n`)

    await editor.evaluate((element) => {
      let current = element.parentElement
      while (current && !['auto', 'scroll'].includes(getComputedStyle(current).overflowY)) {
        current = current.parentElement
      }
      if (!current) throw new Error('Scroll container not found')
      current.scrollTop = 600
      const textarea = element as HTMLTextAreaElement
      textarea.value += '\nnew-term - new definition\n'
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
    })
    await expect.poll(() => editor.evaluate((element) => {
      let current = element.parentElement
      while (current && !['auto', 'scroll'].includes(getComputedStyle(current).overflowY)) {
        current = current.parentElement
      }
      return current?.scrollTop ?? 0
    })).toBeGreaterThan(500)

    await page.getByRole('button', { name: 'Save Glossary' }).evaluate((button: HTMLButtonElement) => button.click())

    await expect(page.getByText('Saved and refreshed Claude and Codex context.')).toBeVisible()
    expect(savedContent).toContain('M1 - personal computer')
    await expect.poll(() => page.getByTestId('agent-glossary-preview').evaluate((element) => {
      let current = element.parentElement
      while (current && !['auto', 'scroll'].includes(getComputedStyle(current).overflowY)) {
        current = current.parentElement
      }
      return current?.scrollTop ?? 0
    })).toBeGreaterThan(200)
  })

  test('shows generated file status and can sync all context', async ({ page }) => {
    await page.route('**/api/agent-context/status', (route) => route.fulfill({
      json: {
        groups: [{
          key: 'glossary',
          label: 'Glossary',
          description: 'Shared terminology source and assistant entry points.',
          files: [{ label: 'Canonical source', path: '/Users/test/.khef/KF-GLOSSARY.md', exists: true }],
        }],
      },
    }))
    await page.route('**/api/projects/user/knowledge/glossary/sync', (route) => route.fulfill({ json: { status: 'success', project: 'user', results: [] } }))
    await page.route('**/api/rules/sync/project/user', (route) => route.fulfill({ json: { status: 'success', project: 'user', rulesCount: 1, results: [] } }))
    await page.route('**/api/projects/user/knowledge/sync', (route) => route.fulfill({ json: { status: 'success', project: 'user', results: [] } }))

    await page.goto('/settings/agent-context-sync')
    await expect(page.getByText('/Users/test/.khef/KF-GLOSSARY.md')).toBeVisible()
    await page.getByRole('button', { name: 'Sync All Context' }).click()
    await expect(page.getByText('Agent context is synchronized.')).toBeVisible()
  })

  test('keeps shared context out of assistant config grids', async ({ page }) => {
    await page.route('**/api/assistants/claude-code', (route) => route.fulfill({
      json: { assistant: { id: 'assistant-id', handle: 'claude-code', name: 'Claude Code' } },
    }))
    await page.route('**/api/assistants/claude-code/configs', (route) => route.fulfill({
      json: {
        configs: [
          {
            id: 'main-config', scope: 'global', type: 'instructions', format: 'markdown',
            path: '/Users/test/.claude/CLAUDE.md', content: '# Main', version: 1,
            auto_sync: false, readonly: false, is_import: false,
            assistant: { id: 'assistant-id', handle: 'claude-code', name: 'Claude Code' },
          },
          {
            id: 'glossary-config', scope: 'global', type: 'glossary', format: 'markdown',
            path: '/Users/test/.khef/KF-GLOSSARY.md', content: '# Glossary', version: 1,
            auto_sync: false, readonly: false, is_import: false,
            assistant: { id: 'assistant-id', handle: 'claude-code', name: 'Claude Code' },
          },
          {
            id: 'rules-config', scope: 'global', type: 'instructions', format: 'markdown',
            path: '/Users/test/.claude/rules/_index.md', content: '# Rules', version: 1,
            auto_sync: false, readonly: true, is_import: true, parent_config_id: 'main-config',
            assistant: { id: 'assistant-id', handle: 'claude-code', name: 'Claude Code' },
          },
        ],
      },
    }))

    await page.goto('/assistants/claude-code/configs')
    await expect(page.getByText('CLAUDE.md', { exact: true })).toBeVisible()
    await expect(page.getByText('KF-GLOSSARY.md', { exact: true })).toHaveCount(0)
    await expect(page.getByText('_index.md', { exact: true })).toHaveCount(0)
  })

  test('redirects existing glossary config links to Agent Context', async ({ page }) => {
    const glossary = {
      id: 'glossary-id', scope: 'global', type: 'glossary', format: 'markdown',
      path: '/Users/test/.khef/KF-GLOSSARY.md', content: '# Glossary', version: 1,
      auto_sync: false, readonly: false, is_import: false,
      assistant: { id: 'assistant-id', handle: 'claude-code', name: 'Claude Code' },
    }
    await page.route('**/api/assistants/claude-code', (route) => route.fulfill({
      json: { assistant: glossary.assistant },
    }))
    await page.route('**/api/configs/glossary-id/snapshots', (route) => route.fulfill({
      json: { current_snapshot: 0, snapshots: [] },
    }))
    await page.route('**/api/configs/glossary-id/import', (route) => route.fulfill({ json: { config: glossary } }))
    await page.route('**/api/configs/glossary-id', (route) => route.fulfill({ json: { config: glossary } }))
    await page.route('**/api/agent-context/glossary', (route) => route.fulfill({
      json: { path: glossary.path, content: glossary.content },
    }))

    await page.goto('/assistants/claude-code/configs/glossary-id')
    await expect(page).toHaveURL(/\/settings\/agent-glossary$/)
    await expect(page.getByTestId('agent-glossary-preview')).toContainText('Glossary')
  })
})
