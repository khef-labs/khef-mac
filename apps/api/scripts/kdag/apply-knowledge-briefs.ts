#!/usr/bin/env tsx
/**
 * Kdag code step: write the briefs, hide the full memories, resync to disk.
 *
 * Input (stdin): the gather step's JSONL followed by the write_briefs output.
 * The map_reduce merge template emits only the model's text, so each brief
 * identifies itself with a `BRIEF-FOR: <brief_handle>` routing line that the
 * prompt requires as its first line. Candidates come from the gather lines.
 *
 * Run metadata (project id, threshold, skip report) is not on stdin — gather
 * leaves it in a sidecar temp file, because anything gather writes to stdout
 * becomes an LLM batch.
 *
 * Output (stdout): a markdown report.
 *
 * Per memory the sequence is deliberate:
 *   1. upsert the brief          (idempotent on handle)
 *   2. relate brief -> full      (references)
 *   3. verify the brief reads back with content
 *   4. only then hide the full memory (sync_to_claude=false)
 *
 * Step 3 is the gate. A memory is never removed from context unless its
 * replacement is already in place and readable. Then, once, the project's
 * knowledge is resynced so CLAUDE.md reflects the swap.
 */

import { existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const API_BASE = process.env.KHEF_API_URL || 'http://localhost:3201';

/** Must match metaPath() in gather-knowledge-candidates.ts. */
function metaPath(): string {
  return join(tmpdir(), 'khef-condense-knowledge-meta.json');
}

function readMeta(): Meta | undefined {
  const p = metaPath();
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as Meta;
  } catch {
    return undefined;
  }
}
const UI_BASE = process.env.KHEF_UI_URL || 'http://localhost:5174';

/**
 * The cap on a brief: a fraction of the memory it replaces, or a floor,
 * whichever is larger.
 *
 * The floor is the part that matters in practice. Briefs come out in a narrow
 * absolute band no matter how big the source is, because the prompt asks for a
 * fixed structure — a specifics table plus a handful of triggers. Across every
 * brief this job has produced the band was 2061-2940 chars while sources ranged
 * from 4k to 19k, so the ratio swung 14%-65% with the denominator rather than
 * with anything about the brief.
 *
 * That is why a percentage alone is the wrong control: at 25% the cap lands
 * inside the natural band for sources between roughly 8k and 12k, and rejects
 * good briefs there. Three did fail that way (10263->2940, 8733->2677) while a
 * third squeaked through only by landing exactly on the old 2200 floor.
 *
 * The floor is now 3000, above the observed band, so the ratio only takes over
 * past ~12k where a quarter is genuinely generous. The guard still does its
 * job: an echoed source is rejected at every size, since even at 4k an 80%
 * echo is 3200 chars against a 3000 cap.
 */
const BRIEF_MAX_RATIO = 0.25;
const BRIEF_MIN_CAP = 3000;

function briefCap(sourceLength: number): number {
  return Math.max(BRIEF_MIN_CAP, Math.round(sourceLength * BRIEF_MAX_RATIO));
}

type Kind = 'context' | 'patterns' | 'commands';

interface Candidate {
  memory_id: string;
  handle: string;
  brief_handle: string;
  title: string;
  kind: Kind;
  length: number;
}

interface Meta {
  __meta__: true;
  project_handle: string;
  project_id: string;
  threshold: number;
  explicit_handles: string[];
  candidate_count: number;
  skipped: { handle: string; length: number; reason: string }[];
}

