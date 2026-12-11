import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { randomBytes, timingSafeEqual } from 'crypto';

export type Definition = { id: string; name: string; description?: string; executable: string; args?: string[]; cwd: string; url?: string; health?: string; env?: string[]; capture_logs?: boolean; inherit_theme?: boolean };
type Status = { state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'unknown'; pid?: number; error?: string; logError?: string; logs: string };
type Message = { type: string; requestId?: number; id?: string; pid?: number; code?: number; message?: string; data?: string };
function timeout(ms: number): Promise<void> { return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref(); }); }

export class LocalApps {
  private child: ChildProcessWithoutNullStreams | null = null;
  private sequence = 0;
  private pending = new Map<number, { resolve: (message: Message) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private statuses = new Map<string, Status>();
  private appTokens = new Map<string, string>();
  private knownDefinitions = new Map<string, Definition>();
  private desired: Record<string, boolean> = {};
  private error: string | null = null;
  private serial: Promise<unknown> = Promise.resolve();
  private closing = false;
  private initialized = false;
  private desiredTrusted = false;
  private initialization: Promise<void> | null = null;
  readonly directory: string;

  verifyAppToken(id: string, supplied: string): boolean {
    const token = this.appTokens.get(id);
    return !!token && /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
  }

  async agentToken(): Promise<string> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const filename = path.join(this.directory, 'agent-token');
    try { await fs.lstat(filename); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const temporary = path.join(this.directory, `.agent-token.${randomBytes(16).toString('hex')}.tmp`);
      await fs.writeFile(temporary, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
      try { await fs.link(temporary, filename); }
      catch (linkError) { if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError; }
      finally { await fs.unlink(temporary); }
    }
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('Local app token must be a private regular file owned by this user');
    const token = (await fs.readFile(filename, 'utf8')).trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid local app token');
    return token;
  }

  constructor(directory = process.env.KHEF_LOCAL_APPS_DIR || path.join(os.homedir(), '.khef', 'local-apps')) {
    this.directory = path.resolve(directory);
  }

  private validateDefinitions(input: unknown): Definition[] {
    if (!Array.isArray(input)) throw new Error('apps.json must contain an array');
    const ids = new Set<string>();
    const definitions = input.map((value: unknown) => {
      const d = value as Definition;
      if (!d || typeof d.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(d.id) || d.id.length > 64 || ids.has(d.id) ||
          typeof d.name !== 'string' || !d.name || typeof d.executable !== 'string' || !d.executable ||
          typeof d.cwd !== 'string' || !d.cwd || (d.description !== undefined && typeof d.description !== 'string') ||
          (d.args !== undefined && (!Array.isArray(d.args) || !d.args.every(x => typeof x === 'string'))) ||
          (d.env !== undefined && (!Array.isArray(d.env) || !d.env.every(x => typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)))) ||
          (d.capture_logs !== undefined && typeof d.capture_logs !== 'boolean') ||
          (d.inherit_theme !== undefined && typeof d.inherit_theme !== 'boolean')) {
        throw new Error('Invalid or duplicate app definition in apps.json');
      }
      for (const value of [d.url, d.health]) if (value !== undefined) {
        let url: URL;
        if (typeof value !== 'string') throw new Error(`Invalid URL for ${d.id}`);
        try { url = new URL(value); } catch { throw new Error(`Invalid URL for ${d.id}`); }
        if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) throw new Error(`URL for ${d.id} must be loopback HTTP(S)`);
      }
      ids.add(d.id);
      return d;
    });
    return definitions;
  }

  private async definitions(): Promise<Definition[]> {
    let input: unknown;
    try { input = JSON.parse(await fs.readFile(path.join(this.directory, 'apps.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') input = []; else throw error; }
    const definitions = this.validateDefinitions(input).map(d => ({ ...d, cwd: path.resolve(this.directory, d.cwd) }));
    const ids = new Set(definitions.map(d => d.id));
    for (const d of definitions) {
      const current = this.statuses.get(d.id);
      if (!this.knownDefinitions.has(d.id) || (!this.desired[d.id] && !['running', 'starting', 'stopping', 'unknown'].includes(current?.state || 'stopped'))) this.knownDefinitions.set(d.id, d);
    }
    for (const [id] of this.knownDefinitions) if (!ids.has(id) && !this.desired[id] && !['running', 'starting', 'stopping', 'unknown'].includes(this.statuses.get(id)?.state || 'stopped')) this.knownDefinitions.delete(id);
    return [...this.knownDefinitions.values()];
  }

  async register(definition: Definition, update = false): Promise<Definition> {
    return this.enqueue(async () => {
      if (!this.initialized || !this.desiredTrusted || this.error || this.closing) throw new Error(this.error || 'Supervisor is not ready');
      const lock = path.join(this.directory, 'apps.edit.lock');
      await fs.mkdir(lock, { mode: 0o700 });
      try {
        const filename = path.join(this.directory, 'apps.json');
        let current: unknown;
        try { current = JSON.parse(await fs.readFile(filename, 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') current = []; else throw error; }
        const entries = this.validateDefinitions(current);
        const index = entries.findIndex(entry => entry.id === definition.id);
        if (update && index < 0) throw new Error('App not found');
        if (!update && index >= 0) throw new Error('App already exists');
        if (update) entries[index] = definition; else entries.push(definition);
        this.validateDefinitions(entries);
        const temp = path.join(this.directory, `.apps.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
        const file = await fs.open(temp, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(entries, null, 2) + '\n'); await file.sync(); } finally { await file.close(); }
        try { await fs.rename(temp, filename); } catch (error) { await fs.unlink(temp).catch(() => {}); throw error; }
        const directory = await fs.open(this.directory, 'r');
        try { await directory.sync(); } finally { await directory.close(); }
        return definition;
      } finally { await fs.rmdir(lock); }
    });
  }

  private async saveDesired(desired: Record<string, boolean>) {
    await this.request('set-desired', { desired });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serial.then(fn, fn);
    this.serial = next.catch(() => {});
    return next;
  }

  initialize(): Promise<void> {
    if (!this.initialization) this.initialization = this.doInitialize().catch(error => { this.error = (error as Error).message; this.initialized = true; });
    return this.initialization;
  }

  private async doInitialize(): Promise<void> {
    if (!['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST || '127.0.0.1')) { this.error = 'Local apps require a loopback API bind'; this.initialized = true; return; }
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.agentToken();
    if (this.closing) return;
    if (this.closing) return;
    const script = path.join(__dirname, 'local-apps-supervisor.py');
    const child = spawn(process.env.KHEF_LOCAL_APPS_PYTHON || 'python3', [script, this.directory], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stderr.on('data', () => {});
    const lines = readline.createInterface({ input: child.stdout });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Supervisor startup timed out')), 10000);
      const fail = (error: Error) => { clearTimeout(timer); reject(error); };
      child.once('error', fail);
      child.once('exit', () => fail(new Error('Supervisor exited')));
      lines.on('line', (line) => {
        let message: Message;
        try { message = JSON.parse(line); } catch { this.error = 'Invalid supervisor response'; child.stdin.end(); return; }
        if (message.type === 'ready') { clearTimeout(timer); resolve(); return; }
        if (message.type === 'blocked') { fail(new Error(message.message || (message as Message & { reason?: string }).reason || 'Supervisor blocked')); return; }
        if (message.type === 'fatal') { this.error = message.message || 'Supervisor failed'; return; }
        if (message.requestId !== undefined) {
          const pending = this.pending.get(message.requestId);
          if (pending) { this.pending.delete(message.requestId); clearTimeout(pending.timer); message.type === 'error' ? pending.reject(new Error(message.message || 'Supervisor error')) : pending.resolve(message); }
        } else if (message.id) {
          const status = this.statuses.get(message.id);
          if (!status) return;
          if (message.type === 'exit') { this.appTokens.delete(message.id); status.state = 'failed'; status.error = `Exited with code ${message.code}`; delete status.pid; }
          if (message.type === 'log-error') status.logError = 'Unable to write app logs';
        }
      });
    });
    child.on('exit', () => {
      this.appTokens.clear();
      this.desiredTrusted = false;
      if (!this.closing) { this.error ||= 'Supervisor stopped unexpectedly; recovery may be required'; for (const status of this.statuses.values()) if (status.state === 'running') status.state = 'unknown'; }
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('Supervisor stopped')); }
      this.pending.clear();
      this.child = null;
    });
    try {
      await ready;
      if (this.closing) return;
      // The supervisor owns the per-machine lock now. Read intent only after
      // acquisition so a previous owner cannot change it during handoff.
      try { this.desired = JSON.parse(await fs.readFile(path.join(this.directory, 'desired.json'), 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unable to read desired app state'); }
      if (!this.desired || typeof this.desired !== 'object' || Array.isArray(this.desired) || Object.values(this.desired).some(v => typeof v !== 'boolean')) throw new Error('Invalid desired app state');
      this.desiredTrusted = true;
      const definitions = await this.definitions();
      for (const d of definitions) { if (this.closing) break; if (this.desired[d.id]) await this.enqueue(() => this.runStart(d)).catch(() => {}); }
    } catch (error) { this.error = (error as Error).message; child.stdin.end(); }
    finally { this.initialized = true; }
  }

  private request(action: string, fields: Record<string, unknown> = {}): Promise<Message> {
    if (!this.child || this.error || this.closing) return Promise.reject(new Error(this.error || 'Supervisor unavailable'));
    const requestId = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('Supervisor request timed out')); }, 15000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.child!.stdin.write(JSON.stringify({ action, requestId, ...fields }) + '\n', error => {
        if (error) { clearTimeout(timer); this.pending.delete(requestId); reject(error); }
      });
    });
  }

  private async runStart(d: Definition) {
    const previous = this.statuses.get(d.id);
    if (previous?.state === 'running') return;
    const status: Status = { state: 'starting', logs: previous?.logs || '' };
    this.statuses.set(d.id, status);
    const env: Record<string, string> = {};
    for (const name of ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', ...d.env || []]) if (process.env[name] !== undefined) env[name] = process.env[name]!;
    const appToken = randomBytes(32).toString('hex');
    this.appTokens.set(d.id, appToken);
    env.KHEF_APP_ID = d.id;
    env.KHEF_APP_TOKEN = appToken;
    try { const result = await this.request('start', { id: d.id, executable: d.executable, args: d.args || [], cwd: d.cwd, env, capture_logs: d.capture_logs !== false }); if (status.state === 'starting') { status.state = 'running'; status.pid = result.pid; } }
    catch (error) { this.appTokens.delete(d.id); status.state = this.error || (error as Error).message.includes('timed out') ? 'unknown' : 'failed'; status.error = (error as Error).message; throw error; }
  }

  async readLogs(id: string): Promise<string> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 64) throw new Error('App not found');
    let definitions: Definition[];
    try { definitions = await this.definitions(); } catch { definitions = [...this.knownDefinitions.values()]; }
    const definition = definitions.find(item => item.id === id);
    if (!definition || definition.capture_logs === false) throw new Error('App logs not available');
    const buffers: Buffer[] = [];
    for (const suffix of ['.3', '.2', '.1', '']) {
      try { buffers.push(await fs.readFile(path.join(this.directory, 'logs', `${id}.log${suffix}`))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return Buffer.concat(buffers).toString('utf8');
  }

  async list() {
    let definitions: Definition[];
    let registryError: string | null = null;
    try { definitions = await this.definitions(); } catch (error) { definitions = [...this.knownDefinitions.values()]; registryError = `Registry error: ${(error as Error).message}`; }
    const apps = await Promise.all(definitions.map(async ({ id, name, description, url, health, inherit_theme }) => {
      const original = this.statuses.get(id);
      let status: Status = original ? { ...original } : { state: !this.initialized || this.error || !this.desiredTrusted ? 'unknown' : 'stopped', logs: '' };
      let readiness: string | undefined;
      if (health && status.state === 'running') { try { const response = await fetch(health, { signal: AbortSignal.timeout(1200), redirect: 'error' }); readiness = response.ok ? 'ready' : 'unavailable'; await response.body?.cancel(); } catch { readiness = 'unavailable'; } }
      const latest = this.statuses.get(id);
      if (latest && (latest.state !== status.state || latest.pid !== status.pid)) { status = { ...latest }; readiness = undefined; }
      let logs = '';
      let hasLogs = false;
      try {
        const full = await this.readLogs(id);
        hasLogs = full.length > 0;
        const lines = full.split('\n');
        if (lines.at(-1) === '') lines.pop();
        logs = lines.slice(-100).join('\n');
      } catch (error) { if ((definitions.find(d => d.id === id)?.capture_logs !== false)) status.logError = 'Unable to read app logs'; }
      return { id, name, description, url, readiness, inherit_theme: inherit_theme === true, desired: !!this.desired[id], missing: false, ...status, logs, hasLogs };
    }));
    for (const [id, desired] of Object.entries(this.desired)) if (desired && !definitions.some(d => d.id === id)) apps.push({ id, name: `Missing app (${id})`, description: 'This app is no longer registered. Stop it to clear its restart intent.', url: undefined, readiness: undefined, inherit_theme: false, desired: true, missing: true, state: 'failed', logs: '', hasLogs: false });
    return { error: this.error || registryError || (!this.initialized ? 'Starting local apps…' : null), apps };
  }

  async change(id: string, action: 'start' | 'stop' | 'restart') {
    return this.enqueue(async () => {
      if (this.closing || !this.initialized || !this.desiredTrusted || this.error) throw new Error(this.error || 'Supervisor is not ready');
      let d: Definition | undefined;
      try { d = (await this.definitions()).find(item => item.id === id); }
      catch (error) { if (action === 'stop') d = this.knownDefinitions.get(id); else throw error; }
      if (!d && action === 'stop' && this.desired[id]) d = { id, name: id, executable: '', cwd: this.directory };
      if (!d) throw new Error('App not found');
      if (action === 'start' && this.statuses.get(id)?.state === 'unknown') throw new Error('Stop the app to reconcile its unknown state before starting');
      const desired = { ...this.desired, [id]: action !== 'stop' };
      try { await this.saveDesired(desired); }
      catch (error) { this.desiredTrusted = false; this.error = `Desired state could not be safely saved: ${(error as Error).message}`; throw new Error(this.error); }
      this.desired = desired;
      if (action !== 'start') {
        const status = this.statuses.get(id) || { state: 'stopped' as const, logs: '' };
        if (status.state !== 'stopped') { status.state = 'stopping'; try { await this.request('stop', { id }); } catch (error) { status.state = 'unknown'; status.error = (error as Error).message; throw error; } }
        this.appTokens.delete(id);
        status.state = 'stopped'; delete status.pid; delete status.error; this.statuses.set(id, status);
        if (action === 'restart') {
          this.knownDefinitions.delete(id);
          d = (await this.definitions()).find(item => item.id === id);
          if (!d) throw new Error('App definition was removed');
        }
      }
      if (action !== 'stop') await this.runStart(d);
      return this.list();
    });
  }

  async shutdown() {
    this.closing = true;
    if (this.initialization) await Promise.race([this.initialization.catch(() => {}), timeout(16000)]);
    await Promise.race([this.serial.catch(() => {}), timeout(16000)]);
    const child = this.child;
    if (!child) return;
    child.stdin.end();
    await Promise.race([new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) return resolve(); child.once('exit', () => resolve()); }), timeout(10000)]);
  }
}

export const localApps = new LocalApps();
