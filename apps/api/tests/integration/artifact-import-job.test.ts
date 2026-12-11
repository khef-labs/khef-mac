import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
import artifactRoutes from '../../src/routes/artifacts';

let client: Client;
let app: FastifyInstance;
let address: string;
let projectId: string;
let mode: string | undefined;
let sourceType: unknown;
let optionsUnavailable = false;
let requestedContent = false;
const script = fileURLToPath(new URL('../../scripts/kdag/import-artifact.ts', import.meta.url));
const html = ' \n<!DOCTYPE html><html><head><title>Original report</title><style>body {color:red}</style></head><body><h1>"Quoted" report</h1><p>Unicode: résumé. Literal ${value} and `backticks`.</p></body></html>\n ';

beforeAll(async () => {
  client = new Client({connectionString:TEST_DATABASE_URL});
  await client.connect();
  projectId = (await client.query("INSERT INTO projects(name,handle,display_name) VALUES('Artifact job tests','artifact-job-tests','Artifact job tests') RETURNING id")).rows[0].id;
  app = Fastify();
  app.register(artifactRoutes, {prefix:'/api/artifacts'});
  app.get('/api/kdag/job/:id', async (request, reply) => {
    requestedContent = (request.query as {include_content?:string}).include_content === 'true';
    if (optionsUnavailable) return reply.code(503).send({error:'Unavailable'});
    return {inputs: [
      ...(mode === undefined ? [] : [{input_type:'mode', content:requestedContent ? mode : undefined}]),
      ...(sourceType === undefined ? [] : [{input_type:'source_type', content:requestedContent ? sourceType : undefined}]),
    ]};
  });
  address = await app.listen({host:'127.0.0.1',port:0});
});
beforeEach(async () => {
  mode = undefined;
  sourceType = undefined;
  optionsUnavailable = false;
  requestedContent = false;
  await client.query('DELETE FROM memories WHERE project_id=$1', [projectId]);
});
afterAll(async () => {
  await app?.close();
  if (projectId) await client.query('DELETE FROM projects WHERE id=$1', [projectId]);
  await client?.end();
});

function runScript(input: string, withJob = true): Promise<{code:number|null;stdout:string;stderr:string}> {
  return new Promise((resolve,reject) => {
    const env: NodeJS.ProcessEnv = {...process.env, KHEF_API_URL:address, ARTIFACT_IMPORT_PROJECT_ID:projectId};
    delete env.KDAG_JOB_ID;
    if (withJob) env.KDAG_JOB_ID = 'owning-job';
    const child = spawn(process.execPath, ['--import','tsx',script], {env,stdio:['pipe','pipe','pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data',chunk => {stdout += chunk;});
    child.stderr.on('data',chunk => {stderr += chunk;});
    child.on('error',reject);
    child.on('close',code => resolve({code,stdout,stderr}));
    child.stdin.end(input);
  });
}

it.each([undefined,'','auto','html','markdown'])('runs the real code-step script with mode %s', async value => {
  mode = value;
  const result = await runScript(html);
  expect(result.code,result.stderr).toBe(0);
  expect(requestedContent).toBe(true);
  const output = JSON.parse(result.stdout);
  const preservesHtml = !value || value === 'html';
  expect(output.memory_type).toBe(preservesHtml ? 'widget' : 'reference');
  expect(output.classification.verdict).toBe('document');
  expect(output.verdict).toBe(preservesHtml ? 'interactive' : 'document');
  const stored = (await client.query('SELECT content FROM memories WHERE id=$1',[output.memory_id])).rows[0].content;
  if (preservesHtml) expect(stored).toBe(html);
  else {
    expect(stored).toContain('# "Quoted" report');
    expect(stored).not.toContain('<style>');
  }
});

it('forces interactive HTML to Markdown when requested', async () => {
  mode = 'markdown';
  const result = await runScript('<html><head><title>Interactive</title></head><body><h1>Content</h1><button onclick="alert(1)">Go</button></body></html>');
  expect(result.code,result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.memory_type).toBe('reference');
  expect(output.verdict).toBe('document');
  expect(output.classification.verdict).not.toBe('document');
});

it('marks a Claude Docs export through the real script without altering its HTML', async () => {
  sourceType = 'claude-doc';
  const fragment = '<h1>Internet Domains</h1>\n<table><tr><th>Record</th></tr><tr><td>A / AAAA</td></tr></table>\n';
  const result = await runScript(fragment);
  expect(result.code,result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.memory_type).toBe('widget');
  expect((await client.query('SELECT content FROM memories WHERE id=$1',[output.memory_id])).rows[0].content).toBe(fragment);
  const metadata = await client.query("SELECT mm.value FROM memory_metadata mm JOIN metadata m ON m.id=mm.metadata_id WHERE mm.memory_id=$1 AND m.field='external-source-type'",[output.memory_id]);
  expect(metadata.rows[0].value).toBe('claude-doc');
});

it.each(['unknown', 123])('creates no memory for invalid source_type %s', async value => {
  sourceType = value;
  const result = await runScript(html);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain('source_type');
  expect((await client.query('SELECT id FROM memories WHERE project_id=$1',[projectId])).rows).toHaveLength(0);
});

it('preserves HTML by default when invoked directly without an owning job', async () => {
  const result = await runScript(html,false);
  expect(result.code,result.stderr).toBe(0);
  expect(requestedContent).toBe(false);
  expect(JSON.parse(result.stdout).memory_type).toBe('widget');
});

it.each(['bad-mode','unavailable-options'])('creates no memory on %s', async failure => {
  mode = failure === 'bad-mode' ? 'invalid' : 'html';
  optionsUnavailable = failure === 'unavailable-options';
  const result = await runScript(html);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(failure === 'bad-mode' ? 'Invalid import mode' : 'Unable to read import options');
  expect((await client.query('SELECT id FROM memories WHERE project_id=$1',[projectId])).rows).toHaveLength(0);
});
