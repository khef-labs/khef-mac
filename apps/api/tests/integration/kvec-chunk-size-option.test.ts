import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Pool } from 'pg';
import { writeFileSync, mkdirSync, rmSync } from 'fs';
import path from 'path';
import os from 'os';
import {
  PgVectorStorage,
  Collection,
  TokenAwareChunker,
  ASTSidecarChunker,
  MarkdownChunker,
} from '@khef/kvec';
import type { EmbeddingProvider, Chunker, ChunkResult, ChunkerOptions } from '@khef/kvec';

/**
 * `chunkSizeTokens` pass-through from ingest options to the chunker.
 *
 * `ChunkerOptions.chunkSizeTokens` has always existed and TokenAwareChunker has
 * always honored it — but `Collection` called `chunk(content, { modelName })`
 * and never forwarded a caller's choice, so the option was unreachable from
 * outside the package. Every memory in khef-memories was chunked at the
 * chunker's own 460-token default with no way to ask for anything else.
 *
 * That gap is invisible to a type check (the field is optional at every layer)
 * and invisible to any test that only inspects the interface. It shows up only
 * when you assert what the chunker was actually handed.
 */

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres@localhost:5435/khef_test';

const fakeEmbedder: EmbeddingProvider = {
  embed: async (texts: string[]) =>
    texts.map((t) => {
      const codes = Array.from(t.padEnd(4, '\0').slice(0, 4)).map((c) => c.charCodeAt(0) / 256);
      const norm = Math.sqrt(codes.reduce((s, v) => s + v * v, 0)) || 1;
      return codes.map((v) => v / norm);
    }),
  dimensions: () => 4,
  model: () => 'test-4d',
};

/**
 * Records every options object it is handed. The assertion target is what
 * `Collection` forwards, not how a real chunker slices text — so the probe is a
 * recorder, and the real-chunker behavior is covered separately below.
 */
class RecordingChunker implements Chunker {
  readonly calls: Array<ChunkerOptions | undefined> = [];

  chunk(text: string, options?: ChunkerOptions): ChunkResult[] {
    this.calls.push(options);
    return [{ content: text, index: 0, tokenCount: 1, method: 'recording' }];
  }
}

let pool: Pool;
let storage: PgVectorStorage;
let tmpDir: string;

