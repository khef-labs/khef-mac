import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyProjectKnowledgeV2,
  buildKnowledgeFile,
  buildSubtypeManifest,
  buildKnowledgeRootManifest,
  cleanupLegacyKnowledgeChainFiles,
  cleanupOrphanedKnowledgeFiles,
  KnowledgeData,
  KnowledgeMemory,
} from '../../src/services/knowledge-sync';

const TEMP_DIRS: string[] = [];

function tmpProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-sync-v2-'));
  TEMP_DIRS.push(dir);
  return dir;
}

const claudeLocalPath = (dir: string) => path.join(dir, 'CLAUDE.local.md');
const rootDir = (dir: string) => path.join(dir, '.khef-knowledge');
const subtypeDir = (dir: string, subtype: 'commands' | 'context' | 'patterns') =>
  path.join(rootDir(dir), subtype);
const memoryFilePath = (dir: string, subtype: 'commands' | 'context' | 'patterns', handle: string) =>
  path.join(subtypeDir(dir, subtype), `${handle}.md`);
const rootManifestPath = (dir: string) => path.join(rootDir(dir), '_index.md');
const subtypeManifestPath = (dir: string, subtype: 'commands' | 'context' | 'patterns') =>
  path.join(subtypeDir(dir, subtype), '_index.md');

const V2_MARKER = '<!-- KHEF-KNOWLEDGE-GENERATED -->';

afterEach(() => {
  while (TEMP_DIRS.length) {
    const d = TEMP_DIRS.pop();
    if (d) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  }
});

function mkMemory(handle: string, title: string, content: string): KnowledgeMemory {
  return { id: handle, handle, title, content, updated_at: new Date().toISOString() };
}

function emptyKnowledge(handle = 'test-project'): KnowledgeData {
  return { project_id: handle, project_handle: handle, commands: [], context: [], patterns: [] };
}

describe('buildKnowledgeFile', () => {
  it('emits the v2 marker on line 1', () => {
    const out = buildKnowledgeFile(mkMemory('foo', 'Foo', 'body'));
    expect(out).not.toBeNull();
    expect(out!.split('\n', 1)[0]).toBe(V2_MARKER);
  });

  it('includes handle frontmatter and title as H1', () => {
    const out = buildKnowledgeFile(mkMemory('foo-bar', 'Foo Bar', 'body'));
    expect(out).toContain('handle: foo-bar');
    expect(out).toContain('# Foo Bar');
  });

  it('returns null for empty content', () => {
    const out = buildKnowledgeFile(mkMemory('empty', 'Empty', '   '));
    expect(out).toBeNull();
  });
});

describe('buildSubtypeManifest', () => {
  it('emits the v2 marker on line 1', () => {
    const out = buildSubtypeManifest('context', [mkMemory('a', 'A', 'x')], '"demo" project');
    expect(out.split('\n', 1)[0]).toBe(V2_MARKER);
  });

  it('sorts imports alphabetically by handle', () => {
    const out = buildSubtypeManifest(
      'context',
      [mkMemory('zulu', 'Z', 'x'), mkMemory('alpha', 'A', 'x'), mkMemory('mike', 'M', 'x')],
      '"demo" project',
    );
    expect(out.indexOf('@./alpha.md')).toBeLessThan(out.indexOf('@./mike.md'));
    expect(out.indexOf('@./mike.md')).toBeLessThan(out.indexOf('@./zulu.md'));
  });
});

describe('buildKnowledgeRootManifest', () => {
  it('emits the v2 marker and imports each present subtype', () => {
    const out = buildKnowledgeRootManifest(
      { commands: true, context: true, patterns: false },
      '"demo" project',
    );
    expect(out.split('\n', 1)[0]).toBe(V2_MARKER);
    expect(out).toContain('@./commands/_index.md');
    expect(out).toContain('@./context/_index.md');
    expect(out).not.toContain('@./patterns/_index.md');
  });
});

describe('cleanupLegacyKnowledgeChainFiles', () => {
  it('removes KF-PROJECT-KNOWLEDGE.md and KF-PROJECT-KNOWLEDGE-<N>.md', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-2.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-3.md'), 'legacy', 'utf8');
    const removed = cleanupLegacyKnowledgeChainFiles(dir);
    expect(removed.length).toBe(3);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-2.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-3.md'))).toBe(false);
  });

  it('NEVER deletes KF-PROJECT-KNOWLEDGE-MANUAL.md (hypothetical hand-authored file)', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'), 'legacy', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'KF-PROJECT-KNOWLEDGE-MANUAL.md'),
      'hand-authored',
      'utf8',
    );
    cleanupLegacyKnowledgeChainFiles(dir);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-MANUAL.md'))).toBe(true);
  });
});

