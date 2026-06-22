import { existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync, mkdirSync, rmdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const MARKER_START = '<!-- BEGIN KHEF RULES (AUTO-GENERATED) -->';
const MARKER_END = '<!-- END KHEF RULES (AUTO-GENERATED) -->';
const AGENT_BLOCK_RE = /<!--\s*AGENT:\s*([a-z0-9_-]+)\s*-->([\s\S]*?)<!--\s*END\s*AGENT\s*-->/gi;

// Marker on line 1 of every v2-generated rule file and manifest. Used by the
// cleanup pass to distinguish khef-owned files from hand-authored files that
// happen to live in the same directory.
const V2_FILE_MARKER = '<!-- KHEF-RULES-GENERATED -->';

// Exact-name regex for legacy chained KF-RULES files. Matches KF-RULES.md and
// KF-RULES-<number>.md only — never KF-RULES-MANUAL.md (hand-authored, imported
// separately in CLAUDE.md). Migration cleanup uses this exact pattern.
const LEGACY_RULES_FILE_RE = /^KF-RULES(-\d+)?\.md$/;
const LEGACY_USER_IMPORT_LINE = '@~/.claude/KF-RULES.md';
const LEGACY_PROJECT_IMPORT_LINE = '@./KF-RULES.md';

const V2_USER_RULES_DIR = 'rules';
const V2_PROJECT_RULES_DIR = '.khef-rules';
const V2_MANIFEST_FILENAME = '_index.md';
const V2_USER_IMPORT_LINE = '@~/.claude/rules/_index.md';
const V2_PROJECT_IMPORT_LINE = '@./.khef-rules/_index.md';

export interface RuleMemory {
  // Stable per-rule identifier. Becomes the filename: <handle>.md.
  handle: string;
  title: string;
  content: string;
}

export interface SyncResultItem {
  agent: 'claude' | 'codex';
  target: string;
  action: 'updated' | 'created' | 'unchanged' | 'removed';
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeContent(s: string): string {
  return (s || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/**
 * Filter a rule body for a specific agent's view.
 *
 * Returns:
 *   - the original content if no `<!-- AGENT: x -->` blocks are present (rule is agent-agnostic)
 *   - the contents of matching agent blocks, with non-matching blocks stripped, when blocks are present
 *   - `null` when the rule has agent blocks AND all of them targeted other agents (so this agent's
 *     filtered body is empty — caller should skip writing a file for this rule)
 *
 * Returning `null` lets callers distinguish "rule has no body for this agent, skip it" from
 * "rule is agent-agnostic, use as-is". The legacy version coerced both to empty string and
 * relied on a `|| originalContent` fallback at the call site, which leaked Codex-only content
 * into Claude output.
 */
function filterRuleContent(content: string, agent: string): string | null {
  const source = (content || '').trim();
  if (!source) return '';
  let hasAgentBlocks = false;
  const filtered = source.replace(AGENT_BLOCK_RE, (match, blockAgent, body) => {
    hasAgentBlocks = true;
    if ((blockAgent || '').toLowerCase() === agent) {
      return (body || '').trim();
    }
    return '';
  });
  if (!hasAgentBlocks) return source;
  const collapsed = filtered.replace(/\n{3,}/g, '\n\n').trim();
  return collapsed || null;
}

/**
 * Write a file only if its normalized content changed. Returns the action taken.
 */
function writeFileIfChanged(filePath: string, content: string): 'created' | 'updated' | 'unchanged' {
  const existed = existsSync(filePath);
  if (!existed) {
    writeFileSync(filePath, content, 'utf8');
    return 'created';
  }
  const original = readFileSync(filePath, 'utf8');
  if (normalizeContent(original) !== normalizeContent(content)) {
    writeFileSync(filePath, content, 'utf8');
    return 'updated';
  }
  return 'unchanged';
}

/**
 * Ensure a config file contains the given import line, and strip the legacy
 * one if present. Also removes any old inline marker blocks from earlier
 * formats. Returns the action taken so callers can report it.
 */
function reconcileImportLine(
  filePath: string,
  newImportLine: string,
  legacyImportLine: string,
): 'updated' | 'unchanged' | 'created' {
  const existed = existsSync(filePath);
  const original = existed ? readFileSync(filePath, 'utf8') : '';

  const blockRe = /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/gms;
  let content = original.replace(blockRe, '');

  // Drop the legacy import line if present.
  content = content.replace(
    new RegExp(`^[ \\t]*${escapeRegex(legacyImportLine)}[ \\t]*\\n?`, 'gm'),
    '',
  );

  // Collapse extra blank lines created by the stripping above.
  content = content.replace(/\n{3,}/g, '\n\n');

  if (!content.includes(newImportLine)) {
    if (content && !content.endsWith('\n')) content += '\n';
    if (content && !/\n\n$/.test(content)) content += '\n';
    content += `${newImportLine}\n`;
  }

  if (!existed) {
    writeFileSync(filePath, content, 'utf8');
    return 'created';
  }
  if (content !== original) {
    writeFileSync(filePath, content, 'utf8');
    return 'updated';
  }
  return 'unchanged';
}

/**
 * Remove an import line and any inline marker blocks from a config file.
 * Returns true if the file was modified.
 */
function removeImportAndMarkers(filePath: string, importLine: string): boolean {
  if (!existsSync(filePath)) return false;
  const original = readFileSync(filePath, 'utf8');
  const blockRe = /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/gms;
  let content = original.replace(blockRe, '');
  content = content.replace(new RegExp(`^[ \\t]*${escapeRegex(importLine)}[ \\t]*\\n?`, 'gm'), '');
  content = content.replace(/\n{3,}/g, '\n\n');
  if (content !== original) {
    writeFileSync(filePath, content, 'utf8');
    return true;
  }
  return false;
}

function removeGeneratedBlock(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const original = readFileSync(filePath, 'utf8');
  const re = /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/gms;
  const stripped = original.replace(re, '').replace(/\n{3,}/g, '\n\n');
  if (stripped !== original) {
    writeFileSync(filePath, stripped, 'utf8');
    return true;
  }
  return false;
}

const GENERATED_BLOCK_RE = /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/gms;

function stripGeneratedBlock(content: string): string {
  return content.replace(GENERATED_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n');
}

function hasGeneratedBlock(content: string): boolean {
  return /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/ms.test(content);
}

// ── Codex helpers (unchanged from v1) ────────────────────────────────

function buildCodexRulesBody(rules: RuleMemory[], scopeLabel: string): string {
  // filterRuleContent returns null when a rule's body filters to empty for this
  // agent — drop those rules. When it returns a string (including the original
  // when there are no AGENT blocks), keep the rule with the filtered text.
  const filtered = rules
    .map((r) => {
      const c = filterRuleContent(r.content, 'codex');
      return c === null ? null : { ...r, content: c };
    })
    .filter((r): r is RuleMemory => r !== null && (r.content || '').trim() !== '');
  const ordered = filtered.length ? filtered : rules;
  const sorted = [...ordered].sort((a, b) =>
    a.title.toLowerCase().localeCompare(b.title.toLowerCase())
  );
  const intro = `## Khef Agent Rules\n\nThese core rules come from the khef ${scopeLabel}. Follow them when working in Codex.\n`;
  const body = sorted
    .map((r, i) => `### Rule ${i + 1}: ${r.title}\n\n${(r.content || '').trim()}\n`)
    .join('\n');
  return `${intro}\n${body}`;
}

function buildCodexBlock(body: string): string {
  return `${MARKER_START}\n\n${body.trim()}\n\n${MARKER_END}`;
}

function upsertGeneratedBlock(filePath: string, block: string): 'created' | 'updated' | 'unchanged' {
  const existed = existsSync(filePath);
  const original = existed ? readFileSync(filePath, 'utf8') : '';
  const hasBlock = /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/gms.test(original);

  let next: string;
  if (hasBlock) {
    next = original.replace(
      /<!-- BEGIN [A-Z-]+ RULES \(AUTO-GENERATED\) -->[\s\S]*?<!-- END [A-Z-]+ RULES \(AUTO-GENERATED\) -->/gms,
      block
    );
  } else {
    let base = original;
    if (base && !base.endsWith('\n')) base += '\n';
    if (base && !/\n\n$/.test(base)) base += '\n';
    next = `${base}${block}\n`;
  }
  next = next.replace(/\n{3,}/g, '\n\n');

  if (!existed) {
    writeFileSync(filePath, next, 'utf8');
    return 'created';
  }
  if (normalizeContent(next) !== normalizeContent(original)) {
    writeFileSync(filePath, next, 'utf8');
    return 'updated';
  }
  return 'unchanged';
}

// ── v2 Claude rules: per-file format ────────────────────────────────

function sanitizeHandle(handle: string): string {
  // Defensive — handles are kebab-case in the DB but we own the filename so
  // strip anything path-traversal-y.
  return (handle || '')
    .replace(/[^a-z0-9-]/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/**
 * Render one rule's content as a per-file v2 document, or null if the rule has
 * no Claude-targeted body. Returning null lets the writers skip both the file
 * write and the manifest entry — orphan cleanup then removes any stale file
 * from a previous sync.
 *
 * Line 1 is the V2_FILE_MARKER so the cleanup pass can recognize this as a
 * khef-owned file. Frontmatter holds the handle for searchability; the H1 is
 * the rule title. No "Rule N:" numbering — numbers were a chain-format artifact.
 */
export function buildRuleFile(rule: RuleMemory): string | null {
  const filteredContent = filterRuleContent(rule.content, 'claude');
  if (filteredContent === null) return null; // rule had AGENT blocks but none targeted Claude
  const body = filteredContent.trim();
  if (!body) return null; // rule body was effectively empty (e.g. blank-only)
  const frontmatter = `---\nhandle: ${rule.handle}\n---\n`;
  return `${V2_FILE_MARKER}\n${frontmatter}\n# ${rule.title}\n\n${body}\n`;
}

/**
 * Render the manifest file. Deterministic — entries sorted by handle. Plain
 * @-import per rule, one line each. Carries the V2_FILE_MARKER on line 1.
 */
export function buildManifest(rules: RuleMemory[], scopeLabel: string): string {
  const sorted = [...rules].sort((a, b) =>
    a.handle.toLowerCase().localeCompare(b.handle.toLowerCase()),
  );
  const intro = `# Khef Agent Rules\n\nThese rules come from the khef ${scopeLabel}. Auto-generated — do not edit. Each rule lives in its own file alongside this manifest.\n`;
  const imports = sorted.map((r) => `@./${sanitizeHandle(r.handle)}.md`).join('\n');
  return `${V2_FILE_MARKER}\n\n${intro}\n${imports}\n`;
}

/**
 * Delete legacy chained KF-RULES files in `dir` (KF-RULES.md, KF-RULES-2.md,
 * KF-RULES-3.md, …). Uses an exact-name regex so KF-RULES-MANUAL.md (hand-
 * authored) is never deleted. Returns paths removed.
 */
export function cleanupLegacyChainFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  try {
    for (const entry of readdirSync(dir)) {
      if (LEGACY_RULES_FILE_RE.test(entry)) {
        const fullPath = join(dir, entry);
        try {
          unlinkSync(fullPath);
          removed.push(fullPath);
        } catch {
          // best-effort
        }
      }
    }
  } catch {
    // Directory read errors are non-fatal
  }
  return removed;
}

/**
 * Delete khef-owned rule files in `rulesDir` that aren't in the current
 * manifest's valid-handle set. Only deletes files whose first line is the
 * V2_FILE_MARKER, so hand-authored files placed in the same dir are safe.
 * Returns paths removed.
 */
export function cleanupOrphanedRuleFiles(rulesDir: string, validHandles: Set<string>): string[] {
  if (!existsSync(rulesDir)) return [];
  const removed: string[] = [];
  try {
    for (const entry of readdirSync(rulesDir)) {
      if (!entry.endsWith('.md')) continue;
      if (entry === V2_MANIFEST_FILENAME) continue;
      const handle = entry.slice(0, -3); // strip .md
      if (validHandles.has(handle)) continue;
      const fullPath = join(rulesDir, entry);
      try {
        const head = readFileSync(fullPath, 'utf8').split('\n', 1)[0] || '';
        if (head.trim() !== V2_FILE_MARKER) continue; // not ours, leave alone
        unlinkSync(fullPath);
        removed.push(fullPath);
      } catch {
        // best-effort
      }
    }
  } catch {
    // Directory read errors are non-fatal
  }
  return removed;
}

/**
 * Apply Claude rules to a project's <cwd>/.khef-rules/ directory: one file per
 * rule, plus a manifest. Updates CLAUDE.local.md import line. Runs legacy
 * cleanup in the same call. Idempotent.
 */
export function applyProjectClaudeRulesV2(
  rules: RuleMemory[],
  cwd: string,
  projectHandle: string,
): SyncResultItem[] {
  const results: SyncResultItem[] = [];
  const rulesDir = join(cwd, V2_PROJECT_RULES_DIR);
  const manifestPath = join(rulesDir, V2_MANIFEST_FILENAME);
  const claudeLocal = join(cwd, 'CLAUDE.local.md');

  if (!rules || rules.length === 0) {
    // Empty rules set — tear down v2 state, then clean up legacy. The order
    // here is intentional removal, so cleanup-first is fine.
    if (existsSync(rulesDir)) {
      for (const p of cleanupOrphanedRuleFiles(rulesDir, new Set())) {
        results.push({ agent: 'claude', target: p, action: 'removed' });
      }
      if (existsSync(manifestPath)) {
        try {
          unlinkSync(manifestPath);
          results.push({ agent: 'claude', target: manifestPath, action: 'removed' });
        } catch {}
      }
      try {
        rmdirSync(rulesDir);
      } catch {
        // dir not empty (manual files present) or other error — leave it.
      }
    }
    if (removeImportAndMarkers(claudeLocal, V2_PROJECT_IMPORT_LINE)) {
      results.push({ agent: 'claude', target: claudeLocal, action: 'updated' });
    }
    if (removeImportAndMarkers(claudeLocal, LEGACY_PROJECT_IMPORT_LINE)) {
      results.push({ agent: 'claude', target: claudeLocal, action: 'updated' });
    }
    for (const p of cleanupLegacyChainFiles(cwd)) {
      results.push({ agent: 'claude', target: p, action: 'removed' });
    }
    return results;
  }

  // 1. Build per-rule file contents in memory. Drop rules whose Claude body
  //    filters to empty so they aren't written and aren't in the manifest —
  //    orphan cleanup later removes any stale file from a previous sync.
  const eligibleRules: Array<{ rule: RuleMemory; handle: string; content: string }> = [];
  for (const rule of rules) {
    const handle = sanitizeHandle(rule.handle);
    if (!handle) continue;
    const fileContent = buildRuleFile({ ...rule, handle });
    if (fileContent === null) continue; // Codex-only or empty Claude body — skip
    eligibleRules.push({ rule, handle, content: fileContent });
  }

  // 2. Ensure rulesDir exists.
  if (!existsSync(rulesDir)) {
    mkdirSync(rulesDir, { recursive: true });
  }

  // 3. Write per-rule files.
  const validHandles = new Set<string>();
  for (const { handle, content } of eligibleRules) {
    validHandles.add(handle);
    const filePath = join(rulesDir, `${handle}.md`);
    const action = writeFileIfChanged(filePath, content);
    if (action !== 'unchanged') {
      results.push({ agent: 'claude', target: filePath, action });
    }
  }

  // 4. Write manifest.
  const manifestAction = writeFileIfChanged(
    manifestPath,
    buildManifest(
      eligibleRules.map(({ rule, handle }) => ({ ...rule, handle })),
      `"${projectHandle}" project`,
    ),
  );
  if (manifestAction !== 'unchanged') {
    results.push({ agent: 'claude', target: manifestPath, action: manifestAction });
  }

  // 5. Orphan cleanup (handle renames, deprecations, opt-outs, AGENT-block flips).
  for (const p of cleanupOrphanedRuleFiles(rulesDir, validHandles)) {
    results.push({ agent: 'claude', target: p, action: 'removed' });
  }

  // 6. Reconcile import line in CLAUDE.local.md.
  if (!existsSync(claudeLocal)) {
    writeFileSync(claudeLocal, '', 'utf8');
  }
  const importAction = reconcileImportLine(claudeLocal, V2_PROJECT_IMPORT_LINE, LEGACY_PROJECT_IMPORT_LINE);
  if (importAction !== 'unchanged') {
    results.push({ agent: 'claude', target: claudeLocal, action: importAction });
  }

  // 7. Legacy cleanup LAST — only after v2 writes + import reconciliation
  //    succeeded. If any earlier step threw, we never get here and the legacy
  //    files stay put, so the user is not left importless. Idempotent.
  for (const p of cleanupLegacyChainFiles(cwd)) {
    results.push({ agent: 'claude', target: p, action: 'removed' });
  }

  return results;
}

/**
 * Apply Claude rules to ~/.claude/rules/. Updates CLAUDE.md import line. Runs
 * legacy cleanup in the same call. Idempotent.
 *
 * Critical: NEVER delete ~/.claude/KF-RULES-MANUAL.md. The legacy cleanup uses
 * an exact-name regex (^KF-RULES(-\d+)?\.md$) so KF-RULES-MANUAL.md is safe.
 */
export function applyUserClaudeRulesV2(rules: RuleMemory[]): SyncResultItem[] {
  const home = homedir();
  const claudeDir = join(home, '.claude');
  const claudeMain = join(claudeDir, 'CLAUDE.md');
  const rulesDir = join(claudeDir, V2_USER_RULES_DIR);
  const manifestPath = join(rulesDir, V2_MANIFEST_FILENAME);
  const results: SyncResultItem[] = [];

  // Respect existing convention: no-op if the agent directory does not exist.
  if (!existsSync(claudeDir)) return results;

  if (!rules || rules.length === 0) {
    // Empty set — intentional teardown, legacy cleanup is fine to run first.
    if (existsSync(rulesDir)) {
      for (const p of cleanupOrphanedRuleFiles(rulesDir, new Set())) {
        results.push({ agent: 'claude', target: p, action: 'removed' });
      }
      if (existsSync(manifestPath)) {
        try {
          unlinkSync(manifestPath);
          results.push({ agent: 'claude', target: manifestPath, action: 'removed' });
        } catch {}
      }
      try {
        rmdirSync(rulesDir);
      } catch {}
    }
    if (removeImportAndMarkers(claudeMain, V2_USER_IMPORT_LINE)) {
      results.push({ agent: 'claude', target: claudeMain, action: 'updated' });
    }
    if (removeImportAndMarkers(claudeMain, LEGACY_USER_IMPORT_LINE)) {
      results.push({ agent: 'claude', target: claudeMain, action: 'updated' });
    }
    for (const p of cleanupLegacyChainFiles(claudeDir)) {
      results.push({ agent: 'claude', target: p, action: 'removed' });
    }
    return results;
  }

  // 1. Pre-compute per-rule content for Claude-eligible rules. Drop any whose
  //    filtered Claude body is empty (Codex-only rules and the like).
  const eligibleRules: Array<{ rule: RuleMemory; handle: string; content: string }> = [];
  for (const rule of rules) {
    const handle = sanitizeHandle(rule.handle);
    if (!handle) continue;
    const fileContent = buildRuleFile({ ...rule, handle });
    if (fileContent === null) continue;
    eligibleRules.push({ rule, handle, content: fileContent });
  }

  // 2. Ensure rulesDir exists.
  if (!existsSync(rulesDir)) {
    mkdirSync(rulesDir, { recursive: true });
  }

  // 3. Per-rule writes.
  const validHandles = new Set<string>();
  for (const { handle, content } of eligibleRules) {
    validHandles.add(handle);
    const filePath = join(rulesDir, `${handle}.md`);
    const action = writeFileIfChanged(filePath, content);
    if (action !== 'unchanged') {
      results.push({ agent: 'claude', target: filePath, action });
    }
  }

  // 4. Manifest.
  const manifestAction = writeFileIfChanged(
    manifestPath,
    buildManifest(
      eligibleRules.map(({ rule, handle }) => ({ ...rule, handle })),
      '"user" project',
    ),
  );
  if (manifestAction !== 'unchanged') {
    results.push({ agent: 'claude', target: manifestPath, action: manifestAction });
  }

  // 5. Orphan cleanup.
  for (const p of cleanupOrphanedRuleFiles(rulesDir, validHandles)) {
    results.push({ agent: 'claude', target: p, action: 'removed' });
  }

  // 6. Reconcile CLAUDE.md import line. Also strip any embedded
  // AUTO-GENERATED block left from an even older format.
  if (existsSync(claudeMain)) {
    const blockRe = new RegExp(`${escapeRegex(MARKER_START)}[\\s\\S]*?${escapeRegex(MARKER_END)}`, 'gms');
    const originalMain = readFileSync(claudeMain, 'utf8');
    let newContent = originalMain.replace(blockRe, '');
    // Strip legacy import line.
    newContent = newContent.replace(
      new RegExp(`^[ \\t]*${escapeRegex(LEGACY_USER_IMPORT_LINE)}[ \\t]*\\n?`, 'gm'),
      '',
    );
    newContent = newContent.replace(/\n{3,}/g, '\n\n');
    if (!newContent.includes(V2_USER_IMPORT_LINE)) {
      if (newContent && !newContent.endsWith('\n')) newContent += '\n';
      if (newContent && !/\n\n$/.test(newContent)) newContent += '\n';
      newContent += `${V2_USER_IMPORT_LINE}\n`;
    }
    if (newContent !== originalMain) {
      writeFileSync(claudeMain, newContent, 'utf8');
      results.push({ agent: 'claude', target: claudeMain, action: 'updated' });
    }
  } else {
    writeFileSync(claudeMain, `${V2_USER_IMPORT_LINE}\n`, 'utf8');
    results.push({ agent: 'claude', target: claudeMain, action: 'created' });
  }

  // 7. Legacy cleanup LAST — only after v2 + import line are confirmed in
  //    place. If the v2 write or import update threw, we never get here and
  //    legacy chain files survive to keep the user importing.
  for (const p of cleanupLegacyChainFiles(claudeDir)) {
    results.push({ agent: 'claude', target: p, action: 'removed' });
  }

  return results;
}

// ── Codex paths (kept from v1) ───────────────────────────────────────

export function applyProjectCodexRules(
  codexRules: RuleMemory[],
  cwd: string,
  projectHandle: string
): SyncResultItem[] {
  const agentsMd = join(cwd, 'AGENTS.md');
  const overrideMd = join(cwd, 'AGENTS.override.md');
  const legacyLocal = join(cwd, 'AGENTS.local.md');
  const results: SyncResultItem[] = [];

  if (removeGeneratedBlock(legacyLocal)) {
    results.push({ agent: 'codex', target: legacyLocal, action: 'removed' });
  }
  if (removeGeneratedBlock(agentsMd)) {
    results.push({ agent: 'codex', target: agentsMd, action: 'removed' });
  }

  if (!codexRules || codexRules.length === 0) {
    if (existsSync(overrideMd) && hasGeneratedBlock(readFileSync(overrideMd, 'utf8'))) {
      unlinkSync(overrideMd);
      results.push({ agent: 'codex', target: overrideMd, action: 'removed' });
    }
    return results;
  }

  const base = existsSync(agentsMd) ? stripGeneratedBlock(readFileSync(agentsMd, 'utf8')).trim() : '';
  const block = buildCodexBlock(buildCodexRulesBody(codexRules, `"${projectHandle}" project`));
  const assembled = `${base ? `${base}\n\n` : ''}${block}\n`;
  const action = writeFileIfChanged(overrideMd, assembled);
  if (action !== 'unchanged') {
    results.push({ agent: 'codex', target: overrideMd, action });
  }
  return results;
}

export function applyUserCodexRules(codexRules: RuleMemory[]): SyncResultItem[] {
  const home = homedir();
  const codexDir = join(home, '.codex');
  const target = join(codexDir, 'AGENTS.md');
  const results: SyncResultItem[] = [];

  if (!existsSync(codexDir)) return results;

  if (!codexRules || codexRules.length === 0) {
    if (removeGeneratedBlock(target)) {
      results.push({ agent: 'codex', target, action: 'removed' });
    }
    return results;
  }

  const block = buildCodexBlock(buildCodexRulesBody(codexRules, '"user" project'));
  const action = upsertGeneratedBlock(target, block);
  if (action !== 'unchanged') {
    results.push({ agent: 'codex', target, action });
  }
  return results;
}

// ── Top-level entry points (signatures preserved from v1) ────────────

/**
 * Sync all rules for a project. Claude rules use v2 per-file format.
 */
export function syncProjectRules(
  claudeRules: RuleMemory[],
  codexRules: RuleMemory[],
  location: string,
  projectHandle: string
): SyncResultItem[] {
  const results: SyncResultItem[] = [];
  results.push(...applyProjectClaudeRulesV2(claudeRules, location, projectHandle));
  results.push(...applyProjectCodexRules(codexRules, location, projectHandle));
  return results;
}

/**
 * Sync all rules for the "user" project. Claude rules use v2 per-file format.
 */
export function syncUserRules(
  claudeRules: RuleMemory[],
  codexRules: RuleMemory[]
): SyncResultItem[] {
  const results: SyncResultItem[] = [];
  results.push(...applyUserClaudeRulesV2(claudeRules));
  results.push(...applyUserCodexRules(codexRules));
  return results;
}

// ── Single-memory entry points ───────────────────────────────────────

export interface SingleRuleSyncInput {
  rule: RuleMemory;
  syncToClaude: boolean;
  syncToCodex: boolean;
  scope: 'user' | 'project';
  projectHandle: string;
  /** Required when scope === 'project'. Ignored for 'user'. */
  location?: string;
  /** All sync-eligible Claude rules for this project (including `rule` if eligible).
   *  Used to (re)build the manifest. */
  allClaudeRules: RuleMemory[];
  /** All sync-eligible Codex rules (Codex output is a single block — rebuild it). */
  allCodexRules: RuleMemory[];
}

/**
 * Sync a single rule. For Claude, writes/updates/removes just that rule's
 * per-handle file and rebuilds the manifest. For Codex, the inline AGENTS
 * block is rebuilt from `allCodexRules` (Codex doesn't get per-file split —
 * its consumer doesn't support multi-file rules the way Claude does).
 *
 * `allClaudeRules` and `allCodexRules` are the project's current eligible set
 * as the route sees it (after the per-rule flag filters); this function
 * doesn't re-query the DB.
 */
export function syncSingleRule(input: SingleRuleSyncInput): SyncResultItem[] {
  const results: SyncResultItem[] = [];

  // Claude side: applyXxxClaudeRulesV2 writes per-file content + manifest +
  // does orphan cleanup. Passing allClaudeRules (which already excludes the
  // current rule if it's no longer eligible) makes file-removal correct
  // automatically — the orphan cleanup deletes any file whose handle isn't in
  // the current eligible set.
  if (input.scope === 'user') {
    results.push(...applyUserClaudeRulesV2(input.allClaudeRules));
    results.push(...applyUserCodexRules(input.allCodexRules));
  } else {
    if (!input.location) {
      throw new Error('location is required for project-scope single-rule sync');
    }
    results.push(...applyProjectClaudeRulesV2(input.allClaudeRules, input.location, input.projectHandle));
    results.push(...applyProjectCodexRules(input.allCodexRules, input.location, input.projectHandle));
  }

  return results;
}
