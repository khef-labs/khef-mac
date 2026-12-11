import { expect, test } from '@playwright/test'

const TEAM_ID = '00000000-0000-7000-8000-624bf55df56f'

test('team board edits and clears its description', async ({ page }) => {
  let description = 'Initial scope'
  const updates: string[] = []

  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/active-sessions*', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ sessions: [] }),
  }))
  await page.route(`**/api/session-teams/${TEAM_ID}`, route => {
    if (route.request().method() === 'PATCH') {
      description = route.request().postDataJSON().description
      updates.push(description)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        team: { id: TEAM_ID, name: 'Scope team', description, updated_at: '2026-11-08T00:00:00Z' },
      }) })
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      team: { id: TEAM_ID, name: 'Scope team', description, updated_at: '2026-11-07T00:00:00Z' },
      members: [],
    }) })
  })

  await page.goto(`/teams/${TEAM_ID}`)
  const panel = page.getByRole('region', { name: 'Team description' })
  await expect(panel).toContainText('Initial scope')

  await panel.getByRole('button', { name: 'Edit team description' }).click()
  const input = panel.getByRole('textbox', { name: 'Team description text' })
  await input.fill('Expanded scope\nSecond line\n- First task\n- Second task')
  await panel.getByRole('button', { name: 'Save description' }).click()
  await expect(panel).toContainText('Expanded scope')
  const expand = panel.getByRole('button', { name: 'Expand team description' })
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expect(expand).toContainText('Expanded scope Second line')
  await expand.click()
  await expect(panel.getByRole('button', { name: 'Collapse team description' })).toHaveAttribute('aria-expanded', 'true')
  await expect(panel).toContainText('Second line')
  await expect(panel.locator('br')).toHaveCount(1)
  await expect(panel.getByRole('listitem')).toHaveText(['First task', 'Second task'])

  await panel.getByRole('button', { name: 'Edit team description' }).click()
  await input.fill('')
  await panel.getByRole('button', { name: 'Save description' }).click()
  await expect(panel).toContainText('Add a description to keep the team’s scope clear.')
  expect(updates).toEqual(['Expanded scope\nSecond line\n- First task\n- Second task', ''])
})

test('new team sends a multiline description', async ({ page }) => {
  let created: Record<string, unknown> | null = null
  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/projects*', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ projects: [
      { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', handle: 'alpha', name: 'Alpha' },
      { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', handle: 'beta', name: 'Beta' },
    ] }),
  }))
  await page.route('**/api/session-teams*', route => {
    if (route.request().method() === 'POST') {
      created = route.request().postDataJSON()
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({
        team: { id: TEAM_ID, name: 'New scope team', description: created?.description },
      }) })
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ teams: [{
      id: '11111111-2222-3333-4444-555555555555',
      name: 'Existing team',
      description: 'First line\nSecond line',
      updated_at: '2026-11-08T00:00:00Z',
    }] }) })
  })

  await page.goto('/teams')
  const existing = page.getByRole('link', { name: /Existing team/ })
  await expect(existing).toContainText('First line…')
  await expect(existing).not.toContainText('Second line')
  await page.getByRole('button', { name: 'New Team' }).click()
  await page.getByPlaceholder('Team name...').fill('New scope team')
  await page.getByRole('textbox', { name: 'Team description' }).fill('First line\nSecond line')
  await page.getByRole('checkbox', { name: 'Alpha' }).check()
  await page.getByRole('checkbox', { name: 'Beta' }).check()
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect.poll(() => created).toEqual({
    name: 'New scope team', description: 'First line\nSecond line',
    projects: ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'],
  })
})

test('team board adds and removes project associations', async ({ page }) => {
  const alpha = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', handle: 'alpha', name: 'Alpha' }
  const beta = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', handle: 'beta', name: 'Beta' }
  let associated = [alpha]
  const updates: string[][] = []

  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/active-sessions*', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ sessions: [] }),
  }))
  await page.route('**/api/projects*', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ projects: [alpha, beta] }),
  }))
  await page.route(`**/api/session-teams/${TEAM_ID}`, route => {
    if (route.request().method() === 'PATCH') {
      const ids: string[] = route.request().postDataJSON().projects
      updates.push(ids)
      associated = [alpha, beta].filter(project => ids.includes(project.id))
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        team: { id: TEAM_ID, name: 'Scope team', projects: associated, project_id: ids[0] || null },
      }) })
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      team: { id: TEAM_ID, name: 'Scope team', description: 'This team coordinates work across Khef projects, including shared session context, project knowledge, and follow-up tasks as its scope expands over time.', projects: associated, project_id: associated[0]?.id || null },
      members: [],
    }) })
  })

  await page.goto(`/teams/${TEAM_ID}`)
  await page.getByRole('button', { name: 'Edit team projects' }).click()
  const projectPicker = page.locator('form').filter({ hasText: 'Associated projects' })
  await expect.poll(() => projectPicker.evaluate(element => getComputedStyle(element).backgroundColor))
    .not.toBe('rgba(0, 0, 0, 0)')
  await expect(page.getByRole('checkbox', { name: 'Alpha' })).toBeChecked()
  await page.getByRole('checkbox', { name: 'Beta' }).check()
  await page.getByRole('button', { name: 'Save projects' }).click()
  await expect(page.getByTitle('Beta', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Edit team projects' }).click()
  await page.getByRole('checkbox', { name: 'Alpha' }).uncheck()
  await page.getByRole('button', { name: 'Save projects' }).click()
  await expect(page.getByTitle('Alpha', { exact: true })).toHaveCount(0)
  expect(updates).toEqual([[alpha.id, beta.id], [beta.id]])
})

test('team board assigns, transfers, reloads, and clears a member lead', async ({ page }) => {
  const members = ['first', 'successor'].map(session_id => ({ session_id, nickname: session_id, status: 'inactive' }))
  let lead: string | null = null
  const updates: (string | null)[] = []
  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/active-sessions*', route => route.fulfill({ json: { sessions: [] } }))
  await page.route(`**/api/session-teams/${TEAM_ID}`, route => {
    if (route.request().method() === 'PATCH') {
      lead = route.request().postDataJSON().lead_session_id
      updates.push(lead)
    }
    return route.fulfill({ json: { team: { id: TEAM_ID, name: 'Lead test', lead_session_id: lead }, members } })
  })
  await page.goto(`/teams/${TEAM_ID}`)
  const badge = page.getByText('Lead', { exact: true })
  await expect(badge).toHaveCount(0)
  for (const id of ['first', 'successor', null]) {
    await page.getByText(id ?? 'successor', { exact: true }).first().click({ button: 'right' })
    await page.getByRole('button', { name: id ? 'Make Lead' : 'Clear team lead' }).click()
    await expect.poll(() => lead).toBe(id)
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Lead test' })).toBeVisible()
    if (id) await expect(badge.locator('..')).toContainText(id)
    else await expect(badge).toHaveCount(0)
  }
  expect(updates).toEqual(['first', 'successor', null])
})
