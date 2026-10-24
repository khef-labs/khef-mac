import { existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync, mkdirSync, rmdirSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface KnowledgeMemory {
  id: string;
  handle: string;
  title: string;
  content: string;
  updated_at: string;
}

export interface KnowledgeData {
  project_id: string;
  project_handle: string;
  commands: KnowledgeMemory[];
  context: KnowledgeMemory[];
  patterns: KnowledgeMemory[];
}

export interface KnowledgeSyncResultItem {
  target: string;
  action: 'created' | 'updated' | 'unchanged' | 'removed';
}

// ── Reusable file-splitting primitives ──────────────────────────────

/**
 * An atomic content block that must never be split across files.
 * `section` groups blocks under a ## heading (empty string = no heading).
 */
export interface ContentBlock {
  section: string;
  content: string;
}

/** A single output file produced by the splitter. */
export interface FileChunk {
  filename: string;
  content: string;
}

/**
 * Split threshold in characters. When content exceeds this, start a new file.
 * Set comfortably under Claude Code's ~40k warning threshold.
 */
export const FILE_SPLIT_THRESHOLD = 30000;

/**
 * Split a preamble + list of atomic blocks into one or more chained files.
 *
 * - Blocks are never split mid-block.
 * - Blocks with the same `section` are grouped under a `## Section` heading.
 * - When a section continues into a new file, the heading gets "(continued)".
 * - Each non-final file ends with `@./NEXT-FILE.md`.
 *
 * @param preamble     Content that always starts the first file (header, intro, etc.)
 * @param blocks       Atomic content blocks in order
 * @param baseFilename Stem without extension, e.g. 'KF-PROJECT-KNOWLEDGE'
 * @param continuationHeader  Header for overflow files (e.g. "# Title (continued)\n\n> notice\n")
 * @param threshold    Character limit per file (default: FILE_SPLIT_THRESHOLD)
 * @param linkPrefix   Prefix for @-import chain links between files (default: './')
 */
export function splitContentIntoFiles(
  preamble: string,
  blocks: ContentBlock[],
  baseFilename: string,
  continuationHeader: string,
  threshold: number = FILE_SPLIT_THRESHOLD,
  linkPrefix: string = './',
): FileChunk[] {
  // ── Fast path: check if everything fits in one file ──
  let singleContent = preamble;
  let lastSection = '';
  for (const block of blocks) {
    if (block.section && block.section !== lastSection) {
      singleContent += `\n## ${block.section}\n`;
      lastSection = block.section;
    }
    singleContent += block.content;
  }

  if (singleContent.length <= threshold) {
    return [{ filename: `${baseFilename}.md`, content: singleContent }];
  }

  // ── Splitting path ──
  const files: FileChunk[] = [];
  let currentContent = preamble;
  let fileNum = 1;
  let fileSectionActive = '';                    // last ## emitted in *this* file
  const sectionsInPreviousFiles = new Set<string>(); // for "(continued)" labels
  let fileSections = new Set<string>();           // sections with content in this file

  for (const block of blocks) {
    // Build what we'd append for this block
    let addition = '';
    const needsHeader = !!(block.section && block.section !== fileSectionActive);
    if (needsHeader) {
      const continued = sectionsInPreviousFiles.has(block.section);
      addition += `\n## ${block.section}${continued ? ' (continued)' : ''}\n`;
    }
    addition += block.content;

    // Would adding this exceed the threshold?
    const importReserve = `\n@${linkPrefix}${baseFilename}-99.md\n`.length;
    const baseLen = fileNum === 1 ? preamble.length : continuationHeader.length;
    const wouldExceed = currentContent.length + addition.length + importReserve > threshold;
    // Ensure we always add at least one block per file (prevents infinite loops)
    const hasRealContent = currentContent.length > baseLen + 10;

    if (wouldExceed && hasRealContent) {
      // ── Close current file ──
      for (const s of fileSections) sectionsInPreviousFiles.add(s);

      const nextFileNum = fileNum + 1;
      const nextFilename = `${baseFilename}-${nextFileNum}.md`;
      currentContent += `\n@${linkPrefix}${nextFilename}\n`;
      files.push({
        filename: fileNum === 1 ? `${baseFilename}.md` : `${baseFilename}-${fileNum}.md`,
        content: currentContent,
      });

      // ── Start new file ──
      fileNum = nextFileNum;
      currentContent = continuationHeader;
      fileSectionActive = '';
      fileSections = new Set();

      // Re-compute addition for the new file (section header may be "continued" now)
      addition = '';
      if (block.section) {
        const continued = sectionsInPreviousFiles.has(block.section);
        addition += `\n## ${block.section}${continued ? ' (continued)' : ''}\n`;
        fileSectionActive = block.section;
        fileSections.add(block.section);
        sectionsInPreviousFiles.add(block.section);
      }
      addition += block.content;

      currentContent += addition;
    } else {
      // ── Fits in current file ──
      if (needsHeader && block.section) {
        fileSectionActive = block.section;
      }
      if (block.section) fileSections.add(block.section);
      currentContent += addition;
    }
  }

  // Push final file
  files.push({
    filename: fileNum === 1 ? `${baseFilename}.md` : `${baseFilename}-${fileNum}.md`,
    content: currentContent,
  });

  return files;
}

/**
 * Remove overflow files (e.g. KF-PROJECT-KNOWLEDGE-3.md) that are no longer needed.
 * Returns full paths of deleted files.
 */
export function cleanupOverflowFiles(
  location: string,
  baseFilename: string,
  currentFilenames: Set<string>,
): string[] {
  const removed: string[] = [];
  const escaped = baseFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}-\\d+\\.md$`);

  try {
    for (const entry of readdirSync(location)) {
      if (pattern.test(entry) && !currentFilenames.has(entry)) {
        const fullPath = join(location, entry);
        unlinkSync(fullPath);
        removed.push(fullPath);
      }
    }
  } catch {
    // Directory read errors are non-fatal
  }

  return removed;
}

// ── Knowledge-specific helpers ──────────────────────────────────────

const KNOWLEDGE_FILE = 'KF-PROJECT-KNOWLEDGE.md';
const KNOWLEDGE_BASE = 'KF-PROJECT-KNOWLEDGE';
const IMPORT_LINE = `@./${KNOWLEDGE_FILE}`;

function normalizeContent(s: string): string {
  return (s || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/**
 * Format knowledge data into one or more markdown files.
 * Splits across numbered files when content exceeds FILE_SPLIT_THRESHOLD.
 */
export function buildKnowledgeFiles(knowledge: KnowledgeData, projectHandle: string): FileChunk[] {
  const preamble =
    `# Project Knowledge: ${projectHandle}\n` +
    '\n' +
    '> Auto-generated from khef memories. Do not edit — changes will be overwritten on next sync.\n' +
    (() => {
      const cmds = knowledge.commands.filter(c => c.content.trim());
      return cmds.length > 0
        ? `\n## Commands\n\n${cmds.map(c => c.content.trim()).join('\n\n')}\n`
        : '';
    })();

  const continuationHeader =
    `# Project Knowledge: ${projectHandle} (continued)\n` +
    '\n' +
    '> Auto-generated from khef memories. Do not edit — changes will be overwritten on next sync.\n';

  // Sort context and pattern entries alphabetically
  const sortedContext = [...knowledge.context]
    .filter((c) => c.content.trim())
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  const sortedPatterns = [...knowledge.patterns]
    .filter((p) => p.content.trim())
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  const blocks: ContentBlock[] = [
    ...sortedContext.map((c) => ({
      section: 'Context',
      content: `\n### ${c.title}\n\n${c.content.trim()}\n`,
    })),
    ...sortedPatterns.map((p) => ({
      section: 'Patterns',
      content: `\n### ${p.title}\n\n${p.content.trim()}\n`,
    })),
  ];

  return splitContentIntoFiles(preamble, blocks, KNOWLEDGE_BASE, continuationHeader);
}

