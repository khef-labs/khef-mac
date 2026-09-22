import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import crypto from 'node:crypto';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';
import projectRoutes from '../../src/routes/projects';
import { computeContextBudget, extractImports } from '../../src/services/context-budget';

// Context budget: sizes the inputs that fill a session's baseline context from
// the project path and the user config root, plus the MCP tools manifest, and
// reports the residual against the measured baseline. These tests build a temp
// project and user root with the hazards the plan calls out: a symlink that
// escapes the roots, a missing @import, an oversized file that trips the byte
// cap, and a missing manifest.

const TEMP: string[] = [];
function tmpdir(label: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `ctx-budget-${label}-`));
  TEMP.push(d);
  return d;
}
function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** A project + user root with the usual khef layout. */
function buildFixture() {
  const project = tmpdir('project');
  const user = tmpdir('user');
  const sharedUser = tmpdir('shared-user');
  const outside = tmpdir('outside');

  write(path.join(project, 'CLAUDE.md'), '# Project\n\nSome guidance.\n\n@./CLAUDE.local.md\n\n```\n@./ignored-in-fence.md\n```\n\ncontact me@example.com\n');
  write(path.join(project, 'CLAUDE.local.md'), '@./.khef-rules/_index.md\n\n@./.khef-knowledge/_index.md\n\n@./missing.md\n');
  write(path.join(project, '.khef-rules', '_index.md'), '@./rule-a.md\n@./rule-b.md\n@./escape.md\n');
  write(path.join(project, '.khef-rules', 'rule-a.md'), 'A'.repeat(400));
  write(path.join(project, '.khef-rules', 'rule-b.md'), 'B'.repeat(600));
  write(path.join(project, '.khef-knowledge', '_index.md'), '@./context/_index.md\n');
  write(path.join(project, '.khef-knowledge', 'context', '_index.md'), '@./ctx-one.md\n');
  write(path.join(project, '.khef-knowledge', 'context', 'ctx-one.md'), 'K'.repeat(2000));
  write(path.join(outside, 'secret.md'), 'S'.repeat(5000));
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(project, '.khef-rules', 'escape.md'));

  write(path.join(user, 'CLAUDE.md'), `# User\n\n@${path.join(sharedUser, 'KF-GLOSSARY.md')}\n@./rules/_index.md\n`);
  write(path.join(sharedUser, 'KF-GLOSSARY.md'), 'G'.repeat(300));
  write(path.join(user, 'rules', '_index.md'), '@./user-rule.md\n');
  write(path.join(user, 'rules', 'user-rule.md'), 'U'.repeat(250));
  write(path.join(user, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: This skill should be used when the user says alpha.\n---\n\n# Alpha\n\n' + 'body'.repeat(500));
  write(path.join(user, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: Beta things.\n---\nbody');

  const manifest = path.join(tmpdir('manifest'), 'tools-manifest.json');
  write(manifest, JSON.stringify({ version: 1, generated_at: '2026-09-08T22:00:00.000Z', sha256: 'abc123', tool_count: 3, total_bytes: 4000, tools: [] }));

  return { project, user, sharedUser, outside, manifest };
}

afterAll(() => {
  for (const d of TEMP.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('extractImports', () => {
  it('finds @path imports outside code fences and ignores email-like tokens', () => {
    const imports = extractImports('intro @./a.md and @~/x/y.md\n```\n@./fenced.md\n```\nmail me@example.com\n@/abs/z.md\n');
    expect(imports).toEqual(['./a.md', '~/x/y.md', '/abs/z.md']);
  });
});

describe('computeContextBudget', () => {
  it('sizes the chain by category, follows imports within the roots, and reports hazards per row', async () => {
    const fx = buildFixture();
    const budget = await computeContextBudget({
      projectPath: fx.project,
      userRoot: fx.user,
      sharedUserRoot: fx.sharedUser,
      baselineTokens: 10000,
      baselineAt: new Date('2026-09-08T20:00:00.000Z'),
      manifestPath: fx.manifest,
    });

    const byKey = Object.fromEntries(budget.estimates.map((r) => [r.key, r]));

    // rules: rule-a + rule-b + user-rule + the two _index.md files; escape.md skipped.
    expect(byKey.rules.files).toBe(5);
    expect(byKey.rules.chars).toBe(400 + 600 + 250 + fs.statSync(path.join(fx.project, '.khef-rules', '_index.md')).size + fs.statSync(path.join(fx.user, 'rules', '_index.md')).size);
    expect(byKey.rules.status).toBe('ok');

    // knowledge: two index files + ctx-one.
    expect(byKey.knowledge.files).toBe(3);
    expect(byKey.knowledge.chars).toBeGreaterThanOrEqual(2000);

    expect(byKey.glossary.files).toBe(1);
    expect(byKey.glossary.chars).toBe(300);

    // chain row carries the hazards: the missing import and the escaping symlink.
    expect(byKey.claude_md_chain.files).toBe(3); // CLAUDE.md, CLAUDE.local.md, user CLAUDE.md
    expect(byKey.claude_md_chain.status).toBe('partial');
    expect(byKey.claude_md_chain.error).toMatch(/missing import \.\/missing\.md/);
    expect(byKey.claude_md_chain.error).toMatch(/escape\.md: resolves outside the allowed roots/);
    // Nothing from outside the roots was counted anywhere.
    for (const row of budget.estimates) {
      for (const f of row.top_files ?? []) expect(f.path.startsWith(fx.outside)).toBe(false);
    }

    // skills: name + description only, not the body.
    expect(byKey.skills.files).toBe(2);
    expect(byKey.skills.chars).toBe('alpha: This skill should be used when the user says alpha.'.length + 'beta: Beta things.'.length);

    // Without a measured shared prefix the provider row is unavailable and the
    // provider prompt stays in the unsized list.
    expect(byKey.provider_prefix.status).toBe('unavailable');
    expect(byKey.provider_prefix.source).toBe('measured');
    expect(budget.unavailable).toContain('provider_system_prompt');

    // manifest row and metadata.
    expect(byKey.mcp_tools.status).toBe('ok');
    expect(byKey.mcp_tools.chars).toBe(4000);
    expect(byKey.mcp_tools.est_tokens).toBe(1000);
    expect(byKey.mcp_tools.files).toBe(3);
    expect(budget.manifest?.sha256).toBe('abc123');

    // Sorted largest first; totals and residual are consistent.
    const tokens = budget.estimates.map((r) => r.est_tokens);
    expect([...tokens].sort((a, b) => b - a)).toEqual(tokens);
    const sum = budget.estimates.filter((r) => r.status !== 'unavailable').reduce((s, r) => s + r.est_tokens, 0);
    expect(budget.estimated_tokens).toBe(sum);
    expect(budget.residual_tokens).toBe(10000 - sum);
    expect(budget.baseline).toEqual({ tokens: 10000, measured_at: '2026-09-08T20:00:00.000Z' });
    expect(budget.unavailable).toContain('provider_system_prompt');
  });

  it('marks a row partial when the byte cap is hit and keeps the rest of the response', async () => {
    const fx = buildFixture();
    const budget = await computeContextBudget({
      projectPath: fx.project,
      userRoot: fx.user,
      baselineTokens: null,
      baselineAt: null,
      manifestPath: fx.manifest,
      maxBytesPerRow: 1500, // knowledge's 2000-char file cannot fit
    });
    const byKey = Object.fromEntries(budget.estimates.map((r) => [r.key, r]));
    expect(byKey.knowledge.status).toBe('partial');
    expect(byKey.knowledge.error).toMatch(/cap reached/);
    expect(byKey.knowledge.chars).toBeLessThanOrEqual(1500);
    expect(byKey.mcp_tools.status).toBe('ok');
    expect(budget.baseline.tokens).toBeNull();
    expect(budget.residual_tokens).toBeNull();
  });

  it('reports the tool-schema row as unavailable with a build hint when the manifest is missing, never as zero', async () => {
    const fx = buildFixture();
    const budget = await computeContextBudget({
      projectPath: fx.project,
      userRoot: fx.user,
      baselineTokens: 10000,
      baselineAt: null,
      manifestPath: path.join(fx.project, 'nope', 'tools-manifest.json'),
    });
    const row = budget.estimates.find((r) => r.key === 'mcp_tools')!;
    expect(row.status).toBe('unavailable');
    expect(row.error).toMatch(/run npm run mcp:build/);
    expect(budget.manifest).toBeNull();
    // Unavailable rows are excluded from the estimate, so the residual grows by the missing amount.
    expect(budget.estimated_tokens).toBe(budget.estimates.filter((r) => r.status !== 'unavailable').reduce((s, r) => s + r.est_tokens, 0));
  });

  it('reports the measured shared prefix as its own row and drops the provider prompt from the unsized list', async () => {
    const fx = buildFixture();
    const budget = await computeContextBudget({
      projectPath: fx.project,
      userRoot: fx.user,
      baselineTokens: 10000,
      baselineAt: null,
      baselineSharedTokens: 2600,
      manifestPath: fx.manifest,
    });
    const row = budget.estimates.find((r) => r.key === 'provider_prefix')!;
    expect(row.status).toBe('ok');
    expect(row.source).toBe('measured');
    expect(row.est_tokens).toBe(2600);
    expect(row.chars).toBe(0);
    expect(budget.unavailable).not.toContain('provider_system_prompt');
    // Measured rows count as explained, so the residual shrinks by the prefix.
    const others = budget.estimates.filter((r) => r.key !== 'provider_prefix' && r.status !== 'unavailable').reduce((s, r) => s + r.est_tokens, 0);
    expect(budget.estimated_tokens).toBe(others + 2600);
    expect(budget.residual_tokens).toBe(10000 - others - 2600);
  });

  it('returns a negative residual as is when estimates exceed the measured baseline', async () => {
    const fx = buildFixture();
    const budget = await computeContextBudget({
      projectPath: fx.project,
      userRoot: fx.user,
      baselineTokens: 10,
      baselineAt: null,
      manifestPath: fx.manifest,
    });
    expect(budget.residual_tokens).toBeLessThan(0);
  });

  it('copes with a session that has no project and a user root that does not exist', async () => {
    const budget = await computeContextBudget({
      projectPath: null,
      userRoot: path.join(tmpdir('nouser'), 'absent'),
      baselineTokens: null,
      baselineAt: null,
      manifestPath: '/nonexistent/manifest.json',
    });
    expect(budget.roots).toEqual({ project: null, user: null });
    expect(budget.estimates.every((r) => r.key === 'mcp_tools' ? r.status === 'unavailable' : r.chars === 0)).toBe(true);
  });
});

describe('GET /api/sessions/:id/context-budget', () => {
  let app: FastifyInstance;
  let projectApp: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let projectId: string;
  const sessionId = crypto.randomUUID();
  const extraSessionIds: string[] = [];
  let fx: ReturnType<typeof buildFixture>;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;

    fx = buildFixture();
    process.env.KHEF_MCP_MANIFEST_PATH = fx.manifest;
    const p = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path) VALUES ('Ctx Budget Test', 'ctx-budget-test', 'Ctx Budget Test', $1) RETURNING id`,
      [fx.project]
    );
    projectId = p.rows[0].id;
    await client.query(
      `INSERT INTO sessions (id, assistant_id, project_id, file_path, context_baseline_tokens, context_baseline_at, context_baseline_shared_tokens)
       VALUES ($1, $2, $3, $4, 166051, '2026-09-07T20:16:02Z', 26445)`,
      [sessionId, assistantId, projectId, '/tmp/ctx-budget-test.jsonl']
    );
    // Two more measured sessions for the project rollup stats, plus one unmeasured.
    for (const [id, tokens, at] of [
      [crypto.randomUUID(), 150000, '2026-09-06T10:00:00Z'],
      [crypto.randomUUID(), 180000, '2026-09-05T10:00:00Z'],
    ] as Array<[string, number, string]>) {
      extraSessionIds.push(id);
      await client.query(
        `INSERT INTO sessions (id, assistant_id, project_id, file_path, context_baseline_tokens, context_baseline_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, assistantId, projectId, `/tmp/ctx-budget-${id}.jsonl`, tokens, at]
      );
    }
    const unmeasured = crypto.randomUUID();
    extraSessionIds.push(unmeasured);
    await client.query(
      `INSERT INTO sessions (id, assistant_id, project_id, file_path) VALUES ($1, $2, $3, $4)`,
      [unmeasured, assistantId, projectId, `/tmp/ctx-budget-${unmeasured}.jsonl`]
    );
    projectApp = Fastify();
    projectApp.register(projectRoutes, { prefix: '/api/projects' });
    await projectApp.ready();
  });

  afterAll(async () => {
    delete process.env.KHEF_MCP_MANIFEST_PATH;
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [[sessionId, ...extraSessionIds]]);
    await projectApp.close();
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await client.end();
    await app.close();
  });

  it('returns the budget for the session with the project path as a root', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/context-budget` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.session_id).toBe(sessionId);
    expect(body.budget.baseline.tokens).toBe(166051);
    expect(body.budget.roots.project).toBe(fs.realpathSync(fx.project));
    expect(body.budget.estimates.find((r: any) => r.key === 'mcp_tools').status).toBe('ok');
    expect(body.budget.estimates.find((r: any) => r.key === 'rules').files).toBeGreaterThan(0);
    expect(body.budget.estimates.find((r: any) => r.key === 'provider_prefix')).toMatchObject({ status: 'ok', est_tokens: 26445 });
  });

  it('GET /api/projects/:projectId/context-budget rolls up the measured sessions of the project', async () => {
    const res = await projectApp.inject({ method: 'GET', url: `/api/projects/${projectId}/context-budget` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.project_id).toBe(projectId);
    // Latest measured session (Sep 7) supplies the baseline and shared prefix.
    expect(body.budget.baseline.tokens).toBe(166051);
    expect(body.budget.estimates.find((r: any) => r.key === 'provider_prefix')).toMatchObject({ status: 'ok', est_tokens: 26445 });
    expect(body.baseline_stats).toEqual({
      sessions_measured: 3,
      latest_session_id: sessionId,
      min: 150000,
      median: 166051,
      max: 180000,
    });
    expect(body.budget.roots.project).toBe(fs.realpathSync(fx.project));
  });

  it('project context budget 404s for an unknown project and reports no measurement for a project without measured sessions', async () => {
    const missing = await projectApp.inject({ method: 'GET', url: `/api/projects/${crypto.randomUUID()}/context-budget` });
    expect(missing.statusCode).toBe(404);

    // projects.path is unique, so the empty project gets its own directory.
    const p = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path) VALUES ('Ctx Budget Empty', 'ctx-budget-empty', 'Ctx Budget Empty', $1) RETURNING id`,
      [tmpdir('empty-project')]
    );
    try {
      const res = await projectApp.inject({ method: 'GET', url: `/api/projects/${p.rows[0].id}/context-budget` });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.baseline_stats.sessions_measured).toBe(0);
      expect(body.budget.baseline.tokens).toBeNull();
      expect(body.budget.residual_tokens).toBeNull();
    } finally {
      await client.query('DELETE FROM projects WHERE id = $1', [p.rows[0].id]);
    }
  });

  it('404s for an unknown session', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${crypto.randomUUID()}/context-budget` });
    expect(res.statusCode).toBe(404);
  });
});
