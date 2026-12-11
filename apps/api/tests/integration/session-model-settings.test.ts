import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import Fastify from 'fastify';
import {Client} from 'pg';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TEST_DATABASE_URL} from '../setup';
process.env.DATABASE_URL = TEST_DATABASE_URL;
vi.mock('../../src/services/summary-embeddings',()=>({reconcileSessionDocsInBackground:()=>{}}));
import {parseClaudeSession,parseCodexSession,upsertSession} from '../../src/services/session-sync';
import sessionRoutes from '../../src/routes/session-search';

const client = new Client({connectionString:TEST_DATABASE_URL});
const app = Fastify();
const directory = mkdtempSync(join(tmpdir(),'session-model-settings-db-'));
const ids = ['settings-test-codex','settings-test-claude'];
beforeAll(async () => {await client.connect();app.register(sessionRoutes,{prefix:'/api/sessions'});await app.ready();});
afterAll(async () => {
  await client.query('DELETE FROM sessions WHERE id=ANY($1::text[])',[ids]);
  await client.end();await app.close();rmSync(directory,{recursive:true,force:true});
});
it.each(['codex-cli','claude-code'])('persists and exposes current model/effort for %s independently of the primary model',async assistant => {
  const codex = assistant === 'codex-cli';
  const id = ids[codex?0:1];
  const path = join(directory,id+'.jsonl');
  const record = (model:string,effort?:string) => codex
    ? {type:'turn_context',payload:{model,effort}}
    : {type:'assistant',effort,message:{model,content:[{type:'text',text:'Hello'}]}};
  const records = [record('old-model','low'),record('old-model','low'),record('latest-model','medium')];
  const assistantId = (await client.query('SELECT id FROM assistants WHERE handle=$1',[assistant])).rows[0].id;
  const parse = codex ? parseCodexSession : parseClaudeSession;
  writeFileSync(path,records.map(r=>JSON.stringify(r)+'\n').join(''));
  const parsed = await parse(path);parsed.sessionId=id;
  await upsertSession(assistantId,parsed,null);
  const row = (await client.query('SELECT model,current_model,reasoning_effort FROM sessions WHERE id=$1',[id])).rows[0];
  expect(row).toEqual({model:'old-model',current_model:'latest-model',reasoning_effort:'medium'});
  const list = await app.inject({method:'GET',url:`/api/sessions?session_ids=${id}&includeHidden=true`});
  expect(list.statusCode).toBe(200);
  expect(list.json().sessions[0]).toMatchObject({current_model:'latest-model',reasoning_effort:'medium'});
  const detail = await app.inject({method:'GET',url:`/api/sessions/${id}`});
  expect(detail.statusCode).toBe(200);
  expect(detail.json().session).toMatchObject({current_model:'latest-model',reasoning_effort:'medium'});
  // A model with no reported effort must clear the old effort in the DB.
  records.push(record('another-model'));
  writeFileSync(path,records.map(r=>JSON.stringify(r)+'\n').join(''));
  const updated = await parse(path);updated.sessionId=id;
  await upsertSession(assistantId,updated,null);
  expect((await client.query('SELECT current_model,reasoning_effort FROM sessions WHERE id=$1',[id])).rows[0]).toEqual({current_model:'another-model',reasoning_effort:null});
});
