import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyProjectCodexRules, RuleMemory } from '../../src/services/rules-sync';

const TEMP_DIRS: string[] = [];

function tmpProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rules-sync-'));
  TEMP_DIRS.push(dir);
  return dir;
}

const agentsPath = (dir: string) => path.join(dir, 'AGENTS.md');
const overridePath = (dir: string) => path.join(dir, 'AGENTS.override.md');

const MARKER_START = '<!-- BEGIN KHEF RULES (AUTO-GENERATED) -->';
const MARKER_END = '<!-- END KHEF RULES (AUTO-GENERATED) -->';

afterEach(() => {
  while (TEMP_DIRS.length) {
    const dir = TEMP_DIRS.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
});

describe('applyProjectCodexRules → AGENTS.override.md', () => {
  const rules: RuleMemory[] = [
    { handle: 'bravo-rule', title: 'Bravo Rule', content: 'Bravo guidance body' },
    { handle: 'alpha-rule', title: 'Alpha Rule', content: 'Alpha guidance body' },
  ];

  it('assembles AGENTS.override.md from hand-authored AGENTS.md + rules, leaving AGENTS.md untouched', () => {
    const dir = tmpProject();
    const hand = '# Project AGENTS\n\nHand-authored guidance that must survive.\n';
    fs.writeFileSync(agentsPath(dir), hand, 'utf8');

    const results = applyProjectCodexRules(rules, dir, 'demo');

    // AGENTS.md is never touched (no generated block written into it).
    expect(fs.readFileSync(agentsPath(dir), 'utf8')).toBe(hand);
    // Override carries hand-authored content + the rules block.
    const override = fs.readFileSync(overridePath(dir), 'utf8');
    expect(override).toContain('Hand-authored guidance that must survive.')
    expect(override).toContain(MARKER_START);
    expect(override).toContain(MARKER_END);
    expect(override.split(MARKER_START).length - 1).toBe(1);
    // Hand-authored content comes before the generated block.
    expect(override.indexOf('Hand-authored')).toBeLessThan(override.indexOf(MARKER_START));
    // Rules sorted alphabetically by title.
    expect(override.indexOf('Alpha Rule')).toBeLessThan(override.indexOf('Bravo Rule'));
    expect(results.some((r) => r.target === overridePath(dir) && r.action === 'created')).toBe(true);
  });

  it('creates override with block only when no AGENTS.md exists', () => {
    const dir = tmpProject();
    applyProjectCodexRules(rules, dir, 'demo');
    const override = fs.readFileSync(overridePath(dir), 'utf8');
    expect(override).toContain(MARKER_START);
    expect(fs.existsSync(agentsPath(dir))).toBe(false);
  });

  it('is idempotent (no change on re-run)', () => {
    const dir = tmpProject();
    fs.writeFileSync(agentsPath(dir), '# Guide\n\nstuff\n', 'utf8');
    applyProjectCodexRules(rules, dir, 'demo');
    const first = fs.readFileSync(overridePath(dir), 'utf8');
    const results2 = applyProjectCodexRules(rules, dir, 'demo');
    expect(fs.readFileSync(overridePath(dir), 'utf8')).toBe(first);
    expect(results2.length).toBe(0);
  });

  it('migrates a legacy block out of AGENTS.md and into the override', () => {
    const dir = tmpProject();
    const withLegacyBlock = [
      '# Project AGENTS',
      '',
      'Hand stuff.',
      '',
      '<!-- BEGIN MEM-ZEN RULES (AUTO-GENERATED) -->',
      'old inlined content',
      '<!-- END MEM-ZEN RULES (AUTO-GENERATED) -->',
      '',
    ].join('\n');
    fs.writeFileSync(agentsPath(dir), withLegacyBlock, 'utf8');

    applyProjectCodexRules(rules, dir, 'demo');

    const agents = fs.readFileSync(agentsPath(dir), 'utf8');
    // Legacy block stripped from the tracked file; hand content preserved.
    expect(agents).not.toContain('MEM-ZEN');
    expect(agents).not.toContain('old inlined content');
    expect(agents).toContain('Hand stuff.');
    // Override carries the cleaned hand content + the new KHEF block.
    const override = fs.readFileSync(overridePath(dir), 'utf8');
    expect(override).toContain('Hand stuff.');
    expect(override).toContain(MARKER_START);
    expect(override).not.toContain('MEM-ZEN');
  });

  it('removes the generated override when there are no codex rules', () => {
    const dir = tmpProject();
    fs.writeFileSync(agentsPath(dir), '# Guide\n\nstuff\n', 'utf8');
    applyProjectCodexRules(rules, dir, 'demo');
    expect(fs.existsSync(overridePath(dir))).toBe(true);

    const results = applyProjectCodexRules([], dir, 'demo');
    expect(fs.existsSync(overridePath(dir))).toBe(false);
    expect(fs.readFileSync(agentsPath(dir), 'utf8')).toBe('# Guide\n\nstuff\n');
    expect(results.some((r) => r.target === overridePath(dir) && r.action === 'removed')).toBe(true);
  });

  it('does not delete a hand-authored AGENTS.override.md (no marker)', () => {
    const dir = tmpProject();
    const handOverride = '# My own override\n\nno marker here\n';
    fs.writeFileSync(overridePath(dir), handOverride, 'utf8');
    applyProjectCodexRules([], dir, 'demo');
    expect(fs.readFileSync(overridePath(dir), 'utf8')).toBe(handOverride);
  });

  it('keeps codex-only AGENT blocks and drops claude-only ones', () => {
    const dir = tmpProject();
    const agentRules: RuleMemory[] = [
      {
        handle: 'mixed-rule',
        title: 'Mixed Rule',
        content:
          'Shared preamble.\n\n<!-- AGENT: codex -->Codex-only detail.<!-- END AGENT -->\n\n<!-- AGENT: claude -->Claude-only detail.<!-- END AGENT -->',
      },
    ];
    applyProjectCodexRules(agentRules, dir, 'demo');
    const override = fs.readFileSync(overridePath(dir), 'utf8');
    expect(override).toContain('Codex-only detail.');
    expect(override).not.toContain('Claude-only detail.');
  });

  it('removes a legacy block from AGENTS.local.md', () => {
    const dir = tmpProject();
    const local = path.join(dir, 'AGENTS.local.md');
    fs.writeFileSync(local, `keep me\n${MARKER_START}\nstale\n${MARKER_END}\nkeep me too\n`, 'utf8');
    const results = applyProjectCodexRules([], dir, 'demo');
    const content = fs.readFileSync(local, 'utf8');
    expect(content).not.toContain(MARKER_START);
    expect(content).toContain('keep me');
    expect(content).toContain('keep me too');
    expect(results.some((r) => r.target === local && r.action === 'removed')).toBe(true);
  });
});
