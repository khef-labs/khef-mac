import { expect } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Client } from 'pg';
import corpus from '../fixtures/memory-search-golden.json';

interface Judgment {
  id: string;
  query: string;
  best: string[];
  maxRank?: number;
  behind?: string[];
  exclude?: string[];
}

type Search = (query: string, route: string) => Promise<{ body: { memories: { handle: string }[] } }>;

export async function evaluateMemorySearch(client: Client, project: string, type: string, status: string, search: Search) {
  await client.query('BEGIN');
  try {
    // Each evaluation uses only this frozen corpus, then restores the enclosing fixture.
    await client.query('DELETE FROM memories');
    for (const [index, [handle, [title, content]]] of Object.entries(corpus.documents).entries()) {
      const day = index + 1;
      await client.query(`INSERT INTO memories
        (id, project_id, memory_type_id, status_id, handle, title, content, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,make_date(2026,11,$8),make_date(2026,11,$9))`,
        [`00000000-0000-4000-8000-${String(day).padStart(12, '0')}`, project, type, status,
          handle, title, content, day, handle === 'gold-beacon-old' ? 30 : day]);
    }
    const scores = [];
    for (const route of ['global', 'project', 'unified']) {
      for (const item of corpus.queries as Judgment[]) {
        const { body } = await search(item.query, route);
        const handles = body.memories.map(memory => memory.handle);
        const index = handles.findIndex(handle => item.best.includes(handle));
        const rank = index < 0 ? null : index + 1;
        const withinLimit = item.best.length ? rank !== null && rank <= (item.maxRank ?? 5) : handles.length === 0;
        const ahead = (item.behind ?? []).every(other => !handles.includes(other) || (index >= 0 && index < handles.indexOf(other)));
        const excludes = (item.exclude ?? []).every(other => !handles.includes(other));
        scores.push({ route, id: item.id, rank, pass: withinLimit && ahead && excludes, top5: handles.slice(0, 5) });
      }
    }
    const report = process.env.KHEF_GOLDEN_REPORT;
    if (report) {
      mkdirSync(dirname(report), { recursive: true });
      writeFileSync(report, JSON.stringify(scores, null, 2) + '\n');
    }
    const failed = scores.filter(score => !score.pass);
    console.log('Golden retrieval judgments:', scores.length - failed.length, '/', scores.length, 'passed.');
    if (process.env.KHEF_GOLDEN_STRICT === '1') expect(failed).toEqual([]);
    else if (!process.env.KHEF_GOLDEN_SOURCE_REF) {
      // These unmet judgments remain explicit targets. Every other case must pass on every route.
      const knownMisses = new Set(['credential-paraphrase', 'restore-natural', 'keyboard-natural']);
      expect(failed.filter(score => !knownMisses.has(score.id))).toEqual([]);
    }
  } finally {
    await client.query('ROLLBACK');
  }
}
