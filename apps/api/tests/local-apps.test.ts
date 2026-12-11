import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import { createServer, request as httpRequest } from 'http';
import { createInterface } from 'readline';
import { LocalApps } from '../src/services/local-apps';
import localAppRoutes from '../src/routes/local-apps';

vi.mock('../src/services/active-sessions', () => ({ resolveSessionIds: vi.fn(async () => ['recipient-session']) }));
vi.mock('../src/services/live-messages', () => ({ deliverLiveMessage: vi.fn(async (from: string, to: string) => ({ message: { id: 'message-id', from_session_id: from, to_session_id: to }, delivered: true, queued: false })) }));

const directories: string[] = [];
const managers: LocalApps[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function setup() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'khef-local-apps-'));
  directories.push(directory);
  await fs.writeFile(path.join(directory, 'apps.json'), JSON.stringify([{ id: 'test-app', name: 'Test', executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: directory }]));
  const manager = new LocalApps(directory); managers.push(manager); await manager.initialize();
  return { manager, directory };
}

describe('local apps', () => {
  it('restores running apps after shutdown and preserves explicit stop', async () => {
    const { manager, directory } = await setup();
    await manager.change('test-app', 'start');
    expect((await manager.list()).apps[0].state).toBe('running');
    await manager.shutdown();
    const restored = new LocalApps(directory); managers.push(restored); await restored.initialize();
    expect((await restored.list()).apps[0].state).toBe('running');
    await restored.change('test-app', 'stop');
    await restored.shutdown();
    const stopped = new LocalApps(directory); managers.push(stopped); await stopped.initialize();
    expect((await stopped.list()).apps[0].state).toBe('stopped');
  }, 30000);

  it('restarts an app and keeps its desired state running', async () => {
    const { manager, directory } = await setup();
    const old = (await manager.change('test-app', 'start')).apps[0].pid;
    await manager.register({ id: 'test-app', name: 'Updated', executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: directory }, true);
    const app = (await manager.change('test-app', 'restart')).apps[0];
    expect(app.state).toBe('running'); expect(app.desired).toBe(true); expect(app.pid).not.toBe(old); expect(app.name).toBe('Updated');
  }, 30000);

  it('registers and updates definitions while honoring the registry lock', async () => {
    const { manager, directory } = await setup();
    const definition = { id: 'new-app', name: 'New app', executable: process.execPath, cwd: directory };
    await manager.register(definition);
    await expect(manager.register(definition)).rejects.toThrow('already exists');
    await manager.register({ ...definition, name: 'Updated' }, true);
    expect((await manager.list()).apps.find(app => app.id === 'new-app')?.name).toBe('Updated');
    await fs.mkdir(path.join(directory, 'apps.edit.lock'));
    await expect(manager.register({ ...definition, id: 'another' })).rejects.toThrow();
    await fs.rmdir(path.join(directory, 'apps.edit.lock'));
  });

  it('attributes messages to the running app and rejects forged or expired tokens', async () => {
    const { manager, directory } = await setup();
    const tokenFile = path.join(directory, 'app-token.txt');
    await manager.register({ id: 'messenger', name: 'Messenger', executable: process.execPath, cwd: directory, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(tokenFile)}, process.env.KHEF_APP_TOKEN); setInterval(() => {}, 1000)`] });
    await manager.change('messenger', 'start');
    for (let i = 0; i < 50; i++) { try { await fs.access(tokenFile); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); } }
    const token = await fs.readFile(tokenFile, 'utf8');
    const app = Fastify(); await app.register(localAppRoutes, { prefix: '/api/local-apps', manager });
    const headers = { host: 'localhost:3201', 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const payload = JSON.stringify({ to_session_id: 'recipient', content: 'hello' });
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/other/message', headers, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/messenger/message', headers: { ...headers, origin: 'http://localhost:5174' }, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/messenger/message', headers, payload })).statusCode).toBe(201);
    const { deliverLiveMessage } = await import('../src/services/live-messages');
    expect(deliverLiveMessage).toHaveBeenCalledWith('app:messenger', 'recipient-session', 'hello', { fromNickname: 'messenger' });
    await manager.change('messenger', 'stop');
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/messenger/message', headers, payload })).statusCode).toBe(403);
    await app.close();
  }, 30000);

  it('rejects untrusted browser requests before accessing the manager', async () => {
    const { manager } = await setup();
    const app = Fastify(); await app.register(cors, { origin: ['http://localhost:5174'] }); await app.register(localAppRoutes, { prefix: '/api/local-apps', manager });
    const headers = { host: 'localhost:3201', origin: 'http://evil.example', 'content-type': 'application/json', 'x-khef-local-apps': '1' };
    const stylesheet = await app.inject({ method: 'GET', url: '/api/local-apps/tokens.css', headers: { host: 'localhost:3201' } });
    expect(stylesheet.statusCode).toBe(200);
    expect(stylesheet.headers['content-type']).toContain('text/css');
    expect(stylesheet.body).toContain('--accent');
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers, payload: '{}' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { ...headers, origin: '', referer: 'http://localhost:5174/apps' }, payload: '{}' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { ...headers, host: 'evil.example', origin: 'http://localhost:5174' }, payload: '{}' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { ...headers, origin: 'http://localhost:5174', 'content-type': 'text/plain' }, payload: '{}' })).statusCode).toBe(415);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { ...headers, origin: 'http://localhost:5174' }, payload: '{}' })).statusCode).toBe(200);
    const token = await manager.agentToken();
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { host: 'localhost:3201', 'content-type': 'application/json', authorization: `Bearer ${token}` }, payload: '{}' })).statusCode).toBe(200);
    const agentHeaders = { host: 'localhost:3201', 'content-type': 'application/json', authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/register', headers: agentHeaders, payload: JSON.stringify({ app: { id: 'registered', name: 'Registered', executable: process.execPath, cwd: manager.directory, args: ['-e', 'setInterval(() => {}, 1000)'] } }) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/registered/start', headers: agentHeaders, payload: '{}' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/registered/restart', headers: agentHeaders, payload: '{}' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/registered/stop', headers: agentHeaders, payload: '{}' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { host: 'localhost:3201', 'content-type': 'application/json', authorization: 'Bearer bad' }, payload: '{}' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { ...headers, authorization: `Bearer ${token}` }, payload: '{}' })).statusCode).toBe(403);
    const preflight = await app.inject({ method: 'OPTIONS', url: '/api/local-apps/list', headers: { host: 'localhost:3201', origin: 'http://localhost:5174', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-khef-local-apps' } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:5174');
    const oldHost = process.env.HOST;
    try {
      process.env.HOST = '0.0.0.0';
      expect((await app.inject({ method: 'POST', url: '/api/local-apps/list', headers: { ...headers, origin: 'http://localhost:5174' }, payload: '{}' })).statusCode).toBe(403);
    } finally { if (oldHost === undefined) delete process.env.HOST; else process.env.HOST = oldHost; }
    await app.close();
  });

  it('shows only the last 100 lines and opens all retained logs via a one-use link', async () => {
    const { manager, directory } = await setup();
    await fs.mkdir(path.join(directory, 'logs'));
    await fs.writeFile(path.join(directory, 'logs', 'test-app.log.1'), Array.from({ length: 80 }, (_, i) => `line ${i + 1}\n`).join(''));
    await fs.writeFile(path.join(directory, 'logs', 'test-app.log'), Array.from({ length: 70 }, (_, i) => `line ${i + 81}\n`).join(''));
    const preview = (await manager.list()).apps[0];
    expect(preview.logs.split('\n')).toHaveLength(100);
    expect(preview.logs.split('\n')[0]).toBe('line 51');
    expect(preview.logs.split('\n').at(-1)).toBe('line 150');
    const app = Fastify(); await app.register(localAppRoutes, { prefix: '/api/local-apps', manager });
    const headers = { host: 'localhost:3201', origin: 'http://localhost:5174', 'content-type': 'application/json', 'x-khef-local-apps': '1' };
    const generated = await app.inject({ method: 'POST', url: '/api/local-apps/test-app/log-link', headers, payload: '{}' });
    expect(generated.statusCode).toBe(200);
    const url = generated.json().url;
    const full = await app.inject({ method: 'GET', url, headers: { host: 'localhost:3201' } });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toContain('text/plain');
    expect(full.body).toContain('line 1\n');
    expect(full.body).toContain('line 150\n');
    expect((await app.inject({ method: 'GET', url, headers: { host: 'localhost:3201' } })).statusCode).toBe(404);
    await app.close();
  });

  it('does not overwrite unreadable desired state when stopping', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'khef-local-apps-')); directories.push(directory);
    await fs.writeFile(path.join(directory, 'apps.json'), JSON.stringify([{ id: 'test-app', name: 'Test', executable: process.execPath, cwd: directory }]));
    await fs.writeFile(path.join(directory, 'desired.json'), '{corrupt');
    const manager = new LocalApps(directory); managers.push(manager); await manager.initialize();
    expect((await manager.list()).apps[0].state).toBe('unknown');
    await expect(manager.change('test-app', 'stop')).rejects.toThrow();
    expect(await fs.readFile(path.join(directory, 'desired.json'), 'utf8')).toBe('{corrupt');
  });

  it('reports an unavailable Python runtime without launching apps', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'khef-local-apps-')); directories.push(directory);
    await fs.writeFile(path.join(directory, 'apps.json'), '[]');
    const oldPython = process.env.KHEF_LOCAL_APPS_PYTHON;
    process.env.KHEF_LOCAL_APPS_PYTHON = '/no/such/python';
    const manager = new LocalApps(directory); managers.push(manager);
    try { await manager.initialize(); expect((await manager.list()).error).toMatch(/ENOENT/); }
    finally { if (oldPython === undefined) delete process.env.KHEF_LOCAL_APPS_PYTHON; else process.env.KHEF_LOCAL_APPS_PYTHON = oldPython; }
  });

  it('loads the latest intent after the previous owner releases its lock', async () => {
    const { manager, directory } = await setup();
    await manager.change('test-app', 'start');
    const next = new LocalApps(directory); managers.push(next);
    const initializing = next.initialize();
    await new Promise(resolve => setTimeout(resolve, 300));
    await manager.change('test-app', 'stop');
    await manager.shutdown();
    await initializing;
    expect((await next.list()).apps[0].state).toBe('stopped');
    expect((await next.list()).apps[0].desired).toBe(false);
  }, 30000);

  it('allows stopping a running app after its registry entry is removed', async () => {
    const { manager, directory } = await setup();
    await manager.change('test-app', 'start');
    await fs.writeFile(path.join(directory, 'apps.json'), '[]');
    expect((await manager.list()).apps).toHaveLength(1);
    await manager.change('test-app', 'stop');
    expect((await manager.list()).apps).toHaveLength(0);
  }, 30000);

  it('allows clearing restart intent for an app removed before API restart', async () => {
    const { manager, directory } = await setup();
    await manager.change('test-app', 'start');
    await fs.writeFile(path.join(directory, 'apps.json'), '[]');
    await manager.shutdown();
    const next = new LocalApps(directory); managers.push(next); await next.initialize();
    const missing = (await next.list()).apps[0];
    expect(missing.missing).toBe(true);
    await next.change('test-app', 'stop');
    expect((await next.list()).apps).toHaveLength(0);
  }, 30000);

  it('keeps a running definition pinned until stopped', async () => {
    const { manager, directory } = await setup();
    await manager.change('test-app', 'start');
    await fs.writeFile(path.join(directory, 'apps.json'), JSON.stringify([{ id: 'test-app', name: 'Changed', executable: process.execPath, cwd: directory, url: 'http://127.0.0.1:9999' }]));
    expect((await manager.list()).apps[0].name).toBe('Test');
    await manager.change('test-app', 'stop');
    expect((await manager.list()).apps[0].name).toBe('Changed');
  }, 30000);

  it('restores one app after an actual host process is killed', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'khef-local-apps-')); directories.push(directory);
    const pidFile = path.join(directory, 'app.pid');
    const overlapFile = path.join(directory, 'overlap');
    const appCode = `const fs=require('fs'); const file=${JSON.stringify(pidFile)}; if(fs.existsSync(file)){const old=Number(fs.readFileSync(file,'utf8'));try{process.kill(old,0);fs.writeFileSync(${JSON.stringify(overlapFile)},String(old))}catch{}} fs.writeFileSync(file,String(process.pid)); setInterval(() => {}, 1000)`;
    await fs.writeFile(path.join(directory, 'apps.json'), JSON.stringify([{ id: 'test-app', name: 'Test', executable: process.execPath, args: ['-e', appCode], cwd: directory }]));
    const hosts: ChildProcessWithoutNullStreams[] = [];
    const launch = async () => {
      const child = spawn(process.execPath, [path.resolve(__dirname, 'local-apps-fixture.cjs')], { env: { ...process.env, HOST: '127.0.0.1', KHEF_LOCAL_APPS_DIR: directory, CORS_ORIGINS: 'http://localhost:5174' }, stdio: ['pipe', 'pipe', 'pipe'] });
      hosts.push(child);
      const lines = createInterface({ input: child.stdout });
      const info = await new Promise<{ port: number }>((resolve, reject) => { lines.once('line', line => resolve(JSON.parse(line))); child.once('error', reject); child.once('exit', () => reject(new Error('fixture exited before ready'))); });
      return { child, port: info.port };
    };
    const call = async (port: number, action: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/local-apps/${action}`, { method: 'POST', headers: { Origin: 'http://localhost:5174', 'Content-Type': 'application/json', 'X-Khef-Local-Apps': '1' }, body: '{}' });
      expect(response.ok).toBe(true); return response.json() as Promise<{ apps: { pid?: number; state: string }[] }>;
    };
    try {
      const first = await launch();
      const oldPid = (await call(first.port, 'test-app/start')).apps[0].pid!;
      for (let i = 0; i < 50; i++) { try { await fs.access(pidFile); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); } }
      const oldAppPid = Number(await fs.readFile(pidFile, 'utf8'));
      first.child.kill('SIGKILL');
      await new Promise<void>(resolve => first.child.once('exit', () => resolve()));
      const second = await launch();
      const current = (await call(second.port, 'list')).apps[0];
      expect(current.state).toBe('running'); expect(current.pid).not.toBe(oldPid);
      expect(() => process.kill(oldPid, 0)).toThrow();
      let newAppPid = oldAppPid;
      for (let i = 0; i < 50 && newAppPid === oldAppPid; i++) { newAppPid = Number(await fs.readFile(pidFile, 'utf8')); if (newAppPid === oldAppPid) await new Promise(resolve => setTimeout(resolve, 100)); }
      expect(newAppPid).not.toBe(oldAppPid);
      await expect(fs.access(overlapFile)).rejects.toThrow();
      let oldAppGone = false;
      for (let i = 0; i < 30; i++) { try { process.kill(oldAppPid, 0); } catch { oldAppGone = true; break; } await new Promise(resolve => setTimeout(resolve, 100)); }
      expect(oldAppGone).toBe(true);
      await call(second.port, 'test-app/stop');
    } finally {
      for (const child of hosts) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await new Promise<void>(resolve => child.once('exit', () => resolve())); }
    }
  }, 30000);

  it('does not report running after stop during a delayed health check', async () => {
    const { manager, directory } = await setup();
    const server = createServer((_request, response) => setTimeout(() => { response.writeHead(200); response.end('ok'); }, 900));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const definitions = JSON.parse(await fs.readFile(path.join(directory, 'apps.json'), 'utf8'));
      definitions[0].health = `http://127.0.0.1:${port}/health`;
      await fs.writeFile(path.join(directory, 'apps.json'), JSON.stringify(definitions));
      await manager.change('test-app', 'start');
      const listing = manager.list();
      await new Promise(resolve => setTimeout(resolve, 100));
      await manager.change('test-app', 'stop');
      const app = (await listing).apps[0];
      expect(app.state).toBe('stopped');
      expect(app.readiness).toBeUndefined();
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }, 30000);

  it('registers and runs the sample and notes apps without touching the user registry', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'khef-local-apps-')); directories.push(directory);
    const root = path.resolve(__dirname, '../../..');
    const script = path.join(root, 'examples/local-apps/register-sample.cjs');
    for (const args of [[], ['--notes']]) {
      const result = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, KHEF_LOCAL_APPS_DIR: directory }, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
    }
    const definitions = JSON.parse(await fs.readFile(path.join(directory, 'apps.json'), 'utf8'));
    expect(definitions.map((d: { id: string }) => d.id)).toEqual(['sample-app', 'notes-board']);
    const availablePort = await new Promise<number>(resolve => {
      const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = (server.address() as { port: number }).port; server.close(() => resolve(port)); });
    });
    definitions[0].env.push('PORT');
    definitions[1].env = ['PORT'];
    let healthy = false;
    let failRun = false;
    const calls: string[] = [];
    const jobId = '00000000-0000-7000-8000-d8e010a2a2c0';
    const fakeApi = createServer((request, response) => {
      calls.push(`${request.method} ${request.url}`);
      if (request.url === '/health') { response.writeHead(healthy ? 200 : 503); response.end(); return; }
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/kdag/job' && request.method === 'POST') { response.writeHead(201); response.end(JSON.stringify({ job: { id: jobId } })); return; }
      if (request.url === `/api/kdag/job/${jobId}/run`) { response.writeHead(failRun ? 503 : 202); response.end(JSON.stringify(failRun ? { error: 'Queue unavailable' } : { status: 'started' })); return; }
      if (request.url === `/api/kdag/job/${jobId}`) { response.end(JSON.stringify({ runs: [{ status: 'completed' }], output: 'Example answer' })); return; }
      response.writeHead(404); response.end('{}');
    });
    await new Promise<void>(resolve => fakeApi.listen(0, '127.0.0.1', resolve));
    const fakeApiPort = (fakeApi.address() as { port: number }).port;
    const oldPort = process.env.PORT; const oldApi = process.env.KHEF_API_URL;
    process.env.PORT = String(availablePort); process.env.KHEF_API_URL = `http://127.0.0.1:${fakeApiPort}`;
    await fs.writeFile(path.join(directory, 'apps.json'), JSON.stringify(definitions));
    const manager = new LocalApps(directory); managers.push(manager);
    try {
      await manager.initialize(); await manager.change('sample-app', 'start');
      let response: Response | undefined;
      for (let n = 0; n < 40; n++) { try { response = await fetch(`http://127.0.0.1:${availablePort}/api/status`); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); } }
      expect(response).toBeDefined(); expect(await response!.json()).toEqual({ available: false });
      healthy = true;
      expect(await (await fetch(`http://127.0.0.1:${availablePort}/api/status`)).json()).toEqual({ available: true });
      expect((await fetch(`http://127.0.0.1:${availablePort}/tokens.css`)).status).toBe(200);
      const sampleUrl = `http://127.0.0.1:${availablePort}`;
      const badHost = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(`${sampleUrl}/api/status`, { headers: { Host: `example.com:${availablePort}` } }, response => { response.resume(); resolve(response.statusCode!); });
        request.on('error', reject); request.end();
      });
      expect(badHost).toBe(403);
      const badOrigin = await fetch(`${sampleUrl}/api/jobs`, { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'Hello' }) });
      expect(badOrigin.status).toBe(403);
      const created = await fetch(`${sampleUrl}/api/jobs`, { method: 'POST', headers: { Origin: sampleUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'Hello' }) });
      expect(created.status).toBe(202);
      expect(await created.json()).toEqual({ jobId, status: 'started' });
      expect(await (await fetch(`${sampleUrl}/api/jobs/${jobId}`)).json()).toEqual({ status: 'completed', output: 'Example answer', error: null });
      failRun = true;
      const failed = await fetch(`${sampleUrl}/api/jobs`, { method: 'POST', headers: { Origin: sampleUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'Hello' }) });
      expect(failed.status).toBe(502);
      expect(await failed.json()).toEqual({ jobId, error: 'Job was created but could not be started: Queue unavailable' });
      expect(calls).toContain('POST /api/kdag/job');
      expect(calls).toContain(`POST /api/kdag/job/${jobId}/run`);
      await manager.change('sample-app', 'stop');
      await manager.change('notes-board', 'start');
      let notes: Response | undefined;
      for (let n = 0; n < 40; n++) { try { notes = await fetch(`http://127.0.0.1:${availablePort}/`); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); } }
      expect(await notes?.text()).toContain('Notes board');
      await manager.change('notes-board', 'stop');
      const occupied = createServer((_request, response) => response.end('occupied'));
      await new Promise<void>(resolve => occupied.listen(availablePort, '127.0.0.1', resolve));
      try {
        await manager.change('sample-app', 'start');
        let state = '';
        for (let n = 0; n < 50; n++) { state = (await manager.list()).apps[0].state; if (state === 'failed') break; await new Promise(resolve => setTimeout(resolve, 100)); }
        expect(state).toBe('failed');
        await manager.change('sample-app', 'stop');
      } finally { await new Promise<void>(resolve => occupied.close(() => resolve())); }
    } finally {
      if (oldPort === undefined) delete process.env.PORT; else process.env.PORT = oldPort;
      if (oldApi === undefined) delete process.env.KHEF_API_URL; else process.env.KHEF_API_URL = oldApi;
      await new Promise<void>(resolve => fakeApi.close(() => resolve()));
    }
  }, 30000);
});
