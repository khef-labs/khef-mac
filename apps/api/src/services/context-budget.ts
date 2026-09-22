/**
 * Context budget: what fills the part of a session's context window that is
 * there before any work happens (system prompt, CLAUDE.md chain, rules,
 * knowledge, skills listing, MCP tool schemas).
 *
 * Phase 1 measures that part per session as `sessions.context_baseline_tokens`
 * (the first non-zero usage total after the last compaction). This module
 * explains it: it sizes every input khef can see on disk for the session's
 * project and the user config root, plus the MCP tool schemas from the
 * manifest `mcp:build` writes, and reports the residual against the measured
 * baseline.
 *
 * Three kinds of number are kept apart in the response: the measured baseline,
 * the estimated known inputs, and the residual. The residual is the unexplained
 * difference, not "system prompt content" — the provider's own prompt,
 * environment blocks, and the first user message are inputs khef cannot size
 * and are listed under `unavailable` so nobody reads the residual as them.
 *
 * Filesystem rules: only two roots are readable (project path, user config
 * root), both resolved with realpath first; every file is realpath-checked to
 * sit under one of them, so a symlink pointing outside is skipped and counted
 * as an error. Imports are followed to a bounded depth. Each row has a file
 * and byte cap; hitting one marks the row partial and stops reading. Every
 * row's read is isolated, so one failure never takes the response down.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { query } from '../db/client';

export type BudgetRowKey = 'claude_md_chain' | 'rules' | 'knowledge' | 'glossary' | 'skills' | 'mcp_tools' | 'provider_prefix';
export type BudgetRowStatus = 'ok' | 'partial' | 'unavailable';

export interface BudgetFile {
  path: string;
  chars: number;
  /**
   * Handle of the khef memory this file was generated from, when it is one.
   *
   * Knowledge and rules files are written by the sync routes with a
   * `handle: <memory handle>` frontmatter key. Reading that key is more
   * reliable than inferring from the basename — it survives a file being
   * renamed on disk. Absent for hand-maintained files (KF-RULES-MANUAL.md,
   * CLAUDE.md itself) and for every non-knowledge row.
   */
  memory_handle?: string;
  /** Resolved memory id, filled in by the route when the handle matches a memory. */
  memory_id?: string;
  /** Memory title, for display in place of the raw path. */
  memory_title?: string;
}

/**
 * Pull `handle:` out of a generated knowledge or rules file.
 *
 * The files open with a `<!-- KHEF-*-GENERATED -->` marker, then YAML
 * frontmatter holding the handle. Anything without that shape is
 * hand-maintained and returns undefined rather than a guess.
 */
export function readGeneratedHandle(content: string): string | undefined {
  const head = content.slice(0, 400);
  if (!/<!--\s*KHEF-(?:KNOWLEDGE|RULES)-GENERATED\s*-->/.test(head)) return undefined;
  const match = head.match(/^handle:\s*([a-z0-9][a-z0-9-]*)\s*$/m);
  return match ? match[1] : undefined;
}

export interface BudgetRow {
  key: BudgetRowKey;
  label: string;
  chars: number;
  est_tokens: number;
  files: number;
  source: 'fs' | 'manifest' | 'measured';
  status: BudgetRowStatus;
  error?: string;
  /** Largest contributors, for trimming. Absent for manifest rows. */
  top_files?: BudgetFile[];
}

export interface ManifestInfo {
  path: string;
  version: number;
  generated_at: string;
  sha256: string;
  tool_count: number;
  total_bytes: number;
}

export interface ContextBudget {
  baseline: { tokens: number | null; measured_at: string | null };
  estimates: BudgetRow[];
  /** Sum of est_tokens over ok and partial rows. */
  estimated_tokens: number;
  /** baseline - estimated_tokens; null when the baseline is not measured. May be negative. */
  residual_tokens: number | null;
  /** Inputs khef cannot size. Listed so the residual is not read as any of them. */
  unavailable: string[];
  manifest: ManifestInfo | null;
  roots: { project: string | null; user: string | null };
}

