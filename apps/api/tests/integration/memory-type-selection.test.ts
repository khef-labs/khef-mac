import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
import projectMemoryRoutes from '../../src/routes/project-memories';

// Own fixtures only: safe to run without the global database reset.
describe('Explicit memory type selection', () => {
  let app: FastifyInstance;
  let client: Client;
  const projectId = randomUUID();
  const parentId = randomUUID();
  const childId = randomUUID();
  const rootId = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  const parent = `selection-parent-${suffix}`;
  const child = `selection-child-${suffix}`;
  const root = `selection-root-${suffix}`;
  const url = `/api/projects/${projectId}/memories`;
  let sequence = 0;
  const payload = (type = root, extra = {}) => ({
    handle: `selection-${++sequence}`, title: `Selection ${sequence}`,
    content: 'Original content', type, ...extra,
  });

  beforeAll(async () => {
    client = new Client({connectionString: TEST_DATABASE_URL});
    await client.connect();
    await client.query('INSERT INTO projects (id, handle, name, display_name) VALUES ($1,$2,$3,$3)', [projectId, `selection-${suffix}`, 'Type selection fixture']);
    await client.query('INSERT INTO memory_types (id, name, is_parent_type) VALUES ($1,$2,true),($3,$4,false)', [parentId, parent, rootId, root]);
    await client.query('INSERT INTO memory_types (id, name, parent_id) VALUES ($1,$2,$3)', [childId, child, parentId]);
    for (const id of [rootId, parentId]) {
      await client.query("INSERT INTO memory_type_statuses (memory_type_id, status_value, sort_order) VALUES ($1,'active',0)", [id]);
    }
    app = Fastify();
    app.register(projectMemoryRoutes, {prefix: '/api/projects/:projectId/memories'});
  });
  afterAll(async () => {
    await app?.close();
    if (client) {
      await client.query('DELETE FROM projects WHERE id=$1', [projectId]);
      await client.query('DELETE FROM memory_types WHERE id=ANY($1)', [[childId, rootId]]);
      await client.query('DELETE FROM memory_types WHERE id=$1', [parentId]);
      await client.end();
    }
  });

  it.each([undefined, null, ''])('POST rejects a nested-only name without a parent (%s)', async parent_type => {
    const body = payload(child, {parent_type});
    const res = await app.inject({method:'POST', url, payload: body});
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain('parent_type');
    const saved = await client.query('SELECT id FROM memories WHERE project_id=$1 AND handle=$2', [projectId,body.handle]);
    expect(saved.rows).toHaveLength(0);
  });

  it('POST accepts an explicit child and rejects the wrong parent', async () => {
    const accepted = await app.inject({method:'POST',url,payload:payload(child,{parent_type:parent})});
    expect(accepted.statusCode).toBe(201);
    const saved = await client.query('SELECT memory_type_id FROM memories WHERE id=$1',[accepted.json().memory.id]);
    expect(saved.rows[0].memory_type_id).toBe(childId);
    const rejected = await app.inject({method:'POST',url,payload:payload(child,{parent_type:root})});
    expect(rejected.statusCode).toBe(404);
  });

  it('prefers the standalone namespace even when a child shares its name', async () => {
    const duplicateId = randomUUID();
    await client.query('INSERT INTO memory_types (id,name,parent_id) VALUES ($1,$2,$3)', [duplicateId,root,parentId]);
    try {
      const res = await app.inject({method:'POST',url,payload:payload()});
      expect(res.statusCode).toBe(201);
      const saved = await client.query('SELECT memory_type_id FROM memories WHERE id=$1',[res.json().memory.id]);
      expect(saved.rows[0].memory_type_id).toBe(rootId);
    } finally { await client.query('DELETE FROM memory_types WHERE id=$1',[duplicateId]); }
  });

  it.each(['PUT','PATCH'] as const)('%s returns 404 and rolls back other changes for an unqualified child', async method => {
    const created = await app.inject({method:'POST',url,payload:payload()});
    expect(created.statusCode).toBe(201);
    const id = created.json().memory.id;
    const rejected = await app.inject({method,url:`${url}/${id}`,payload:{title:'Changed title', content:'Changed content',type:child}});
    expect(rejected.statusCode).toBe(404);
    const saved = await client.query('SELECT title,content,memory_type_id FROM memories WHERE id=$1',[id]);
    expect(saved.rows[0].content).toBe('Original content');
    expect(saved.rows[0].memory_type_id).toBe(rootId);
    expect(saved.rows[0].title).not.toBe('Changed title');
    const accepted = await app.inject({method,url:`${url}/${id}`,payload:{title:`Explicit child ${method}`,content:'Updated',type:child,parent_type:parent}});
    expect(accepted.statusCode).toBe(200);
    const changed = await client.query('SELECT memory_type_id FROM memories WHERE id=$1',[id]);
    expect(changed.rows[0].memory_type_id).toBe(childId);
  });

  it('POST returns 404 for an unknown standalone type', async () => {
    const res=await app.inject({method:'POST',url,payload:payload(`missing-${suffix}`)});
    expect(res.statusCode).toBe(404);
  });
});
