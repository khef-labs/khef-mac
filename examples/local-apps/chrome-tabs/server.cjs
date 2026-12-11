const http = require('node:http')
const { randomUUID, randomBytes } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { capture, validateWindows, markdown } = require('./capture.cjs')

function createApp({ captureTabs = capture, fetchApi = fetch, api = process.env.KHEF_API_URL || 'http://127.0.0.1:3201' } = {}) {
  const token = randomBytes(32).toString('hex')
  const snapshots = new Map()
  const html = readFileSync(join(__dirname, 'index.html'), 'utf8').replace('__TOKEN__', token)
  const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)) }
  return http.createServer(async (req, res) => {
    const port = res.socket.localPort
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    if (!hosts.includes(req.headers.host)) return json(res, 403, { error: 'Invalid host' })
    if (req.method === 'GET' && req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html) }
    if (req.method !== 'POST' || !['/capture', '/save'].includes(req.url)) return json(res, 404, { error: 'Not found' })
    if (req.headers.origin !== `http://${req.headers.host}` || req.headers['x-prototype-token'] !== token || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return json(res, 403, { error: 'Untrusted request' })
    try {
      let body = ''
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 200000) return json(res, 413, { error: 'Request too large' }) }
      const input = JSON.parse(body)
      for (const [id, value] of snapshots) if (Date.now() - value.at > 15 * 60 * 1000) snapshots.delete(id)
      if (req.url === '/capture') {
        const windows = validateWindows(await captureTabs())
        const id = randomUUID()
        if (snapshots.size >= 5) snapshots.delete(snapshots.keys().next().value)
        snapshots.set(id, { windows, at: Date.now(), saving: false, saved: null })
        return json(res, 200, { snapshot: id, windows })
      }
      const snapshot = snapshots.get(input.snapshot)
      if (!snapshot) return json(res, 400, { error: 'Preview expired. Capture again.' })
      if (snapshot.saved) return json(res, 200, snapshot.saved)
      if (snapshot.saving) return json(res, 409, { error: 'Save already in progress.' })
      const validIds = new Set(snapshot.windows.flatMap(w => w.tabs.map(t => t.id)))
      if (!Array.isArray(input.selected) || !input.selected.length || input.selected.some(id => !validIds.has(id))) return json(res, 400, { error: 'Select at least one tab from this preview.' })
      if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200 || typeof input.project !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(input.project)) return json(res, 400, { error: 'Enter a title (up to 200 characters) and project handle.' })
      snapshot.saving = true
      try {
        const base = api.replace(/\/$/, '')
        // The memory write route requires a UUID, not a project handle.
        const lookup = await fetchApi(`${base}/api/projects?handle=${encodeURIComponent(input.project)}&includeHidden=true`, { signal: AbortSignal.timeout(10000) })
        if (!lookup.ok) return json(res, 502, { error: 'Unable to look up the Khef project.' })
        const projects = (await lookup.json()).projects
        const project = Array.isArray(projects) && projects.find(p => p.handle === input.project)
        if (!project || !/^[0-9a-f-]{36}$/i.test(project.id)) return json(res, 400, { error: 'No matching Khef project. Check the project handle.' })
        const response = await fetchApi(`${base}/api/projects/${project.id}/memories`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ handle: `chrome-tabs-${input.snapshot}`, title: input.title.trim(), type: 'user-note', content: markdown(snapshot.windows, input.selected, input.title.trim()) }),
        })
        if (!response.ok) return json(res, 502, { error: `Khef returned ${response.status}. Verify the project handle. If a save timed out, check Khef before retrying.` })
        const data = await response.json()
        const id = (data.memory || data).id
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid memory ID')
        snapshot.saved = { url: `http://localhost:5174/memories/${id}` }
        return json(res, 200, snapshot.saved)
      } finally { snapshot.saving = false }
    } catch (error) {
      json(res, error instanceof SyntaxError ? 400 : 502, { code: error.code || 'REQUEST_FAILED', error: error instanceof SyntaxError ? 'Invalid JSON request.' : error.code ? error.message : 'Request failed. Check Khef availability. If saving, check Khef before retrying.' })
    }
  })
}

if (require.main === module) {
  const fixture = process.argv.includes('--fixture')
  const options = fixture ? { captureTabs: async () => [
    { tabs: [{ title: 'Example documentation', url: 'https://example.com/docs' }, { title: 'A second tab', url: 'https://example.org/' }] },
    { tabs: [{ title: 'Another window', url: 'https://example.net/' }] },
  ] } : {}
  createApp(options).listen(Number(process.env.PORT || 4312), '127.0.0.1', function () { console.log(`Chrome tabs prototype${fixture ? ' (synthetic fixture)' : ''}: http://127.0.0.1:${this.address().port}`) })
}
module.exports = { createApp }
