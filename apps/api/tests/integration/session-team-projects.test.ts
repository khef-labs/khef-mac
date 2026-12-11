import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionTeamRoutes from '../../src/routes/session-teams';

const suffix = randomUUID().slice(0, 8);
const handles = [`team-project-a-${suffix}`, `team-project-b-${suffix}`];

describe('session team project associations', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectIds: string[];
  const teamIds: string[] = [];

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(sessionTeamRoutes, { prefix: '/api/session-teams' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    projectIds = [];
    for (const [index, handle] of handles.entries()) {
      const result = await client.query<{ id: string }>(
        'INSERT INTO projects (name, handle, display_name) VALUES ($1, $2, $3) RETURNING id',
        [`Team Project ${index}`, handle, `Team Project ${index}`]
      );
      projectIds.push(result.rows[0].id);
    }
  });

  afterAll(async () => {
    await client.query('DELETE FROM session_teams WHERE id = ANY($1::uuid[])', [teamIds]);
    await client.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
    await client.end();
    await app.close();
  });

  it('creates, filters, replaces, and clears multiple associations', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/session-teams',
      payload: { name: 'Multi-project team', description: 'Expanding scope', projects: [handles[0], projectIds[1]] },
    });
    expect(created.statusCode).toBe(201);
    const team = created.json().team;
    teamIds.push(team.id);
    expect(team.projects.map((project: { id: string }) => project.id).sort()).toEqual([...projectIds].sort());
    expect(team.project_id).toBe(projectIds[0]);

    const filtered = await app.inject({ method: 'GET', url: `/api/session-teams?project=${handles[1]}` });
    expect(filtered.json().teams.map((item: { id: string }) => item.id)).toContain(team.id);

    const updated = await app.inject({
      method: 'PATCH', url: `/api/session-teams/${team.id}`,
      payload: { projects: [handles[1]] },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().team.projects.map((project: { id: string }) => project.id)).toEqual([projectIds[1]]);
    expect(updated.json().team.description).toBe('Expanding scope');
    expect((await app.inject({ method: 'GET', url: `/api/session-teams?project=${handles[0]}` })).json().teams)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: team.id })]));

    const cleared = await app.inject({ method: 'PATCH', url: `/api/session-teams/${team.id}`, payload: { projects: [] } });
    expect(cleared.json().team.projects).toEqual([]);
    expect(cleared.json().team.project_id).toBeNull();
  });

  it('accepts the legacy project field and rejects unknown associations', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/session-teams', payload: { name: 'Legacy team', project: handles[0] },
    });
    expect(created.statusCode).toBe(201);
    const team = created.json().team;
    teamIds.push(team.id);
    expect(team.projects.map((project: { id: string }) => project.id)).toEqual([projectIds[0]]);

    const rejected = await app.inject({
      method: 'PATCH', url: `/api/session-teams/${team.id}`, payload: { projects: ['missing-project'] },
    });
    expect(rejected.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/session-teams/${team.id}` })).json().team.projects)
      .toEqual(team.projects);
  });
});