/**
 * Single-string builder for backward compatibility.
 * Returns only the root file content.
 */
export function buildKnowledgeMarkdown(knowledge: KnowledgeData, projectHandle: string): string {
  return buildKnowledgeFiles(knowledge, projectHandle)[0].content;
}

/**
 * Ensure a markdown file contains the given import line.
 * Returns true if the file was modified.
 */
function ensureImportInFile(filePath: string, importLine: string): boolean {
  let content = '';
  const existed = existsSync(filePath);

  if (existed) {
    content = readFileSync(filePath, 'utf8');
    if (content.includes(importLine)) {
      return false;
    }
  }

  if (content && !content.endsWith('\n')) content += '\n';
  if (content && !/\n\n$/.test(content)) content += '\n';
  content += `${importLine}\n`;

  writeFileSync(filePath, content, 'utf8');
  return true;
}

/**
 * Sync project knowledge to disk using the v2 per-memory layout.
 * Delegates to applyProjectKnowledgeV2 — see that function for the on-disk shape.
 */
export function syncProjectKnowledge(
  knowledge: KnowledgeData,
  location: string,
  projectHandle: string,
): KnowledgeSyncResultItem[] {
  return applyProjectKnowledgeV2(knowledge, location, projectHandle);
}

// ── User-level knowledge sync ────────────────────────────────────────

