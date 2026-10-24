import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  getAgentContextStatus,
  readUserGlossary,
  writeUserGlossary,
} from '../../src/services/agent-context';

describe('agent context service', () => {
  let home: string | undefined;

  afterEach(() => {
    if (home) fs.rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it('migrates and reads the shared glossary from the Khef directory', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'khef-agent-context-'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'KF-GLOSSARY.md'), '# Legacy glossary\n', 'utf8');
    fs.writeFileSync(
      path.join(home, '.claude', 'CLAUDE.md'),
      '@~/.claude/KF-GLOSSARY.md\n',
      'utf8',
    );

    const glossary = readUserGlossary(home);

    expect(glossary.path).toBe(path.join(home, '.khef', 'KF-GLOSSARY.md'));
    expect(glossary.content).toBe('# Legacy glossary\n');
    expect(fs.existsSync(path.join(home, '.claude', 'KF-GLOSSARY.md'))).toBe(false);
    expect(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'))
      .toContain('@~/.khef/KF-GLOSSARY.md');
    expect(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8'))
      .toContain('# Legacy glossary');
  });

  it('writes the canonical glossary and refreshes assistant targets', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'khef-agent-context-'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });

    const result = writeUserGlossary('# Shared glossary\n\nM2 - work computer\n', home);
    const status = getAgentContextStatus(home);

    expect(fs.readFileSync(result.path, 'utf8')).toContain('M2 - work computer');
    expect(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8'))
      .toContain('M2 - work computer');
    expect(status.groups.find((group) => group.key === 'glossary')?.files[0].exists).toBe(true);
  });
});
