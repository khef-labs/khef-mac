import { expect, test, type Page } from '@playwright/test'

function saved(index: number, kind = 'parked'): any {
  return {
    id: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
    kind,
    machine: 'Fixture Mac',
    name: 'Session ' + index,
    notes: '',
    labels: index === 1 ? ['design'] : [],
    created_at: new Date(Date.now() - index * 86400000).toISOString(),
    updated_at: new Date().toISOString(),
    restore_count: 0,
    last_restored_at: null,
    kept_count: index === 1 ? 1 : 0,
    windows: [
      {
        id: String(index * 10),
        position: 1,
        name: '',
        tabs: ['alpha', 'beta'].map((title, offset) => ({
          id: String(index * 100 + offset),
          state_id: String(index * 100 + offset),
          page_id: String(index * 100 + offset),
          title: `Saved ${index} ${title}`,
          url: `https://saved.example/${index}/${title}?account=1#exact`,
          position: offset + 1,
        })),
      },
    ],
  }
}
async function fixture(page: Page, count = 2, main = false) {
  const state = {
    sessions: Array.from({ length: count }, (_, index) =>
      saved(index + 1, index === 1 ? 'custom' : 'parked'),
    ),
    writes: [] as any[],
    reads: [] as string[],
    fail: 0,
    delay: 0,
    working: null as any,
  }
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }))
  await page.route('**/api/browser-tabs/**', async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.split('/browser-tabs')[1]
    const json = (data: any, status = 200) =>
      route.fulfill({ status, json: data })
    if (req.method() === 'GET') state.reads.push(path + url.search)
    else state.writes.push({ path, body: req.postDataJSON() })
    if (path === '/machines')
      return json({
        current: 'Fixture Mac',
        machines: [{ machine: 'Fixture Mac' }, { machine: 'Remote Mac' }],
      })
    if (path === '/latest')
      return json({
        id: 'capture',
        outcome: 'ok',
        observed_at: new Date().toISOString(),
        tabs: [],
        library: [
          {
            page_id: '1',
            title: 'Library example',
            url: 'https://library.example/',
            host: 'library.example',
            topics: [],
            is_open: false,
          },
        ],
        latest_attempt: { outcome: 'ok' },
      })
    if (path === '/topics') return json({ topics: [] })
    if (path === '/collections') return json({ collections: [] })
    if (path === '/schedule') return json({ schedule: null })
    if (path === '/parking')
      return json({ batch: state.working, batches: [], earlier: [] })
    if (path === '/sessions' && req.method() === 'GET')
      return json({ sessions: state.sessions })
    if (path === '/sessions') {
      const body = req.postDataJSON()
      if (state.delay)
        await new Promise((resolve) => setTimeout(resolve, state.delay))
      if (state.fail-- > 0)
        return json({ error: 'Session is busy. Try again.' }, 409)
      let target = state.sessions.find((session) => session.id === body.id)
      if (body.action === 'create') {
        target = saved(99, 'custom')
        target.name = body.name
        target.windows[0].tabs = []
        state.sessions.unshift(target)
      }
      if (body.action === 'update')
        Object.assign(
          target,
          Object.fromEntries(
            Object.entries(body).filter(([key]) =>
              ['name', 'notes', 'labels'].includes(key),
            ),
          ),
        )
      if (body.action === 'delete')
        state.sessions = state.sessions.filter(
          (session) => session.id !== body.id,
        )
      if (body.action === 'copy') {
        target = structuredClone(target)
        target.id = saved(98).id
        target.name += ' copy'
        target.kind = 'custom'
        state.sessions.unshift(target)
      }
      if (body.action === 'restore') {
        target.restore_count++
        target.last_restored_at = new Date().toISOString()
      }
      if (body.action === 'add-window')
        target.windows.push({
          id: '999',
          position: target.windows.length + 1,
          name: '',
          tabs: [],
        })
      if (body.action === 'remove-tab') {
        for (const w of target.windows)
          w.tabs = w.tabs.filter((tab: any) => tab.id !== body.tab_id)
      }
      if (body.action === 'undo-remove-tab')
        target.windows[0].tabs.unshift(saved(1).windows[0].tabs[0])
      if (body.action === 'move-tab') {
        const source = target.windows.find((w: any) =>
            w.tabs.some((tab: any) => tab.id === body.tab_id),
          ),
          tab = source.tabs.find((tab: any) => tab.id === body.tab_id)
        source.tabs = source.tabs.filter((tab: any) => tab.id !== body.tab_id)
        const dest = target.windows.find(
          (w: any) => w.id === (body.window_id || source.id),
        )
        dest.tabs.splice(body.position - 1, 0, tab)
      }
      if (body.action === 'add-tabs')
        target.windows
          .find((w: any) => w.id === body.window_id)
          .tabs.push({
            id: '9999',
            state_id: '1',
            page_id: '1',
            title: 'Library example',
            url: 'https://library.example/',
            position: 3,
          })
      return json({
        id: target?.id || body.id,
        batch_id: body.action === 'restore' ? 'restore-attempt' : undefined,
        created: body.action === 'restore',
      })
    }
    if (path === '/parking/prepare') {
      state.working = {
        id: '00000000-0000-4000-8000-000000000088',
        phase: 'preview',
        created_at: new Date().toISOString(),
        remaining: 1,
        ready: 1,
        kept: 1,
        restored: 0,
        total: 1,
        pause_reason: null,
        pause_requested_at: null,
        windows: [
          {
            id: '88',
            original_position: 1,
            items: [
              {
                state_id: '1',
                page_id: '1',
                title: 'Selected page',
                url: 'https://selected.example/',
                status: 'kept',
                keep_reason: 'selected',
                position: 1,
              },
              {
                state_id: '2',
                page_id: '2',
                title: 'Park me',
                url: 'https://park.example/',
                status: 'ready',
                keep_reason: null,
                position: 2,
              },
            ],
          },
        ],
      }
      return json({
        batch: state.working,
        batches: [state.working],
        earlier: [],
      })
    }
    if (path === '/parking/park-selected') {
      state.working = null
      return json({ batch: null, batches: [], earlier: [] })
    }
    if (path === '/parking/cancel') {
      state.working = null
      return json({ batch: null, batches: [], earlier: [] })
    }
    return json({})
  })
  await page.goto(main ? '/tabs' : '/tabs?view=sessions')
  await expect(
    page.getByRole('button', {
      name: main ? 'Capture now' : 'New session',
      exact: true,
    }),
  ).toBeEnabled()
  return state
}
const detail = (page: Page) =>
  page.getByRole('region', { name: 'Saved sessions' })

