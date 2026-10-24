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
      status: 'inactive',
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
    ],
  })))
  await page.route(`**/api/assistants/claude-code/sessions/khef/${SESSION_ID}*`, route => route.fulfill(json({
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

  await page.getByRole('button', { name: 'Raw', exact: true }).click()
  await expect(page.locator('mark[class*="searchHighlight"]')).toHaveCount(2)
  await expect(page.getByText('Nothing here')).toHaveCount(0)

  await search.fill('')
  await expect(page.locator('mark[class*="searchHighlight"]')).toHaveCount(0)
})