describe('cleanupOrphanedKnowledgeFiles', () => {
  it('removes marker-stamped files not in the valid-handle set', () => {
    const dir = tmpProject();
    const sd = path.join(dir, '.khef-knowledge', 'context');
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, 'keep.md'), `${V2_MARKER}\nbody\n`, 'utf8');
    fs.writeFileSync(path.join(sd, 'orphan.md'), `${V2_MARKER}\nbody\n`, 'utf8');
    const removed = cleanupOrphanedKnowledgeFiles(sd, new Set(['keep']));
    expect(removed.length).toBe(1);
    expect(fs.existsSync(path.join(sd, 'keep.md'))).toBe(true);
    expect(fs.existsSync(path.join(sd, 'orphan.md'))).toBe(false);
  });

  it('NEVER deletes files without the v2 marker (hand-authored files)', () => {
    const dir = tmpProject();
    const sd = path.join(dir, '.khef-knowledge', 'context');
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, 'manual.md'), '# user file, no marker\n', 'utf8');
    cleanupOrphanedKnowledgeFiles(sd, new Set([]));
    expect(fs.existsSync(path.join(sd, 'manual.md'))).toBe(true);
  });
});

describe('applyProjectKnowledgeV2', () => {
  const knowledge: KnowledgeData = {
    project_id: 'demo',
    project_handle: 'demo',
    commands: [mkMemory('project-commands', 'Project commands', '## Dev\n- npm run dev\n')],
    context: [
      mkMemory('ctx-alpha', 'Alpha', 'Alpha context body'),
      mkMemory('ctx-bravo', 'Bravo', 'Bravo context body'),
    ],
    patterns: [mkMemory('pattern-x', 'Pattern X', 'Pattern X body')],
  };

  it('writes per-memory files in subtype dirs, plus subtype + root manifests', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');

    expect(fs.existsSync(memoryFilePath(dir, 'commands', 'project-commands'))).toBe(true);
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'ctx-alpha'))).toBe(true);
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'ctx-bravo'))).toBe(true);
    expect(fs.existsSync(memoryFilePath(dir, 'patterns', 'pattern-x'))).toBe(true);

    expect(fs.existsSync(subtypeManifestPath(dir, 'commands'))).toBe(true);
    expect(fs.existsSync(subtypeManifestPath(dir, 'context'))).toBe(true);
    expect(fs.existsSync(subtypeManifestPath(dir, 'patterns'))).toBe(true);
    expect(fs.existsSync(rootManifestPath(dir))).toBe(true);

    const alpha = fs.readFileSync(memoryFilePath(dir, 'context', 'ctx-alpha'), 'utf8');
    expect(alpha.split('\n', 1)[0]).toBe(V2_MARKER);
    expect(alpha).toContain('Alpha context body');

    const claudeLocal = fs.readFileSync(claudeLocalPath(dir), 'utf8');
    expect(claudeLocal).toContain('@./.khef-knowledge/_index.md');
  });

  it('is idempotent', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    const before = fs.readFileSync(memoryFilePath(dir, 'context', 'ctx-alpha'), 'utf8');
    const results = applyProjectKnowledgeV2(knowledge, dir, 'demo');
    const after = fs.readFileSync(memoryFilePath(dir, 'context', 'ctx-alpha'), 'utf8');
    expect(after).toBe(before);
    expect(results.length).toBe(0);
  });

  it('migrates legacy KF-PROJECT-KNOWLEDGE chain + import line, preserves *-MANUAL.md', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-2.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-MANUAL.md'), '# hand-authored\n', 'utf8');
    fs.writeFileSync(claudeLocalPath(dir), '@./KF-PROJECT-KNOWLEDGE.md\n', 'utf8');

    applyProjectKnowledgeV2(knowledge, dir, 'demo');

    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-2.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE-MANUAL.md'))).toBe(true);

    const claudeLocal = fs.readFileSync(claudeLocalPath(dir), 'utf8');
    expect(claudeLocal).not.toContain('@./KF-PROJECT-KNOWLEDGE.md');
    expect(claudeLocal).toContain('@./.khef-knowledge/_index.md');
  });

  it('removes orphan files when a memory is dropped from the eligible set', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'ctx-alpha'))).toBe(true);

    const reduced: KnowledgeData = {
      ...knowledge,
      context: [knowledge.context[1]], // drop alpha
    };
    applyProjectKnowledgeV2(reduced, dir, 'demo');
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'ctx-alpha'))).toBe(false);
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'ctx-bravo'))).toBe(true);

    const subtypeManifest = fs.readFileSync(subtypeManifestPath(dir, 'context'), 'utf8');
    expect(subtypeManifest).not.toContain('@./ctx-alpha.md');
    expect(subtypeManifest).toContain('@./ctx-bravo.md');
  });

  it('handle rename: drops old file, writes new one', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(
      { ...emptyKnowledge('demo'), context: [mkMemory('old-handle', 'X', 'body')] },
      dir,
      'demo',
    );
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'old-handle'))).toBe(true);

    applyProjectKnowledgeV2(
      { ...emptyKnowledge('demo'), context: [mkMemory('new-handle', 'X', 'body')] },
      dir,
      'demo',
    );
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'old-handle'))).toBe(false);
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'new-handle'))).toBe(true);
  });

  it('only rewrites the file whose content changed (no churn)', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    const bravoMtime = fs.statSync(memoryFilePath(dir, 'context', 'ctx-bravo')).mtimeMs;

    const updated: KnowledgeData = {
      ...knowledge,
      context: [
        mkMemory('ctx-alpha', 'Alpha', 'Alpha context body — edited'),
        knowledge.context[1],
      ],
    };
    const results = applyProjectKnowledgeV2(updated, dir, 'demo');

    const targets = results.map((r) => r.target);
    expect(targets).toContain(memoryFilePath(dir, 'context', 'ctx-alpha'));
    expect(targets).not.toContain(memoryFilePath(dir, 'context', 'ctx-bravo'));

    expect(fs.statSync(memoryFilePath(dir, 'context', 'ctx-bravo')).mtimeMs).toBe(bravoMtime);
  });

  it('handles empty knowledge set: tears down v2 state, drops import line', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    expect(fs.existsSync(rootManifestPath(dir))).toBe(true);

    applyProjectKnowledgeV2(emptyKnowledge('demo'), dir, 'demo');
    expect(fs.existsSync(rootManifestPath(dir))).toBe(false);
    expect(fs.existsSync(rootDir(dir))).toBe(false);

    const claudeLocal = fs.readFileSync(claudeLocalPath(dir), 'utf8');
    expect(claudeLocal).not.toContain('@./.khef-knowledge/_index.md');
  });

  it('does not touch hand-authored files in subtype dirs', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    const manualPath = path.join(subtypeDir(dir, 'context'), 'my-notes.md');
    fs.writeFileSync(manualPath, '# my own notes — no marker\n', 'utf8');

    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    expect(fs.existsSync(manualPath)).toBe(true);
    expect(fs.readFileSync(manualPath, 'utf8')).toBe('# my own notes — no marker\n');
  });

  it('skips subtypes that become empty (no manifest, dir removed)', () => {
    const dir = tmpProject();
    applyProjectKnowledgeV2(knowledge, dir, 'demo');
    expect(fs.existsSync(subtypeManifestPath(dir, 'patterns'))).toBe(true);

    const withoutPatterns: KnowledgeData = { ...knowledge, patterns: [] };
    applyProjectKnowledgeV2(withoutPatterns, dir, 'demo');

    expect(fs.existsSync(subtypeManifestPath(dir, 'patterns'))).toBe(false);
    expect(fs.existsSync(subtypeDir(dir, 'patterns'))).toBe(false);

    const root = fs.readFileSync(rootManifestPath(dir), 'utf8');
    expect(root).not.toContain('@./patterns/_index.md');
    expect(root).toContain('@./context/_index.md');
  });

  it('drops memory files with empty content from the eligible set', () => {
    const dir = tmpProject();
    const mixed: KnowledgeData = {
      ...emptyKnowledge('demo'),
      context: [
        mkMemory('keep', 'Keep', 'real body'),
        mkMemory('empty', 'Empty', '   '),
      ],
    };
    applyProjectKnowledgeV2(mixed, dir, 'demo');
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'keep'))).toBe(true);
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'empty'))).toBe(false);

    const manifest = fs.readFileSync(subtypeManifestPath(dir, 'context'), 'utf8');
    expect(manifest).toContain('@./keep.md');
    expect(manifest).not.toContain('@./empty.md');
  });
});