test('Sessions search and kind filters preserve full-session restore and repeat requests', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.getByRole('searchbox', { name: 'Search sessions' }).fill('alpha')
  await page.getByRole('button', { name: 'Made by you', exact: true }).click()
  await expect(
    page.getByRole('button', { name: /Session 1 Parked/ }),
  ).toHaveCount(0)
  await page.getByRole('button', { name: /Session 2 Yours/ }).click()
  await page.getByRole('button', { name: 'Restore…', exact: true }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Restore', exact: true })
    .click()
  await expect
    .poll(
      () =>
        state.writes.filter((write) => write.body.action === 'restore').length,
    )
    .toBe(1)
  const first = state.writes.find(
    (write) => write.body.action === 'restore',
  ).body
  expect(first).toMatchObject({ id: saved(2).id, mode: 'new_windows' })
  expect(first).not.toHaveProperty('tab_id')
  expect(first.request_id).toMatch(/^[0-9a-f-]{36}$/)
  await page.getByRole('button', { name: 'Restore…', exact: true }).click()
  await page
    .getByRole('dialog')
    .getByRole('combobox')
    .selectOption('current_window')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Restore', exact: true })
    .click()
  await expect
    .poll(
      () =>
        state.writes.filter((write) => write.body.action === 'restore').length,
    )
    .toBe(2)
  const second = state.writes.filter(
    (write) => write.body.action === 'restore',
  )[1].body
  expect(second.request_id).not.toBe(first.request_id)
  expect(second.mode).toBe('current_window')
})

test('typing a custom name survives polling and writes only on explicit create/save', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.getByRole('button', { name: 'New session', exact: true }).click()
  const input = page
    .getByRole('dialog')
    .getByRole('textbox', { name: 'Session name', exact: true })
  await input.pressSequentially('Project Alpha', { delay: 260 })
  await expect(input).toHaveValue('Project Alpha')
  expect(state.writes).toHaveLength(0)
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Create session', exact: true })
    .click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(
    detail(page).getByRole('textbox', { name: 'Session name', exact: true }),
  ).toHaveValue('Project Alpha')
  const edit = detail(page).getByRole('textbox', {
    name: 'Session name',
    exact: true,
  })
  await edit.fill('')
  await edit.pressSequentially('Project Beta', { delay: 260 })
  await expect(edit).toBeFocused()
  await expect(edit).toHaveValue('Project Beta')
  expect(state.writes).toHaveLength(1)
  await page.getByRole('button', { name: 'Save details', exact: true }).click()
  await expect.poll(() => state.writes.length).toBe(2)
  expect(state.writes[1].body).toMatchObject({
    action: 'update',
    name: 'Project Beta',
  })
})

