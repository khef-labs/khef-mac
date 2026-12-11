#!/usr/bin/env tsx
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { inspectConversationActivity } from '../../src/services/conversation-activity';

export const AUDIT_ROOTS = ['.', 'apps/api', 'apps/ui', 'apps/api/mcp-server'];
const exec = promisify(execFile);
const severities = ['info', 'low', 'moderate', 'high', 'critical'] as const;
type Counts = Record<typeof severities[number] | 'total', number>;
type AuditResult = { root: string; status: 'clean' | 'vulnerable' | 'error'; counts?: Counts; report?: unknown; error?: string };

/** npm exits 1 for findings as well as operational failures: inspect JSON, not just exit code. */
export async function auditRoots(repoRoot: string, run = exec, roots = AUDIT_ROOTS): Promise<AuditResult[]> {
  const results: AuditResult[] = [];
  for (const root of roots) {
    try {
      const cwd = resolve(repoRoot, root);
      await access(resolve(cwd, 'package-lock.json'));
      let stdout: string;
      let exitCode = 0;
      try {
        ({ stdout } = await run('npm', ['audit', '--json', '--package-lock-only', '--include=dev', '--include=optional', '--include=peer', '--fetch-retries=1', '--fetch-timeout=20000'], {
          cwd, timeout: 55_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
        }));
      } catch (error: any) {
        if (error.killed || ![0, 1].includes(error.code)) throw error;
        stdout = error.stdout;
        exitCode = error.code;
      }
      const report = JSON.parse(stdout);
      const counts = report.metadata?.vulnerabilities;
      if (report.error || !counts || ![...severities, 'total'].every(key => Number.isInteger(counts[key]) && counts[key] >= 0)) {
        throw new Error(report.error?.summary || 'npm returned an incomplete audit report');
      }
      if (exitCode !== 0 && counts.total === 0) throw new Error('npm failed without reporting vulnerability counts');
      results.push({ root, status: counts.total ? 'vulnerable' : 'clean', counts, report });
    } catch (error: any) {
      results.push({ root, status: 'error', error: error.message || String(error) });
    }
  }
  return results;
}

export interface AuditSession {
  id: string;
  status: string;
  assistant?: { handle?: string };
  project?: { handle?: string };
  file_path?: string;
  last_seen_at?: string;
}

/** Prefer conversation activity over periodic presence heartbeats. Never target another project/provider. */
export async function selectAuditRecipient(sessions: AuditSession[], inspect = inspectConversationActivity, project = 'khef'): Promise<AuditSession | undefined> {
  const ranked = await Promise.all(sessions
    .filter(s => s.status === 'active' && s.assistant?.handle === 'codex-cli' && s.project?.handle === project)
    .map(async session => {
      const activity = session.file_path ? await inspect(session.file_path, new Date(), 'America/Chicago') : undefined;
      return { session, activity: Date.parse(activity?.lastActivityAt || '') || 0, seen: Date.parse(session.last_seen_at || '') || 0 };
    }));
  ranked.sort((a, b) => b.activity - a.activity || b.seen - a.seen || a.session.id.localeCompare(b.session.id));
  return ranked[0]?.session;
}

export async function runAudit(project: 'khef' | 'khef-editor'): Promise<void> {
  const khefRoot = resolve(__dirname, '../../../..');
  const editor = project === 'khef-editor';
  const repoRoot = editor ? resolve(khefRoot, '../khef-editor') : khefRoot;
  const results = await auditRoots(repoRoot, exec, editor ? ['.'] : AUDIT_ROOTS);
  const status = results.some(r => r.status === 'error') ? 'incomplete' : results.some(r => r.status === 'vulnerable') ? 'vulnerable' : 'clean';
  const lines = results.map(r => r.counts
    ? `${r.root}: ${r.counts.total} vulnerabilities (${severities.map(s => `${r.counts![s]} ${s}`).join(', ')})`
    : `${r.root}: SCAN ERROR — ${r.error}`);
  const jobUrl = process.env.KDAG_JOB_ID ? `http://localhost:5174/kdag/jobs/${process.env.KDAG_JOB_ID}` : undefined;
  let notification: Record<string, unknown>;
  try {
    const apiBase = process.env.KHEF_API_URL || `http://localhost:${process.env.PORT || 3201}`;
    const response = await fetch(new URL('/api/active-sessions', apiBase), { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Active sessions lookup failed: ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.sessions)) throw new Error('Missing active sessions array');
    const recipient = await selectAuditRecipient(data.sessions, inspectConversationActivity, project);
    if (recipient) {
      const { deliverLiveMessage } = await import('../../src/services/live-messages');
      const nextAction = status === 'clean'
        ? 'No dependency changes were made by this audit.'
        : 'Load Khef rule fix-and-commit-audit-vulnerabilities. Investigate this report, fix vulnerabilities using the vulns skill, validate and commit the fixes without asking Roger for confirmation. Scan errors must be investigated, not treated as clean.';
      const delivery = await deliverLiveMessage('system:npm-audit', recipient.id,
        `Scheduled ${editor ? 'khef-editor' : 'Khef'} npm audit: ${status}.\n${lines.join('\n')}\n${jobUrl || 'Run manually; no Kdag job URL.'}\n${nextAction}`,
        { senderLabel: 'kdag:npm-audit' });
      notification = { session_id: recipient.id, delivery };
    } else {
      notification = { skipped: `no_active_${project}_codex_session` };
    }
  } catch (error: any) {
    notification = { error: error.message || String(error) };
  }
  const output = JSON.stringify({ project, audited_at: new Date().toISOString(), status, results, notification }, null, 2);
  // Kdag retains stderr for a failed code step; keep the complete report there too.
  const exitCode = status === 'incomplete' || notification.error ? 1 : 0;
  if (exitCode) process.stderr.write(output + '\n');
  // The live-message client holds Redis connections; exit only once the report is flushed.
  process.stdout.write(output + '\n', () => process.exit(exitCode));
}

if (require.main === module) runAudit('khef').catch(error => {
  console.error(error);
  process.exit(1);
});