export interface ContextBudgetOptions {
  /** Project path as stored on the projects row (tilde allowed). Null when the session has no project. */
  projectPath: string | null;
  /** User config root. Defaults to ~/.claude. */
  userRoot?: string;
  /** Assistant-neutral Khef config root. Defaults to ~/.khef. */
  sharedUserRoot?: string;
  baselineTokens: number | null;
  baselineAt: Date | null;
  /**
   * Cache-read tokens on the baseline turn (sessions.context_baseline_shared_tokens):
   * the provider's own prompt, shared across sessions. Reported as a measured row.
   */
  baselineSharedTokens?: number | null;
  /** Override for the MCP tools manifest location. */
  manifestPath?: string;
  /** Per-row caps. Defaults: 500 files, 8 MB. */
  maxFilesPerRow?: number;
  maxBytesPerRow?: number;
  /** Import depth from a CLAUDE.md root file. Default 5 (matches Claude Code). */
  maxImportDepth?: number;
}

export const CHARS_PER_TOKEN = 4;
export const DEFAULT_MAX_FILES_PER_ROW = 500;
export const DEFAULT_MAX_BYTES_PER_ROW = 8 * 1024 * 1024;
export const DEFAULT_MAX_IMPORT_DEPTH = 5;
export const MANIFEST_VERSION = 1;

export const UNAVAILABLE_INPUTS = [
  'provider_system_prompt',
  'environment_and_system_reminders',
  'first_user_message',
  'skills_listing_overhead',
];

/** Once the shared prefix is measured, the provider prompt is no longer unsized. */
export const UNAVAILABLE_INPUTS_WITH_PREFIX = UNAVAILABLE_INPUTS.filter((k) => k !== 'provider_system_prompt');

const ROW_LABELS: Record<BudgetRowKey, string> = {
  claude_md_chain: 'CLAUDE.md chain',
  rules: 'Rules',
  knowledge: 'Knowledge',
  glossary: 'Glossary',
  skills: 'Skills listing (descriptions)',
  mcp_tools: 'MCP tool schemas',
  provider_prefix: 'Claude Code prefix (measured)',
};

const TOP_FILES = 10;

export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function defaultManifestPath(): string {
  return process.env.KHEF_MCP_MANIFEST_PATH
    || path.resolve(__dirname, '../../mcp-server/build/tools-manifest.json');
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

function isUnder(realFile: string, realRoot: string): boolean {
  return realFile === realRoot || realFile.startsWith(realRoot + path.sep);
}

/** Per-row accumulator enforcing the file and byte caps. */
class RowAccumulator {
  chars = 0;
  files: BudgetFile[] = [];
  errors: string[] = [];
  capped = false;

  constructor(private readonly maxFiles: number, private readonly maxBytes: number) {}

  /** Returns false when the cap is hit (the file is not counted). */
  add(filePath: string, content: string): boolean {
    if (this.files.length >= this.maxFiles || this.chars + content.length > this.maxBytes) {
      this.capped = true;
      return false;
    }
    this.chars += content.length;
    const memoryHandle = readGeneratedHandle(content);
    this.files.push({
      path: filePath,
      chars: content.length,
      ...(memoryHandle ? { memory_handle: memoryHandle } : {}),
    });
    return true;
  }

  toRow(key: BudgetRowKey, source: 'fs' | 'manifest' = 'fs'): BudgetRow {
    const status: BudgetRowStatus = this.capped || this.errors.length > 0 ? 'partial' : 'ok';
    const row: BudgetRow = {
      key,
      label: ROW_LABELS[key],
      chars: this.chars,
      est_tokens: estimateTokens(this.chars),
      files: this.files.length,
      source,
      status,
      top_files: [...this.files].sort((a, b) => b.chars - a.chars).slice(0, TOP_FILES),
    };
    const notes: string[] = [];
    if (this.capped) notes.push(`cap reached (${this.maxFiles} files / ${this.maxBytes} bytes); later files not counted`);
    if (this.errors.length > 0) notes.push(this.errors.slice(0, 5).join('; ') + (this.errors.length > 5 ? `; +${this.errors.length - 5} more` : ''));
    if (notes.length > 0) row.error = notes.join('. ');
    return row;
  }
}

/**
 * `@path` imports the way Claude Code reads them: `@./x`, `@../x`, `@~/x`,
 * `@/abs/x`, a bare relative path (`@docs/guide.md`), or a bare filename in the
 * same directory (`@README.md`); outside code fences.
 *
 * The bare-filename branch requires a dot-extension, which is what separates
 * `@README.md` from an email local part. An email is only reached when the `@`
 * is preceded by a word character (`me@example.com`), and the leading
 * `(?:^|[\s(])` already excludes that — but the extension requirement keeps a
 * bare `@notes` (no extension, and not a file Claude Code would import) out as
 * well.
 */
export function extractImports(content: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of content.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const re = /(?:^|[\s(])@((?:~|\.{1,2})?\/[^\s)]+|[A-Za-z0-9_.-]+(?:\/[^\s)]+)+|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z0-9]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) out.push(m[1]);
  }
  return out;
}