interface Outcome {
  handle: string;
  full_length: number;
  brief_handle: string;
  brief_length: number;
  brief_id?: string;
  action: 'created' | 'updated' | 'failed';
  related: boolean;
  hidden: boolean;
  error?: string;
  warning?: string;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${init?.method || 'GET'} ${path} → ${res.status} ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/**
 * Split the combined input into candidates (from gather) and briefs (from the
 * model), matched on the `BRIEF-FOR:` routing line.
 *
 * The map_reduce merge template passes through only `{{output}}`, so the batch
 * input is not echoed back. The prompt therefore requires each brief to open
 * with `BRIEF-FOR: <brief_handle>`; that line is the only link between a brief
 * and the memory it condenses. A brief without one cannot be placed and is
 * reported as a failure rather than written to an arbitrary memory.
 */
function parseInput(raw: string): {
  meta?: Meta;
  candidates: Map<string, Candidate>;
  briefs: Map<string, string>;
  orphans: number;
  unrouted: string[];
} {
  const meta: { value?: Meta } = {};
  const candidates = new Map<string, Candidate>();
  const briefs = new Map<string, string>();

  let currentHandle: string | undefined;
  let buffer: string[] = [];
  let orphans = 0;

  // Briefs the model emitted without a routing line, in batch order. Batch
  // order matches candidate order, so these can be matched positionally as a
  // fallback — see reconcile() for when that is safe to do.
  const unrouted: string[] = [];

  const flush = () => {
    const body = cleanBrief(buffer.join('\n'));
    if (currentHandle) briefs.set(currentHandle, body);
    else if (body) unrouted.push(body);
    currentHandle = undefined;
    buffer = [];
  };

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();

    // Gather output: one JSON object per line.
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj.__meta__) {
          flush();
          meta.value = obj as Meta;
          continue;
        }
        if (obj.memory_id && obj.brief_handle) {
          flush();
          candidates.set(obj.brief_handle, obj as Candidate);
          continue;
        }
      } catch {
        // Not a control line; fall through as brief content.
      }
    }

    // Model output: a routing line opens a new brief.
    const routing = trimmed.match(/^BRIEF-FOR:\s*(\S+)/i);
    if (routing) {
      flush();
      currentHandle = routing[1].replace(/^[`'"]|[`'"]$/g, '');
      continue;
    }

    buffer.push(line);
    if (!currentHandle && trimmed) orphans++;
  }
  flush();

  return { meta: meta.value, candidates, briefs, orphans, unrouted };
}

/**
 * Fill in briefs the model failed to tag with a routing line.
 *
 * Positional matching is only safe when it is unambiguous: the batch order of
 * the map_reduce step matches the candidate order from gather, so if exactly
 * as many briefs are unrouted as candidates are unmatched, the pairing is
 * forced. Any other shape (two unrouted briefs, three unmatched candidates)
 * could silently attach a brief to the wrong memory and then hide the right
 * one, so those are left unmatched and reported as failures.
 */
function reconcile(
  candidates: Map<string, Candidate>,
  briefs: Map<string, string>,
  unrouted: string[],
): number {
  const unmatched = [...candidates.keys()].filter((h) => !briefs.has(h));
  if (unrouted.length === 0 || unmatched.length !== unrouted.length) return 0;
  unmatched.forEach((handle, i) => briefs.set(handle, unrouted[i]));
  return unmatched.length;
}

