import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

test(
  'actual proxy accepts Tabs preflight and preserves origin and write guards through a real browser',
  { timeout: 30000 },
  async (t) => {
    const shadow = resolve(import.meta.dirname, '../../../shadow')
    await mkdir(shadow, { recursive: true })
    const scratch = await mkdtemp(resolve(shadow, 'tabs-proxy-'))
    let origin = '',
      writes = 0,
      reads = 0
    const upstream = createServer(async (req, res) => {
      if (req.url === '/api/browser-tabs/latest') {
        reads++
        assert.equal(req.headers['content-type'], undefined)
        assert.equal(req.headers['x-khef-capture'], undefined)
        res.setHeader('Content-Type', 'application/json')
        res.end('{"tabs":[]}')
        return
      }
      if (req.url === '/api/browser-tabs/capture' && req.method === 'POST') {
        if (
          req.headers.origin !== origin ||
          req.headers['x-khef-capture'] !== '1'
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end('{"error":"denied"}')
          return
        }
        for await (const _chunk of req) {
        } // Fixture only; no Chrome or Khef DB access.
        writes++
        res.setHeader('Content-Type', 'application/json')
        res.end('{"outcome":"ok"}')
        return
      }
      res.writeHead(404)
      res.end()
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    t.after(async () => {
      upstream.closeAllConnections()
      await new Promise((r) => upstream.close(r))
      await rm(scratch, { recursive: true, force: true })
    })
    const proxy = spawn(
      process.execPath,
      [resolve(import.meta.dirname, 'proxy.js')],
      {
        cwd: resolve(import.meta.dirname, '..'),
        env: {
          ...process.env,
          KHEF_PROXY_PORT: '0',
          KHEF_PROXY_TARGET: `http://127.0.0.1:${upstream.address().port}/api`,
          KHEF_PROXY_LOG: resolve(scratch, 'errors.log'),
          KHEF_TRACE_LOG: resolve(scratch, 'trace.log'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    t.after(async () => {
      if (proxy.exitCode === null) {
        const exited = once(proxy, 'exit')
        proxy.kill('SIGTERM')
        await exited
      }
    })
    const port = await new Promise((resolvePort, reject) => {
      let output = ''
      const timer = setTimeout(
        () => reject(Error('Proxy did not start')),
        10000,
      )
      proxy.stdout.on('data', (chunk) => {
        output += chunk
        const match = /listening on http:\/\/localhost:(\d+)/.exec(output)
        if (match) {
          clearTimeout(timer)
          resolvePort(Number(match[1]))
        }
      })
      proxy.once('exit', (code) => {
        clearTimeout(timer)
        reject(Error('Proxy exited ' + code))
      })
      proxy.once('error', reject)
    })
    const proxyBase = `http://127.0.0.1:${port}`
    const ui = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><title>Tabs proxy fixture</title>')
    })
    ui.listen(0, '127.0.0.1')
    await once(ui, 'listening')
    origin = `http://127.0.0.1:${ui.address().port}`
    t.after(async () => {
      ui.closeAllConnections()
      await new Promise((r) => ui.close(r))
    })
    const preflight = await fetch(proxyBase + '/api/browser-tabs/capture', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-khef-capture',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
    const allowed = preflight.headers
      .get('access-control-allow-headers')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
    assert.ok(allowed.includes('content-type'))
    assert.ok(allowed.includes('x-khef-capture'))
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.goto(origin)
    const result = await page.evaluate(async (base) => {
      const read = await fetch(base + '/api/browser-tabs/latest')
      const write = await fetch(base + '/api/browser-tabs/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-khef-capture': '1' },
        body: '{}',
      })
      return {
        read: read.status,
        write: write.status,
        body: await write.json(),
      }
    }, proxyBase)
    assert.deepEqual(result, { read: 200, write: 200, body: { outcome: 'ok' } })
    const denied = await fetch(proxyBase + '/api/browser-tabs/capture', {
      method: 'POST',
      headers: {
        Origin: 'https://untrusted.example',
        'Content-Type': 'application/json',
        'x-khef-capture': '1',
      },
      body: '{}',
    })
    assert.equal(denied.status, 403)
    assert.equal(writes, 1)
    assert.equal(reads, 1)
  },
)