interface ChainContext {
  roots: string[];
  userRoot: string | null;
  projectRoot: string | null;
  rows: Record<Exclude<BudgetRowKey, 'skills' | 'mcp_tools' | 'provider_prefix'>, RowAccumulator>;
  visited: Set<string>;
  maxDepth: number;
}

function classify(realFile: string, ctx: ChainContext): Exclude<BudgetRowKey, 'skills' | 'mcp_tools' | 'provider_prefix'> {
  const base = path.basename(realFile);
  if (base === 'KF-GLOSSARY.md') return 'glossary';
  const segs = realFile.split(path.sep);
  if (ctx.projectRoot && isUnder(realFile, ctx.projectRoot)) {
    if (segs.includes('.khef-rules')) return 'rules';
    if (segs.includes('.khef-knowledge')) return 'knowledge';
  }
  if (ctx.userRoot && isUnder(realFile, ctx.userRoot)) {
    const rel = path.relative(ctx.userRoot, realFile).split(path.sep);
    if (rel[0] === 'rules') return 'rules';
    if (rel[0] === 'knowledge') return 'knowledge';
  }
  if (/^KF-RULES/.test(base) || /^KF-PROJECT-KNOWLEDGE/.test(base) || base === 'KF-USER-KNOWLEDGE.md') {
    return /RULES/.test(base) ? 'rules' : 'knowledge';
  }
  return 'claude_md_chain';
}

async function readChainFile(requested: string, fromDir: string, depth: number, ctx: ChainContext, reportMissing: boolean): Promise<void> {
  const candidate = path.isAbsolute(requested) ? requested : path.resolve(fromDir, expandTilde(requested));
  const real = await realpathOrNull(candidate);
  if (!real) {
    if (reportMissing) ctx.rows.claude_md_chain.errors.push(`missing import ${requested}`);
    return;
  }
  if (!ctx.roots.some((root) => isUnder(real, root))) {
    ctx.rows.claude_md_chain.errors.push(`skipped ${requested}: resolves outside the allowed roots`);
    return;
  }
  if (ctx.visited.has(real)) return;
  ctx.visited.add(real);

  let stat;
  try {
    stat = await fs.stat(real);
  } catch (err) {
    ctx.rows.claude_md_chain.errors.push(`unreadable ${requested}: ${(err as Error).message}`);
    return;
  }
  if (!stat.isFile()) return;

  const key = classify(real, ctx);
  const acc = ctx.rows[key];
  if (acc.capped) return;
  let content: string;
  try {
    content = await fs.readFile(real, 'utf8');
  } catch (err) {
    acc.errors.push(`unreadable ${requested}: ${(err as Error).message}`);
    return;
  }
  if (!acc.add(real, content)) return;

  if (depth >= ctx.maxDepth) return;
  for (const imp of extractImports(content)) {
    await readChainFile(imp, path.dirname(real), depth + 1, ctx, /^(?:~|\.{1,2})?\//.test(imp));
  }
}

function extractSkillDescription(content: string): { name: string; description: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return null;
  let name = '';
  let description = '';
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'name') name = kv[2].trim();
    if (kv[1] === 'description') description = kv[2].trim();
  }
  if (!name && !description) return null;
  return { name, description };
}

