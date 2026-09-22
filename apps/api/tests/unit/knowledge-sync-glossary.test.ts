import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncUserGlossary } from '../../src/services/knowledge-sync';

const TEMP_DIRS: string[] = [];

function tmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-sync-glossary-'));
  TEMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length) {
    const dir = TEMP_DIRS.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('syncUserGlossary', () => {
  it('moves the legacy glossary and exposes it to Claude and Codex', () => {
    const home = tmpHome();
    const legacy = path.join(home, '.claude', 'KF-GLOSSARY.md');
    const shared = path.join(home, '.khef', 'KF-GLOSSARY.md');
    const claudeMain = path.join(home, '.claude', 'CLAUDE.md');
    const codexMain = path.join(home, '.codex', 'AGENTS.md');
    fs.writeFileSync(legacy, '# User Glossary\n\nsss means search source code\n', 'utf8');
    fs.writeFileSync(claudeMain, '# Claude\n\n@~/.claude/KF-GLOSSARY.md\n', 'utf8');
    fs.writeFileSync(codexMain, '# Codex\n\nKeep this guidance.\n', 'utf8');

    syncUserGlossary(home);

    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.readFileSync(shared, 'utf8')).toContain('sss means search source code');
    expect(fs.readFileSync(claudeMain, 'utf8')).toContain('@~/.khef/KF-GLOSSARY.md');
    expect(fs.readFileSync(claudeMain, 'utf8')).not.toContain('@~/.claude/KF-GLOSSARY.md');
    const codex = fs.readFileSync(codexMain, 'utf8');
    expect(codex).toContain('Keep this guidance.');
    expect(codex).toContain('<!-- BEGIN KHEF GLOSSARY (AUTO-GENERATED) -->');
    expect(codex).toContain('sss means search source code');
    expect(codex).toContain('<!-- END KHEF GLOSSARY (AUTO-GENERATED) -->');
  });

  it('updates the Codex managed block without duplicating it', () => {
    const home = tmpHome();
    syncUserGlossary(home);
    const shared = path.join(home, '.khef', 'KF-GLOSSARY.md');
    const codexMain = path.join(home, '.codex', 'AGENTS.md');
    fs.appendFileSync(shared, '\nnew shorthand\n', 'utf8');

    syncUserGlossary(home);

    const codex = fs.readFileSync(codexMain, 'utf8');
    expect(codex).toContain('new shorthand');
    expect(codex.split('<!-- BEGIN KHEF GLOSSARY (AUTO-GENERATED) -->')).toHaveLength(2);
  });
});
