import { spawn } from 'child_process';
import { EmbeddingProvider, EmbeddingConfig } from '../types';

const DEFAULT_SERVER_URL = 'http://127.0.0.1:9100';
const DEFAULT_MODEL = 'all-mpnet-base-v2';
const SERVER_CHECK_INTERVAL_SUCCESS = 60_000;
const SERVER_CHECK_INTERVAL_FAILURE = 5_000;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_SERVER_RETRY_ATTEMPTS = 2;
const DEFAULT_SERVER_RETRY_BACKOFF_MS = 500;
// How long after the server was last seen healthy we still treat a failed
// request as "server busy" (retry the server) rather than "server absent" (allow
// spawn). Reuses the success health-check interval so a server that was up within
// the last minute is given the benefit of the doubt under load.
const SERVER_RECENTLY_HEALTHY_MS = SERVER_CHECK_INTERVAL_SUCCESS;

interface EmbeddingResponse {
  embeddings: number[][];
  model: string;
  dimensions: number;
}

const KNOWN_DIMENSIONS: Record<string, number> = {
  'all-mpnet-base-v2': 768,
  'all-MiniLM-L6-v2': 384,
  'all-MiniLM-L12-v2': 384,
  'paraphrase-multilingual-mpnet-base-v2': 768,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A TRANSIENT embed failure: the server was recently healthy but the request
 * failed under load and the server retries were exhausted (and spawn was withheld
 * because the server is busy, not absent). Callers should treat this as retryable
 * — leave the work pending for the next cycle rather than parking it as poison.
 * Distinguishes DBG-002 Phase 3 load-spike failures from DBG-001 data-shaped
 * (tokenizer) failures, which are NOT transient and should be parked.
 */
export class TransientEmbedError extends Error {
  readonly transient = true as const;
  readonly statusCode = 503;
  readonly code = 'EMBED_TEMPORARILY_UNAVAILABLE';
  readonly headers = { 'retry-after': '5' };
  constructor(message: string, options?: { cause?: unknown }) {
    super(`${message}. Please retry in a few seconds.`, options);
    this.name = 'TransientEmbedError';
  }
}

/** True when an error is a transient embed failure (retryable, don't park). */
export function isTransientEmbedError(err: unknown): boolean {
  return (
    err instanceof TransientEmbedError ||
    (typeof err === 'object' && err !== null && (err as { transient?: unknown }).transient === true)
  );
}

/**
 * Minimal FIFO async semaphore. Caps how many embed() calls run concurrently so
 * the embed server isn't dogpiled and — the key DBG-002 Phase 3 goal — the
 * spawn-fallback path can never launch a fleet of parallel model-loading Python
 * processes on a saturated box.
 */
class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];
  constructor(count: number) {
    this.available = Math.max(1, count);
  }
  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available++;
    }
  }
}

export class PythonSidecarProvider implements EmbeddingProvider {
  private serverUrl: string;
  private scriptPath: string | undefined;
  private modelName: string;

  private serverAvailable: boolean | null = null;
  private serverLastCheck = 0;
  // Wall-clock of the last time the server passed a health check or served an
  // embed request. Distinguishes "server busy under load" (recently healthy →
  // retry the server) from "server truly absent" (never/long-ago healthy → spawn).
  private serverLastHealthyAt = 0;

  private readonly sem: Semaphore;
  private readonly serverRetryAttempts: number;
  private readonly serverRetryBackoffMs: number;

  constructor(config: EmbeddingConfig) {
    this.serverUrl = config.serverUrl ?? DEFAULT_SERVER_URL;
    this.scriptPath = config.scriptPath;
    this.modelName = config.model ?? DEFAULT_MODEL;
    this.sem = new Semaphore(config.maxConcurrentEmbeds ?? DEFAULT_MAX_CONCURRENT);
    this.serverRetryAttempts = config.serverRetryAttempts ?? DEFAULT_SERVER_RETRY_ATTEMPTS;
    this.serverRetryBackoffMs = config.serverRetryBackoffMs ?? DEFAULT_SERVER_RETRY_BACKOFF_MS;
  }

  model(): string {
    return this.modelName;
  }

  dimensions(): number {
    return KNOWN_DIMENSIONS[this.modelName] ?? 768;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    // Defense in depth: replace lone surrogates with U+FFFD before shipping to
    // Python. A lone surrogate (e.g. from a splitter cutting mid-emoji) is a
    // valid JS/Python string but cannot be encoded as UTF-8, so the HuggingFace
    // tokenizer rejects it and fails the whole batch (DBG-001). Chunkers snap
    // to codepoint boundaries upstream; this net catches any future splitter bug.
    const wellFormed = texts.map(t => t.toWellFormed());

    // Cap concurrency so neither the server nor (critically) the spawn fallback
    // is dogpiled. Everything below runs inside the semaphore.
    await this.sem.acquire();
    try {
      return await this.embedGuarded(wellFormed);
    } finally {
      this.sem.release();
    }
  }

