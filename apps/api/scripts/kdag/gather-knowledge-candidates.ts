#!/usr/bin/env tsx
/**
 * Kdag code step: find knowledge memories worth condensing into a brief.
 *
 * Input (stdin): JSON config
 *   {
 *     "project_handle": "khef",          // optional when selecting by UUID
 *     "threshold": 8000,              // optional, default 8000
 *     "handles": ["a", "b"]           // optional; handles or memory UUIDs,
 *                                     // mixed; when present, threshold is ignored
 *   }
 *
 * Output (stdout): one JSON object per line (JSONL), one per candidate, so the
 * next step can fan out with split_mode: line + batch_size: 1. Nothing else may
 * go on stdout — every line becomes its own LLM call. Run metadata (the skip
 * report, project id, threshold) is written to a sidecar temp file instead; see
 * metaPath().
 *
 * Exclusions, in the order they are applied:
 *   - seed-backed (has `seed-path` metadata) — the seed file is the source of
 *     truth, so a DB write here would be reverted by the next db:seed:sync
 *   - handle already ends in `-brief` — never condense our own output
 *   - already has a `<handle>-brief` companion — the memory is done
 *   - under the length threshold (skipped when explicit handles are given)
 */

import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const API_BASE = process.env.KHEF_API_URL || 'http://localhost:3201';

/**
 * Where gather leaves its run metadata for the apply step.
 *
 * It cannot travel on stdout: the next step splits stdout by line and sends
 * each one to the model, so a metadata line would burn an LLM call and come
 * back as a nonsense brief. Both steps run in the same job on the same host,
 * so a fixed temp path is enough.
 */
export function metaPath(): string {
  return join(tmpdir(), 'khef-condense-knowledge-meta.json');
}

/**
 * Minimum content length to be a condense candidate.
 *
 * The UI mirrors this as CONDENSE_THRESHOLD in apps/ui/src/lib/memorySize.ts,
 * where it drives the warm size badge on a memory card and the size filter's
 * cutoffs. A card flagged there should be one this job would pick up, so if
 * this number changes, change that one too.
 */
const DEFAULT_THRESHOLD = 8000;
const BRIEF_SUFFIX = '-brief';

/**
 * The handle the knowledge endpoints will actually give this brief.
 *
 * PUT /knowledge/context/:handle force-prefixes `ctx-` (project-knowledge.ts:323)
 * and PUT /knowledge/patterns/:handle does the same with `pattern-`. A source
 * handle that already carries its prefix keeps one; one that does not — like
 * `how-session-summary-works` — gains it. Predicting the final handle here is
 * what makes the "brief already exists" check work on a re-run; without it the
 * job would write a second brief under a different name every time.
 */
function briefHandleFor(kind: Kind, sourceHandle: string): string {
  const base = `${sourceHandle}${BRIEF_SUFFIX}`;
  if (kind === 'context') return base.startsWith('ctx-') ? base : `ctx-${base}`;
  if (kind === 'patterns') return base.startsWith('pattern-') ? base : `pattern-${base}`;
  return base;
}

interface Config {
  project_handle?: string;
  threshold?: number | string;
  handles?: string[] | string;
}

interface KnowledgeMemory {
  id: string;
  handle: string;
  title: string;
  content: string;
  updated_at: string;
}

interface KnowledgeResponse {
  project_id: string;
  project_handle: string;
  commands: KnowledgeMemory[];
  context: KnowledgeMemory[];
  patterns: KnowledgeMemory[];
}

/** A knowledge subtype, in the shape the upsert endpoints expect. */
type Kind = 'context' | 'patterns' | 'commands';

interface Candidate {
  memory_id: string;
  handle: string;
  brief_handle: string;
  title: string;
  kind: Kind;
  length: number;
  content: string;
}

