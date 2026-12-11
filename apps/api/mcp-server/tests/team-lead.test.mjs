import test from 'node:test';
import assert from 'node:assert/strict';
import { handleTool } from '../build/tools/session-teams.js';
import { formatActiveSessionsList, formatCurrentSession } from '../build/formatters/active-sessions.js';
import { formatSyncedSession } from '../build/formatters/sessions.js';

test('MCP can assign and clear a team lead and identify the teams a session leads', async () => {
  const team = { id: 't1', name: 'Review', lead_session_id: null };
  const client = {
    async updateSessionTeam(id, data) {
      assert.equal(id, team.id);
      team.lead_session_id = data.lead_session_id;
      return { team };
    },
    async listSessionTeams() { return { teams: [team] }; },
    async getSessionTeam() { return { team, members: [{ session_id: 's1', nickname: 'reviewer' }] }; },
  };
  const call = async (name, args) => (await handleTool(name, args, client, {})).content[0].text;
  assert.match(await call('update_session_team', { team_id: 't1', lead_session_id: 's1' }), /Lead: s1/);
  assert.match(await call('get_session_team', { team_id: 't1' }), /Team lead/);
  assert.match(await call('list_session_teams', {}), /Lead: s1/);
  const session = { id: 's1', led_teams: [team, { id: 't2', name: 'Build' }] };
  for (const text of [formatActiveSessionsList({ sessions: [session] }), formatCurrentSession({ session }), formatSyncedSession({ session })]) {
    assert.match(text, /Leads: Review \(t1\), Build \(t2\)/);
  }
  assert.match(await call('update_session_team', { team_id: 't1', lead_session_id: null }), /Lead: None/);
});
