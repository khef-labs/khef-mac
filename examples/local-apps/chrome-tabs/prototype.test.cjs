const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { capture, validateWindows, markdown } = require('./capture.cjs')
const { createApp } = require('./server.cjs')

const windows = [{ tabs: [{ title: 'Docs <script>alert(1)</script>', url: 'https://example.com/?a=1&b=2' }, { title: 'Private', url: 'chrome://settings/' }] }, { tabs: [{ title: 'Window two', url: 'https://example.org/' }] }]

test('capture preserves window/tab order and uses only read operations', async () => {
  const result = await capture({ platform: 'darwin', run: async (command, args, options) => {
    assert.equal(command, '/usr/bin/osascript')
    assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e'])
    assert.match(args[3], /if \(!chrome.running\(\)\)/)
    assert.doesNotMatch(args[3], /\.activate\(|\.close\(|\.open\(|\.url\s*=/)
    assert.equal(options.timeout, 20000)
    return { stdout: JSON.stringify(windows) }
  } })
  assert.deepEqual(result.map(w => w.tabs.map(t => t.id)), [['1:1', '1:2'], ['2:1']])
  assert.equal(result[0].tabs[0].url, windows[0].tabs[0].url)
})

for (const [detail, code] of [['CHROME_NOT_RUNNING', 'CHROME_NOT_RUNNING'], ['Not authorized to send Apple events. (-1743)', 'AUTOMATION_DENIED']]) {
  test(`capture identifies ${code}`, async () => {
    await assert.rejects(capture({ platform: 'darwin', run: async () => { throw { stderr: detail } } }), error => error.code === code)
  })
}
test('unsupported platform never runs osascript', async () => {
  await assert.rejects(capture({ platform: 'linux', run: () => { assert.fail('must not run') } }), error => error.code === 'UNSUPPORTED_PLATFORM')
})
test('timeout and malformed output do not leak browser data', async () => {
  await assert.rejects(capture({ platform: 'darwin', run: async () => { throw { killed: true, stdout: 'private browsing' } } }), error => error.code === 'CAPTURE_TIMEOUT' && !error.message.includes('private browsing'))
  await assert.rejects(capture({ platform: 'darwin', run: async () => ({ stdout: 'private browsing' }) }), error => error.code === 'CAPTURE_FAILED' && !error.message.includes('private browsing'))
})
test('realistic execFile command echo cannot override stderr diagnostics or timeout flags', async () => {
  for (const [stderr, killed, expected] of [
    ['execution error: Not authorized to send Apple events. (-1743)', false, 'AUTOMATION_DENIED'],
    ['', true, 'CAPTURE_TIMEOUT'],
    ['execution error: unrelated failure (-1708)', false, 'CAPTURE_FAILED'],
    ['execution error: Error: CHROME_NOT_RUNNING (-2700)', false, 'CHROME_NOT_RUNNING'],
  ]) {
    await assert.rejects(capture({ platform: 'darwin', run: async (command, args) => {
      const error = new Error(`Command failed: ${command} ${args.join(' ')}\n${stderr}`)
      Object.assign(error, { stderr, killed, code: killed ? null : 1, signal: killed ? 'SIGTERM' : null })
      assert.match(error.message, /CHROME_NOT_RUNNING/)
      throw error
    } }), error => error.code === expected)
  }
})
test('markdown saves selected tabs only in source order and escapes HTML', () => {
  const text = markdown(validateWindows(windows), ['2:1', '1:1'], 'My tabs')
  assert.ok(text.indexOf('Window 1') < text.indexOf('Window 2'))
  assert.ok(!text.includes('chrome://settings/'))
  assert.ok(!text.includes('<script>'))
  assert.ok(text.includes('https://example.com/?a=1&b=2'))
})

async function fixture(fn) {
  const writes = []
  let captures = 0
  const app = createApp({ captureTabs: async () => { captures++; return windows }, fetchApi: async (url, options) => {
    if (!options.method) return Response.json({ projects: [{ handle: 'khef', id: '00000000-0000-4000-8000-000000000002' }] })
    writes.push({ url, body: JSON.parse(options.body) })
    return Response.json({ memory: { id: '00000000-0000-4000-8000-000000000001' } })
  } })
  app.listen(0, '127.0.0.1'); await once(app, 'listening')
  const base = `http://127.0.0.1:${app.address().port}`
  try {
    const html = await (await fetch(base)).text()
    const token = html.match(/const token='([a-f0-9]+)'/)[1]
    const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Prototype-Token': token, ...headers }, body: JSON.stringify(body) })
    await fn({ base, app, post, writes, captures: () => captures })
  } finally { await new Promise(resolve => app.close(resolve)); app.closeAllConnections() }
}

test('HTTP capture is transient; saving uses only selected server-side snapshot values and is idempotent', async () => fixture(async ({ post, writes }) => {
  const result = await post('/capture', {})
  assert.equal(result.status, 200)
  const preview = await result.json()
  assert.equal(writes.length, 0)
  const input = { snapshot: preview.snapshot, selected: ['2:1'], title: 'Chosen tabs', project: 'khef' }
  assert.equal((await post('/save', input)).status, 200)
  assert.equal((await post('/save', input)).status, 200)
  assert.equal(writes.length, 1)
  assert.match(writes[0].url, /\/api\/projects\/00000000-0000-4000-8000-000000000002\/memories$/)
  assert.equal(writes[0].body.type, 'user-note')
  assert.match(writes[0].body.content, /Window two/)
  assert.doesNotMatch(writes[0].body.content, /example.com|chrome:\/\//)
}))
test('HTTP rejects cross-origin, absent origin, absent token, unknown snapshots and forged tabs', async () => fixture(async ({ base, post, writes, captures }) => {
  for (const headers of [{ Origin: 'https://evil.example' }, { Origin: '' }, { 'X-Prototype-Token': '' }]) assert.equal((await post('/capture', {}, headers)).status, 403, JSON.stringify(headers))
  // Undici rewrites Host; use the native client to actually send a forged Host.
  const denied = await new Promise((resolve, reject) => {
    require('node:http').get(base, { headers: { Host: 'evil.example' } }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    }).on('error', reject)
  })
  assert.equal(denied, 403)
  assert.equal(captures(), 0)
  assert.equal((await post('/save', { snapshot: 'unknown' })).status, 400)
  const preview = await (await post('/capture', {})).json()
  assert.equal((await post('/save', { snapshot: preview.snapshot, selected: ['forged'], title: 'x', project: 'khef' })).status, 400)
  assert.equal((await post('/save', { snapshot: preview.snapshot, selected: [], title: 'x', project: 'khef' })).status, 400)
  assert.equal(writes.length, 0)
}))

module.exports = { fixture }
