import { expect, test } from '@playwright/test'

const TEAM_ID = '2517b1b6-3982-4611-873c-ef1a085521b2'
const SESSION_ID = '78abc035-dcb1-420d-89cd-7617b469e1b6'

function json(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) }
}

test('team session polling does not move the transcript being read', async ({ page }) => {
  const chunks = Array.from({ length: 48 }, (_, index) => ({
    id: `5158e674-1227-4e17-ab3a-${String(index).padStart(12, '0')}`,
    chunk_index: index,
    message_count: 1,
    content: `Assistant: turn ${index}\n${Array.from({ length: 12 }, (__, line) =>
      `line ${line} from turn ${index}`
    ).join('\n')}`,
  }))
  let sessionRequests = 0

  await page.route('**/api/sse*', (route) => route.abort())
  await page.route(`**/api/session-teams/${TEAM_ID}`, (route) =>
    route.fulfill(json({
      team: {
        id: TEAM_ID,
        name: 'Scroll stability',
        description: null,
        project_handle: 'khef',
        project_name: 'Khef',
      },
      members: [{
        session_id: SESSION_ID,
        nickname: 'scrollfixture',
        status: 'active',
        summary: null,
        message_count: chunks.length,
        started_at: '2026-09-20T12:00:00.000Z',
        ended_at: null,
        model: null,
        context_window_tokens: null,
        last_seen_at: '2026-09-20T12:01:00.000Z',
        project_handle: 'khef',
        added_at: '2026-09-20T12:00:00.000Z',
        resumable: false,
        file_path: null,
      }],
    }))
  )
  await page.route(`**/api/sessions/${SESSION_ID}?*`, (route) => {
    sessionRequests += 1
    return route.fulfill(json({
      session: {
        id: SESSION_ID,
        nickname: 'scrollfixture',
        message_count: chunks.length,
        file_path: null,
        status: 'active',
      },
      // Return a fresh array on every request, just like a real polling response.
      chunks: chunks.map((chunk) => ({ ...chunk })),
    }))
  })
  await page.route('**/api/sessions/sync*', (route) => route.fulfill(json({ synced: 0 })))

  await page.goto(`/teams/${TEAM_ID}`)

  const conversation = page.locator('div[class*="_conversation_"]')
  await expect(conversation).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => conversation.evaluate((element) => element.scrollHeight)).toBeGreaterThan(2_000)

  // Let the virtual list learn the large real row heights, then park at the
  // bottom where discarding those measurements produces an obvious jump.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await conversation.evaluate((element) => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(150)
  }
  const before = await conversation.evaluate((element) => element.scrollTop)
  expect(before).toBeGreaterThan(1_000)

  await expect.poll(() => sessionRequests, { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  await page.waitForTimeout(250)

  const after = await conversation.evaluate((element) => element.scrollTop)
  expect(Math.abs(after - before)).toBeLessThanOrEqual(2)
})
