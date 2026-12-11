import test from 'node:test';
import assert from 'node:assert/strict';
import { handleTool as memories } from '../build/tools/memories.js';
import { handleTool as unified } from '../build/tools/unified-search.js';

test('search_memories defaults to keyword and preserves returned lexical results', async () => {
  let selected;
  const result = await memories('search_memories', { q: 'component paraphrase' }, {
    searchMemories: async (_project, options) => {
      selected = options;
      return { memories: [{ id: 'fixture', title: 'Recovered target', type: 'assistant-note' }],
        pagination: { total_count: 1, offset: 0, limit: 20, has_more: false } };
    },
  }, {});
  assert.equal(selected.mode, 'keyword');
  assert.match(result.content[0].text, /Recovered target/);
});

test('explicit hybrid text surfaces requested/effective modes and the failed stage', async () => {
  const result = await memories('search_memories', { q: 'component paraphrase', mode: 'hybrid' }, {
    searchMemories: async (_project, options) => {
      assert.equal(options.mode, 'hybrid');
      return { memories: [{ id: 'fixture', title: 'Usable lexical result' }], search_meta: {
        requested_mode: 'hybrid', executed_mode: 'keyword', degraded: true,
        reason: 'semantic_timeout', failure_stage: 'index',
      } };
    },
  }, {});
  assert.match(result.content[0].text, /hybrid → keyword/);
  assert.match(result.content[0].text, /semantic_timeout; stage: index/);
  assert.match(result.content[0].text, /Usable lexical result/);
});

test('an unavailable stage is stated as unknown rather than guessed', async () => {
  const result = await memories('search_memories', { q: 'fixture', mode: 'hybrid' }, {
    searchMemories: async () => ({ memories: [], search_meta: {
      requested_mode: 'hybrid', executed_mode: 'keyword', degraded: true, reason: 'semantic_unavailable',
    } }),
  }, {});
  assert.match(result.content[0].text, /stage: unknown/);
});

test('unified text includes the memory leg degradation notice', async () => {
  const result = await unified('unified_search', { q: 'fixture' }, {
    unifiedSearch: async () => ({ memories: [], source_code: [], commits: [], sessions: [], docs: [],
      meta: { query: 'fixture', duration_ms: 10, backends: ['memories'], errors: [],
        memory_search_meta: { requested_mode: 'hybrid', executed_mode: 'keyword', degraded: true,
          reason: 'semantic_timeout', failure_stage: 'embedding' } } }),
  }, {});
  assert.match(result.content[0].text, /Memories: hybrid → keyword/);
  assert.match(result.content[0].text, /stage: embedding/);
});

test('unified URL text preserves backend/page options, evidence and full passage links', async () => {
  const result = await unified('unified_search', { q: 'https://tickets.test/ORG-2076', backends: 'sessions', offset: 10 }, {
    unifiedSearch: async options => {
      assert.equal(options.backends, 'sessions');
      assert.equal(options.offset, 10);
      return { memories: [], source_code: [], commits: [], docs: [],
        sessions: [{ id: 'physical', title: 'Discussion', evidence: ['Mentioned in session'],
          mentions: [{ evidence: 'Mentioned in session', href: '/sessions/physical?mention_offset=25', excerpt: 'Stored passage' }] }],
        meta: { query: options.q, mode: 'url', indexing_pending: true, backends: ['sessions'], totals: { sessions: 12 } } };
    },
  }, {});
  assert.match(result.content[0].text, /results may be incomplete/);
  assert.match(result.content[0].text, /Sessions|sessions/);
  assert.match(result.content[0].text, /Mentioned in session: http:\/\/localhost:5174\/sessions\/physical\?mention_offset=25/);
});
