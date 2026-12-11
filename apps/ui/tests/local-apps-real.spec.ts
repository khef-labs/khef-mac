import { test, expect } from '@playwright/test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'

test('browser starts and stops an app through Vite and the real control API', async ({ page }) => {
  test.setTimeout(60000)
  const directory = await mkdtemp(path.join(tmpdir(), 'khef-apps-browser-'))
  const uiPort = await new Promise<number>(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = (server.address() as { port: number }).port; server.close(() => resolve(port)) }) })
  const origin = `http://127.0.0.1:${uiPort}`
  await writeFile(path.join(directory, 'apps.json'), JSON.stringify([{ id: 'browser-app', name: 'Browser app', executable: process.execPath, args: ['-e', 'for (let i=1;i<=120;i++) console.log(`line ${i}`); setInterval(() => {}, 1000)'], cwd: directory }]))
  let api: ChildProcessWithoutNullStreams | undefined
  let vite: ChildProcessWithoutNullStreams | undefined
  try {
    api = spawn(process.execPath, [path.resolve('../api/tests/local-apps-fixture.cjs')], { env: { ...process.env, HOST: '127.0.0.1', KHEF_LOCAL_APPS_DIR: directory, CORS_ORIGINS: origin }, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines = createInterface({ input: api.stdout })
    const apiPort = await new Promise<number>((resolve, reject) => { lines.once('line', line => resolve(JSON.parse(line).port)); api!.once('exit', () => reject(new Error('Fixture API exited'))) })
    vite = spawn(process.execPath, [path.resolve('node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], { cwd: process.cwd(), env: { ...process.env, KHEF_PROXY_TARGET: `http://127.0.0.1:${apiPort}/api` }, stdio: ['pipe', 'pipe', 'pipe'] })
    let ready = false
    for (let i = 0; i < 100; i++) { try { if ((await fetch(origin)).ok) { ready = true; break } } catch {} await new Promise(resolve => setTimeout(resolve, 100)) }
    expect(ready).toBe(true)
    await page.goto(`${origin}/apps`)
    const splash = page.getByRole('button', { name: 'Get Started' })
    if (await splash.isVisible()) await splash.click()
    await page.getByRole('button', { name: 'Start Browser app' }).click()
    await expect(page.getByRole('button', { name: 'Stop Browser app' })).toBeVisible()
    await page.getByRole('button', { name: 'Logs' }).click()
    await expect(page.locator('pre')).toContainText('line 120')
    const preview = await page.locator('pre').innerText()
    expect(preview.split('\n')).toHaveLength(100)
    expect(preview.split('\n')[0]).toBe('line 21')
    const opened = page.waitForEvent('popup')
    await page.getByRole('button', { name: 'Open full log for Browser app' }).click()
    const logTab = await opened
    await expect(logTab.locator('body')).toContainText('line 1\n')
    await expect(logTab.locator('body')).toContainText('line 120')
    await page.getByRole('button', { name: 'Stop Browser app' }).click()
    await expect(page.getByRole('button', { name: 'Start Browser app' })).toBeVisible()
  } finally {
    for (const child of [vite, api]) if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await new Promise<void>(resolve => child!.once('exit', () => resolve())) }
    await rm(directory, { recursive: true, force: true })
  }
})
