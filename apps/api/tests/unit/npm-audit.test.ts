import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { auditRoots, AUDIT_ROOTS, selectAuditRecipient, type AuditSession } from '../../scripts/kdag/npm-audit';

const report = (high = 0) => ({ metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high, critical: 0, total: high } }, vulnerabilities: {} });

async function fixture(test: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'npm-audit-test-'));
  try {
    for (const path of AUDIT_ROOTS) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, 'package-lock.json'), '{}');
    }
    await test(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

describe('scheduled npm audit', () => {
  it('retains findings from exit 1 and audits the remaining roots', async () => fixture(async root => {
    const run = vi.fn().mockRejectedValueOnce({ code: 1, stdout: JSON.stringify(report(2)) })
      .mockResolvedValue({ stdout: JSON.stringify(report()) });
    const results = await auditRoots(root, run as any);
    expect(results.map(r => r.status)).toEqual(['vulnerable', 'clean', 'clean', 'clean']);
    expect(results[0].report).toEqual(report(2));
    expect(run).toHaveBeenCalledTimes(4);
  }));

  it('does not report registry errors, malformed JSON, missing counts or killed processes as clean', async () => fixture(async root => {
    const run = vi.fn()
      .mockRejectedValueOnce({ code: 1, stdout: JSON.stringify({ error: { summary: 'Registry unavailable' } }) })
      .mockResolvedValueOnce({ stdout: 'not json' })
      .mockResolvedValueOnce({ stdout: '{}' })
      .mockRejectedValueOnce({ code: 1, killed: true, message: 'timed out', stdout: JSON.stringify(report()) });
    const results = await auditRoots(root, run as any);
    expect(results.every(r => r.status === 'error')).toBe(true);
    expect(results[0].error).toContain('Registry unavailable');
    expect(results[3].error).toContain('timed out');
  }));

  it('reports missing locks and still audits every other root', async () => fixture(async root => {
    await rm(join(root, 'package-lock.json'));
    const run = vi.fn().mockResolvedValue({ stdout: JSON.stringify(report()) });
    expect((await auditRoots(root, run as any)).map(r => r.status)).toEqual(['error', 'clean', 'clean', 'clean']);
    expect(run).toHaveBeenCalledTimes(3);
  }));

  it('rejects a nonzero exit without findings', async () => fixture(async root => {
    const run = vi.fn().mockRejectedValue({ code: 1, stdout: JSON.stringify(report()) });
    expect((await auditRoots(root, run as any)).every(r => r.status === 'error')).toBe(true);
  }));
});

describe('audit recipient selection', () => {
  const session = (id: string, overrides: Partial<AuditSession> = {}): AuditSession => ({
    id, status: 'active', assistant: { handle: 'codex-cli' }, project: { handle: 'khef' }, file_path: id, ...overrides,
  });
  it('chooses the newest conversation, excluding other providers, projects and inactive sessions', async () => {
    const inspect = vi.fn(async (file: string) => ({ hasPrompt: true, lastActivityAt: file === 'latest' ? '2026-12-01T12:00:00Z' : '2026-12-01T10:00:00Z' }));
    const picked = await selectAuditRecipient([
      session('old', { last_seen_at: '2026-12-01T13:00:00Z' }), session('latest'),
      session('claude', { assistant: { handle: 'claude-code' } }),
      session('other-project', { project: { handle: 'another' } }), session('inactive', { status: 'inactive' }),
    ], inspect);
    expect(picked?.id).toBe('latest');
    expect(inspect).toHaveBeenCalledTimes(2);
  });
  it('uses presence as fallback when transcripts have no conversation timestamp', async () => {
    const inspect = vi.fn(async () => ({ hasPrompt: false }));
    expect((await selectAuditRecipient([
      session('old', { last_seen_at: '2026-12-01T10:00:00Z' }), session('new', { last_seen_at: '2026-12-01T11:00:00Z' }),
    ], inspect))?.id).toBe('new');
  });
  it('skips notification when no Khef Codex session is active', async () => {
    expect(await selectAuditRecipient([session('inactive', { status: 'inactive' })])).toBeUndefined();
  });
});
