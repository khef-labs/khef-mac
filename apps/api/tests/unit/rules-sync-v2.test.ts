import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyProjectClaudeRulesV2,
  buildRuleFile,
  buildManifest,
  cleanupLegacyChainFiles,
  cleanupOrphanedRuleFiles,
  RuleMemory,
} from '../../src/services/rules-sync';

const TEMP_DIRS: string[] = [];

function tmpProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-sync-v2-'));
  TEMP_DIRS.push(dir);
  return dir;
}

const claudeLocalPath = (dir: string) => path.join(dir, 'CLAUDE.local.md');
const rulesDirPath = (dir: string) => path.join(dir, '.khef-rules');
const ruleFilePath = (dir: string, handle: string) => path.join(rulesDirPath(dir), `${handle}.md`);
const manifestPath = (dir: string) => path.join(rulesDirPath(dir), '_index.md');

const V2_MARKER = '<!-- KHEF-RULES-GENERATED -->';

afterEach(() => {
  while (TEMP_DIRS.length) {
    const dir = TEMP_DIRS.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
});

describe('buildRuleFile', () => {
  it('emits the v2 marker on line 1', () => {
    const out = buildRuleFile({ handle: 'foo', title: 'Foo', content: 'body' });
    expect(out.split('\n', 1)[0]).toBe(V2_MARKER);
  });

  it('includes handle frontmatter and title as H1', () => {
    const out = buildRuleFile({ handle: 'foo-bar', title: 'Foo Bar', content: 'body' });
    expect(out).toContain('handle: foo-bar');
    expect(out).toContain('# Foo Bar');
  });

  it('filters AGENT blocks, keeping claude-only content', () => {
    const out = buildRuleFile({
      handle: 'x',
      title: 'X',
      content:
        'preamble\n\n<!-- AGENT: claude -->Claude-only.<!-- END AGENT -->\n\n<!-- AGENT: codex -->Codex-only.<!-- END AGENT -->',
    });
    expect(out).toContain('Claude-only.');
    expect(out).not.toContain('Codex-only.');
  });
});

describe('buildManifest', () => {
  it('emits the v2 marker on line 1', () => {
    const out = buildManifest([{ handle: 'a', title: 'A', content: '' }], '"demo" project');
    expect(out.split('\n', 1)[0]).toBe(V2_MARKER);
  });

  it('sorts entries by handle (case-insensitive)', () => {
    const out = buildManifest(
      [
        { handle: 'zulu', title: 'Z', content: '' },
        { handle: 'alpha', title: 'A', content: '' },
        { handle: 'mike', title: 'M', content: '' },
      ],
      '"demo" project',
    );
    expect(out.indexOf('@./alpha.md')).toBeLessThan(out.indexOf('@./mike.md'));
    expect(out.indexOf('@./mike.md')).toBeLessThan(out.indexOf('@./zulu.md'));
  });
});

describe('cleanupLegacyChainFiles', () => {
  it('removes KF-RULES.md and KF-RULES-<N>.md', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-RULES-2.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-RULES-3.md'), 'legacy', 'utf8');
    const removed = cleanupLegacyChainFiles(dir);
    expect(removed.length).toBe(3);
    expect(fs.existsSync(path.join(dir, 'KF-RULES.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-RULES-2.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-RULES-3.md'))).toBe(false);
  });

  it('NEVER deletes KF-RULES-MANUAL.md', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-RULES-MANUAL.md'), 'hand-authored', 'utf8');
    cleanupLegacyChainFiles(dir);
    expect(fs.existsSync(path.join(dir, 'KF-RULES.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-RULES-MANUAL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'KF-RULES-MANUAL.md'), 'utf8')).toBe('hand-authored');
  });

  it('is idempotent', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');
    cleanupLegacyChainFiles(dir);
    const removed = cleanupLegacyChainFiles(dir);
    expect(removed.length).toBe(0);
  });
});

describe('cleanupOrphanedRuleFiles', () => {
  it('removes marker-stamped files not in the valid-handle set', () => {
    const dir = tmpProject();
    const rdir = rulesDirPath(dir);
    fs.mkdirSync(rdir, { recursive: true });
    fs.writeFileSync(path.join(rdir, 'keep.md'), `${V2_MARKER}\nbody\n`, 'utf8');
    fs.writeFileSync(path.join(rdir, 'orphan.md'), `${V2_MARKER}\nbody\n`, 'utf8');
    const removed = cleanupOrphanedRuleFiles(rdir, new Set(['keep']));
    expect(removed.length).toBe(1);
    expect(fs.existsSync(path.join(rdir, 'keep.md'))).toBe(true);
    expect(fs.existsSync(path.join(rdir, 'orphan.md'))).toBe(false);
  });

  it('NEVER deletes files without the v2 marker (hand-authored files)', () => {
    const dir = tmpProject();
    const rdir = rulesDirPath(dir);
    fs.mkdirSync(rdir, { recursive: true });
    fs.writeFileSync(path.join(rdir, 'manual.md'), '# user file, not ours\n', 'utf8');
    const removed = cleanupOrphanedRuleFiles(rdir, new Set([]));
    expect(removed.length).toBe(0);
    expect(fs.existsSync(path.join(rdir, 'manual.md'))).toBe(true);
  });

  it('skips _index.md (manifest is not a rule file)', () => {
    const dir = tmpProject();
    const rdir = rulesDirPath(dir);
    fs.mkdirSync(rdir, { recursive: true });
    fs.writeFileSync(path.join(rdir, '_index.md'), `${V2_MARKER}\n# manifest\n`, 'utf8');
    cleanupOrphanedRuleFiles(rdir, new Set([]));
    expect(fs.existsSync(path.join(rdir, '_index.md'))).toBe(true);
  });
});

describe('applyProjectClaudeRulesV2', () => {
  const rules: RuleMemory[] = [
    { handle: 'alpha', title: 'Alpha', content: 'Alpha body' },
    { handle: 'bravo', title: 'Bravo', content: 'Bravo body' },
  ];

  it('writes one file per rule + manifest, updates CLAUDE.local.md import', () => {
    const dir = tmpProject();
    const results = applyProjectClaudeRulesV2(rules, dir, 'demo');

    expect(fs.existsSync(ruleFilePath(dir, 'alpha'))).toBe(true);
    expect(fs.existsSync(ruleFilePath(dir, 'bravo'))).toBe(true);
    expect(fs.existsSync(manifestPath(dir))).toBe(true);

    const alpha = fs.readFileSync(ruleFilePath(dir, 'alpha'), 'utf8');
    expect(alpha.split('\n', 1)[0]).toBe(V2_MARKER);
    expect(alpha).toContain('Alpha body');

    const manifest = fs.readFileSync(manifestPath(dir), 'utf8');
    expect(manifest).toContain('@./alpha.md');
    expect(manifest).toContain('@./bravo.md');

    const claudeLocal = fs.readFileSync(claudeLocalPath(dir), 'utf8');
    expect(claudeLocal).toContain('@./.khef-rules/_index.md');

    expect(results.some((r) => r.target === ruleFilePath(dir, 'alpha') && r.action === 'created')).toBe(true);
  });

  it('is idempotent on re-run', () => {
    const dir = tmpProject();
    applyProjectClaudeRulesV2(rules, dir, 'demo');
    const before = fs.readFileSync(ruleFilePath(dir, 'alpha'), 'utf8');
    const results = applyProjectClaudeRulesV2(rules, dir, 'demo');
    const after = fs.readFileSync(ruleFilePath(dir, 'alpha'), 'utf8');
    expect(after).toBe(before);
    expect(results.length).toBe(0);
  });

  it('migrates legacy KF-RULES chain files away and removes legacy import line', () => {
    const dir = tmpProject();
    // Plant legacy state.
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-RULES-2.md'), 'legacy', 'utf8');
    fs.writeFileSync(claudeLocalPath(dir), '@./KF-RULES.md\n', 'utf8');

    const results = applyProjectClaudeRulesV2(rules, dir, 'demo');

    expect(fs.existsSync(path.join(dir, 'KF-RULES.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-RULES-2.md'))).toBe(false);

    const claudeLocal = fs.readFileSync(claudeLocalPath(dir), 'utf8');
    expect(claudeLocal).not.toContain('@./KF-RULES.md');
    expect(claudeLocal).toContain('@./.khef-rules/_index.md');

    expect(results.some((r) => r.target.endsWith('KF-RULES.md') && r.action === 'removed')).toBe(true);
    expect(results.some((r) => r.target.endsWith('KF-RULES-2.md') && r.action === 'removed')).toBe(true);
  });

  it('preserves hand-authored KF-RULES-MANUAL.md during migration', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');
    fs.writeFileSync(path.join(dir, 'KF-RULES-MANUAL.md'), '# my hand-authored rules\n', 'utf8');

    applyProjectClaudeRulesV2(rules, dir, 'demo');

    expect(fs.existsSync(path.join(dir, 'KF-RULES.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'KF-RULES-MANUAL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'KF-RULES-MANUAL.md'), 'utf8')).toBe('# my hand-authored rules\n');
  });

  it('removes orphan files when a rule is dropped from the eligible set', () => {
    const dir = tmpProject();
    applyProjectClaudeRulesV2(rules, dir, 'demo');
    expect(fs.existsSync(ruleFilePath(dir, 'alpha'))).toBe(true);

    // Re-sync with alpha removed.
    const results = applyProjectClaudeRulesV2([rules[1]], dir, 'demo');
    expect(fs.existsSync(ruleFilePath(dir, 'alpha'))).toBe(false);
    expect(fs.existsSync(ruleFilePath(dir, 'bravo'))).toBe(true);
    expect(results.some((r) => r.target === ruleFilePath(dir, 'alpha') && r.action === 'removed')).toBe(true);

    const manifest = fs.readFileSync(manifestPath(dir), 'utf8');
    expect(manifest).not.toContain('@./alpha.md');
    expect(manifest).toContain('@./bravo.md');
  });

  it('handle rename: drops old file, writes new one', () => {
    const dir = tmpProject();
    applyProjectClaudeRulesV2(
      [{ handle: 'old-name', title: 'Same Title', content: 'body' }],
      dir,
      'demo',
    );
    expect(fs.existsSync(ruleFilePath(dir, 'old-name'))).toBe(true);

    applyProjectClaudeRulesV2(
      [{ handle: 'new-name', title: 'Same Title', content: 'body' }],
      dir,
      'demo',
    );
    expect(fs.existsSync(ruleFilePath(dir, 'old-name'))).toBe(false);
    expect(fs.existsSync(ruleFilePath(dir, 'new-name'))).toBe(true);
  });

  it('only rewrites the file whose content changed (no churn)', () => {
    const dir = tmpProject();
    applyProjectClaudeRulesV2(rules, dir, 'demo');
    const bravoMtime = fs.statSync(ruleFilePath(dir, 'bravo')).mtimeMs;

    // Sleep to ensure mtime differs even on coarse filesystems if rewritten.
    const updated: RuleMemory[] = [
      { handle: 'alpha', title: 'Alpha', content: 'Alpha body — edited' },
      rules[1],
    ];
    const results = applyProjectClaudeRulesV2(updated, dir, 'demo');

    // Only alpha + manifest should appear in results.
    const claudeChanges = results.filter((r) => r.agent === 'claude');
    const targets = claudeChanges.map((r) => r.target);
    expect(targets).toContain(ruleFilePath(dir, 'alpha'));
    expect(targets).not.toContain(ruleFilePath(dir, 'bravo'));

    // bravo file untouched.
    expect(fs.statSync(ruleFilePath(dir, 'bravo')).mtimeMs).toBe(bravoMtime);
  });

  it('handles empty rules set: clears rules dir, drops import line', () => {
    const dir = tmpProject();
    applyProjectClaudeRulesV2(rules, dir, 'demo');
    expect(fs.existsSync(manifestPath(dir))).toBe(true);

    applyProjectClaudeRulesV2([], dir, 'demo');
    // Manifest and per-rule files gone.
    expect(fs.existsSync(manifestPath(dir))).toBe(false);
    expect(fs.existsSync(ruleFilePath(dir, 'alpha'))).toBe(false);

    const claudeLocal = fs.readFileSync(claudeLocalPath(dir), 'utf8');
    expect(claudeLocal).not.toContain('@./.khef-rules/_index.md');
  });

  it('does not touch hand-authored files placed in .khef-rules', () => {
    const dir = tmpProject();
    applyProjectClaudeRulesV2(rules, dir, 'demo');
    // User adds a hand-authored file in the same directory.
    const manualPath = path.join(rulesDirPath(dir), 'my-notes.md');
    fs.writeFileSync(manualPath, '# my own notes — no marker\n', 'utf8');

    applyProjectClaudeRulesV2(rules, dir, 'demo');
    expect(fs.existsSync(manualPath)).toBe(true);
    expect(fs.readFileSync(manualPath, 'utf8')).toBe('# my own notes — no marker\n');
  });
});