async function readSkills(dirs: string[], roots: string[], acc: RowAccumulator): Promise<void> {
  for (const dir of dirs) {
    const realDir = await realpathOrNull(dir);
    if (!realDir || !roots.some((root) => isUnder(realDir, root))) continue;
    let entries: string[];
    try {
      entries = await fs.readdir(realDir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      const skillFile = path.join(realDir, entry, 'SKILL.md');
      const real = await realpathOrNull(skillFile);
      if (!real) continue;
      if (!roots.some((root) => isUnder(real, root))) {
        acc.errors.push(`skipped ${entry}: resolves outside the allowed roots`);
        continue;
      }
      let content: string;
      try {
        content = await fs.readFile(real, 'utf8');
      } catch (err) {
        acc.errors.push(`unreadable ${entry}: ${(err as Error).message}`);
        continue;
      }
      const fm = extractSkillDescription(content);
      if (!fm) continue;
      // What the skills listing injects: the name and description, not the body.
      if (!acc.add(real, `${fm.name}: ${fm.description}`)) return;
    }
  }
}

async function readManifest(manifestPath: string): Promise<{ row: BudgetRow; info: ManifestInfo | null }> {
  const base: Omit<BudgetRow, 'status'> = {
    key: 'mcp_tools',
    label: ROW_LABELS.mcp_tools,
    chars: 0,
    est_tokens: 0,
    files: 0,
    source: 'manifest',
  };
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch {
    return { row: { ...base, status: 'unavailable', error: 'manifest not found; run npm run mcp:build' }, info: null };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { row: { ...base, status: 'unavailable', error: 'manifest is not valid JSON; run npm run mcp:build' }, info: null };
  }
  if (parsed?.version !== MANIFEST_VERSION || typeof parsed.total_bytes !== 'number' || typeof parsed.tool_count !== 'number') {
    return { row: { ...base, status: 'unavailable', error: `manifest version ${parsed?.version ?? 'unknown'} not supported; run npm run mcp:build` }, info: null };
  }
  const info: ManifestInfo = {
    path: manifestPath,
    version: parsed.version,
    generated_at: String(parsed.generated_at ?? ''),
    sha256: String(parsed.sha256 ?? ''),
    tool_count: parsed.tool_count,
    total_bytes: parsed.total_bytes,
  };
  return {
    row: { ...base, chars: parsed.total_bytes, est_tokens: estimateTokens(parsed.total_bytes), files: parsed.tool_count, status: 'ok' },
    info,
  };
}

export async function computeContextBudget(opts: ContextBudgetOptions): Promise<ContextBudget> {
  const maxFiles = opts.maxFilesPerRow ?? DEFAULT_MAX_FILES_PER_ROW;
  const maxBytes = opts.maxBytesPerRow ?? DEFAULT_MAX_BYTES_PER_ROW;
  const maxDepth = opts.maxImportDepth ?? DEFAULT_MAX_IMPORT_DEPTH;

  const projectRoot = opts.projectPath ? await realpathOrNull(expandTilde(opts.projectPath)) : null;
  const userRoot = await realpathOrNull(expandTilde(opts.userRoot ?? '~/.claude'));
  // The user glossary is assistant-neutral and lives outside ~/.claude.
  const khefRoot = await realpathOrNull(expandTilde(opts.sharedUserRoot ?? '~/.khef'));
  const roots = [projectRoot, userRoot, khefRoot].filter((r): r is string => !!r);

  const ctx: ChainContext = {
    roots,
    userRoot,
    projectRoot,
    rows: {
      claude_md_chain: new RowAccumulator(maxFiles, maxBytes),
      rules: new RowAccumulator(maxFiles, maxBytes),
      knowledge: new RowAccumulator(maxFiles, maxBytes),
      glossary: new RowAccumulator(maxFiles, maxBytes),
    },
    visited: new Set(),
    maxDepth,
  };

  // CLAUDE.md chain: the files Claude Code loads at start, plus their imports.
  const chainRoots: Array<{ file: string; dir: string }> = [];
  if (projectRoot) {
    chainRoots.push({ file: path.join(projectRoot, 'CLAUDE.md'), dir: projectRoot });
    chainRoots.push({ file: path.join(projectRoot, 'CLAUDE.local.md'), dir: projectRoot });
  }
  if (userRoot) chainRoots.push({ file: path.join(userRoot, 'CLAUDE.md'), dir: userRoot });
  for (const { file, dir } of chainRoots) {
    try {
      await readChainFile(file, dir, 0, ctx, false);
    } catch (err) {
      ctx.rows.claude_md_chain.errors.push(`failed reading ${file}: ${(err as Error).message}`);
    }
  }

  // Skills: the listing injects each skill's name and description.
  const skills = new RowAccumulator(maxFiles, maxBytes);
  const skillDirs: string[] = [];
  if (userRoot) skillDirs.push(path.join(userRoot, 'skills'));
  if (projectRoot) skillDirs.push(path.join(projectRoot, '.claude', 'skills'));
  try {
    await readSkills(skillDirs, roots, skills);
  } catch (err) {
    skills.errors.push(`failed reading skills: ${(err as Error).message}`);
  }

  const manifest = await readManifest(opts.manifestPath ?? defaultManifestPath());

  // The shared prefix is measured on the baseline turn (cache-read tokens), so
  // it is a real number, not a chars/4 estimate. chars is 0 because there is
  // no file behind it.
  const shared = opts.baselineSharedTokens ?? null;
  const prefixRow: BudgetRow = shared === null
    ? { key: 'provider_prefix', label: ROW_LABELS.provider_prefix, chars: 0, est_tokens: 0, files: 0, source: 'measured', status: 'unavailable', error: 'not measured yet; captured on the first turn after the next sync' }
    : { key: 'provider_prefix', label: ROW_LABELS.provider_prefix, chars: 0, est_tokens: shared, files: 0, source: 'measured', status: 'ok' };

  const estimates: BudgetRow[] = [
    prefixRow,
    ctx.rows.claude_md_chain.toRow('claude_md_chain'),
    ctx.rows.rules.toRow('rules'),
    ctx.rows.knowledge.toRow('knowledge'),
    ctx.rows.glossary.toRow('glossary'),
    skills.toRow('skills'),
    manifest.row,
  ].sort((a, b) => b.est_tokens - a.est_tokens);

  const estimatedTokens = estimates
    .filter((r) => r.status !== 'unavailable')
    .reduce((sum, r) => sum + r.est_tokens, 0);

  return {
    baseline: {
      tokens: opts.baselineTokens,
      measured_at: opts.baselineAt ? opts.baselineAt.toISOString() : null,
    },
    estimates,
    estimated_tokens: estimatedTokens,
    residual_tokens: opts.baselineTokens === null ? null : opts.baselineTokens - estimatedTokens,
    unavailable: shared === null ? [...UNAVAILABLE_INPUTS] : [...UNAVAILABLE_INPUTS_WITH_PREFIX],
    manifest: manifest.info,
    roots: { project: projectRoot, user: userRoot },
  };
}

/**
 * Fill in `memory_id` and `memory_title` on every file that carries a
 * `memory_handle`, so the UI can link a budget row to the memory it came from
 * instead of showing a raw path.
 *
 * Handles are only unique within a project, so each file is resolved against
 * the project its root implies: files under the user config root belong to the
 * reserved `user` project, everything else to the project being reported on.
 * A handle that matches nothing is left unresolved and the UI falls back to
 * the path — that is the normal outcome for a memory deleted since the last
 * sync, not an error worth failing the request over.
 *
 * Mutates `budget` in place and returns it.
 */
export async function resolveBudgetMemories(
  budget: ContextBudget,
  projectId: string | null,
): Promise<ContextBudget> {
  const files = budget.estimates.flatMap((row) => row.top_files ?? []).filter((f) => f.memory_handle);
  if (files.length === 0) return budget;

  const userRoot = budget.roots.user;
  const isUserFile = (f: BudgetFile) => !!userRoot && f.path.startsWith(userRoot + path.sep);

  // Two buckets, because the same handle can exist in both projects.
  const projectHandles = [...new Set(files.filter((f) => !isUserFile(f)).map((f) => f.memory_handle!))];
  const userHandles = [...new Set(files.filter(isUserFile).map((f) => f.memory_handle!))];

  const lookup = async (handles: string[], where: string, param: unknown) => {
    if (handles.length === 0) return new Map<string, { id: string; title: string }>();
    const rows = await query<{ id: string; handle: string; title: string }>(
      `SELECT m.id, m.handle, m.title FROM memories m WHERE ${where} AND m.handle = ANY($2::text[])`,
      [param, handles],
    );
    return new Map(rows.map((r) => [r.handle, { id: r.id, title: r.title }]));
  };

  const [projectMap, userMap] = await Promise.all([
    projectId
      ? lookup(projectHandles, 'm.project_id = $1', projectId)
      : Promise.resolve(new Map<string, { id: string; title: string }>()),
    lookup(userHandles, "m.project_id = (SELECT id FROM projects WHERE handle = $1)", 'user'),
  ]);

  for (const file of files) {
    const hit = (isUserFile(file) ? userMap : projectMap).get(file.memory_handle!);
    if (hit) {
      file.memory_id = hit.id;
      file.memory_title = hit.title;
    }
  }

  return budget;
}
