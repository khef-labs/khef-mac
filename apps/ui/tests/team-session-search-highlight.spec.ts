import { expect, test } from '@playwright/test'

const TEAM_ID = '2517b1b6-3982-4611-873c-ef1a085521b2'
const SESSION_ID = '78abc035-dcb1-420d-89cd-7617b469e1b6'

function json(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) }
}

test('team session search highlights matches in parsed and raw transcript views', async ({ page }) => {
  await page.route('**/api/sse*', route => route.abort())
  await page.route(`**/api/session-teams/${TEAM_ID}`, route => route.fulfill(json({
    team: { id: TEAM_ID, name: 'Search team', project_handle: 'khef' },
    members: [{
      session_id: SESSION_ID,
      nickname: 'searchfixture',
        status: 'active',
      message_count: 2,
      project_handle: 'khef',
      file_path: '/home/example/.claude/projects/example/search.jsonl',
    }],
  })))
  await page.route(`**/api/sessions/${SESSION_ID}?*`, route => route.fulfill(json({
    session: {
      id: SESSION_ID,
      nickname: 'searchfixture',
      message_count: 2,
      file_path: '/home/example/.claude/projects/example/search.jsonl',
      status: 'inactive',
    },
    chunks: [
      { id: 'chunk-1', chunk_index: 0, content: 'Assistant: Find A+B in the report' },
      { id: 'chunk-2', chunk_index: 1, content: 'Assistant: Nothing here' },
        { id: 'chunk-3', chunk_index: 2, content: 'Assistant: We ran the real test and passed' },
        { id: 'chunk-4', chunk_index: 3, content: `Assistant: ${'the '.repeat(130)}real conditions, then a test` },
    ],
  })))
  await page.route(`**/api/assistants/claude-code/sessions/example/${SESSION_ID}*`, route => route.fulfill(json({
    session: {
      file_path: '/home/example/.claude/projects/example/search.jsonl',
      entries: [
        { uuid: 'entry-1', type: 'assistant', message: { role: 'assistant', content: [
          { type: 'tool_use', name: 'Bash', input: { command: 'echo A+B' } },
          { type: 'tool_result', content: 'A+B found' },
        ] } },
        { uuid: 'entry-2', type: 'assistant', message: { role: 'assistant', content: 'Nothing here' } },
      ],
    },
    pagination: { total_count: 2 },
  })))

  await page.goto(`/teams/${TEAM_ID}`)
  const search = page.getByPlaceholder('Search messages...')
  await expect(search).toBeVisible()
  await search.fill('a+b')
  await expect(page.locator('mark[class*="searchHighlight"]')).toHaveText('A+B')
  await expect(page.getByText('Nothing here')).toHaveCount(0)

    await page.locator('div[class*="searchResultClickable"]').first().click()
    await expect(page.getByText('Nothing here')).toBeVisible()
    await expect(page.locator('div[class*="searchContextTarget"]')).toContainText('A+B')
    await page.locator('div[class*="searchContextTarget"]').click({ button: 'right' })
    await expect(page.getByRole('button', { name: 'Copy chunk reference' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save to memory' })).toBeVisible()
    await page.getByRole('button', { name: 'Reply with message' }).click()
    const reply = page.getByRole('dialog', { name: 'Reply with message' })
    await expect(reply.getByRole('textbox', { name: 'Message' })).toHaveValue('> Find A+B in the report\n\n')
    await reply.getByRole('textbox', { name: 'Message' }).press('Escape')
    await expect(reply).toHaveCount(0)
    await page.getByRole('button', { name: 'Back to results' }).click()
    await expect(page.getByText('Nothing here')).toHaveCount(0)

  await page.getByRole('button', { name: 'Raw', exact: true }).click()
  await page.getByRole('button', { name: 'Tools', exact: true }).click()
  await expect(page.locator('mark[class*="searchHighlight"]')).toHaveCount(2)
  await expect(page.getByText('Nothing here')).toHaveCount(0)

    await page.locator('div[class*="searchResultClickable"]').first().click()
    await expect(page.getByText('Nothing here')).toBeVisible()
    await expect(page.locator('div[class*="searchContextTarget"]')).toContainText('A+B')

  await search.fill('')
  await expect(page.locator('mark[class*="searchHighlight"]')).toHaveCount(0)

    await page.getByRole('button', { name: 'Parsed', exact: true }).click()
    await search.fill('the real test')
    const phraseResults = page.locator('div[class*="searchResultClickable"]')
    await expect(phraseResults).toHaveCount(2)
    await expect(phraseResults.first()).toContainText('We ran the real test and passed')
    await expect(phraseResults.first()).toContainText('Exact phrase')
    await expect(phraseResults.first().locator('mark[class*="searchHighlight"]')).toHaveText('the real test')
    await expect(phraseResults.nth(1)).toContainText('real conditions, then a test')
    await expect(page.locator('mark[class*="searchHighlight"]').filter({ hasText: /^the$/i })).toHaveCount(0)
})

test('team parsed transcript formats markdown and hides live-message tool calls by default', async ({ page }) => {
  await page.route('**/api/sse*', route => route.abort())
  await page.route(`**/api/session-teams/${TEAM_ID}`, route => route.fulfill(json({
    team: { id: TEAM_ID, name: 'Transcript team', project_handle: 'khef' },
    members: [{ session_id: SESSION_ID, nickname: 'transcriptfixture', status: 'inactive', message_count: 3, project_handle: 'khef', file_path: null }],
  })))
  await page.route(`**/api/sessions/${SESSION_ID}?*`, route => route.fulfill(json({
    session: { id: SESSION_ID, nickname: 'transcriptfixture', message_count: 3, file_path: null, status: 'inactive' },
    chunks: [{
      id: 'chunk-1', chunk_index: 0,
      content: 'Assistant: **Formatted answer** with [a link](https://example.com)\n\nAssistant: [Tool: check_live_messages] {}\n\nUser: [Tool Result: check_live_messages] {"messages":[]}',
    }],
  })))

  await page.goto(`/teams/${TEAM_ID}`)
  const transcript = page.locator('div[class*="_conversation_"]')
  await expect(transcript.locator('strong')).toHaveText('Formatted answer')
  await expect(transcript.locator('a[href="https://example.com"]')).toHaveText('a link')
  await expect(transcript.getByText('Tool: check_live_messages')).toHaveCount(0)
  await expect(transcript.getByText('Tool Result: check_live_messages')).toHaveCount(0)

  await page.getByRole('button', { name: 'Tools', exact: true }).click()
  await expect(transcript.getByText('Tool: check_live_messages')).toBeVisible()
  await expect(transcript.getByText('Tool Result: check_live_messages')).toBeVisible()
})