const USER_KNOWLEDGE_BASE = 'KF-USER-KNOWLEDGE';
const USER_KNOWLEDGE_FILE = `${USER_KNOWLEDGE_BASE}.md`;
const USER_KNOWLEDGE_IMPORT = `@~/.claude/${USER_KNOWLEDGE_FILE}`;

/**
 * Format user knowledge into one or more markdown files.
 * Uses "User Knowledge" header instead of project-specific naming.
 */
export function buildUserKnowledgeFiles(knowledge: KnowledgeData): FileChunk[] {
  const preamble =
    '# User Knowledge\n' +
    '\n' +
    '> Auto-generated from khef user project memories. Do not edit — changes will be overwritten on next sync.\n' +
    (() => {
      const cmds = knowledge.commands.filter(c => c.content.trim());
      return cmds.length > 0
        ? `\n## Commands\n\n${cmds.map(c => c.content.trim()).join('\n\n')}\n`
        : '';
    })();

  const continuationHeader =
    '# User Knowledge (continued)\n' +
    '\n' +
    '> Auto-generated from khef user project memories. Do not edit — changes will be overwritten on next sync.\n';

  const sortedContext = [...knowledge.context]
    .filter((c) => c.content.trim())
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  const sortedPatterns = [...knowledge.patterns]
    .filter((p) => p.content.trim())
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  const blocks: ContentBlock[] = [
    ...sortedContext.map((c) => ({
      section: 'Context',
      content: `\n### ${c.title}\n\n${c.content.trim()}\n`,
    })),
    ...sortedPatterns.map((p) => ({
      section: 'Patterns',
      content: `\n### ${p.title}\n\n${p.content.trim()}\n`,
    })),
  ];

  return splitContentIntoFiles(preamble, blocks, USER_KNOWLEDGE_BASE, continuationHeader, undefined, '~/.claude/');
}

/**
 * Sync user knowledge to ~/.claude/ using the v2 per-memory layout.
 * Delegates to applyUserKnowledgeV2 — see that function for the on-disk shape.
 */
export function syncUserKnowledge(knowledge: KnowledgeData): KnowledgeSyncResultItem[] {
  return applyUserKnowledgeV2(knowledge);
}

// ── Glossary sync ─────────────────────────────────────────────────────

const GLOSSARY_FILE = 'KF-GLOSSARY.md';
const GLOSSARY_IMPORT_USER = `@~/.khef/${GLOSSARY_FILE}`;
const LEGACY_GLOSSARY_IMPORT_USER = `@~/.claude/${GLOSSARY_FILE}`;
const GLOSSARY_IMPORT_PROJECT = `@./${GLOSSARY_FILE}`;
const CODEX_GLOSSARY_MARKER_START = '<!-- BEGIN KHEF GLOSSARY (AUTO-GENERATED) -->';
const CODEX_GLOSSARY_MARKER_END = '<!-- END KHEF GLOSSARY (AUTO-GENERATED) -->';

const USER_GLOSSARY_TEMPLATE = `# User Glossary

> Terms, abbreviations, and shorthand that Claude and Codex should understand across all projects.
> Manage this in Khef under Settings → Agent Context → Glossary, or edit the file directly.

## Terms

<!-- Add glossary entries below. Example:
### sss
Search source code — shorthand for \`search_source_code\` MCP tool.
-->
`;

