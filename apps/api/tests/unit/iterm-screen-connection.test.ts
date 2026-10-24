import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';

const mocks = vi.hoisted(() => ({ connect: vi.fn(() => ({})), credentials: vi.fn(), options: undefined as any, requests: [] as Buffer[] }));
vi.mock('net', () => ({ connect: mocks.connect }));
vi.mock('fs', () => ({ existsSync: () => true }));
vi.mock('os', () => ({ homedir: () => '/Users/test reader' }));
vi.mock('child_process', () => ({ execFile: mocks.credentials }));
vi.mock('ws', () => ({ default: class extends EventEmitter {
  constructor(_url: string, _protocol: string, options: any) {
    super(); mocks.options = options;
    options.createConnection();
    queueMicrotask(() => this.emit('open'));
  }
  send(data: Uint8Array, callback: (error?: Error) => void) {
    mocks.requests.push(Buffer.from(data)); callback();
    // id=1; buffer status=OK; cursor={x:2,y:21} (published iTerm wire format).
    queueMicrotask(() => this.emit('message', Buffer.from([8, 1, 162, 6, 8, 8, 0, 34, 4, 8, 2, 16, 21])));
  }
} }));
import { readItermScreen } from '../../src/services/iterm-screen';

describe('iTerm read-only screen connection', () => {
  it('uses the literal Unix socket path and authenticates without exposing credentials', async () => {
    mocks.credentials.mockImplementation((_cmd, _args, _opts, callback) => callback(null, { stdout: 'test-cookie test-key' }));
    expect(await readItermScreen('terminal-guid')).toMatchObject({ status: 0, cursor: { x: 2, y: 21 } });
    expect(mocks.connect).toHaveBeenCalledWith('/Users/test reader/Library/Application Support/iTerm2/private/socket');
    expect(mocks.options.headers).toMatchObject({ 'x-iterm2-cookie': 'test-cookie', 'x-iterm2-key': 'test-key', 'x-iterm2-disable-auth-ui': 'true' });
    expect(mocks.requests).toHaveLength(1);
    expect(mocks.requests[0].toString()).toContain('terminal-guid');
    expect(mocks.requests[0].toString()).not.toContain('test-cookie');
  });
});
