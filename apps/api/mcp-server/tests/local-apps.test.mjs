import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { handleTool, tools } from '../build/tools/local-apps.js'

test('local app tools use the private token and send structured operations', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'khef-mcp-apps-'))
  const oldDirectory = process.env.KHEF_LOCAL_APPS_DIR
  const oldUrl = process.env.KHEF_API_URL
  const previousFetch = globalThis.fetch
  try {
    await writeFile(path.join(directory, 'agent-token'), 'a'.repeat(64))
    process.env.KHEF_LOCAL_APPS_DIR = directory
    process.env.KHEF_API_URL = 'http://127.0.0.1:3201'
    const calls = []
    globalThis.fetch = async (url, options) => { calls.push({ url, options }); return new Response('{"ok":true}', { status: 200 }) }
    assert.equal(tools.length, 4)
    await handleTool('control_local_app', { id: 'sample-app', action: 'restart' }, {}, {})
    assert.equal(calls[0].url, 'http://127.0.0.1:3201/api/local-apps/sample-app/restart')
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${'a'.repeat(64)}`)
    const app = { id: 'sample', name: 'Sample', executable: 'node', cwd: '/tmp' }
    await handleTool('update_local_app', { app }, {}, {})
    assert.deepEqual(JSON.parse(calls[1].options.body), { app, update: true })
    process.env.KHEF_API_URL = 'https://example.com'
    await assert.rejects(handleTool('list_local_apps', {}, {}, {}), /loopback/)
    assert.equal(calls.length, 2)
  } finally {
    globalThis.fetch = previousFetch
    if (oldDirectory === undefined) delete process.env.KHEF_LOCAL_APPS_DIR; else process.env.KHEF_LOCAL_APPS_DIR = oldDirectory
    if (oldUrl === undefined) delete process.env.KHEF_API_URL; else process.env.KHEF_API_URL = oldUrl
    await rm(directory, { recursive: true, force: true })
  }
})