describe('AGENT block filtering (P1 fix)', () => {
  it('buildRuleFile returns null for rules whose body is entirely <!-- AGENT: codex -->', () => {
    const out = buildRuleFile({
      handle: 'codex-only',
      title: 'Codex Only',
      content: '<!-- AGENT: codex -->Codex private guidance.<!-- END AGENT -->',
    });
    expect(out).toBeNull();
  });

  it('buildRuleFile returns content for mixed-agent rules with claude content present', () => {
    const out = buildRuleFile({
      handle: 'mixed',
      title: 'Mixed',
      content:
        'Shared preamble.\n\n<!-- AGENT: claude -->Claude detail.<!-- END AGENT -->\n\n<!-- AGENT: codex -->Codex detail.<!-- END AGENT -->',
    });
    expect(out).not.toBeNull();
    expect(out).toContain('Shared preamble.');
    expect(out).toContain('Claude detail.');
    expect(out).not.toContain('Codex detail.');
  });

  it('buildRuleFile returns content unchanged for rules with no AGENT blocks', () => {
    const out = buildRuleFile({ handle: 'plain', title: 'Plain', content: 'Plain content.' });
    expect(out).not.toBeNull();
    expect(out).toContain('Plain content.');
  });

  it('applyProjectClaudeRulesV2 skips Codex-only rules — no leak into Claude files', () => {
    const dir = tmpProject();
    const allRules: RuleMemory[] = [
      { handle: 'normal', title: 'Normal', content: 'Normal body' },
      {
        handle: 'codex-only',
        title: 'Codex Only',
        content: '<!-- AGENT: codex -->Codex secret.<!-- END AGENT -->',
      },
    ];
    applyProjectClaudeRulesV2(allRules, dir, 'demo');

    expect(fs.existsSync(ruleFilePath(dir, 'normal'))).toBe(true);
    expect(fs.existsSync(ruleFilePath(dir, 'codex-only'))).toBe(false);

    const manifest = fs.readFileSync(manifestPath(dir), 'utf8');
    expect(manifest).toContain('@./normal.md');
    expect(manifest).not.toContain('@./codex-only.md');

    // And critically: no other file in .khef-rules contains the codex body.
    for (const entry of fs.readdirSync(rulesDirPath(dir))) {
      const body = fs.readFileSync(path.join(rulesDirPath(dir), entry), 'utf8');
      expect(body).not.toContain('Codex secret.');
    }
  });

  it('flipping a rule from Claude-eligible to Codex-only removes the stale Claude file', () => {
    const dir = tmpProject();
    // First sync: rule has Claude content.
    applyProjectClaudeRulesV2(
      [{ handle: 'foo', title: 'Foo', content: 'Plain body for claude.' }],
      dir,
      'demo',
    );
    expect(fs.existsSync(ruleFilePath(dir, 'foo'))).toBe(true);

    // Edit: now the same handle is Codex-only.
    applyProjectClaudeRulesV2(
      [
        {
          handle: 'foo',
          title: 'Foo',
          content: '<!-- AGENT: codex -->Codex only now.<!-- END AGENT -->',
        },
      ],
      dir,
      'demo',
    );
    expect(fs.existsSync(ruleFilePath(dir, 'foo'))).toBe(false);

    const manifest = fs.readFileSync(manifestPath(dir), 'utf8');
    expect(manifest).not.toContain('@./foo.md');
  });
});