/** Strip merge-template rules, code fences, and stray leading blank lines. */
function cleanBrief(text: string): string {
  return text
    .replace(/^```(?:markdown|md)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .split('\n')
    .filter((l, i, arr) => !(/^-{3,}$/.test(l.trim()) && (i === 0 || i === arr.length - 1)))
    .join('\n')
    .replace(/^##\s*Segment\s+\d+\s*$/gim, '')
    .trim();
}

/** The knowledge upsert path differs per subtype. */
function upsertPath(projectId: string, kind: Kind, handle: string): string {
  if (kind === 'commands') return `/api/projects/${projectId}/knowledge/commands`;
  const seg = kind === 'patterns' ? 'patterns' : 'context';
  return `/api/projects/${projectId}/knowledge/${seg}/${encodeURIComponent(handle)}`;
}

async function applyOne(
  projectId: string,
  candidate: Candidate,
  brief: string,
): Promise<Outcome> {
  const outcome: Outcome = {
    handle: candidate.handle,
    full_length: candidate.length,
    brief_handle: candidate.brief_handle,
    brief_length: brief.length,
    action: 'failed',
    related: false,
    hidden: false,
  };

  if (!brief) {
    outcome.error = 'model returned an empty brief';
    return outcome;
  }
  const cap = briefCap(candidate.length);
  if (brief.length > cap) {
    outcome.error = `brief is ${brief.length} chars, over the ${cap} cap for a ${candidate.length}-char memory`;
    return outcome;
  }

  // commands memories have a fixed handle (project-commands), so a brief for
  // one cannot be upserted through the commands endpoint without clobbering it.
  if (candidate.kind === 'commands') {
    outcome.error = 'commands briefs are not supported — the endpoint has a fixed handle';
    return outcome;
  }

  // 1. Upsert the brief.
  let briefId: string;
  try {
    const title = `${candidate.title} (brief)`.slice(0, 200);
    const res = await api<{ memory: { id: string } }>(
      upsertPath(projectId, candidate.kind, candidate.brief_handle),
      json('PUT', { title, content: brief }),
    );
    briefId = res.memory.id;
    outcome.brief_id = briefId;
    outcome.action = 'created';
  } catch (err: any) {
    outcome.error = `brief write failed: ${err.message}`;
    return outcome;
  }

  // 2. Relate brief -> full. Navigational only, so a failure is a warning.
  //
  // The upsert in step 1 is idempotent, so a re-run reaches here with the
  // relation already present and the POST comes back as a duplicate-key 500.
  // That is the success case on a re-run, not something to warn about.
  try {
    await api(
      '/api/relations',
      json('POST', {
        source_memory_id: briefId,
        target_memory_id: candidate.memory_id,
        relation_type: 'references',
      }),
    );
    outcome.related = true;
  } catch (err: any) {
    if (/duplicate key|23505|already exists/i.test(err.message)) {
      outcome.related = true; // already linked by a previous run
    } else {
      outcome.warning = `relation not created: ${err.message}`;
    }
  }

  // 3. Verify the brief reads back with content. This gates the hide.
  try {
    const check = await api<{ memory: { content: string } }>(`/api/memories/${briefId}`);
    if (!check.memory.content?.trim()) {
      outcome.error = 'brief read back empty — full memory left visible';
      return outcome;
    }
  } catch (err: any) {
    outcome.error = `brief verification failed: ${err.message} — full memory left visible`;
    return outcome;
  }

  // 4. Hide the full memory from Claude's auto-import.
  try {
    await api(
      `/api/memories/${candidate.memory_id}/metadata/sync_to_claude`,
      json('PUT', { value: 'false' }),
    );
    outcome.hidden = true;
  } catch (err: any) {
    outcome.warning = [outcome.warning, `sync_to_claude flip failed: ${err.message}`]
      .filter(Boolean)
      .join('; ');
  }

  return outcome;
}

function buildReport(
  meta: Meta | undefined,
  outcomes: Outcome[],
  resync: { ok: boolean; detail: string },
): string {
  const project = meta?.project_handle ?? 'unknown';
  const out: string[] = [`# Condensed knowledge memories: ${project}`, ''];

  const applied = outcomes.filter((o) => o.action !== 'failed');
  const failed = outcomes.filter((o) => o.action === 'failed');

  if (applied.length === 0) {
    out.push('No briefs were written.', '');
  } else {
    out.push(`## Briefs written (${applied.length})`, '');
    for (const o of applied) {
      out.push(`### ${o.brief_handle}`);
      out.push('');
      out.push(`- ${UI_BASE}/memories/${o.brief_id}`);
      out.push(`- Replaces \`${o.handle}\`: ${o.full_length.toLocaleString()} chars → ${o.brief_length.toLocaleString()} chars`);
      out.push(`- Full memory hidden from Claude context: ${o.hidden ? 'yes' : 'NO — flip failed'}`);
      if (!o.related) out.push('- Relation to the full memory was not created');
      if (o.warning) out.push(`- Warning: ${o.warning}`);
      out.push('');
    }

    const saved = applied
      .filter((o) => o.hidden)
      .reduce((sum, o) => sum + o.full_length - o.brief_length, 0);
    if (saved > 0) {
      out.push(`Context removed from every future session: ${saved.toLocaleString()} chars (roughly ${Math.round(saved / 4).toLocaleString()} tokens).`, '');
    }
  }

  if (failed.length > 0) {
    out.push(`## Failed (${failed.length})`, '');
    for (const o of failed) {
      out.push(`- \`${o.handle}\` (${o.full_length.toLocaleString()} chars) — ${o.error}`);
    }
    out.push('', 'These memories were not changed and still load in full.', '');
  }

  const skipped = meta?.skipped ?? [];
  if (skipped.length > 0) {
    out.push(`## Skipped (${skipped.length})`, '');
    for (const s of skipped) {
      const size = s.length ? ` (${s.length.toLocaleString()} chars)` : '';
      out.push(`- \`${s.handle}\`${size} — ${s.reason}`);
    }
    out.push('');
  }

  out.push('## Knowledge resync', '');
  out.push(
    resync.ok
      ? `Wrote the project's knowledge files to disk. ${resync.detail}`
      : `Resync failed: ${resync.detail}\n\nThe database is correct but the on-disk knowledge files are stale. Run \`npm run db:seed:sync\` or POST to /api/projects/${meta?.project_id ?? '<id>'}/knowledge/sync to fix.`,
  );
  out.push('');

  if (meta) {
    out.push('---', '');
    out.push(
      `Threshold: ${meta.threshold.toLocaleString()} chars.` +
        (meta.explicit_handles.length ? ` Explicit handles: ${meta.explicit_handles.join(', ')}.` : ''),
    );
  }

  return out.join('\n');
}

async function main(input: string): Promise<void> {
  const { meta: inlineMeta, candidates, briefs, orphans, unrouted } = parseInput(input);
  const meta = readMeta() ?? inlineMeta;

  const recovered = reconcile(candidates, briefs, unrouted);
  if (recovered > 0) {
    console.error(`matched ${recovered} brief(s) positionally — model omitted the BRIEF-FOR line`);
  }

  if (!meta?.project_id) {
    throw new Error('gather metadata missing — cannot resolve the project');
  }
  if (candidates.size === 0) {
    process.stdout.write(buildReport(meta, [], { ok: true, detail: 'Nothing to write.' }));
    return;
  }
  if (orphans > 0) {
    console.error(`${orphans} line(s) of model output had no BRIEF-FOR routing line`);
  }

  const outcomes: Outcome[] = [];
  for (const [briefHandle, candidate] of candidates) {
    const brief = briefs.get(briefHandle);
    if (brief === undefined) {
      // The model never emitted a routing line for this memory, so its brief
      // cannot be identified. Leave the memory untouched rather than guess.
      outcomes.push({
        handle: candidate.handle,
        full_length: candidate.length,
        brief_handle: briefHandle,
        brief_length: 0,
        action: 'failed',
        related: false,
        hidden: false,
        error: 'no brief returned for this memory (missing BRIEF-FOR routing line)',
      });
      console.error(`${candidate.handle}: no matching brief`);
      continue;
    }
    const outcome = await applyOne(meta.project_id, candidate, brief);
    outcomes.push(outcome);
    console.error(
      `${candidate.handle}: ${outcome.action}${outcome.hidden ? ' + hidden' : ''}${outcome.error ? ` (${outcome.error})` : ''}`,
    );
  }

  // Resync once, after every flip, so disk reflects the final eligibility.
  let resync = { ok: true, detail: '' };
  if (outcomes.some((o) => o.hidden)) {
    try {
      const res = await api<{ results: { target: string; action: string }[] }>(
        `/api/projects/${meta.project_id}/knowledge/sync`,
        json('POST', {}),
      );
      const changed = res.results.filter((r) => r.action !== 'unchanged').length;
      resync = { ok: true, detail: `${changed} file(s) changed.` };
    } catch (err: any) {
      resync = { ok: false, detail: err.message };
    }
  } else {
    resync = { ok: true, detail: 'Skipped — nothing was hidden.' };
  }

  process.stdout.write(buildReport(meta, outcomes, resync));
}

let input = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk: string) => {
  input += chunk;
});
process.stdin.on('end', () => {
  main(input).catch((err: any) => {
    console.error(`apply-knowledge-briefs failed: ${err.message}`);
    process.exit(1);
  });
});
