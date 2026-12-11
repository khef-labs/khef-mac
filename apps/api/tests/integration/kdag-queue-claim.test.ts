import { beforeAll, beforeEach, afterAll, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { fileURLToPath } from 'node:url';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_DATABASE_URL } from '../setup';
process.env.DATABASE_URL = TEST_DATABASE_URL;
import * as database from '../../src/db/client';
import { claimNextQueuedJob, disposeQueueClaim, getQueueState, initJobQueue, recoverInterruptedJobRuns, reserveActiveJob } from '../../src/services/kdag-executor';
vi.mock('../../src/services/kdag-completion-notify', () => ({ notifyKdagJobCompletion: vi.fn() }));
let client: Client;
let jobs: string[] = [];
beforeAll(async () => {
  client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  const assistant = (await client.query("SELECT id FROM assistants WHERE handle='claude-code'")).rows[0].id;
  const type = (await client.query("SELECT id FROM kdag.job_types WHERE key='custom'")).rows[0].id;
  jobs = (await client.query('INSERT INTO kdag.jobs(assistant_id,job_type_id) SELECT $1,$2 FROM generate_series(1,10) RETURNING id', [assistant, type])).rows.map(row => row.id);
});
beforeEach(async () => {
  await client.query('DELETE FROM kdag.job_runs WHERE job_id=ANY($1::uuid[])', [jobs]);
  for (const job of jobs) {
    const run = (await client.query("INSERT INTO kdag.job_runs(job_id,status) VALUES($1,'queued') RETURNING id", [job])).rows[0].id;
    await client.query('INSERT INTO kdag.job_queue(job_id,run_id) VALUES($1,$2)', [job, run]);
  }
});
it.each(['none', 'setup', 'claim', 'cleanup', 'failure-status'])('drains ten recovered jobs with one occupied slot (%s failure)', async (failure) => {
  const directory = await mkdtemp(join(tmpdir(), 'khef-queue-'));
  const gate = join(directory, 'release');
  const definition = (await client.query("INSERT INTO kdag.job_definitions(key,name) VALUES('test-queue-drain','Queue drain') RETURNING id")).rows[0].id;
  await client.query(`INSERT INTO kdag.job_definition_steps
  (definition_id,step_index,key,name,step_type,input_source,input_config,config)
  VALUES($1,0,'echo','Echo','code','template',$2,$3)`, [definition, JSON.stringify({ template: gate }), JSON.stringify({ script_path: fileURLToPath(new URL('../fixtures/kdag-code-step-queue.js', import.meta.url)) })]);
  await client.query('UPDATE kdag.jobs SET definition_id=$1 WHERE id=ANY($2::uuid[])', [definition, jobs]);
  await client.query('UPDATE kdag.job_queue SET claimed_at=NOW() WHERE job_id=ANY($1::uuid[])', [jobs]);
  const release = reserveActiveJob('occupied-slot', 'occupied-run');
  const querySingle = database.querySingle;
  const getClient = database.getClient;
  let injected = false;
  let executionFailed = false;
  const delegate = vi.spyOn(database, 'querySingle').mockImplementation(async (sql, params) => {
    if (failure === 'failure-status' && !executionFailed && sql.includes('SELECT j.id, jt.key as job_type_key')) {
      executionFailed = true;
      throw new Error('Executor setup connection lost');
    }
    if (!injected && ((failure === 'setup' && sql.startsWith('SELECT cancel_requested FROM kdag.job_queue')) ||
      (failure === 'claim' && sql.includes('SET claimed_at = NOW()')))) {
      injected = true;
      throw new Error('Injected transient queue setup failure');
    }
    return querySingle(sql, params);
  });
  const clientDelegate = vi.spyOn(database, 'getClient').mockImplementation(async () => {
    const connection = await getClient();
    const originalQuery = connection.query.bind(connection);
    return new Proxy(connection, { get(target, property) {
      if (property === 'query') return async (...args: any[]) => {
        if (!injected && failure === 'failure-status' && typeof args[0] === 'string' && args[0].startsWith('UPDATE kdag.job_runs SET status')) {
          injected = true;
          throw new Error('Failure status connection lost');
        }
        if (!injected && failure === 'cleanup' && args[0] === 'DELETE FROM kdag.job_queue WHERE id = $1') {
          injected = true;
          throw new Error('Injected transient queue cleanup failure');
        }
        return (originalQuery as any)(...args);
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
  });
  try {
    await initJobQueue();
    await vi.waitFor(async () => {
      const running = await client.query("SELECT id FROM kdag.job_runs WHERE job_id=ANY($1::uuid[]) AND status='running'", [jobs]);
      expect(running.rows).toHaveLength(2);
      expect((await getQueueState()).concurrency).toEqual({ active: 3, max: 3 });
    }, { timeout: 8000 });
    await writeFile(gate, '');
    await vi.waitFor(async () => {
      expect((await getQueueState()).concurrency.active).toBeLessThanOrEqual(3);
      const rows = await client.query("SELECT id FROM kdag.job_runs WHERE job_id=ANY($1::uuid[]) AND status='queued'", [jobs]);
      expect(rows.rows).toHaveLength(0);
      expect((await client.query('SELECT id FROM kdag.job_queue WHERE job_id=ANY($1::uuid[])', [jobs])).rows).toHaveLength(0);
      expect((await client.query("SELECT id FROM kdag.job_runs WHERE job_id=ANY($1::uuid[]) AND status='completed'", [jobs])).rows)
        .toHaveLength(failure === 'failure-status' ? 9 : 10);
      if (failure === 'failure-status') {
        expect((await client.query("SELECT error FROM kdag.job_runs WHERE job_id=ANY($1::uuid[]) AND status='failed'", [jobs])).rows)
          .toEqual([{error:'Executor setup connection lost'}]);
      }
    }, { timeout: 10000 });
    expect(injected).toBe(failure !== 'none');
  }
  finally {
    delegate.mockRestore();
    clientDelegate.mockRestore();
    await writeFile(gate, '');
    release();
    await client.query('UPDATE kdag.jobs SET definition_id=NULL WHERE id=ANY($1::uuid[])', [jobs]);
    await client.query('DELETE FROM kdag.job_definitions WHERE id=$1', [definition]);
    await rm(directory, {recursive:true, force:true});
  }
});
afterAll(async () => {
  if (jobs.length)
    await client.query('DELETE FROM kdag.jobs WHERE id=ANY($1::uuid[])', [jobs]);
  await client?.end();
});
it('claims exactly one row from a ten-row queue and leaves every other row available', async () => {
  await client.query("INSERT INTO kdag.job_runs(job_id,status) SELECT $1,'completed' FROM generate_series(1,2200)", [jobs[0]]);
  await client.query('ANALYZE kdag.job_runs');
  await client.query('ANALYZE kdag.job_queue');
  const first = await claimNextQueuedJob();
  expect(first).not.toBeNull();
  const claimed = await client.query('SELECT id FROM kdag.job_queue WHERE job_id=ANY($1::uuid[]) AND claimed_at IS NOT NULL', [jobs]);
  expect(claimed.rows).toHaveLength(1);
  const remaining = await Promise.all(Array.from({ length: 9 }, () => claimNextQueuedJob()));
  expect(remaining.every(Boolean)).toBe(true);
  expect(new Set([first, ...remaining].map(row => row!.id)).size).toBe(10);
  expect(await claimNextQueuedJob()).toBeNull();
});

it('records an invalid retry as failed before removing its queue entry', async () => {
  await client.query('UPDATE kdag.job_queue SET is_retry=true WHERE job_id=ANY($1::uuid[])', [jobs]);
  await initJobQueue();
  await vi.waitFor(async () => {
    expect((await client.query('SELECT id FROM kdag.job_queue WHERE job_id=ANY($1::uuid[])', [jobs])).rows).toHaveLength(0);
    expect((await client.query("SELECT error FROM kdag.job_runs WHERE job_id=ANY($1::uuid[]) AND status='failed'", [jobs])).rows)
      .toEqual(Array.from({length:10}, () => ({error:'Queued retry has no failed run to retry'})));
  });
});

it.each(['queued', 'running'])('retains the claim if persisting a %s executor failure fails', async status => {
  const claim = (await claimNextQueuedJob())!;
  await client.query('UPDATE kdag.job_runs SET status=$2 WHERE id=$1', [claim.run_id, status]);
  const getClient = database.getClient;
  const delegate = vi.spyOn(database, 'getClient').mockImplementation(async () => {
    const connection = await getClient();
    const originalQuery = connection.query.bind(connection);
    return new Proxy(connection, { get(target, property) {
      if (property === 'query') return async (...args: any[]) => {
        if (typeof args[0] === 'string' && args[0].startsWith('UPDATE kdag.job_runs SET status')) {
          throw new Error('Failure status connection lost');
        }
        return (originalQuery as any)(...args);
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
  });
  try {
    await expect(disposeQueueClaim(claim.id, {kind:'finish', error:'Executor setup connection lost'})).rejects.toThrow('Failure status connection lost');
    const state = (await client.query(`SELECT status,
      (SELECT count(*)::int FROM kdag.job_queue WHERE run_id=$1) AS queue_rows
      FROM kdag.job_runs WHERE id=$1`, [claim.run_id])).rows[0];
    expect(state).toEqual({status, queue_rows:1});
  } finally {
    delegate.mockRestore();
  }
  await disposeQueueClaim(claim.id, {kind:'finish', error:'Executor setup connection lost'});
  expect((await client.query('SELECT status,error FROM kdag.job_runs WHERE id=$1', [claim.run_id])).rows[0])
    .toEqual({status:'failed',error:'Executor setup connection lost'});
  expect((await client.query('SELECT id FROM kdag.job_queue WHERE id=$1', [claim.id])).rows).toHaveLength(0);
});

it.each(['cleanup', 'recovery'])('does not revive a canceled restart checkpoint after %s', async mode => {
  const claim = (await claimNextQueuedJob())!;
  await client.query("UPDATE kdag.job_runs SET status='failed',error='Server restarted during execution',inflight_retry_safe=true WHERE id=$1", [claim.run_id]);
  await client.query('UPDATE kdag.job_queue SET is_retry=true,cancel_requested=true WHERE id=$1', [claim.id]);
  if (mode === 'cleanup') await disposeQueueClaim(claim.id, {kind:'release'});
  await recoverInterruptedJobRuns();
  await recoverInterruptedJobRuns();
  expect((await client.query('SELECT status,error FROM kdag.job_runs WHERE id=$1', [claim.run_id])).rows[0])
    .toEqual({status:'failed',error:'Canceled by user'});
  expect((await client.query('SELECT id FROM kdag.job_queue WHERE run_id=$1', [claim.run_id])).rows).toHaveLength(0);
});

it('serializes claim release with a concurrent cancellation', async () => {
  const claim = (await claimNextQueuedJob())!;
  await client.query('BEGIN');
  let disposition: Promise<void> | undefined;
  try {
    await client.query('UPDATE kdag.job_queue SET cancel_requested=true WHERE id=$1', [claim.id]);
    disposition = disposeQueueClaim(claim.id, {kind:'release'});
    await client.query('COMMIT');
    await disposition;
  } catch (err) {
    await client.query('ROLLBACK');
    await disposition;
    throw err;
  }
  expect((await client.query('SELECT id FROM kdag.job_queue WHERE id=$1', [claim.id])).rows).toHaveLength(0);
  expect((await client.query('SELECT status,error FROM kdag.job_runs WHERE id=$1', [claim.run_id])).rows[0])
    .toEqual({status:'failed',error:'Canceled by user'});
});
it('still claims one row with nested-loop plans and materialization disabled', async () => {
  await client.query('UPDATE kdag.job_queue SET claimed_at=NULL WHERE job_id=ANY($1::uuid[])', [jobs]);
  await client.query('SET enable_hashjoin=off');
  await client.query('SET enable_mergejoin=off');
  await client.query('SET enable_material=off');
  await client.query('SET enable_indexscan=off');
  await client.query('SET enable_bitmapscan=off');
  await client.query('SET join_collapse_limit=1');
  await client.query('SET from_collapse_limit=1');
  const delegate = vi.spyOn(database, 'querySingle').mockImplementation(async (sql, params) => {
    const result = await client.query(sql, params);
    return result.rows[0] ?? null;
  });
  try {
    const first = await claimNextQueuedJob();
    expect(first).not.toBeNull();
    const claimed = await client.query('SELECT id FROM kdag.job_queue WHERE job_id=ANY($1::uuid[]) AND claimed_at IS NOT NULL', [jobs]);
    expect(claimed.rows).toHaveLength(1);
  }
  finally {
    delegate.mockRestore();
    await client.query('RESET ALL');
  }
});