describe('legacy cleanup ordering (P2 fix)', () => {
  it('does not run legacy cleanup before v2 writes complete', () => {
    // Simulate an in-flight failure by making the rules dir un-writable mid-call.
    // We can prove the ordering by checking that if v2 writes throw, legacy files
    // are still present. The easiest way to force a throw is to make the parent
    // directory un-writable via making rulesDir a *file* with the same name.
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');

    // Plant a file where the rules directory wants to be. mkdirSync(recursive)
    // will throw because the path exists and is not a directory.
    fs.writeFileSync(path.join(dir, '.khef-rules'), 'blocker', 'utf8');

    let threw = false;
    try {
      applyProjectClaudeRulesV2(
        [{ handle: 'foo', title: 'Foo', content: 'body' }],
        dir,
        'demo',
      );
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    // Legacy file must still be present because cleanup runs last and we
    // never reached it.
    expect(fs.existsSync(path.join(dir, 'KF-RULES.md'))).toBe(true);
  });

  it('runs legacy cleanup after successful v2 writes', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'KF-RULES.md'), 'legacy', 'utf8');

    applyProjectClaudeRulesV2(
      [{ handle: 'foo', title: 'Foo', content: 'body' }],
      dir,
      'demo',
    );

    // Successful path → legacy is gone, v2 is in place.
    expect(fs.existsSync(path.join(dir, 'KF-RULES.md'))).toBe(false);
    expect(fs.existsSync(ruleFilePath(dir, 'foo'))).toBe(true);
    expect(fs.existsSync(manifestPath(dir))).toBe(true);
  });
});