interface Skip {
  handle: string;
  length: number;
  reason: string;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed (${res.status})`);
  return (await res.json()) as T;
}

async function resolveProjectId(handle: string): Promise<string> {
  const data = await getJson<{ projects: { id: string; handle: string }[] }>(
    `${API_BASE}/api/projects?handle=${encodeURIComponent(handle)}`,
  );
  const exact = data.projects.find((p) => p.handle === handle) ?? data.projects[0];
  if (!exact) throw new Error(`Project '${handle}' not found`);
  return exact.id;
}

/** True when the memory is backed by a seed file on disk. */
async function isSeeded(memoryId: string): Promise<boolean> {
  const data = await getJson<{ metadata: { field: string }[] }>(
    `${API_BASE}/api/memories/${memoryId}/metadata`,
  );
  return data.metadata.some((m) => m.field === 'seed-path');
}

/**
 * Parse the explicit selection from an array or a comma/newline separated
 * string. Entries may be handles or memory UUIDs, mixed freely — both name a
 * memory, and requiring the caller to know which form the job wants is friction
 * for no benefit. Matching is case-insensitive so a pasted uppercase UUID works.
 */
function parseSelectors(raw: Config['handles']): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/[\n,]/);
  return list.map((h) => h.trim()).filter(Boolean);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the selector names this memory, by handle or by id. */
function selectorMatches(selector: string, memory: KnowledgeMemory): boolean {
  const s = selector.toLowerCase();
  return s === memory.handle.toLowerCase() || s === memory.id.toLowerCase();
}

function parseThreshold(raw: Config['threshold']): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_THRESHOLD;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_THRESHOLD;
}

/**
 * Resolve the project to operate on.
 *
 * `project_handle` is optional because a memory UUID already identifies its
 * project — `GET /api/memories/:id` returns `project_id` with no project
 * context needed. A bare handle cannot stand in for that: handles are only
 * unique within a project, and in practice badly so (`project-commands` exists
 * in 15 projects, `ctx-db-schema` in 12), so a handle-only selection still
 * needs to be told which project it means.
 *
 * A run targets exactly one project, since the apply step resyncs that
 * project's knowledge to disk once at the end. UUIDs spanning two projects is
 * a mistake worth failing on rather than silently condensing half of them.
 */
async function resolveProject(
  projectHandle: string | undefined,
  selectors: string[],
): Promise<{ id: string; handle: string; inferred: boolean }> {
  if (projectHandle) {
    return { id: await resolveProjectId(projectHandle), handle: projectHandle, inferred: false };
  }

  const uuids = selectors.filter((s) => UUID_RE.test(s));
  if (uuids.length === 0) {
    throw new Error(
      selectors.length > 0
        ? 'project_handle is required when selecting by handle — handles are not unique across projects. Pass project_handle, or select by memory UUID instead.'
        : 'project_handle is required for a threshold run. Pass project_handle, or select specific memories by UUID.',
    );
  }

  // Look each UUID up on its own; they must agree on a project.
  const found = new Map<string, string[]>(); // project_id -> uuids
  for (const id of uuids) {
    let memory: { project_id: string };
    try {
      const res = await getJson<{ memory: { project_id: string } }>(`${API_BASE}/api/memories/${id}`);
      memory = res.memory;
    } catch {
      continue; // unresolvable ids are reported later as unmatched selectors
    }
    const list = found.get(memory.project_id) ?? [];
    list.push(id);
    found.set(memory.project_id, list);
  }

  if (found.size === 0) {
    throw new Error(`none of the given UUIDs resolved to a memory: ${uuids.join(', ')}`);
  }
  // Name the projects by handle, not id — the caller has to act on this.
  const handleFor = async (pid: string): Promise<string> => {
    try {
      const res = await getJson<{ project: { handle: string } }>(`${API_BASE}/api/projects/${pid}`);
      return res.project.handle;
    } catch {
      return pid;
    }
  };

  if (found.size > 1) {
    const detail = await Promise.all(
      [...found.entries()].map(async ([pid, ids]) => `${await handleFor(pid)} (${ids.length})`),
    );
    throw new Error(
      `selected memories span ${found.size} projects — a run targets one project because it resyncs that project's knowledge. Split the run: ${detail.join(', ')}`,
    );
  }

  const id = [...found.keys()][0];
  return { id, handle: await handleFor(id), inferred: true };
}

