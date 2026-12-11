const assert = require('node:assert/strict')
const { once } = require('node:events')
const { chromium } = require('../../../apps/ui/node_modules/playwright')
const { createApp } = require('./server.cjs')

;(async () => {
  const writes = []
  const app = createApp({
    captureTabs: async () => [
      { tabs: [{ title: '<img src=x onerror="window.injected=true">', url: 'https://example.com/?private=omitted' }, { title: 'Keep this tab', url: 'https://example.org/keep' }] },
      { tabs: [{ title: 'Window two', url: 'https://example.net/' }] },
    ],
    fetchApi: async (url, options) => {
      if (!options.method) return Response.json({ projects: [{ handle: 'khef', id: '00000000-0000-4000-8000-000000000002' }] })
      writes.push(JSON.parse(options.body))
      return Response.json({ memory: { id: '00000000-0000-4000-8000-000000000001' } })
    },
  })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${app.address().port}`)
    await page.getByRole('button', { name: 'Capture open tabs' }).click()
    await page.getByRole('heading', { name: 'Window 2', exact: true }).waitFor()
    assert.equal(await page.locator('input[type=checkbox]').count(), 3)
    assert.equal(await page.locator('input:checked').count(), 0)
    assert.equal(await page.locator('#preview img').count(), 0)
    assert.equal(await page.evaluate(() => window.injected), undefined)
    assert.equal(await page.getByRole('button', { name: 'Save selected tabs' }).isDisabled(), true)
    assert.equal(writes.length, 0)
    await page.getByRole('button', { name: 'Select all', exact: true }).click()
    assert.equal(await page.locator('input:checked').count(), 3)
    await page.getByRole('button', { name: 'Clear selection' }).click()
    await page.locator('input[value="1:2"]').check()
    await page.getByRole('button', { name: 'Save selected tabs' }).click()
    await page.getByRole('link', { name: 'http://localhost:5174/memories/00000000-0000-4000-8000-000000000001' }).waitFor()
    assert.equal(writes.length, 1)
    assert.match(writes[0].content, /https:\/\/example.org\/keep/)
    assert.doesNotMatch(writes[0].content, /private=|example.net|onerror/)
    assert.equal(await page.locator('#save').isHidden(), true)
    console.log('Browser fixture passed: ordered preview, safe text rendering, select/clear, explicit selected-only save, memory link. No real Chrome or Khef API accessed.')
  } finally {
    await browser.close()
    app.closeAllConnections()
    await new Promise(resolve => app.close(resolve))
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
