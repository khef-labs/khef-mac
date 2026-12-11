import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../setup';
import sessionTeamRoutes from '../../src/routes/session-teams';
import sessionSearchRoutes from '../../src/routes/session-search';

process.env.DATABASE_URL = TEST_DATABASE_URL;

it('persists membership-scoped lead assignments and clears them when membership ends', async () => {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  const app = Fastify();
  app.register(sessionTeamRoutes, { prefix: '/api/session-teams' });
  app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
  const teamIds = [randomUUID(), randomUUID()];
  const sessions = [randomUUID(), randomUUID()];
  const [a, b] = teamIds;
  const [first, successor] = sessions;
  const patch = (team: string, lead: string | null) => app.inject({
    method: 'PATCH', url: '/api/session-teams/' + team, payload: { lead_session_id: lead },
  });
  const readLead = async (team: string) =>
    (await app.inject({ method: 'GET', url: '/api/session-teams/' + team })).json().team.lead_session_id;
  try {
    for (const id of sessions) {
      await client.query(`INSERT INTO sessions (id, assistant_id, file_path)
        SELECT $1, id, $2 FROM assistants WHERE handle='claude-code'`, [id, '/fixture/' + id]);
    }
    for (const team of teamIds) {
      await client.query('INSERT INTO session_teams (id, name) VALUES ($1,$2)', [team, 'Team ' + team]);
      await client.query('INSERT INTO session_team_members (team_id, session_id) VALUES ($1,$2)', [team, first]);
      expect(await readLead(team)).toBeNull();
      expect((await patch(team, first)).statusCode).toBe(200);
    }
    const details = await app.inject({ method: 'GET', url: '/api/sessions/' + first });
    expect(details.json().session.led_teams.map((t: { id: string }) => t.id).sort()).toEqual([...teamIds].sort());
    expect((await patch(a, successor)).statusCode).toBe(409);
    expect(await readLead(a)).toBe(first);
    await client.query('INSERT INTO session_team_members (team_id, session_id) VALUES ($1,$2)', [a, successor]);
    expect((await patch(a, successor)).statusCode).toBe(200);
    expect(await readLead(a)).toBe(successor);
    expect(await readLead(b)).toBe(first);
    expect((await patch(a, null)).statusCode).toBe(200);
    expect(await readLead(a)).toBeNull();
    await patch(a, successor);
    expect((await app.inject({ method: 'DELETE', url: `/api/session-teams/${a}/members/${successor}` })).statusCode).toBe(204);
    expect(await readLead(a)).toBeNull();
    await client.query('DELETE FROM sessions WHERE id=$1', [first]);
    expect(await readLead(b)).toBeNull();
  } finally {
    await client.query('DELETE FROM session_teams WHERE id=ANY($1::uuid[])', [teamIds]);
    await client.query('DELETE FROM sessions WHERE id=ANY($1::text[])', [sessions]);
    await client.end();
    await app.close();
  }
});
