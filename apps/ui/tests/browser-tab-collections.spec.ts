import { expect, test, type Page } from '@playwright/test'

const pageOne = {
  page_id: '100',
  title: 'One',
  url: 'https://docs.example/one',
  host: 'docs.example',
  open_now: true,
  position: 1,
}
const pageTwo = {
  page_id: '101',
  title: 'Two',
  url: 'https://docs.example/two',
  host: 'docs.example',
  open_now: false,
  position: 2,
}
async function fixture(page: Page) {
  const state = {
    folders: [
      {
        id: '1',
        name: 'Work',
        parent_id: null as string | null,
        position: 0,
        page_count: 2,
      },
      {
        id: '2',
        name: 'Child',
        parent_id: '1' as string | null,
        position: 0,
        page_count: 0,
      },
      {
        id: '3',
        name: 'Home',
        parent_id: null as string | null,
        position: 2,
        page_count: 0,
      },
    ],
    members: { '1': [pageOne], '2': [], '3': [] } as Record<
      string,
      (typeof pageOne)[]
    >,
    writes: [] as { path: string; body: any }[],
    delay: 0,
    fail: '',
    reads: 0,
    next: 10,
  }
  await page.route('**/api/browser-tabs/**', async (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname.split('/browser-tabs')[1]
    const body = route.request().postDataJSON(),
      method = route.request().method()
    const ok = (json: unknown) => route.fulfill({ json })
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      state.writes.push({ path, body })
      if (state.delay) await new Promise((r) => setTimeout(r, state.delay))
      if (state.fail === path) {
        state.fail = ''
        return route.fulfill({
          status: 409,
          json: { error: 'Folder changed. Try again.' },
        })
      }
    }
    if (path === '/machines')
      return ok({ current: 'Fixture', machines: [{ machine: 'Fixture' }] })
    if (path === '/latest')
      return ok({
        id: 'c',
        outcome: 'ok',
        tabs: [],
        library: [pageOne, pageTwo],
      })
    if (path === '/topics') {
      state.reads++
      return ok({ topics: state.folders })
    }
    if (path === '/schedule') return ok({ schedule: null })
    if (path === '/parking')
      return ok({ batch: null, earlier: [], batches: [] })
    if (path === '/sessions') return ok({ sessions: [] })
    if (path === '/collections' && method === 'POST') {
      if (body.id)
        Object.assign(state.folders.find((f) => f.id === body.id)!, {
          name: body.name,
        })
      else {
        const folder = {
          id: String(state.next++),
          parent_id: body.parent_id,
          name: body.name,
          position: 50,
          page_count: 0,
        }
        state.folders.push(folder)
        state.members[folder.id] = []
        return ok(folder)
      }
      return ok({ saved: true })
    }
    if (path === '/collections/move') {
      if (body.item.kind === 'folder') {
        const f = state.folders.find((f) => f.id === body.item.id)!
        f.parent_id = body.destination
        state.folders = state.folders.filter((t) => t !== f)
        const offset = body.before
          ? state.folders.findIndex((t) => t.id === body.before.id)
          : state.folders.length
        state.folders.splice(offset, 0, f)
        state.folders
          .filter((t) => t.parent_id === body.destination)
          .forEach((t, i) => (t.position = i))
      } else {
        const source = state.members[body.source],
          idx = source.findIndex((p) => p.page_id === body.item.id)
        const entry = source.splice(idx, 1)[0]
        const dest = state.members[body.destination]
        dest.splice(
          body.before
            ? dest.findIndex((p) => p.page_id === body.before.id)
            : dest.length,
          0,
          entry,
        )
        dest.forEach((p, i) => (p.position = i + 2))
      }
      return ok({ moved: true })
    }
    if (path === '/collections/place') {
      state.members[body.collection_id].push(
        ...[pageOne, pageTwo].filter((p) => body.page_ids.includes(p.page_id)),
      )
      return ok({ inserted: body.page_ids })
    }
    if (path === '/collections/remove') {
      state.members[body.collection_id] = state.members[
        body.collection_id
      ].filter((p) => !body.page_ids.includes(p.page_id))
      return ok({ removed: true })
    }
    if (path.endsWith('/pages'))
      return ok({ pages: state.members[path.split('/')[2]] || [] })
    if (method === 'DELETE') {
      state.folders = state.folders.filter(
        (f) => f.id !== path.split('/').at(-1),
      )
      return ok({ deleted: true })
    }
    return ok({})
  })
  await page.goto('/tabs?view=collections&collection=1')
  await expect(
    page.getByRole('link', { name: 'One', exact: true }),
  ).toBeVisible()
  return state
}
test('new folder draft and focus survive polling and validation errors; saving remains single during retries', async ({
  page,
}) => {
  const s = await fixture(page)
  const create = page.getByRole('button', { name: 'New folder', exact: true })
  await create.click()
  const d = page.getByRole('dialog'),
    input = d.getByRole('textbox', { name: 'Folder name' })
  await expect(input).toBeFocused()
  await expect(
    d.getByRole('button', { name: 'Create', exact: true }),
  ).toBeDisabled()
  await input.pressSequentially('Workshop')
  const before = s.reads
  await expect.poll(() => s.reads).toBeGreaterThan(before)
  await expect(input).toHaveValue('Workshop')
  await expect(input).toBeFocused()
  expect(s.writes).toHaveLength(0)
  s.fail = '/collections'
  await input.press('Enter')
  await expect(d.getByRole('alert')).toContainText('Try again')
  await expect(input).toHaveValue('Workshop')
  s.delay = 300
  await input.press('Enter')
  await input.press('Enter')
  await page.keyboard.press('Escape')
  await expect(d).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Workshop', exact: true }),
  ).toBeVisible()
  expect(s.writes.filter((w) => w.path === '/collections')).toHaveLength(2)
  expect(s.writes[1].body).toEqual({ name: 'Workshop', parent_id: '1' })
})
test('Escape and Cancel discard drafts and restore trigger focus', async ({
  page,
}) => {
  const s = await fixture(page)
  const create = page.getByRole('button', {
    name: 'New collection',
    exact: true,
  })
  for (const mode of ['Escape', 'Cancel']) {
    await create.click()
    const d = page.getByRole('dialog')
    const name = d.getByRole('textbox', { name: 'Folder name' })
    await expect(name).toHaveValue('')
    await name.fill('Discard')
    if (mode === 'Escape') await page.keyboard.press('Escape')
    else await d.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(d).toHaveCount(0)
    await expect(create).toBeFocused()
  }
  expect(s.writes).toHaveLength(0)
})
test('moves folder while excluding itself and descendants, including a stale destination', async ({
  page,
}) => {
  const s = await fixture(page)
  await page
    .getByRole('button', {
      name: 'More actions for collection Work',
      exact: true,
    })
    .click()
  await page.getByRole('button', { name: 'Move to…', exact: true }).click()
  const d = page.getByRole('dialog'),
    select = d.getByRole('combobox', { name: 'Destination' })
  await expect(select.locator('option')).toHaveText(['Choose a folder', 'Home'])
  await select.selectOption('3')
  s.folders = s.folders.filter((f) => f.id !== '3')
  await expect(
    d.getByRole('button', { name: 'Move', exact: true }),
  ).toBeDisabled()
  expect(s.writes).toHaveLength(0)
  s.folders.push({
    id: '4',
    name: 'Other',
    parent_id: null,
    position: 3,
    page_count: 0,
  })
  await select.selectOption('4')
  s.fail = '/collections/move'
  await d.getByRole('button', { name: 'Move', exact: true }).click()
  await expect(d.getByRole('alert')).toContainText('Try again')
  await d.getByRole('button', { name: 'Move', exact: true }).click()
  await expect(d).toHaveCount(0)
  expect(s.writes[1].body).toEqual({
    item: { id: '1', kind: 'folder' },
    source: null,
    destination: '4',
    before: null,
  })
})
test('adds, reorders, moves and removes page references; library remains selectable', async ({
  page,
}) => {
  const s = await fixture(page)
  await page.getByRole('button', { name: 'Add pages…' }).click()
  const d = page.getByRole('dialog')
  await d.getByRole('textbox', { name: 'Find pages to add' }).fill('two')
  await d.getByRole('checkbox', { name: /Two/ }).check()
  s.fail = '/collections/place'
  await d.getByRole('button', { name: 'Add pages', exact: true }).click()
  await expect(d.getByRole('alert')).toBeVisible()
  await expect(d.getByRole('checkbox', { name: /Two/ })).toBeChecked()
  await d.getByRole('button', { name: 'Add pages', exact: true }).click()
  const contents = page.getByRole('region', { name: 'Collection contents' })
  const one = contents.getByRole('listitem', { name: 'One', exact: true })
  await expect(contents.getByRole('link')).toHaveText(['One', 'Two'])
  await one.focus()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(contents.getByRole('link')).toHaveText(['Two', 'One'])
  await expect(one).toBeFocused()
  await one.dragTo(
    page
      .getByRole('navigation', { name: 'Collection folders' })
      .getByRole('button', { name: /Home/ }),
  )
  await expect(
    contents.getByRole('link', { name: 'One', exact: true }),
  ).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Collection folders' })
    .getByRole('button', { name: /Home/ })
    .click()
  await expect(
    contents.getByRole('link', { name: 'One', exact: true }),
  ).toBeVisible()
  await contents.getByRole('button', { name: 'More actions for One' }).click()
  await contents.getByRole('button', { name: 'Remove from folder' }).click()
  await d.getByRole('button', { name: 'Remove page', exact: true }).click()
  await expect(contents.getByText('This folder is empty.')).toBeVisible()
  await contents.getByRole('button', { name: 'Add pages…' }).click()
  await expect(d.getByRole('checkbox', { name: /One/ })).toBeVisible()
  expect(s.writes.at(-1)?.path).toBe('/collections/remove')
})
test('protects folders with children and allows leaf rename and delete', async ({
  page,
}) => {
  const s = await fixture(page)
  await page
    .getByRole('button', { name: 'More actions for collection Work' })
    .click()
  await page.getByRole('button', { name: 'Delete folder', exact: true }).click()
  const d = page.getByRole('dialog')
  await expect(
    d.getByRole('button', { name: 'Delete folder', exact: true }),
  ).toBeDisabled()
  await page.keyboard.press('Escape')
  await page
    .getByRole('button', { name: 'More actions for Child', exact: true })
    .click()
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  const field = d.getByRole('textbox', { name: 'Folder name' })
  await field.fill('Papers')
  await field.press('Enter')
  const more = page.getByRole('button', {
    name: 'More actions for Papers',
    exact: true,
  })
  await more.click()
  await page.getByRole('button', { name: 'Delete folder', exact: true }).click()
  s.fail = '/collections/2'
  await d.getByRole('button', { name: 'Delete folder', exact: true }).click()
  await expect(d.getByRole('alert')).toContainText('Try again')
  await d.getByRole('button', { name: 'Delete folder', exact: true }).click()
  await expect(more).toHaveCount(0)
})
test('narrow collections layout keeps folder navigation and session creation reachable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await fixture(page)
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
  await page
    .getByRole('button', { name: 'Make a session', exact: true })
    .click()
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveValue(
    'Work',
  )
  await page.keyboard.press('Escape')
  await expect(
    page.getByRole('button', { name: 'Make a session', exact: true }),
  ).toBeFocused()
})

test('keyboard reorders root folders in the tree without changing the active folder', async ({
  page,
}) => {
  const s = await fixture(page)
  const tree = page.getByRole('navigation', { name: 'Collection folders' })
  const work = tree.getByRole('button', { name: /^Work/ })
  await work.focus()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(tree.locator('button[aria-pressed]').first()).toHaveText(
    /Home/,
  )
  await expect(work).toBeFocused()
  expect(s.writes[0].body).toEqual({
    item: { id: '1', kind: 'folder' },
    source: null,
    destination: null,
    before: null,
  })
  await expect(
    page.getByRole('heading', { name: 'Work', exact: true }),
  ).toBeVisible()
})
