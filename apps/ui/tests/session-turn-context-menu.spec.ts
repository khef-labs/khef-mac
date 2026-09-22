import { expect, test } from '@playwright/test'

const SESSION_ID = '78abc035-dcb1-420d-89cd-7617b469e1b6'
const CHUNK_ID = '5158e674-1227-4e17-ab3a-0d3d81bf577d'
const TURN_TEXT = 'Copy this exact turn text.'

function json(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) }
}

test('turn context menu copies text or an addressable chunk reference', async ({ page }) => {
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
    route.fulfill(json({ sessions: [] }))
  )
  await page.route(`**/api/sessions/${SESSION_ID}?*`, (route) =>
    route.fulfill(json({
      session: {
        id: SESSION_ID,
        name: null,
        nickname: 'contextfixture',
        message_count: 1,
        started_at: '2026-09-20T12:00:00.000Z',
        ended_at: '2026-09-20T12:01:00.000Z',
        project: { id: '019bfb22-c7f9-7fa8-8383-9da68a0620aa', handle: 'khef', display_name: 'Khef', name: 'khef' },
        assistant: { handle: 'codex-cli', name: 'Codex CLI' },
        file_path: `/tmp/${SESSION_ID}.jsonl`,
        status: 'ended',
      },
      chunks: [{ id: CHUNK_ID, chunk_index: 0, message_count: 1, content: `Assistant: ${TURN_TEXT}` }],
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
})