  private async embedGuarded(texts: string[]): Promise<number[][]> {
    // Prefer the persistent server. If it looks up, try it — and if the request
    // fails while the server was RECENTLY healthy, retry the server with backoff
    // rather than immediately spawning: a busy server under load must not trigger
    // a fleet of fresh model-loading Python processes (DBG-002 Phase 3). Only when
    // the server is genuinely absent (never/long-ago healthy) do we spawn.
    if (await this.isServerRunning()) {
      try {
        return await this.embedViaServer(texts);
      } catch (err) {
        for (let attempt = 1; attempt <= this.serverRetryAttempts; attempt++) {
          await sleep(this.serverRetryBackoffMs * attempt);
          // Force a fresh health probe (the cached result may be stale-positive
          // from before the failure) so the re-probe reflects the server's real
          // state after the backoff.
          this.serverLastCheck = 0;
          if (await this.isServerRunning()) {
            try {
              return await this.embedViaServer(texts);
            } catch {
              // fall through to the next retry
            }
          }
        }
        // Exhausted server retries. Only spawn if the server is truly absent —
        // not merely slow — so a saturated-but-alive server doesn't stampede spawns.
        if (this.scriptPath && !this.serverRecentlyHealthy()) {
          return this.embedViaSpawn(texts);
        }
        // Server was recently healthy but is failing under load: TRANSIENT.
        // Signal the caller to retry next cycle rather than park the work as
        // poison (DBG-001 parking interaction, DBG-002 Phase 3 follow-up).
        if (this.serverRecentlyHealthy()) {
          throw new TransientEmbedError(
            `Embed server at ${this.serverUrl} failing under load (retries exhausted)`,
            { cause: err },
          );
        }
        throw err instanceof Error
          ? err
          : new Error(`Embed server request failed at ${this.serverUrl}`);
      }
    }

    // Server not running at all → spawn fallback (server truly absent).
    if (this.scriptPath) {
      return this.embedViaSpawn(texts);
    }

    // Server absent and no spawn fallback configured: this is an INFRA outage
    // (sidecar down / misconfigured), not a data-shaped poison failure. Classify
    // it transient so the caller leaves the memory pending and it self-heals when
    // the sidecar returns, rather than silently parking a whole batch that then
    // never re-embeds until edited. A permanently-absent sidecar retries+WARNs
    // each cycle — noisy, but the WARN surfaces the real misconfiguration instead
    // of hiding it behind silently-parked memories.
    throw new TransientEmbedError(
      `Embed server not running at ${this.serverUrl} and no scriptPath configured for fallback`
    );
  }

  /** True if the server passed a health check / served a request recently. */
  private serverRecentlyHealthy(): boolean {
    return this.serverLastHealthyAt > 0 &&
      Date.now() - this.serverLastHealthyAt < SERVER_RECENTLY_HEALTHY_MS;
  }

  private async isServerRunning(): Promise<boolean> {
    // A successful /embed is stronger evidence than a /health probe. The
    // sidecar serves requests serially, so a fresh probe can sit behind an
    // in-flight embed and exceed its 500ms deadline even while the server is
    // working. Try /embed directly during the bounded recent-health window;
    // failed requests still take the existing retry/transient path, and once
    // the window expires a genuinely dead server is probed again.
    if (this.serverRecentlyHealthy()) return true;

    const now = Date.now();
    const interval = this.serverAvailable
      ? SERVER_CHECK_INTERVAL_SUCCESS
      : SERVER_CHECK_INTERVAL_FAILURE;

    if (this.serverAvailable !== null && now - this.serverLastCheck < interval) {
      return this.serverAvailable;
    }

    try {
      const response = await fetch(`${this.serverUrl}/health`, {
        signal: AbortSignal.timeout(500),
      });
      this.serverAvailable = response.ok;
      if (response.ok) this.serverLastHealthyAt = now;
    } catch {
      this.serverAvailable = false;
    }
    this.serverLastCheck = now;
    return this.serverAvailable;
  }

  private async embedViaServer(texts: string[]): Promise<number[][]> {
    const response = await fetch(`${this.serverUrl}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts }),
      signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Embed server error: ${error}`);
    }

    const result = (await response.json()) as EmbeddingResponse;
    // A served request is fresh proof of health — extend the recently-healthy
    // window so a subsequent transient failure retries the server, not spawn.
    this.serverLastHealthyAt = Date.now();
    return result.embeddings;
  }

  private embedViaSpawn(texts: string[]): Promise<number[][]> {
    return new Promise((resolve, reject) => {
      const python = spawn('python3', [this.scriptPath!]);

      let stdout = '';
      let stderr = '';

      python.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      python.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      python.on('close', (code) => {
        if (code !== 0) {
          try {
            const errorObj = JSON.parse(stderr);
            reject(new Error(errorObj.error));
          } catch {
            reject(new Error(`Embedding failed (code ${code}): ${stderr || 'Unknown error'}`));
          }
          return;
        }

        try {
          const result = JSON.parse(stdout) as EmbeddingResponse;
          resolve(result.embeddings);
        } catch {
          reject(new Error(`Failed to parse embedding result: ${stdout}`));
        }
      });

      python.on('error', (err) => {
        reject(new Error(`Failed to spawn Python: ${err.message}`));
      });

      // Absorb EPIPE errors (child may exit before stdin is consumed)
      python.stdin.on('error', () => {});

      const input = JSON.stringify({ texts, model: this.modelName });
      python.stdin.write(input);
      python.stdin.end();
    });
  }
}
