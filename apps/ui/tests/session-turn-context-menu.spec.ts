import { expect, test } from '@playwright/test'

const SESSION_ID = '00000000-0000-7000-8000-f5965e638a77'
const CHUNK_ID = '00000000-0000-7000-8000-4c871bc9c789'
const TURN_TEXT = 'Copy this exact turn text.'
const LATER_TEXT = 'A distinct response after a tool call.'

function json(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) }
}

test('turn context menu copies, saves, or replies to an addressable chunk', async ({ page }) => {
  let createdMemory: Record<string, unknown> | null = null
  let sentMessage: Record<string, unknown> | null = null
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          ;(window as Window & { __copiedText?: string }).__copiedText = text
        },
      },
    })
  })

  await page.route('**/api/kdag/backends', (route) =>
    route.fulfill(json({ backends: [] }))
  )
  await page.route('**/api/sessions/*/summary', (route) =>
    route.fulfill(json({ summary: null, snapshots: [], job: null, batches: { total: 0, new: 0 } }))
  )
  await page.route('**/api/sessions/*/context-budget', (route) =>
    route.fulfill(json({ budget: null }))
  )
  await page.route('**/api/sessions/*/live-memory', (route) =>
    route.fulfill(json({ memory: null }))
  )
  await page.route('**/api/sessions/*/raw*', (route) =>
    route.fulfill(json({ entries: [], total_count: 0 }))
  )
  await page.route('**/api/active-sessions*', (route) =>
    route.fulfill(json({ sessions: [{ id: SESSION_ID, pid: 12345, pid_is_self: false, status: 'active' }] }))
  )
  await page.route(`**/api/live-messages/${SESSION_ID}`, async (route) => {
    sentMessage = route.request().postDataJSON()
    await route.fulfill(json({ messages: [{ id: 'message-1' }], recipients: 1 }))
  })
  await page.route('**/api/projects', (route) =>
    route.fulfill(json({
      projects: [{
        id: '00000000-0000-7000-8000-d8e010a2a2c0',
        handle: 'khef',
        name: 'Khef',
        display_name: 'Khef',
        description: null,
        path: null,
        is_favorite: false,
        created_at: '2026-09-20T12:00:00.000Z',
        updated_at: '2026-09-20T12:00:00.000Z',
      }],
    }))
  )
  await page.route('**/api/memory-types', (route) =>
    route.fulfill(json({
      memory_types: [
        { type: 'project-note', parent_type: null, statuses: [] },
        { type: 'knowledge', parent_type: null, statuses: [] },
        { type: 'context', parent_type: 'knowledge', statuses: [] },
      ],
    }))
  )
  await page.route('**/api/projects/*/memories', async (route) => {
    createdMemory = route.request().postDataJSON()
    await route.fulfill(json({
      memory: {
        id: '00000000-0000-7000-8000-fe793e6b2b53',
        project_id: '00000000-0000-7000-8000-d8e010a2a2c0',
        ...createdMemory,
      },
    }))
  })
  await page.route(`**/api/sessions/${SESSION_ID}?*`, (route) =>
    route.fulfill(json({
      session: {
        id: SESSION_ID,
        name: null,
        nickname: 'contextfixture',
        message_count: 1,
        started_at: '2026-09-20T12:00:00.000Z',
        ended_at: '2026-09-20T12:01:00.000Z',
        project: { id: '00000000-0000-7000-8000-d8e010a2a2c0', handle: 'khef', display_name: 'Khef', name: 'khef' },
        assistant: { handle: 'codex-cli', name: 'Codex CLI' },
        file_path: `/tmp/${SESSION_ID}.jsonl`,
        status: 'active',
      },
        chunks: [{
          id: CHUNK_ID,
          chunk_index: 0,
          message_count: 1,
          content: `Assistant: ${TURN_TEXT}\n[Tool: functions.exec] hidden command\nAssistant: ${LATER_TEXT}`,
        }],
    }))
  )

  await page.goto(`/sessions/${SESSION_ID}`)
  const turn = page.getByText(TURN_TEXT, { exact: true })
  await expect(turn).toBeVisible({ timeout: 15_000 })

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Copy text' }).click()
  await expect.poll(() => page.evaluate(() => (window as Window & { __copiedText?: string }).__copiedText))
    .toBe(TURN_TEXT)

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Copy chunk reference' }).click()
  await expect.poll(() => page.evaluate(() => (window as Window & { __copiedText?: string }).__copiedText))
    .toBe(`chunk ${CHUNK_ID}`)

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Save to memory' }).click()

  const dialog = page.getByRole('dialog', { name: 'Save to memory' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Project')).toHaveValue('00000000-0000-7000-8000-d8e010a2a2c0')
  await expect(dialog.getByLabel('Title')).toHaveValue(TURN_TEXT)
  await expect(dialog.getByLabel('Content')).toHaveValue(TURN_TEXT)
  await dialog.getByLabel('Tags').fill('session, useful')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()

  await expect(dialog).toBeHidden()
  await expect.poll(() => createdMemory).toEqual({
    handle: 'copy-this-exact-turn-text',
    title: TURN_TEXT,
    content: TURN_TEXT,
    type: 'project-note',
    parent_type: null,
    tags: ['session', 'useful'],
  })
  await expect(page.getByText('Saved to memory')).toBeVisible()
  await expect(page.getByRole('button', { name: 'View' })).toBeVisible()

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Reply with message' }).click()
  const replyDialog = page.getByRole('dialog', { name: 'Reply with message' })
  await expect(replyDialog).toBeVisible()
  const messageInput = replyDialog.getByLabel('Message')
  const draft = `${TURN_TEXT}\n\n`
  await expect(messageInput).toHaveValue(draft)
  await expect(replyDialog.getByRole('button', { name: 'Send message' })).toBeDisabled()
  await messageInput.fill(`${draft}Please review this correction.`)
  await replyDialog.click({ position: { x: 5, y: 5 } })
  await expect(messageInput).toHaveValue(`${draft}Please review this correction.`)
  await page.keyboard.press('Escape')
  await expect(replyDialog).toBeHidden()

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Reply with message' }).click()
  await messageInput.fill(`${draft}Please review this correction.`)
  await page.keyboard.press('Escape')
  await expect(replyDialog).toBeHidden()

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Reply with message' }).click()
  await messageInput.fill(`${draft}Please review this correction.`)
  await replyDialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(replyDialog).toBeHidden()

  await turn.click({ button: 'right' })
  await page.getByRole('button', { name: 'Reply with message' }).click()
  await messageInput.fill(`${draft}Please review this correction.`)
  await replyDialog.getByRole('button', { name: 'Send message' }).click()
  await expect(replyDialog).toBeHidden()
  await expect.poll(() => sentMessage).toEqual({
    from_session_id: 'khef-ui',
    content: `${draft}Please review this correction.`.trim(),
  })

    await page.getByPlaceholder('Search messages...').fill('distinct response')
    await page.getByText(LATER_TEXT, { exact: false }).click()
    const target = page.locator('[class*="searchContextTarget"]')
    await expect(target).toContainText(LATER_TEXT)
    await page.getByRole('button', { name: 'Tools' }).click()
    await expect(target).toContainText(LATER_TEXT)
})
