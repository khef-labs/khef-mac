import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/test-failures.cjs');
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

describe('combined test failure report', () => {
  it.each(['mcp', 'vitest', 'hook', 'missing', 'invalid', 'unhandled', 'clean'])('reports %s without losing the other runner', kind => {
    const root = mkdtempSync(path.join(tmpdir(), 'test-report-'));
    roots.push(root);
    mkdirSync(path.join(root, 'test-results'));
    const assertions = kind === 'vitest' ? [{ status: 'failed', fullName: 'API regression', failureMessages: ['Expected eligible result'] }] : [];
    if (kind !== 'missing') writeFileSync(path.join(root, 'test-results/results.json'), JSON.stringify(kind === 'invalid' ? {} : { success: !['vitest', 'hook', 'unhandled'].includes(kind), testResults: [{
      name: 'fixture.test.ts', status: ['vitest', 'hook'].includes(kind) ? 'failed' : 'passed',
      assertionResults: assertions, message: kind === 'hook' ? 'Fixture setup failed' : '',
    }] }));
    writeFileSync(path.join(root, 'test-results/mcp.log'), 'not ok MCP regression\nExpected scope guard');
    const result = spawnSync(process.execPath, [script, 'test-results/results.json', kind === 'mcp' ? '1' : '0', kind === 'vitest' || kind === 'hook' ? '1' : '0'], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(kind === 'clean' ? 0 : 1);
    const report = readFileSync(path.join(root, 'test-results/failures.txt'), 'utf8');
    expect(report).toContain(`MCP runner exit: ${kind === 'mcp' ? 1 : 0}`);
    if (kind === 'mcp') expect(report).toContain('not ok MCP regression');
    if (kind === 'vitest') expect(report).toContain('API regression');
    if (kind === 'hook') expect(report).toContain('Fixture setup failed');
    if (kind === 'missing' || kind === 'invalid') expect(report).toContain('Vitest report unavailable');
    if (kind === 'unhandled') expect(report).toContain('Vitest reported failure');
  });
});