/**
 * Sync the shared user glossary:
 * 1. Move the legacy ~/.claude/KF-GLOSSARY.md to ~/.khef/ when needed
 * 2. Ensure ~/.claude/CLAUDE.md imports the shared file
 * 3. Inline a managed copy in ~/.codex/AGENTS.md (Codex has no @-import syntax)
 */
export function syncUserGlossary(home = homedir()): KnowledgeSyncResultItem[] {
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const khefDir = join(home, '.khef');
  const claudeMain = join(claudeDir, 'CLAUDE.md');
  const codexMain = join(codexDir, 'AGENTS.md');
  const legacyGlossaryPath = join(claudeDir, GLOSSARY_FILE);
  const glossaryPath = join(khefDir, GLOSSARY_FILE);
  const results: KnowledgeSyncResultItem[] = [];

  if (!existsSync(claudeDir)) {
    mkdirSync(claudeDir, { recursive: true });
  }
  if (!existsSync(khefDir)) {
    mkdirSync(khefDir, { recursive: true });
  }

  // Preserve an existing glossary while migrating it out of Claude's private directory.
  if (!existsSync(glossaryPath)) {
    if (existsSync(legacyGlossaryPath)) {
      renameSync(legacyGlossaryPath, glossaryPath);
      results.push({ target: legacyGlossaryPath, action: 'removed' });
    } else {
      writeFileSync(glossaryPath, USER_GLOSSARY_TEMPLATE, 'utf8');
    }
    results.push({ target: glossaryPath, action: 'created' });
  } else {
    results.push({ target: glossaryPath, action: 'unchanged' });
  }

  // Replace the legacy Claude import instead of leaving two glossary sources active.
  const claudeMainExisted = existsSync(claudeMain);
  let glossaryImportChanged = false;
  if (claudeMainExisted) {
    const original = readFileSync(claudeMain, 'utf8');
    const migrated = original.replace(LEGACY_GLOSSARY_IMPORT_USER, GLOSSARY_IMPORT_USER);
    if (migrated !== original) {
      writeFileSync(claudeMain, migrated, 'utf8');
      glossaryImportChanged = true;
    }
  }
  glossaryImportChanged = ensureImportInFile(claudeMain, GLOSSARY_IMPORT_USER) || glossaryImportChanged;
  if (glossaryImportChanged) {
    results.push({
      target: claudeMain,
      action: claudeMainExisted ? 'updated' : 'created',
    });
  }

  // Codex loads a single global AGENTS.md and does not follow Claude-style @ imports.
  if (existsSync(codexDir)) {
    const glossary = readFileSync(glossaryPath, 'utf8').trim();
    const block = `${CODEX_GLOSSARY_MARKER_START}\n${glossary}\n${CODEX_GLOSSARY_MARKER_END}`;
    const codexMainExisted = existsSync(codexMain);
    const original = codexMainExisted ? readFileSync(codexMain, 'utf8') : '';
    const blockPattern = new RegExp(
      `${CODEX_GLOSSARY_MARKER_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${CODEX_GLOSSARY_MARKER_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    );
    const next = blockPattern.test(original)
      ? original.replace(blockPattern, block)
      : `${original.trimEnd()}${original.trim() ? '\n\n' : ''}${block}\n`;
    if (next !== original) {
      writeFileSync(codexMain, next, 'utf8');
      results.push({ target: codexMain, action: codexMainExisted ? 'updated' : 'created' });
    }
  }

  return results;
}

/**
 * Sync project glossary:
 * If KF-GLOSSARY.md exists in the project dir, ensure CLAUDE.local.md imports it.
 * Project glossaries are opt-in — if the file doesn't exist, skip.
 */
export function syncProjectGlossary(location: string): KnowledgeSyncResultItem[] {
  const glossaryPath = join(location, GLOSSARY_FILE);
  const localMdPath = join(location, 'CLAUDE.local.md');
  const results: KnowledgeSyncResultItem[] = [];

  if (!existsSync(glossaryPath)) {
    return results;
  }

  // Glossary file exists — ensure CLAUDE.local.md imports it
  const localMdExisted = existsSync(localMdPath);
  const glossaryImportChanged = ensureImportInFile(localMdPath, GLOSSARY_IMPORT_PROJECT);
  if (glossaryImportChanged) {
    results.push({
      target: localMdPath,
      action: localMdExisted ? 'updated' : 'created',
    });
  }

  return results;
}

// ── v2 knowledge sync: per-memory files, subtype directories ─────────
//
// New layout (mirrors per-memory rules sync from earlier work):
//
//   <root>/
//   ├── _index.md                     # root manifest, imports the 3 subtype manifests
//   ├── commands/
//   │   ├── _index.md
//   │   └── project-commands.md
//   ├── context/
//   │   ├── _index.md
//   │   ├── ctx-foo.md
//   │   └── ctx-bar.md
//   └── patterns/
//       ├── _index.md
//       └── pattern-baz.md
//
// Each generated file has <!-- KHEF-KNOWLEDGE-GENERATED --> on line 1 so orphan
// cleanup can distinguish khef-owned files from hand-authored siblings.
//
// CLAUDE.md / CLAUDE.local.md imports the single root manifest path. Legacy
// KF-PROJECT-KNOWLEDGE.md (and -N.md chain) gets cleaned up on first v2 sync,
// preserving any hypothetical KF-PROJECT-KNOWLEDGE-MANUAL.md via exact regex.

const V2_KNOWLEDGE_MARKER = '<!-- KHEF-KNOWLEDGE-GENERATED -->';

const LEGACY_PROJECT_KNOWLEDGE_RE = /^KF-PROJECT-KNOWLEDGE(-\d+)?\.md$/;
const LEGACY_USER_KNOWLEDGE_RE = /^KF-USER-KNOWLEDGE(-\d+)?\.md$/;
const LEGACY_PROJECT_IMPORT_LINE = '@./KF-PROJECT-KNOWLEDGE.md';
const LEGACY_USER_IMPORT_LINE = '@~/.claude/KF-USER-KNOWLEDGE.md';

const V2_PROJECT_KNOWLEDGE_DIR = '.khef-knowledge';
const V2_USER_KNOWLEDGE_DIR = 'knowledge';
const V2_MANIFEST_FILENAME = '_index.md';
const V2_PROJECT_IMPORT_LINE = '@./.khef-knowledge/_index.md';
const V2_USER_IMPORT_LINE = '@~/.claude/knowledge/_index.md';

type KnowledgeSubtype = 'commands' | 'context' | 'patterns';

const SUBTYPE_DIRS: Record<KnowledgeSubtype, string> = {
  commands: 'commands',
  context: 'context',
  patterns: 'patterns',
};

const SUBTYPE_LABELS: Record<KnowledgeSubtype, string> = {
  commands: 'Commands',
  context: 'Context',
  patterns: 'Patterns',
};

function escapeRegexLocal(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeHandleLocal(handle: string): string {
  return (handle || '')
    .replace(/[^a-z0-9-]/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function writeFileIfChangedV2(
  filePath: string,
  content: string,
): 'created' | 'updated' | 'unchanged' {
  if (!existsSync(filePath)) {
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
 * Render one knowledge memory as a per-file v2 document, or null if the body
 * is empty. Line 1 is the marker, frontmatter holds the handle, H1 is the title.
 */
export function buildKnowledgeFile(memory: KnowledgeMemory): string | null {
  const body = (memory.content || '').trim();
  if (!body) return null;
  const handle = sanitizeHandleLocal(memory.handle);
  const frontmatter = `---\nhandle: ${handle}\n---\n`;
  return `${V2_KNOWLEDGE_MARKER}\n${frontmatter}\n# ${memory.title}\n\n${body}\n`;
}

/**
 * Render a subtype manifest (commands/_index.md, context/_index.md, etc).
 * Entries sorted alphabetically by handle. Carries the v2 marker on line 1.
 */
export function buildSubtypeManifest(
  subtype: KnowledgeSubtype,
  memories: KnowledgeMemory[],
  scopeLabel: string,
): string {
  const sorted = [...memories].sort((a, b) =>
    a.handle.toLowerCase().localeCompare(b.handle.toLowerCase()),
  );
  const label = SUBTYPE_LABELS[subtype];
  const intro =
    `# ${label}\n\n` +
    `${label} memories from the khef ${scopeLabel}. ` +
    `Auto-generated — do not edit. Each memory lives in its own file alongside this manifest.\n`;
  const imports = sorted.map((m) => `@./${sanitizeHandleLocal(m.handle)}.md`).join('\n');
  return `${V2_KNOWLEDGE_MARKER}\n\n${intro}\n${imports}\n`;
}

/**
 * Render the root manifest at <root>/_index.md. Imports each subtype's
 * _index.md when that subtype has at least one memory.
 */
export function buildKnowledgeRootManifest(
  has: Record<KnowledgeSubtype, boolean>,
  scopeLabel: string,
): string {
  const intro =
    `# Project Knowledge\n\n` +
    `Knowledge memories from the khef ${scopeLabel}. ` +
    `Auto-generated — do not edit. Memories live one-per-file under the subtype directories.\n`;
  const imports: string[] = [];
  if (has.commands) imports.push(`@./${SUBTYPE_DIRS.commands}/_index.md`);
  if (has.context) imports.push(`@./${SUBTYPE_DIRS.context}/_index.md`);
  if (has.patterns) imports.push(`@./${SUBTYPE_DIRS.patterns}/_index.md`);
  return `${V2_KNOWLEDGE_MARKER}\n\n${intro}\n${imports.join('\n')}\n`;
}

/**
 * Delete legacy chained KF-PROJECT-KNOWLEDGE files. Exact regex so a
 * hypothetical KF-PROJECT-KNOWLEDGE-MANUAL.md is never deleted.
 */
export function cleanupLegacyKnowledgeChainFiles(
  dir: string,
  pattern: RegExp = LEGACY_PROJECT_KNOWLEDGE_RE,
): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  try {
    for (const entry of readdirSync(dir)) {
      if (pattern.test(entry)) {
        const fullPath = join(dir, entry);
        try {
          unlinkSync(fullPath);
          removed.push(fullPath);
        } catch {}
      }
    }
  } catch {}
  return removed;
}

/**
 * Delete khef-owned memory files in `subtypeDir` whose handles aren't in
 * the current eligible set. Only deletes files starting with the v2 marker —
 * hand-authored siblings are safe.
 */
export function cleanupOrphanedKnowledgeFiles(
  subtypeDir: string,
  validHandles: Set<string>,
): string[] {
  if (!existsSync(subtypeDir)) return [];
  const removed: string[] = [];
  try {
    for (const entry of readdirSync(subtypeDir)) {
      if (!entry.endsWith('.md')) continue;
      if (entry === V2_MANIFEST_FILENAME) continue;
      const handle = entry.slice(0, -3);
      if (validHandles.has(handle)) continue;
      const fullPath = join(subtypeDir, entry);
      try {
        const head = readFileSync(fullPath, 'utf8').split('\n', 1)[0] || '';
        if (head.trim() !== V2_KNOWLEDGE_MARKER) continue; // hand-authored, leave alone
        unlinkSync(fullPath);
        removed.push(fullPath);
      } catch {}
    }
  } catch {}
  return removed;
}

function ensureImportLineV2(
  filePath: string,
  newImportLine: string,
  legacyImportLine: string,
): 'created' | 'updated' | 'unchanged' {
  const existed = existsSync(filePath);
  const original = existed ? readFileSync(filePath, 'utf8') : '';
  let content = original;

  // Strip legacy import line if present.
  content = content.replace(
    new RegExp(`^[ \\t]*${escapeRegexLocal(legacyImportLine)}[ \\t]*\\n?`, 'gm'),
    '',
  );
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

function removeImportLineV2(filePath: string, importLine: string): boolean {
  if (!existsSync(filePath)) return false;
  const original = readFileSync(filePath, 'utf8');
  const content = original
    .replace(new RegExp(`^[ \\t]*${escapeRegexLocal(importLine)}[ \\t]*\\n?`, 'gm'), '')
    .replace(/\n{3,}/g, '\n\n');
  if (content !== original) {
    writeFileSync(filePath, content, 'utf8');
    return true;
  }
  return false;
}

/**
 * Apply v2 knowledge sync to a directory (project or user scope). Writes
 * per-memory files under subtype dirs + manifests at every level + import
 * line reconciliation. Legacy cleanup runs last (after success) so a
 * mid-flight failure leaves the legacy chain intact.
 */
function applyKnowledgeV2(opts: {
  knowledge: KnowledgeData;
  rootDir: string;
  legacyDir: string;
  legacyChainRe: RegExp;
  importTargetFile: string;
  newImportLine: string;
  legacyImportLine: string;
  scopeLabel: string;
}): KnowledgeSyncResultItem[] {
  const {
    knowledge,
    rootDir,
    legacyDir,
    legacyChainRe,
    importTargetFile,
    newImportLine,
    legacyImportLine,
    scopeLabel,
  } = opts;

  const results: KnowledgeSyncResultItem[] = [];
  const subtypeDirs: Record<KnowledgeSubtype, string> = {
    commands: join(rootDir, SUBTYPE_DIRS.commands),
    context: join(rootDir, SUBTYPE_DIRS.context),
    patterns: join(rootDir, SUBTYPE_DIRS.patterns),
  };
  const rootManifest = join(rootDir, V2_MANIFEST_FILENAME);

  const buckets: Record<KnowledgeSubtype, KnowledgeMemory[]> = {
    commands: knowledge.commands,
    context: knowledge.context,
    patterns: knowledge.patterns,
  };

  // Pre-compute eligible memories (non-empty body, valid handle) per subtype.
  const eligible: Record<KnowledgeSubtype, Array<KnowledgeMemory & { handle: string }>> = {
    commands: [],
    context: [],
    patterns: [],
  };
  for (const subtype of ['commands', 'context', 'patterns'] as KnowledgeSubtype[]) {
    for (const memory of buckets[subtype]) {
      const handle = sanitizeHandleLocal(memory.handle);
      if (!handle) continue;
      if (buildKnowledgeFile({ ...memory, handle }) === null) continue;
      eligible[subtype].push({ ...memory, handle });
    }
  }

  const hasAny = {
    commands: eligible.commands.length > 0,
    context: eligible.context.length > 0,
    patterns: eligible.patterns.length > 0,
  };
  const anyEligible = hasAny.commands || hasAny.context || hasAny.patterns;

  if (!anyEligible) {
    // Empty set — intentional teardown. Legacy cleanup is fine to run upfront here.
    for (const subtype of ['commands', 'context', 'patterns'] as KnowledgeSubtype[]) {
      const dir = subtypeDirs[subtype];
      if (existsSync(dir)) {
        for (const p of cleanupOrphanedKnowledgeFiles(dir, new Set())) {
          results.push({ target: p, action: 'removed' });
        }
        const manifest = join(dir, V2_MANIFEST_FILENAME);
        if (existsSync(manifest)) {
          try {
            unlinkSync(manifest);
            results.push({ target: manifest, action: 'removed' });
          } catch {}
        }
        try {
          rmdirSync(dir);
        } catch {}
      }
    }
    if (existsSync(rootManifest)) {
      try {
        unlinkSync(rootManifest);
        results.push({ target: rootManifest, action: 'removed' });
      } catch {}
    }
    if (existsSync(rootDir)) {
      try {
        rmdirSync(rootDir);
      } catch {}
    }
    if (removeImportLineV2(importTargetFile, newImportLine)) {
      results.push({ target: importTargetFile, action: 'updated' });
    }
    if (removeImportLineV2(importTargetFile, legacyImportLine)) {
      results.push({ target: importTargetFile, action: 'updated' });
    }
    for (const p of cleanupLegacyKnowledgeChainFiles(legacyDir, legacyChainRe)) {
      results.push({ target: p, action: 'removed' });
    }
    return results;
  }

  // Ensure root + subtype dirs exist for subtypes that have content.
  if (!existsSync(rootDir)) {
    mkdirSync(rootDir, { recursive: true });
  }
  for (const subtype of ['commands', 'context', 'patterns'] as KnowledgeSubtype[]) {
    if (hasAny[subtype] && !existsSync(subtypeDirs[subtype])) {
      mkdirSync(subtypeDirs[subtype], { recursive: true });
    }
  }

  // Per-memory file writes.
  for (const subtype of ['commands', 'context', 'patterns'] as KnowledgeSubtype[]) {
    for (const memory of eligible[subtype]) {
      const filePath = join(subtypeDirs[subtype], `${memory.handle}.md`);
      const fileContent = buildKnowledgeFile(memory);
      if (fileContent === null) continue;
      const action = writeFileIfChangedV2(filePath, fileContent);
      if (action !== 'unchanged') {
        results.push({ target: filePath, action });
      }
    }
  }

  // Subtype manifests + cleanup of orphans inside each subtype dir.
  for (const subtype of ['commands', 'context', 'patterns'] as KnowledgeSubtype[]) {
    const manifestPath = join(subtypeDirs[subtype], V2_MANIFEST_FILENAME);
    if (hasAny[subtype]) {
      const action = writeFileIfChangedV2(
        manifestPath,
        buildSubtypeManifest(subtype, eligible[subtype], scopeLabel),
      );
      if (action !== 'unchanged') {
        results.push({ target: manifestPath, action });
      }
      const validHandles = new Set(eligible[subtype].map((m) => m.handle));
      for (const p of cleanupOrphanedKnowledgeFiles(subtypeDirs[subtype], validHandles)) {
        results.push({ target: p, action: 'removed' });
      }
    } else {
      // Subtype became empty — drop its manifest, its orphan files, and dir.
      if (existsSync(subtypeDirs[subtype])) {
        for (const p of cleanupOrphanedKnowledgeFiles(subtypeDirs[subtype], new Set())) {
          results.push({ target: p, action: 'removed' });
        }
        if (existsSync(manifestPath)) {
          try {
            unlinkSync(manifestPath);
            results.push({ target: manifestPath, action: 'removed' });
          } catch {}
        }
        try {
          rmdirSync(subtypeDirs[subtype]);
        } catch {}
      }
    }
  }

  // Root manifest.
  const rootAction = writeFileIfChangedV2(
    rootManifest,
    buildKnowledgeRootManifest(hasAny, scopeLabel),
  );
  if (rootAction !== 'unchanged') {
    results.push({ target: rootManifest, action: rootAction });
  }

  // Reconcile import line in CLAUDE.md / CLAUDE.local.md.
  if (!existsSync(importTargetFile)) {
    writeFileSync(importTargetFile, '', 'utf8');
  }
  const importAction = ensureImportLineV2(importTargetFile, newImportLine, legacyImportLine);
  if (importAction !== 'unchanged') {
    results.push({ target: importTargetFile, action: importAction });
  }

  // Legacy chain cleanup LAST — only after v2 writes + import reconciliation
  // succeeded, so a mid-flight failure never leaves the user importless.
  for (const p of cleanupLegacyKnowledgeChainFiles(legacyDir, legacyChainRe)) {
    results.push({ target: p, action: 'removed' });
  }

  return results;
}

/**
 * Sync project knowledge under <location>/.khef-knowledge/ with the v2 layout
 * (per-memory files in subtype dirs + manifests + import line update). Migrates
 * legacy KF-PROJECT-KNOWLEDGE chain files in the same call.
 */
export function applyProjectKnowledgeV2(
  knowledge: KnowledgeData,
  location: string,
  projectHandle: string,
): KnowledgeSyncResultItem[] {
  return applyKnowledgeV2({
    knowledge,
    rootDir: join(location, V2_PROJECT_KNOWLEDGE_DIR),
    legacyDir: location,
    legacyChainRe: LEGACY_PROJECT_KNOWLEDGE_RE,
    importTargetFile: join(location, 'CLAUDE.local.md'),
    newImportLine: V2_PROJECT_IMPORT_LINE,
    legacyImportLine: LEGACY_PROJECT_IMPORT_LINE,
    scopeLabel: `"${projectHandle}" project`,
  });
}

/**
 * Sync user knowledge under ~/.claude/knowledge/ with the v2 layout. Migrates
 * legacy KF-USER-KNOWLEDGE chain files in the same call.
 */
export function applyUserKnowledgeV2(knowledge: KnowledgeData): KnowledgeSyncResultItem[] {
  const home = homedir();
  const claudeDir = join(home, '.claude');
  if (!existsSync(claudeDir)) return [];
  return applyKnowledgeV2({
    knowledge,
    rootDir: join(claudeDir, V2_USER_KNOWLEDGE_DIR),
    legacyDir: claudeDir,
    legacyChainRe: LEGACY_USER_KNOWLEDGE_RE,
    importTargetFile: join(claudeDir, 'CLAUDE.md'),
    newImportLine: V2_USER_IMPORT_LINE,
    legacyImportLine: LEGACY_USER_IMPORT_LINE,
    scopeLabel: '"user" project',
  });
}