beforeAll(async () => {
  pool = new Pool({ connectionString: TEST_DB_URL });
  storage = new PgVectorStorage(pool);
  tmpDir = path.join(os.tmpdir(), `kvec-chunksize-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterAll(async () => {
  rmSync(tmpDir, { recursive: true, force: true });
  await pool.end();
});

beforeEach(async () => {
  await pool.query(`
    DELETE FROM kvec.upload_events;
    DELETE FROM kvec.snapshot_files;
    DELETE FROM kvec.chunks;
    DELETE FROM kvec.tracked_files;
    DELETE FROM kvec.snapshots;
    DELETE FROM kvec.repos;
    DELETE FROM kvec.collections;
  `);
});

async function collectionWith(chunker: Chunker, name: string) {
  const record = await storage.createCollection({
    name,
    embeddingModel: 'test-4d',
    dimensions: 4,
    storeType: 'mixed',
  });
  return new Collection(record, storage, fakeEmbedder, chunker);
}

function writeTmpFile(relativePath: string, content: string): string {
  const fullPath = path.join(tmpDir, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf-8');
  return fullPath;
}

describe('Collection forwards chunkSizeTokens to the chunker', () => {
  describe('ingestContent (the memory-sync path)', () => {
    it('forwards an explicit chunk size', async () => {
      const chunker = new RecordingChunker();
      const coll = await collectionWith(chunker, 'cs-content-explicit');

      await coll.ingestContent('doc-1', 'some memory content', { chunkSizeTokens: 260 });

      expect(chunker.calls).toHaveLength(1);
      expect(chunker.calls[0]?.chunkSizeTokens).toBe(260);
    });

    it('leaves the chunk size undefined when the caller omits it', async () => {
      // Every existing caller (slack, docs, sessions, summaries, commits) passes
      // no chunk size. They must keep reaching the chunker's own default rather
      // than a value this layer invented.
      const chunker = new RecordingChunker();
      const coll = await collectionWith(chunker, 'cs-content-default');

      await coll.ingestContent('doc-1', 'some memory content', { language: 'text' });

      expect(chunker.calls[0]?.chunkSizeTokens).toBeUndefined();
    });

    it('still passes the model name alongside the chunk size', async () => {
      // The chunker needs modelName to pick its chars-per-token ratio. Adding a
      // second field must not displace the one that was already there.
      const chunker = new RecordingChunker();
      const coll = await collectionWith(chunker, 'cs-content-model');

      await coll.ingestContent('doc-1', 'content', { chunkSizeTokens: 260 });

      expect(chunker.calls[0]?.modelName).toBe('test-4d');
    });
  });

  describe('ingest (the file path)', () => {
    it('forwards an explicit chunk size', async () => {
      const chunker = new RecordingChunker();
      const coll = await collectionWith(chunker, 'cs-file-explicit');
      const file = writeTmpFile('a.md', 'file content here');

      await coll.ingest(file, { chunkSizeTokens: 260 });

      expect(chunker.calls).toHaveLength(1);
      expect(chunker.calls[0]?.chunkSizeTokens).toBe(260);
    });

    it('leaves the chunk size undefined when the caller omits it', async () => {
      const chunker = new RecordingChunker();
      const coll = await collectionWith(chunker, 'cs-file-default');
      const file = writeTmpFile('b.md', 'file content here');

      await coll.ingest(file, { language: 'markdown' });

      expect(chunker.calls[0]?.chunkSizeTokens).toBeUndefined();
    });
  });

  describe('the forwarded size changes real chunking', () => {
    /**
     * The recording tests above prove the value arrives. This proves it also
     * *does* something: a recorder would happily accept a value the real
     * chunker ignored. TokenAwareChunker sizes in characters as
     * floor(tokens * charsPerToken), with charsPerToken 3.5 for an unknown
     * model — so 100 tokens is a 350-char window and 400 tokens is 1400.
     */
    const text = 'lorem ipsum dolor sit amet '.repeat(200); // ~5400 chars

    it('produces more chunks at a smaller size than at a larger one', async () => {
      const small = await collectionWith(new TokenAwareChunker(), 'cs-real-small');
      const large = await collectionWith(new TokenAwareChunker(), 'cs-real-large');

      const smallCount = await small.ingestContent('doc-small', text, { chunkSizeTokens: 100 });
      const largeCount = await large.ingestContent('doc-large', text, { chunkSizeTokens: 400 });

      expect(smallCount).toBeGreaterThan(largeCount);
      expect(largeCount).toBeGreaterThan(0);
    });

    it('rejects a size that would not advance, instead of hanging', async () => {
      // 46 tokens * 3.5 = 161 chars, exactly the default 46-token overlap. The
      // loop advances by (chunkSizeChars - overlapChars), so at equality the
      // window never moves and the old code spun forever with no error. A
      // hanging ingest is worse than a failing one: it takes the sync worker
      // with it. Verified against the real loop arithmetic — 47 advances, 46
      // does not.
      const coll = await collectionWith(new TokenAwareChunker(), 'cs-no-advance');

      await expect(
        coll.ingestContent('doc-stall', text, { chunkSizeTokens: 46 })
      ).rejects.toThrow(/would not advance|must exceed/i);
    });

    it('permits the smallest size that does advance', async () => {
      // 47 tokens = 164 chars > 161. The guard must not be off by one and
      // reject a size that genuinely works.
      const coll = await collectionWith(new TokenAwareChunker(), 'cs-just-advances');

      const count = await coll.ingestContent('doc-ok', text, { chunkSizeTokens: 47 });
      expect(count).toBeGreaterThan(0);
    });

    for (const bad of [0, -5, 0.5, NaN, Infinity]) {
      it(`rejects an invalid chunk size (${bad})`, async () => {
        // NaN and Infinity are the quiet ones: Math.floor(NaN * 3.5) is NaN,
        // every comparison against it is false, and the loop exits after one
        // pass returning a single junk chunk rather than failing. Silent data
        // loss, not a crash — so these must be rejected explicitly.
        const coll = await collectionWith(new TokenAwareChunker(), `cs-bad-${String(bad)}`);

        await expect(
          coll.ingestContent('doc-bad', text, { chunkSizeTokens: bad })
        ).rejects.toThrow(RangeError);
      });
    }

    it('accepts overlapTokens: 0 as a no-overlap request', async () => {
      // Zero overlap is a meaningful configuration, not a degenerate one, and
      // ChunkerOptions has always permitted it. Progress safety comes from the
      // size > overlap invariant, which zero satisfies trivially — so the
      // overlap check must admit it. An earlier revision of this guard rejected
      // zero and would have been a silent breaking change to a public contract.
      const chunks = new TokenAwareChunker().chunk(text, {
        chunkSizeTokens: 100,
        overlapTokens: 0,
      });

      expect(chunks.length).toBeGreaterThan(1);
      // With no overlap the windows abut exactly: every chunk starts where the
      // previous one ended, so concatenating them reproduces the source.
      expect(chunks.map((c) => c.content).join('')).toBe(text);
    });

    for (const badOverlap of [-1, 0.5, NaN, Infinity]) {
      it(`rejects an invalid overlap (${String(badOverlap)})`, async () => {
        expect(() =>
          new TokenAwareChunker().chunk(text, {
            chunkSizeTokens: 100,
            overlapTokens: badOverlap,
          })
        ).toThrow(RangeError);
      });
    }

    it('still chunks normally when no size is given', async () => {
      // The guard must not disturb the default path every existing caller uses.
      const coll = await collectionWith(new TokenAwareChunker(), 'cs-guard-default');

      const count = await coll.ingestContent('doc-default', text, { language: 'text' });
      expect(count).toBeGreaterThan(0);
    });

    /**
     * A closed port is an assumption about the machine, not a property of the
     * test: another process can bind 9199, or accept and stall, and the 30s
     * curl timeout comes straight back. Tests that traverse to the fallback
     * therefore stub callSidecarSync to return null (its own contract for "no
     * usable answer"), which makes the fallback deterministic with zero
     * network. The URL remains a closed port as a second line of defence, so a
     * stub that ever fails to apply cannot quietly reach a live sidecar.
     */
    const UNREACHABLE_SIDECAR = 'http://127.0.0.1:9199';

    type SidecarInternals = { callSidecarSync: (...a: unknown[]) => unknown };

    function astChunker() {
      const ast = new ASTSidecarChunker(UNREACHABLE_SIDECAR);
      // A .ts path selects the real AST branch rather than the no-filePath
      // early return, so the guard under test is genuinely on the path.
      ast.setFilePath('/tmp/example.ts');
      return ast;
    }

    /** Stub the sidecar call so the AST branch falls back without any network. */
    function stubSidecar(ast: ASTSidecarChunker) {
      return vi
        .spyOn(ast as unknown as SidecarInternals, 'callSidecarSync')
        .mockReturnValue(null);
    }

    /**
     * Asserting `toThrow(RangeError)` alone is NOT enough here, and a previous
     * revision of these tests was vacuous because of it. With the sidecar
     * unreachable the AST chunker falls back to TokenAwareChunker, whose own
     * guard throws the same RangeError for the same values — so deleting the
     * AST entry guard entirely left the test green. (Against the live sidecar
     * it failed only by taking ~61s in curl timeouts, which was an accident of
     * slowness, not an assertion.)
     *
     * The distinguishing observable is WHERE the throw happens: a guard at the
     * entry throws before `this.fallback.chunk` is ever reached, while a
     * missing guard reaches the fallback and lets IT throw. So spy on the
     * fallback and assert it was never called.
     */
    function spyOnFallback(ast: ASTSidecarChunker) {
      const fallback = (ast as unknown as { fallback: { chunk: Function } }).fallback;
      return vi.spyOn(fallback, 'chunk');
    }

    it('validates in ASTSidecarChunker before reaching the fallback', () => {
      for (const bad of [0, -5, 0.5, NaN, Infinity]) {
        const ast = astChunker();
        const spy = spyOnFallback(ast);

        expect(() => ast.chunk('const a = 1;\n', { chunkSizeTokens: bad })).toThrow(RangeError);
        // The guard fired at the entry — the fallback never ran, so the error
        // came from the AST chunker itself rather than being laundered.
        expect(spy).not.toHaveBeenCalled();

        spy.mockRestore();
      }
    });

    it('rejects a size that the fallback window could not advance (46)', () => {
      // nonah's blocker: positivity alone is not the contract. With overlap
      // omitted the effective fallback window is TokenAware's default 46, so 46
      // cannot advance. Validating only the named fields would let this pass at
      // the entry, succeed whenever the sidecar answers, and throw only when it
      // does not — identical options whose validity depends on sidecar health.
      const ast = astChunker();
      const spy = spyOnFallback(ast);

      expect(() => ast.chunk('const a = 1;\n', { chunkSizeTokens: 46 })).toThrow(
        /would not advance|must exceed/i
      );
      expect(spy).not.toHaveBeenCalled();

      spy.mockRestore();
    });

    it('permits the smallest size the fallback window can advance (47)', () => {
      // The boundary must not be off by one in the strict direction either.
      const ast = astChunker();
      const sidecar = stubSidecar(ast);

      expect(() => ast.chunk('const a = 1;\n', { chunkSizeTokens: 47 })).not.toThrow();
      // A valid size reaches the sidecar attempt — which is the positive
      // counterpart to the invalid-entry tests, where it must never be reached.
      expect(sidecar).toHaveBeenCalled();

      sidecar.mockRestore();
    });

    it('lets a valid size through the AST chunker', () => {
      // The guard must not reject a workable size. The stubbed sidecar returns
      // null, so this exercises the TokenAware fallback with no network at all:
      // an over-strict guard would throw at the entry, before either the
      // sidecar call or the fallback could run.
      const ast = astChunker();
      const sidecar = stubSidecar(ast);

      const chunks = ast.chunk('const a = 1;\n', { chunkSizeTokens: 260 });

      expect(chunks.length).toBeGreaterThan(0);
      expect(sidecar).toHaveBeenCalled();

      sidecar.mockRestore();
    });

    it('does not strand the one-shot file path when validation throws', () => {
      // setFilePath is single-use: chunk() consumes and clears it. If an invalid
      // call throws before the reset, a caller who catches and retries inherits
      // the stale path and silently chunks new text as the old file's language.
      //
      // The observable has to be chosen carefully. Spying on the fallback does
      // NOT work — an earlier revision of this test did exactly that and was
      // vacuous, because BOTH branches end in this.fallback.chunk: the
      // no-filePath branch goes there directly, and the AST branch goes there
      // after the sidecar call fails. Returned `method` is 'token_aware' either
      // way too. The one thing that separates them is whether the sidecar was
      // attempted at all: 0 attempts when the path was properly cleared, 1 when
      // it leaked.
      const ast = new ASTSidecarChunker(UNREACHABLE_SIDECAR);
      const sidecarSpy = vi.spyOn(
        ast as unknown as { callSidecarSync: (...a: unknown[]) => unknown },
        'callSidecarSync'
      );

      ast.setFilePath('/tmp/example.ts');
      expect(() => ast.chunk('const a = 1;\n', { chunkSizeTokens: 0 })).toThrow(RangeError);

      // The retry must take the no-filePath branch, never touching the sidecar.
      ast.chunk('plain text, no language\n', { chunkSizeTokens: 260 });

      expect(sidecarSpy).not.toHaveBeenCalled();
      sidecarSpy.mockRestore();
    });

    it('rejects an invalid explicit overlap in MarkdownChunker', () => {
      // ChunkerOptions promises implementations reject invalid values. Markdown
      // has no overlap of its own, but tolerating NaN here while TokenAware
      // throws would make the contract depend on which chunker a collection
      // happens to use — and it forwards options verbatim to that fallback.
      for (const bad of [-1, 0.5, NaN, Infinity]) {
        expect(() =>
          new MarkdownChunker().chunk('# Heading\n\nbody text\n', { overlapTokens: bad })
        ).toThrow(RangeError);
      }
    });

    it('keeps every chunk within the requested character window', async () => {
      const coll = await collectionWith(new TokenAwareChunker(), 'cs-real-window');
      await coll.ingestContent('doc-window', text, { chunkSizeTokens: 100 });

      const { rows } = await pool.query<{ content: string }>(
        `SELECT ch.content
           FROM kvec.chunks ch
           JOIN kvec.tracked_files tf ON tf.id = ch.file_id
           JOIN kvec.collections c ON c.id = tf.collection_id
          WHERE c.name = 'cs-real-window'`
      );

      expect(rows.length).toBeGreaterThan(1);
      // floor(100 * 3.5) = 350 chars; allow the codepoint-boundary snap of +1.
      for (const r of rows) {
        expect(r.content.length).toBeLessThanOrEqual(351);
      }
    });
  });
});
