import { expect, test } from '@playwright/test'

const SESSION_ID = '00000000-0000-7000-8000-ac7a755e650f'
const TARGET_TEXT = 'needle context anchor'

function json(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) }
}

test('clicking a transcript search result opens and highlights it in context', async ({ page }) => {
  const chunks = Array.from({ length: 60 }, (_, index) => ({
    id: `5158e674-1227-4e17-ab3a-${String(index).padStart(12, '0')}`,
    chunk_index: index,
    message_count: 1,
    content: `Assistant: ${index === 5 ? TARGET_TEXT : `ordinary turn ${index}`}\n${Array.from(
      { length: 8 },
      (__, line) => `supporting line ${line} from turn ${index}`
    ).join('\n')}`,
  }))

  await page.route('**/api/sse*', (route) => route.abort())
  await page.route('**/api/kdag/backends', (route) => route.fulfill(json({ backends: [] })))
  await page.route('**/api/sessions/*/summary', (route) =>
    route.fulfill(json({ summary: null, snapshots: [], job: null, batches: { total: 0, new: 0 } }))
  )
  await page.route('**/api/sessions/*/context-budget', (route) => route.fulfill(json({ budget: null })))
  await page.route('**/api/sessions/*/live-memory', (route) => route.fulfill(json({ memory: null })))
  await page.route('**/api/sessions/*/raw*', (route) =>
    route.fulfill(json({ session: { entries: [] }, total_count: 0 }))
  )
  await page.route('**/api/active-sessions*', (route) => route.fulfill(json({ sessions: [] })))
  await page.route(`**/api/sessions/${SESSION_ID}?*`, (route) =>
    route.fulfill(json({
      session: {
        id: SESSION_ID,
        nickname: 'searchfixture',
        message_count: chunks.length,
        started_at: '2026-09-20T12:00:00.000Z',
        ended_at: '2026-09-20T12:10:00.000Z',
        project: { id: '00000000-0000-7000-8000-d8e010a2a2c0', handle: 'khef', display_name: 'Khef', name: 'khef' },
        assistant: { handle: 'codex-cli', name: 'Codex CLI' },
        file_path: `/tmp/${SESSION_ID}.jsonl`,
        status: 'ended',
      },
      chunks,
    }))
  )

  await page.goto(`/sessions/${SESSION_ID}`)
  const search = page.getByPlaceholder('Search messages...')
  await expect(search).toBeVisible({ timeout: 15_000 })
  await search.fill('needle context')

  const result = page.locator('[class*="_searchResultClickable_"]')
  await expect(result).toContainText(TARGET_TEXT)
  await expect(page.getByText('1 match', { exact: true })).toBeVisible()
  await result.click()

  await expect(page.getByText('Viewing a match in transcript context')).toBeVisible()
  const target = page.locator('[class*="_searchContextTarget_"]')
  await expect(target).toContainText(TARGET_TEXT)
  await expect(target.locator('mark')).toHaveCount(2)
  await expect(page.getByText('ordinary turn 6', { exact: false })).toBeVisible()

  await page.getByRole('button', { name: 'Back to matches' }).click()
  await expect(page.getByText('Viewing a match in transcript context')).toBeHidden()
  await expect(page.getByText('ordinary turn 6', { exact: false })).toBeHidden()
  await expect(result).toBeVisible()
})
