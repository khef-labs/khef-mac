import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'

test('sample app runs a Kdag prompt and displays its result', async ({ page }) => {
  test.setTimeout(30000)
  const jobId = '00000000-0000-7000-8000-d8e010a2a2c0'
  let prompt = ''
  const api = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/kdag/job' && request.method === 'POST') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => { prompt = JSON.parse(body).inputs.prompt; response.writeHead(201); response.end(JSON.stringify({ job: { id: jobId } })) })
    } else if (request.url === `/api/kdag/job/${jobId}/run`) { response.writeHead(202); response.end(JSON.stringify({ status: 'queued' })) }
    else if (request.url === `/api/kdag/job/${jobId}`) response.end(JSON.stringify({ runs: [{ status: 'completed' }], output: 'A helpful answer.' }))
    else { response.writeHead(404); response.end('{}') }
  })
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve))
  const apiPort = (api.address() as { port: number }).port
  const portServer = createServer()
  await new Promise<void>(resolve => portServer.listen(0, '127.0.0.1', resolve))
  const port = (portServer.address() as { port: number }).port
  await new Promise<void>(resolve => portServer.close(() => resolve()))
  const require = createRequire(path.resolve('../api/package.json'))
  const sample = spawn(process.execPath, [require.resolve('tsx/cli'), path.resolve('../../examples/local-apps/sample/server.ts')], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), KHEF_API_URL: `http://127.0.0.1:${apiPort}` }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    let ready = false
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break } } catch {} await new Promise(resolve => setTimeout(resolve, 100)) }
    expect(ready).toBe(true)
    await page.goto(`http://127.0.0.1:${port}/?khef_theme=dark`)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.getByLabel('Prompt').fill('Explain Kdag simply')
    await page.getByRole('button', { name: 'Run job' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Job completed.' })).toBeVisible()
    await expect(page.getByText('A helpful answer.')).toBeVisible()
    expect(prompt).toBe('Explain Kdag simply')
  } finally {
    if (sample.exitCode === null && sample.signalCode === null) { sample.kill('SIGTERM'); await new Promise<void>(resolve => sample.once('exit', () => resolve())) }
    await new Promise<void>(resolve => api.close(() => resolve()))
  }
})