async function main(input: string): Promise<void> {
  const cleaned = input.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
  const config: Config = cleaned ? JSON.parse(cleaned) : {};

  const threshold = parseThreshold(config.threshold);
  const explicit = parseSelectors(config.handles);

  const project = await resolveProject(config.project_handle?.trim(), explicit);
  const projectId = project.id;
  const projectHandle = project.handle;
  if (project.inferred) {
    console.error(`Inferred project '${projectHandle}' from the given memory UUID(s)`);
  }

  const knowledge = await getJson<KnowledgeResponse>(
    `${API_BASE}/api/projects/${projectId}/knowledge`,
  );

  // Flatten the three subtypes, keeping which bucket each came from — the
  // upsert endpoint differs per kind.
  const all: { kind: Kind; memory: KnowledgeMemory }[] = [
    ...knowledge.context.map((m) => ({ kind: 'context' as Kind, memory: m })),
    ...knowledge.patterns.map((m) => ({ kind: 'patterns' as Kind, memory: m })),
    ...knowledge.commands.map((m) => ({ kind: 'commands' as Kind, memory: m })),
  ];

  const existingHandles = new Set(all.map(({ memory }) => memory.handle));

  const candidates: Candidate[] = [];
  const skipped: Skip[] = [];

  for (const { kind, memory } of all) {
    const length = (memory.content || '').length;
    const briefHandle = briefHandleFor(kind, memory.handle);

    if (memory.handle.endsWith(BRIEF_SUFFIX)) {
      continue; // our own output; not worth reporting as a skip
    }

    // An explicit selection narrows the run to exactly those memories.
    if (explicit.length > 0 && !explicit.some((sel) => selectorMatches(sel, memory))) {
      continue;
    }

    if (existingHandles.has(briefHandle)) {
      skipped.push({ handle: memory.handle, length, reason: 'brief already exists' });
      continue;
    }

    if (explicit.length === 0 && length < threshold) {
      continue; // under threshold; too common to be worth listing
    }

    if (await isSeeded(memory.id)) {
      skipped.push({
        handle: memory.handle,
        length,
        reason: 'seed-backed — edit the seed file and run db:seed:sync instead',
      });
      continue;
    }

    candidates.push({
      memory_id: memory.id,
      handle: memory.handle,
      brief_handle: briefHandle,
      title: memory.title,
      kind,
      length,
      content: memory.content,
    });
  }

  // Longest first, so the biggest context wins land earliest in the report.
  candidates.sort((a, b) => b.length - a.length);

  // Report selectors that matched nothing. A UUID that names a real memory of
  // some other type is the likely mistake here, so say which form was given.
  const matchedAny = (sel: string) => all.some(({ memory }) => selectorMatches(sel, memory));
  for (const sel of explicit.filter((s) => !matchedAny(s))) {
    skipped.push({
      handle: sel,
      length: 0,
      reason: UUID_RE.test(sel)
        ? 'no knowledge memory with that id in this project (context, pattern and commands only)'
        : 'no knowledge memory with that handle in this project',
    });
  }

  // stdout is consumed by a map_reduce step with split_mode: line, so every
  // line here becomes its own LLM call. Only candidates belong on stdout —
  // the run metadata goes to a sidecar file the apply step reads instead.
  const lines = candidates.map((c) => JSON.stringify(c));

  const meta = {
    __meta__: true as const,
    project_handle: projectHandle,
    project_id: projectId,
    threshold,
    explicit_handles: explicit,
    candidate_count: candidates.length,
    skipped,
  };
  writeFileSync(metaPath(), JSON.stringify(meta), 'utf-8');

  process.stdout.write(lines.join('\n'));
  console.error(
    `Found ${candidates.length} candidate(s) in '${projectHandle}' at threshold ${threshold}; ${skipped.length} skipped`,
  );
}

let input = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk: string) => {
  input += chunk;
});
process.stdin.on('end', () => {
  main(input).catch((err: any) => {
    console.error(`gather-knowledge-candidates failed: ${err.message}`);
    process.exit(1);
  });
});
