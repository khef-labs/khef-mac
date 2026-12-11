import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// DBG-002 Phase 3: embed backpressure. Verify that a busy-but-alive server is
// retried instead of falling through to the spawn path (which cold-loads the
// model per call and stampedes a saturated box), and that the concurrency
// semaphore serializes embed() calls.

// Mock child_process.spawn (ESM can't spyOn it). The spy lets us assert whether
// the spawn fallback was taken.
const spawnSpy = vi.fn();
vi.mock('child_process', () => ({ spawn: (...args: any[]) => spawnSpy(...args) }));

import { PythonSidecarProvider, TransientEmbedError, isTransientEmbedError } from '@khef/kvec';
import Fastify from 'fastify';

const OK_EMBEDDING = [[0.1, 0.2, 0.3]];

function healthOk() {
  return new Response('ok', { status: 200 });
}
function embedOk() {
  return new Response(JSON.stringify({ embeddings: OK_EMBEDDING, model: 'm', dimensions: 3 }), { status: 200 });
}

describe('PythonSidecarProvider backpressure (DBG-002 Phase 3)', () => {
  beforeEach(() => {
    spawnSpy.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses a recent successful embed instead of a stale /health probe queued behind work', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let healthCalls = 0;
    let embedCalls = 0;
    const fetchMock = vi.fn(async (url: any) => {
      if (String(url).endsWith('/health')) {
        healthCalls++;
        if (healthCalls > 1) throw new Error('health probe timed out behind /embed');
        return healthOk();
      }
      embedCalls++;
      return embedOk();
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar', serverUrl: 'http://127.0.0.1:9100',
      // No spawn fallback: a false-absent verdict must be visible as a failure.
    });

    await expect(provider.embed(['first'])).resolves.toEqual(OK_EMBEDDING);
    now += 55_000; // still inside the cached successful health-check interval
    await expect(provider.embed(['second'])).resolves.toEqual(OK_EMBEDDING);
    now += 6_000; // health cache expired, but /embed succeeded only six seconds ago
    await expect(provider.embed(['third'])).resolves.toEqual(OK_EMBEDDING);
    expect(healthCalls).toBe(1);
    expect(embedCalls).toBe(3);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('probes again after the recent-success window expires, so a dead server is not immortal', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let healthCalls = 0;
    let embedCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      if (String(url).endsWith('/health')) {
        healthCalls++;
        if (healthCalls > 1) throw new Error('ECONNREFUSED');
        return healthOk();
      }
      embedCalls++;
      return embedOk();
    }));
    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar', serverUrl: 'http://127.0.0.1:9100',
    });

    await expect(provider.embed(['first'])).resolves.toEqual(OK_EMBEDDING);
    now += 61_000;
    await expect(provider.embed(['after expiry'])).rejects.toBeInstanceOf(TransientEmbedError);
    expect(healthCalls).toBe(2);
    expect(embedCalls).toBe(1);
  });

  it('retries the server (not spawn) when a healthy server fails a request transiently', async () => {
    let embedCalls = 0;
    const fetchMock = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/health')) return healthOk();
      // /embed: fail the first time, succeed on retry.
      embedCalls++;
      if (embedCalls === 1) throw new Error('ECONNRESET (server busy)');
      return embedOk();
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar',
      serverUrl: 'http://127.0.0.1:9100',
      scriptPath: '/tmp/embed.py', // spawn is available — must NOT be used
      serverRetryAttempts: 2,
      serverRetryBackoffMs: 1,
    });

    const out = await provider.embed(['hello']);
    expect(out).toEqual(OK_EMBEDDING);
    expect(embedCalls).toBe(2); // failed once, retried once
    expect(spawnSpy).not.toHaveBeenCalled(); // never spawned — server was recently healthy
  });

  it('classifies a truly-absent server (no scriptPath) as transient and fails fast without retry-looping', async () => {
    // Health check always fails → server absent. With no scriptPath the spawn path
    // is unavailable. An absent sidecar is INFRA, not poison, so the error is a
    // TransientEmbedError — the caller leaves the memory pending so it self-heals
    // when the sidecar returns (not silently parked). It must NOT enter the
    // server-retry loop (that's only for a WAS-recently-healthy server), so the
    // failure is immediate.
    const fetchMock = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar',
      serverUrl: 'http://127.0.0.1:9100',
      // no scriptPath
      serverRetryAttempts: 5,
      serverRetryBackoffMs: 1000, // large: if we wrongly entered the retry loop, the test would be slow
    });

    const start = Date.now();
    await expect(provider.embed(['hello'])).rejects.toBeInstanceOf(TransientEmbedError);
    // Fast failure proves we never entered the (5 × 1000ms) server-retry loop.
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('throws a TransientEmbedError when a recently-healthy server fails after retries (no scriptPath)', async () => {
    // Health passes (server recently healthy) but every /embed fails. With no
    // scriptPath the spawn path is unavailable, and because the server is
    // recently healthy the failure must be classified TRANSIENT so the caller
    // leaves the work pending rather than parking it as poison (DBG-001/002).
    const fetchMock = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/health')) return healthOk();
      throw new Error('ETIMEDOUT (server busy)');
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar',
      serverUrl: 'http://127.0.0.1:9100',
      // no scriptPath — spawn unavailable
      serverRetryAttempts: 1,
      serverRetryBackoffMs: 1,
    });

    await expect(provider.embed(['hello'])).rejects.toBeInstanceOf(TransientEmbedError);
  });

  it('isTransientEmbedError classifies transient vs poison failures', () => {
    expect(isTransientEmbedError(new TransientEmbedError('busy'))).toBe(true);
    expect(isTransientEmbedError({ transient: true })).toBe(true);
    expect(isTransientEmbedError(new Error('tokenizer: TextEncodeInput ...'))).toBe(false);
    expect(isTransientEmbedError(null)).toBe(false);
  });

  it('returns a retryable HTTP error when an embed request cannot recover', async () => {
    const app = Fastify();
    app.get('/search', async () => { throw new TransientEmbedError('Embed server restarting'); });
    const response = await app.inject('/search');
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.json().message).toContain('Please retry in a few seconds');
    await app.close();
  });

  it('the concurrency semaphore serializes embed() calls when maxConcurrentEmbeds=1', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/health')) return healthOk();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return embedOk();
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar',
      serverUrl: 'http://127.0.0.1:9100',
      maxConcurrentEmbeds: 1,
    });

    await Promise.all([provider.embed(['a']), provider.embed(['b']), provider.embed(['c'])]);
    // With a cap of 1, no two /embed requests overlap.
    expect(maxInFlight).toBe(1);
  });

  it('allows concurrency up to the cap when maxConcurrentEmbeds=2', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/health')) return healthOk();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return embedOk();
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new PythonSidecarProvider({
      provider: 'python-sidecar',
      serverUrl: 'http://127.0.0.1:9100',
      maxConcurrentEmbeds: 2,
    });

    await Promise.all([provider.embed(['a']), provider.embed(['b']), provider.embed(['c']), provider.embed(['d'])]);
    expect(maxInFlight).toBe(2);
  });
});
