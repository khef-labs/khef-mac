import { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { KhefClient } from "../clients/khef-client.js";
import type { DbClient } from "../clients/db-client.js";
import type { ToolResult } from "../types.js";

export const tools: Tool[] = [
  {
    name: "unified_search",
    description:
      "Unified search across memories, source code, commits, sessions and docs. A complete HTTP(S) URL uses offline exact URL-mention lookup in stored sessions and memories, with passage links and source/body evidence. Other text uses keyword + semantic search.",
    inputSchema: {
      type: "object",
      properties: {
          team_id: { type: 'string', description: 'Team Space UUID. Searches only owned/linked collections and their visible memories.' },
          project_ids: { type: 'array', items: { type: 'string' }, description: 'Project UUID restrictions for team and URL lookup.' },
          mode: { type: 'string', enum: ['keyword','hybrid','semantic'], description: 'Team Space memory retrieval strategy; default keyword.' },
        q: {
          type: "string",
          description: "Search query (natural language, 2+ characters)",
        },
        project: {
          type: "string",
          description: "Filter by project handle (applies to memories, sessions, docs)",
        },
        repo: {
          type: "string",
          description: "Filter by repository name (applies to source code and commits)",
        },
        limit: {
          type: "number",
          description: "Max results per backend (default: 10, minimum: 5)",
        },
        exclude_session_id: {
          type: "string",
          description: "Exclude results from this session UUID (e.g., your own current session). Applies to sessions backend only.",
        },
        backends: { type: 'string', description: 'Comma-separated memories,source,commits,sessions,docs; defaults to all.' },
        offset: { type: 'number', description: 'URL lookup result offset per backend (default 0).' },
      },
      required: ["q"],
    },
  },
];

interface UnifiedResult {
  memories: Array<{
    id: string;
    project_handle: string;
    handle: string;
    title: string;
    type: string;
    status: string;
    content_excerpt: string;
    score: number;
    mode: string;
  }>;
  source_code: Array<{
    file_path: string;
    content: string;
    score: number;
    language: string | null;
    chunk_index: number;
  }>;
  commits: Array<{
    sha: string;
    short_sha: string;
    message: string;
    author: string;
    date: string;
    repo: string;
    score: number;
  }>;
  sessions: Array<{
    session_id: string;
    assistant_handle: string;
    project_handle: string | null;
    name: string | null;
    excerpt: string;
    rank: number;
    mode: string;
    doc_type?: string;
    snapshot_id?: string;
    compaction_id?: string;
  }>;
  docs: Array<{
    file_path: string;
    title: string | null;
    content: string;
    score: number;
    file_type: string | null;
    project_handle: string | null;
  }>;
  meta: {
    query: string;
    duration_ms: number;
    backends: string[];
    errors: string[];
    mode?: string;
    indexing_pending?: boolean;
    totals?: Record<string, number>;
    memory_search_meta?: {
      requested_mode: string; executed_mode: string; degraded: boolean;
      reason?: string; failure_stage?: string;
    };
  };
}

export function formatUnifiedResults(data: UnifiedResult): string {
  const extended = data as UnifiedResult & { collections?: Array<{ id: string; name: string; url: string; home: { kind: string; name: string } }>;
    meta: { team_id?: string; memory_pagination?: { total_count: number; has_more: boolean } } };
  const collectionLines = (extended.collections ?? []).flatMap(collection => [
    `- ${collection.name} | Home: ${collection.home.kind} — ${collection.home.name}`,
    `  http://localhost:5174${collection.url}`,
  ]);
  if (extended.meta.team_id) {
    const lines = [`# Team Space search: ${data.meta.query}`, `Team: ${extended.meta.team_id}`];
    if (data.meta.memory_search_meta?.degraded) lines.push(`Degraded: ${data.meta.memory_search_meta.reason}; keyword matches retained.`);
    lines.push('\n## Collections', ...collectionLines, '\n## Memories');
    for (const memory of data.memories as any[]) {
      lines.push(`- ${memory.title} — http://localhost:5174/memories/${memory.id}`,
        `  ${memory.path ?? ''}`, `  ${memory.content_excerpt ?? ''}`);
      for (const mention of memory.mentions ?? []) lines.push(`  ${mention.evidence}: ${mention.excerpt}`);
    }
    if (extended.meta.memory_pagination) lines.push(`\nMatching memories: ${extended.meta.memory_pagination.total_count}; more: ${extended.meta.memory_pagination.has_more}`);
    return lines.join('\n');
  }
  if (data.meta.mode === 'url') {
    const lines = [`# URL mentions: ${data.meta.query}`];
    if (data.meta.indexing_pending) lines.push('Indexing is still in progress; these results may be incomplete.');
    for (const backend of ['sessions', 'memories'] as const) {
      if (!data.meta.backends.includes(backend)) continue;
      lines.push(`\n## ${backend} (${data.meta.totals?.[backend] ?? data[backend].length})`);
      for (const row of data[backend] as unknown as Array<{ id: string; title?: string; project_handle?: string;
        updated_at?: string; evidence: string[]; mentions: Array<{ href: string; evidence: string; excerpt: string }> }>) {
        lines.push(`\n${row.title || row.id} [${row.project_handle ?? 'no project'}] ${row.updated_at ?? ''}`);
        for (const mention of row.mentions) {
          lines.push(`- ${mention.evidence}: http://localhost:5174${mention.href}\n  ${mention.excerpt.replace(/\n/g, ' ')}`);
        }
      }
    }
    if (!data.sessions.length && !data.memories.length) lines.push(data.meta.indexing_pending
      ? 'No matches indexed yet. Retry after indexing finishes.' : 'No matching URL mentions in the selected scope.');
    return lines.join('\n');
  }
  const lines: string[] = [];
  const q = data.meta.query;
  const dur = data.meta.duration_ms;

  lines.push(`# Unified Search: "${q}" (${dur}ms)`);
    if (collectionLines.length) lines.push('\n## Collections', ...collectionLines);
  const memoryMeta = data.meta.memory_search_meta;
  if (memoryMeta?.degraded) {
    lines.push(`> Memories: ${memoryMeta.requested_mode} → ${memoryMeta.executed_mode} (${memoryMeta.reason}; stage: ${memoryMeta.failure_stage ?? 'unknown'}).`);
  }

  if (data.meta.errors.length > 0) {
    lines.push(`\nErrors: ${data.meta.errors.join(', ')}`);
  }

  // Memories
  if (data.memories.length > 0) {
    lines.push(`\n## Memories (${data.memories.length} results)\n`);
    for (let i = 0; i < data.memories.length; i++) {
      const m = data.memories[i];
      const score = typeof m.score === 'number' ? m.score.toFixed(2) : m.score;
      lines.push(`${i + 1}. [${m.type}] ${m.title} (${m.status}) [${m.project_handle}] (${m.mode}, score: ${score})`);
      lines.push(`   ID: ${m.id}`);
      if (m.content_excerpt) {
        lines.push(`   ${m.content_excerpt.replace(/\n/g, ' ')}`);
      }
    }
  }

  // Source code
  if (data.source_code.length > 0) {
    lines.push(`\n## Source Code (${data.source_code.length} results)\n`);
    for (let i = 0; i < data.source_code.length; i++) {
      const s = data.source_code[i];
      lines.push(`${i + 1}. ${s.file_path} [${s.language || 'unknown'}] (${s.score.toFixed(2)})`);
      if (s.content) {
        lines.push(`   ${s.content.slice(0, 150).replace(/\n/g, ' ')}`);
      }
    }
  }

  // Commits
  if (data.commits.length > 0) {
    lines.push(`\n## Commits (${data.commits.length} results)\n`);
    for (let i = 0; i < data.commits.length; i++) {
      const c = data.commits[i];
      lines.push(`${i + 1}. ${c.short_sha} ${c.message} (${c.author}, ${c.date?.slice(0, 10) || '?'}) [${c.repo}] (${c.score.toFixed(2)})`);
    }
  }

  // Sessions
  if (data.sessions.length > 0) {
    lines.push(`\n## Sessions (${data.sessions.length} results)\n`);
    for (let i = 0; i < data.sessions.length; i++) {
      const s = data.sessions[i];
      const proj = s.project_handle ? `[${s.project_handle}]` : '';
      const docTag = s.doc_type && s.doc_type !== 'session' ? ` {${s.doc_type}}` : '';
      lines.push(`${i + 1}. ${proj} ${s.name || s.session_id}${docTag} (${s.mode}, rank: ${typeof s.rank === 'number' ? s.rank.toFixed(2) : s.rank})`);
      if (s.snapshot_id) {
        lines.push(`   Snapshot: ${s.snapshot_id} (get_session_summary for full content)`);
      }
      if (s.compaction_id) {
        lines.push(`   Compaction: ${s.compaction_id}`);
      }
      if (s.excerpt) {
        lines.push(`   ${s.excerpt.slice(0, 200).replace(/\n/g, ' ')}`);
      }
    }
  }

  // Docs
  if (data.docs.length > 0) {
    lines.push(`\n## Docs (${data.docs.length} results)\n`);
    for (let i = 0; i < data.docs.length; i++) {
      const d = data.docs[i];
      lines.push(`${i + 1}. ${d.title || d.file_path} [${d.file_type || 'unknown'}] (${d.score.toFixed(2)})`);
      if (d.content) {
        lines.push(`   ${d.content.slice(0, 200).replace(/\n/g, ' ')}`);
      }
    }
  }

  // Summary of empty backends
  const emptyBackends = [];
  if (data.memories.length === 0) emptyBackends.push('memories');
  if (data.source_code.length === 0) emptyBackends.push('source_code');
  if (data.commits.length === 0) emptyBackends.push('commits');
  if (data.sessions.length === 0) emptyBackends.push('sessions');
  if (data.docs.length === 0) emptyBackends.push('docs');

  if (emptyBackends.length > 0) {
    lines.push(`\nNo results from: ${emptyBackends.join(', ')}`);
  }

  return lines.join('\n');
}

export async function handleTool(
  name: string, args: Record<string, unknown>, client: KhefClient, _dbClient: DbClient
): Promise<ToolResult | null> {
  if (name !== "unified_search") return null;

  const rawLimit = args.limit as number | undefined;
  const limit = rawLimit != null ? Math.max(rawLimit, 5) : undefined;

  const result = await client.unifiedSearch({
    q: args.q as string,
    project: args.project as string | undefined,
    repo: args.repo as string | undefined,
    limit,
    excludeSessionId: args.exclude_session_id as string | undefined,
    backends: args.backends as string | undefined,
    offset: args.offset as number | undefined,
    teamId: args.team_id as string | undefined,
    projectIds: args.project_ids as string[] | undefined,
    mode: args.mode as string | undefined,
  });

  return {
    content: [{ type: "text", text: formatUnifiedResults(result as UnifiedResult) }],
  };
}
