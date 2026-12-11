import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import artifactRoutes from '../../src/routes/artifacts';
import projectRoutes from '../../src/routes/projects';

describe('Artifact Import API', () => {
  let app: FastifyInstance;
  let client: Client;
  let testProjectId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(artifactRoutes, { prefix: '/api/artifacts' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');

    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Project', handle: 'test-project' },
    });
    testProjectId = JSON.parse(projectRes.body).project.id;
  });

  it('imports a static document as a reference memory with converted markdown in explicit auto mode', async () => {
    const html = '<!DOCTYPE html><html><head><title>Status Report</title></head><body><h1>Q3 Status</h1><p>All green.</p></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId, mode: 'auto' },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.verdict).toBe('document');
    expect(body.memory.type).toBe('reference');

    const memRes = await client.query('SELECT content FROM memories WHERE id = $1', [body.memory.id]);
    expect(memRes.rows[0].content).toContain('# Q3 Status');
    expect(memRes.rows[0].content).toContain('All green.');
  });

  it('imports an interactive artifact as a canvas/widget memory with raw HTML preserved', async () => {
    const html = '<!DOCTYPE html><html><head><title>Timer</title></head><body><canvas id="c"></canvas><script>setInterval(function(){}, 1000);</script></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.verdict).toBe('interactive');
    expect(body.memory.type).toBe('widget');

    const memRes = await client.query('SELECT content FROM memories WHERE id = $1', [body.memory.id]);
    expect(memRes.rows[0].content).toBe(html);
  });

  it('sets external-source-* metadata including the provided source_url', async () => {
    const html = '<!DOCTYPE html><html><head><title>Doc</title></head><body><p>Text.</p></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId, source_url: 'https://claude.ai/artifact/abc123' },
    });

    const body = JSON.parse(res.body);
    const metaRes = await client.query(
      `SELECT m.field, mm.value FROM memory_metadata mm
       JOIN metadata m ON m.id = mm.metadata_id
       WHERE mm.memory_id = $1 ORDER BY m.field`,
      [body.memory.id]
    );
    const values = Object.fromEntries(metaRes.rows.map((r: any) => [r.field, r.value]));
    expect(values['external-source-type']).toBe('claude-artifact');
    expect(values['external-source-url']).toBe('https://claude.ai/artifact/abc123');
    expect(values['external-source-last-synced-at']).toBeTruthy();
  });

  it('stores explicit Claude Doc identity and preserves its HTML fragment verbatim', async () => {
    const html = '<h1>Internet Domains</h1>\n<p>Text &amp; entities.</p>\n';
    const res = await app.inject({method:'POST',url:'/api/artifacts/import',payload:{html,project_id:testProjectId,source_type:'claude-doc'}});
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.memory.type).toBe('widget');
    expect((await client.query('SELECT content FROM memories WHERE id=$1',[body.memory.id])).rows[0].content).toBe(html);
    const metadata = await client.query("SELECT mm.value FROM memory_metadata mm JOIN metadata m ON m.id=mm.metadata_id WHERE mm.memory_id=$1 AND m.field='external-source-type'",[body.memory.id]);
    expect(metadata.rows[0].value).toBe('claude-doc');
  });

  it.each(['unknown',123,null])('rejects invalid source_type %s without creating a memory', async source_type => {
    const res = await app.inject({method:'POST',url:'/api/artifacts/import',payload:{html:'<p>Text</p>',project_id:testProjectId,source_type}});
    expect(res.statusCode).toBe(400);
    expect((await client.query('SELECT id FROM memories WHERE project_id=$1',[testProjectId])).rows).toHaveLength(0);
  });

  it('omits external-source-url metadata when source_url is not provided', async () => {
    const html = '<!DOCTYPE html><html><head><title>Doc</title></head><body><p>Text.</p></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId },
    });

    const body = JSON.parse(res.body);
    const metaRes = await client.query(
      `SELECT m.field FROM memory_metadata mm
       JOIN metadata m ON m.id = mm.metadata_id
       WHERE mm.memory_id = $1 AND m.field = 'external-source-url'`,
      [body.memory.id]
    );
    expect(metaRes.rows.length).toBe(0);
  });

  it.each([undefined,'html'])('preserves HTML regardless of classifier verdict with mode %s and returns the effective verdict', async mode => {
    const html = '<!DOCTYPE html><html><head><title>Doc</title></head><body><p>Plain static text.</p></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId, mode },
    });

    const body = JSON.parse(res.body);
    expect(body.memory.type).toBe('widget');
    // Regression: the route previously returned classification.verdict
    // (the raw classifier output, "document" here) instead of the effective
    // verdict actually used to create the memory ("interactive"), producing
    // a contradictory response — a widget memory but verdict: "document".
    expect(body.verdict).toBe('interactive');
    expect(body.classification.verdict).toBe('document');
    // Round-2 regression: confidence/reasons must stay nested under
    // classification (the raw result), never mixed at the top level with
    // the effective verdict — a forced mode:"html" pairing verdict:
    // "interactive" with confidence:0.95/reasons:["no script content
    // found"] at the top level would be self-contradictory.
    expect(body.confidence).toBeUndefined();
    expect(body.reasons).toBeUndefined();
    expect(body.classification.confidence).toBeGreaterThan(0);
    expect(Array.isArray(body.classification.reasons)).toBe(true);
    const memRes = await client.query('SELECT content FROM memories WHERE id = $1', [body.memory.id]);
    expect(memRes.rows[0].content).toBe(html);
  });

  it('respects an explicit mode override to force markdown regardless of classifier verdict, and returns the EFFECTIVE verdict', async () => {
    const html = '<!DOCTYPE html><html><head><title>Interactive Thing</title></head><body><canvas></canvas><p>Some text.</p></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId, mode: 'markdown' },
    });

    const body = JSON.parse(res.body);
    expect(body.memory.type).toBe('reference');
    expect(body.verdict).toBe('document');
    expect(body.classification.verdict).toBe('interactive');
    const memRes = await client.query('SELECT content FROM memories WHERE id = $1', [body.memory.id]);
    expect(memRes.rows[0].content).toContain('Some text.');
    expect(memRes.rows[0].content).not.toContain('<canvas>');
  });

  it('returns 400 (not 500) for a JSON null body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      headers: { 'content-type': 'application/json' },
      payload: 'null',
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for an invalid mode value instead of silently falling through to html', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html: '<p>Text</p>', project_id: testProjectId, mode: 'bogus' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for non-string source_url/handle/title, and for non-array tags', async () => {
    const base = { html: '<p>Text</p>', project_id: testProjectId };
    for (const bad of [
      { ...base, source_url: 123 },
      { ...base, handle: 123 },
      { ...base, title: 123 },
      { ...base, tags: 'not-an-array' },
      { ...base, tags: [123] },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/artifacts/import', payload: bad });
      expect(res.statusCode).toBe(400);
    }
  });

  it('accepts an artifact well over Fastify default 1 MiB body limit (up to the configured max)', async () => {
    const padding = 'x'.repeat(1_200_000); // ~1.2MB, over the 1MiB Fastify default
    const html = `<!DOCTYPE html><html><head><title>Large Doc</title></head><body><p>${padding}</p></body></html>`;

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId },
    });

    expect(res.statusCode).toBe(200);
  });

  it('returns 400 when html is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { project_id: testProjectId },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 (not a created memory) when html is a bare artifact URL rather than HTML', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html: 'https://claude.ai/artifact/2vS5eMUYcua4dye7pq1Jnm', project_id: testProjectId },
    });
    expect(res.statusCode).toBe(400);

    const countRes = await client.query('SELECT COUNT(*) FROM memories WHERE project_id = $1', [testProjectId]);
    expect(Number(countRes.rows[0].count)).toBe(0);
  });

  it('returns 400 when html is a bare artifact ID', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html: '2vS5eMUYcua4dye7pq1Jnm', project_id: testProjectId },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when html is plain prose with no HTML tags', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html: 'just some plain text, not html at all', project_id: testProjectId },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 when project_id does not resolve', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html: '<p>x</p>', project_id: 'nonexistent-project-handle' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('falls back to a generated handle instead of 400ing when the title slugifies to empty (non-ASCII-only title)', async () => {
    const html = '<!DOCTYPE html><html><head><title>日本語</title></head><body><p>Text.</p></body></html>';

    const res = await app.inject({
      method: 'POST',
      url: '/api/artifacts/import',
      payload: { html, project_id: testProjectId },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.memory.handle).toMatch(/^imported-artifact-/);
  });

  it('keeps duplicate-title suffixing within the 200-char DB column even when the base title is at the cap', async () => {
    const longTitle = 'T'.repeat(200);
    const html1 = `<!DOCTYPE html><html><head><title>${longTitle}</title></head><body><p>One.</p></body></html>`;
    const html2 = `<!DOCTYPE html><html><head><title>${longTitle}</title></head><body><p>Two.</p></body></html>`;

    const res1 = await app.inject({ method: 'POST', url: '/api/artifacts/import', payload: { html: html1, project_id: testProjectId } });
    const res2 = await app.inject({ method: 'POST', url: '/api/artifacts/import', payload: { html: html2, project_id: testProjectId } });

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    const body2 = JSON.parse(res2.body);
    expect(body2.memory.title.length).toBeLessThanOrEqual(200);
    expect(body2.memory.title).not.toBe(JSON.parse(res1.body).memory.title);
  });
});