test('labels, tab removal undo, keyboard ordering, moving windows and add-page picker', async ({
  page,
}) => {
  const state = await fixture(page)
  await page
    .getByRole('textbox', { name: 'New session label', exact: true })
    .fill('research')
  await page.getByRole('button', { name: 'Add label', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Remove label research' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Move Saved 1 beta up' }).focus()
  await page.keyboard.press('Enter')
  await expect
    .poll(() => state.sessions[0].windows[0].tabs[0].title)
    .toBe('Saved 1 beta')
  await page
    .getByRole('button', { name: 'Remove Saved 1 alpha from session' })
    .click()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Remove Saved 1 alpha from session' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Add a window', exact: true }).click()
  const move = page.getByRole('combobox', {
    name: 'Move Saved 1 alpha to window',
  })
  await expect(move).toBeVisible()
  await move.selectOption('999')
  await expect
    .poll(() => state.sessions[0].windows[1].tabs[0]?.title)
    .toBe('Saved 1 alpha')
  await page
    .getByRole('region', { name: 'Window 2', exact: true })
    .getByRole('button', { name: 'Add pages…' })
    .click()
  await page
    .getByRole('dialog')
    .getByRole('checkbox', { name: /Library example/ })
    .check()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Add 1 page', exact: true })
    .click()
  expect(state.writes.at(-1).body).toMatchObject({
    action: 'add-tabs',
    id: saved(1).id,
    window_id: '999',
    page_ids: ['1'],
  })
})

test('delete confirmation retains its target when polling reorders sessions', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.getByRole('button', { name: 'Delete session…' }).click()
  state.sessions.reverse()
  await expect
    .poll(
      () => state.reads.filter((path) => path.startsWith('/sessions')).length,
    )
    .toBeGreaterThan(1)
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Delete session', exact: true })
    .click()
  await expect.poll(() => state.writes.length).toBe(1)
  expect(state.writes[0].body).toMatchObject({
    action: 'delete',
    id: saved(1).id,
  })
  await expect(
    page.getByRole('button', { name: /Session 2 Yours/ }),
  ).toBeVisible()
})

test('failed restore retries use the same request ID and prevent double submission', async ({
  page,
}) => {
  const state = await fixture(page)
  state.fail = 1
  state.delay = 350
  await page.getByRole('button', { name: 'Restore…', exact: true }).click()
  const button = page
    .getByRole('dialog')
    .getByRole('button', { name: 'Restore', exact: true })
  await button.click()
  await expect(button).toBeDisabled()
  await expect(button).toBeEnabled()
  await expect(page.getByRole('alert')).toContainText('Session is busy')
  await button.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const requests = state.writes.filter(
    (write) => write.body.action === 'restore',
  )
  expect(requests).toHaveLength(2)
  expect(requests[1].body.request_id).toBe(requests[0].body.request_id)
})

test('uncapped session search and narrow layout keep controls inside viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const state = await fixture(page, 80)
  await page
    .getByRole('searchbox', { name: 'Search sessions' })
    .fill('Session 80')
  await page.getByRole('button', { name: /Session 80 Parked/ }).click()
  await expect(
    page.getByRole('textbox', { name: 'Session name', exact: true }),
  ).toHaveValue('Session 80')
  expect(state.sessions).toHaveLength(80)
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
  if (process.env.KHEF_TABS_SCREENSHOT)
    await page.screenshot({
      path: '../../shadow/saved-sessions-390.png',
      fullPage: true,
    })
})

test('parking remains mounted on Pages with explicit session name and labels', async ({
  page,
}) => {
  const state = await fixture(page, 2, true)
  await page.getByRole('button', { name: 'Park tabs…', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog
    .getByRole('textbox', { name: 'Session name', exact: true })
    .fill('Cleanup')
  await dialog
    .getByRole('textbox', { name: 'Labels', exact: true })
    .fill('home, research')
  await page.mouse.click(3, 3)
  await expect(dialog).toBeVisible()
  expect(
    state.writes.filter((write) => write.path.includes('park-selected')),
  ).toHaveLength(0)
  await dialog
    .getByRole('button', { name: 'Park and close 1 tab', exact: true })
    .click()
  const confirm = state.writes.find(
    (write) => write.path === '/parking/park-selected',
  )
  expect(confirm.body).toMatchObject({
    session_name: 'Cleanup',
    session_labels: ['home', 'research'],
    keep_state_ids: [],
  })
})

test('dragging a saved tab onto another window changes only the arrangement', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.getByRole('button', { name: 'Add a window' }).click()
  const destination = page.getByRole('region', {
    name: 'Window 2',
    exact: true,
  })
  const original = page.getByRole('region', { name: 'Window 1', exact: true })
  const handle = original
    .getByRole('listitem')
    .filter({ hasText: 'Saved 1 beta' })
    .locator('[draggable=true]')
  await handle.dragTo(destination.getByRole('heading'))
  await expect(
    destination.getByRole('link', { name: 'Saved 1 beta' }),
  ).toBeVisible()
  expect(state.writes.map((write) => write.body.action)).toEqual([
    'add-window',
    'move-tab',
  ])
})

test('an empty session search hides stale details and restore controls', async ({
  page,
}) => {
  await fixture(page)
  await page
    .getByRole('searchbox', { name: 'Search sessions' })
    .fill('absent fixture')
  await expect(page.getByText('No sessions match this search.')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Restore…', exact: true }),
  ).toHaveCount(0)
})
