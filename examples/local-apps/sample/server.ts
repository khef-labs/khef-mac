import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const port = Number(process.env.PORT || 4310)
const api = (process.env.KHEF_API_URL || 'http://127.0.0.1:3201').replace(/\/$/, '')
const tokens = resolve(__dirname, '../../../apps/ui/src/styles/tokens.css')
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/tokens.css"><title>Khef sample app</title><style>
*{box-sizing:border-box}body{font:16px var(--font-sans);background:var(--bg);color:var(--fg);padding:40px}main{max-width:680px;margin:auto}.card{padding:24px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-md);margin-bottom:16px}p{color:var(--muted);line-height:1.5}button{background:var(--accent);color:var(--accent-fg);border:0;border-radius:var(--radius-sm);padding:10px 14px;cursor:pointer}button:disabled{opacity:.5;cursor:wait}textarea{width:100%;min-height:120px;padding:12px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:var(--radius-sm);font:inherit;resize:vertical}label{display:block;font-weight:600;margin:18px 0 8px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);padding:16px;border-radius:var(--radius-sm);font:14px/1.5 var(--font-mono)}a{color:var(--accent)}.hint{font-size:13px} @media(max-width:600px){body{padding:20px}}
</style></head><body><main><h1>Sample app</h1><div class="card"><h2>Khef connection</h2><p>This standalone app uses Khef's design tokens and can check whether the Khef API is available.</p><button id="check">Check Khef</button><p id="result" role="status">Not checked yet.</p></div><div class="card"><h2>Ask a question</h2><p>Run a Kdag Single Prompt job with Codex and see its response here.</p><form id="job-form"><label for="prompt">Prompt</label><textarea id="prompt" maxlength="4000" required placeholder="What would you like to ask?"></textarea><p class="hint">Each run creates a Kdag job and makes one assistant call.</p><button id="run" type="submit">Run job</button></form><p id="job-status" role="status" aria-live="polite"></p><p id="job-link" hidden></p><pre id="output" hidden></pre></div></main><script>
const theme=new URLSearchParams(location.search).get('khef_theme');if(theme==='dark'||theme==='light')document.documentElement.dataset.theme=theme;
document.querySelector('#check').onclick=async()=>{const el=document.querySelector('#result');el.textContent='Checking…';try{const r=await fetch('/api/status');const data=await r.json();el.textContent=data.available?'Khef API is available.':'Khef API is unavailable.'}catch{el.textContent='Khef API is unavailable.'}};
const form=document.querySelector('#job-form'),button=document.querySelector('#run'),status=document.querySelector('#job-status'),output=document.querySelector('#output'),link=document.querySelector('#job-link');
form.onsubmit=async(event)=>{event.preventDefault();const prompt=document.querySelector('#prompt').value.trim();if(!prompt)return;button.disabled=true;output.hidden=true;output.textContent='';link.hidden=true;status.textContent='Creating job…';let id;try{const response=await fetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt})});const data=await response.json();id=data.jobId;if(id){link.hidden=false;link.textContent='Job ID: '+id}if(!response.ok)throw new Error(data.error||'Unable to start job');status.textContent='Job '+data.status+'…';for(;;){await new Promise(resolve=>setTimeout(resolve,2000));const poll=await fetch('/api/jobs/'+encodeURIComponent(id));const job=await poll.json();if(!poll.ok)throw new Error(job.error||'Unable to check job');status.textContent='Job '+job.status+(job.status==='completed'?'.':'…');if(job.status==='completed'){output.textContent=job.output||'(No output)';output.hidden=false;break}if(job.status==='failed'||job.status==='canceled'){throw new Error(job.error||'Job '+job.status)}}}catch(error){status.textContent=error.message||'Unable to reach Khef.'}finally{button.disabled=false}};
</script></body></html>`

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

function trusted(request: IncomingMessage): boolean {
  const host = request.headers.host
  const origin = request.headers.origin
  if (!host || !origin) return false
  try {
    const parsed = new URL(origin)
    return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname) && parsed.host === host && parsed.port === String(port)
  } catch { return false }
}

async function khef(path: string, init: RequestInit = {}) {
  const response = await fetch(`${api}${path}`, { ...init, signal: AbortSignal.timeout(10000) })
  const data = await response.json() as Record<string, any>
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : `Khef returned ${response.status}`)
  return data
}

createServer(async (request, response) => {
  if (!['127.0.0.1:' + port, 'localhost:' + port].includes(request.headers.host || '')) { json(response, 403, { error: 'Invalid host' }); return }
  if (request.method === 'GET' && request.url === '/health') { response.writeHead(200); response.end('ok'); return }
  if (request.method === 'GET' && request.url === '/tokens.css') {
    try {
      let css: string
      try { const shared = await fetch(`${api}/api/local-apps/tokens.css`, { signal: AbortSignal.timeout(2000) }); if (!shared.ok) throw new Error('Unavailable'); css = await shared.text() }
      catch { css = await readFile(tokens, 'utf8') }
      response.writeHead(200, { 'Content-Type': 'text/css' }); response.end(css)
    }
    catch { response.writeHead(500); response.end('Khef styles unavailable') }
    return
  }
  if (request.method === 'GET' && request.url === '/api/status') {
    let available = false
    try { available = (await fetch(`${api}/health`, { signal: AbortSignal.timeout(2000) })).ok } catch { /* optional API */ }
    json(response, 200, { available }); return
  }
  if (request.method === 'POST' && request.url === '/api/jobs') {
    if (!trusted(request) || !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) { json(response, 403, { error: 'Untrusted request' }); return }
    let body = ''
    try {
      for await (const chunk of request) { body += chunk.toString(); if (Buffer.byteLength(body) > 16000) throw new Error('Prompt is too large') }
      const input = JSON.parse(body)
      if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 4000) throw new Error('Enter a prompt of at most 4000 characters')
      const created = await khef('/api/kdag/job', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ definition_key: 'custom', assistant_handle: 'codex-cli', inputs: { prompt: input.prompt.trim() } }) })
      const jobId = created.job?.id
      if (typeof jobId !== 'string' || !/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error('Khef returned an invalid job ID')
      try {
        const started = await khef(`/api/kdag/job/${jobId}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        json(response, 202, { jobId, status: started.status })
      } catch (error) { json(response, 502, { jobId, error: `Job was created but could not be started: ${(error as Error).message}` }) }
    } catch (error) {
      const message = (error as Error).message || 'Unable to create job'
      const invalid = error instanceof SyntaxError || message === 'Prompt is too large' || message.startsWith('Enter a prompt')
      json(response, invalid ? 400 : 502, { error: invalid ? message : `Unable to create job: ${message}` })
    }
    return
  }
  const match = /^\/api\/jobs\/([0-9a-f-]{36})$/i.exec(request.url || '')
  if (request.method === 'GET' && match) {
    try {
      const detail = await khef(`/api/kdag/job/${match[1]}`)
      const run = detail.runs?.[0]
      json(response, 200, { status: run?.status || 'pending', output: detail.output || null, error: run?.error || null })
    } catch (error) { json(response, 502, { error: (error as Error).message || 'Unable to check job' }) }
    return
  }
  if (request.method !== 'GET' || new URL(request.url || '/', 'http://localhost').pathname !== '/') { response.writeHead(404); response.end(); return }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(html)
}).listen(port, '127.0.0.1', () => console.log(`Sample app listening on http://127.0.0.1:${port}`))