describe('legacy cleanup ordering (project knowledge)', () => {
  it('does not run legacy cleanup before v2 writes complete', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'), 'legacy', 'utf8');

    // Plant a file where the rules dir wants to be. mkdirSync recursive throws
    // because the path exists and is not a directory.
    fs.writeFileSync(path.join(dir, '.khef-knowledge'), 'blocker', 'utf8');

    const knowledge: KnowledgeData = {
      ...emptyKnowledge('demo'),
      context: [mkMemory('foo', 'Foo', 'body')],
    };

    let threw = false;
    try {
      applyProjectKnowledgeV2(knowledge, dir, 'demo');
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'))).toBe(true);
  });

  it('runs legacy cleanup after successful v2 writes', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'), 'legacy', 'utf8');

    const knowledge: KnowledgeData = {
      ...emptyKnowledge('demo'),
      context: [mkMemory('foo', 'Foo', 'body')],
    };
    applyProjectKnowledgeV2(knowledge, dir, 'demo');

    expect(fs.existsSync(path.join(dir, 'KF-PROJECT-KNOWLEDGE.md'))).toBe(false);
    expect(fs.existsSync(memoryFilePath(dir, 'context', 'foo'))).toBe(true);
    expect(fs.existsSync(rootManifestPath(dir))).toBe(true);
  });
});
