import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleTool as team,
  tools as teamTools,
} from '../build/tools/session-teams.js';
import {
  handleTool as collections,
  tools as collectionTools,
} from '../build/tools/collections.js';

const owner = { kind: 'team', id: 'owner', name: 'Search & Discovery' };
test('Team Space search forwards filters/mode/page and preserves API ordering, paths, homes and URLs', async () => {
  const result = await team(
    'search_team_space',
    {
      team_id: 'team',
      q: 'expiry',
      mode: 'hybrid',
      project_ids: ['project'],
      limit: 5,
      offset: 10,
    },
    {
      unifiedSearch: async (options) => {
        assert.deepEqual(options, {
          q: 'expiry',
          teamId: 'team',
          project: undefined,
          projectIds: ['project'],
          mode: 'hybrid',
          backends: 'memories,collections',
          limit: 5,
          offset: 10,
        });
        return {
          collections: [
            {
              id: 'collection',
              name: 'Playbook',
              home: owner,
              url: '/collections/collection',
            },
          ],
          memories: [
            {
              id: 'strong',
              title: 'Strong linked evidence',
              path: 'Search & Discovery › Project › Playbook',
            },
            {
              id: 'owned',
              title: 'Weaker owned evidence',
              path: 'Search & Discovery › Owned',
            },
          ],
          meta: {
            query: 'expiry',
            team_id: 'team',
            memory_search_meta: {
              degraded: true,
              reason: 'semantic_unavailable',
            },
            memory_pagination: { total_count: 2, has_more: false },
          },
        };
      },
    },
    {},
  );
  const text = result.content[0].text;
  assert.ok(text.indexOf('Strong linked') < text.indexOf('Weaker owned'));
  assert.match(text, /Home: team — Search & Discovery/);
  assert.match(text, /http:\/\/localhost:5174\/collections\/collection/);
  assert.match(text, /Search & Discovery › Project › Playbook/);
  assert.match(text, /Degraded: semantic_unavailable/);
});
test('collection tools accept a team home and infer the owner when given only a collection UUID', async () => {
  assert.ok(
    collectionTools.find((tool) => tool.name === 'create_collection')
      .inputSchema.oneOf,
  );
  let created;
  await collections(
    'create_collection',
    { team_id: 'owner', handle: 'playbook', name: 'Playbook' },
    {
      createCollection: async (home, handle, name) => {
        created = { home, handle, name };
        return {
          collection: {
            id: 'new',
            name,
            handle,
            team_id: 'owner',
            home: owner,
          },
        };
      },
    },
    {},
  );
  assert.deepEqual(created, {
    home: 'team:owner',
    handle: 'playbook',
    name: 'Playbook',
  });
  const result = await collections(
    'get_collection',
    { collection_id: 'new' },
    {
      resolveCollectionHome: async (id) => {
        assert.equal(id, 'new');
        return 'team:owner';
      },
      getCollection: async (home, id) => {
        assert.equal(home, 'team:owner');
        return {
          collection: { id, name: 'Playbook', home: owner, team_id: 'owner' },
        };
      },
    },
    {},
  );
  assert.match(result.content[0].text, /Home: team — Search & Discovery/);
  await assert.rejects(
    collections('create_collection', { team_id: 't', project_id: 'p' }, {}, {}),
    /exactly one/,
  );
});
test('team association tools preserve ownership language and team detail retains independent lead metadata', async () => {
  const calls = [];
  for (const name of ['link_team_collection', 'unlink_team_collection']) {
    const result = await team(
      name,
      { team_id: 't', collection_id: 'c' },
      {
        linkTeamCollection: async (...args) => calls.push(['link', ...args]),
        unlinkTeamCollection: async (...args) =>
          calls.push(['unlink', ...args]),
      },
      {},
    );
    assert.match(result.content[0].text, /home/);
  }
  assert.deepEqual(calls, [
    ['link', 't', 'c'],
    ['unlink', 't', 'c'],
  ]);
  assert.ok(teamTools.find((tool) => tool.name === 'search_team_space'));
  const detail = await team(
    'get_session_team',
    { team_id: 't' },
    {
      getSessionTeam: async () => ({
        team: { id: 't', name: 'Search', lead_session_id: 'lead' },
        members: [],
        collections: [
          {
            id: 'c',
            name: 'Playbook',
            home: owner,
            url: '/collections/c',
            relationship: 'owned',
            memory_count: 0,
          },
        ],
      }),
    },
    {},
  );
  assert.match(detail.content[0].text, /Lead: lead/);
  assert.match(detail.content[0].text, /Team Space/);
  assert.match(
    detail.content[0].text,
    /http:\/\/localhost:5174\/collections\/c/,
  );
});

test('client rejects an older API that ignores the requested team scope', async () => {
  const { KhefClient } = await import('../build/clients/khef-client.js');
  const client = new KhefClient('http://fixture');
  client.request = async () => ({ memories: [{ id: 'global' }], meta: {} });
  await assert.rejects(client.unifiedSearch({ q: 'search', teamId: 'team' }), /did not confirm Team Space scope/);
  client.request = async () => ({ memories: [], meta: { team_id: 'team' } });
  assert.equal((await client.unifiedSearch({ q: 'search', teamId: 'team' })).meta.team_id, 'team');
});
