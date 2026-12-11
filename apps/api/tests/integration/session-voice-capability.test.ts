import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import {
  heartbeatSession,
  getCachedActiveSessions,
  getActiveSessionBySessionId,
  getActiveSessionByPid,
  formatActiveSession,
  voiceReplyCapability,
  VOICE_REPLY_CAPABILITY_TTL_MS,
} from '../../src/services/active-sessions';
import activeSessionRoutes from '../../src/routes/active-sessions';

/**
 * The voice-reply capability: who may be offered a spoken reply.
 *
 * The rule under test is that HOOK EXECUTION is the only authority. A provider
 * name cannot establish it — Codex ships the same hooks Khef uses, and a Claude
 * session whose hooks are missing or untrusted cannot reply either. So the
 * capability appears only when a hook reports it, and lapses on its own when
 * the hook stops.
 */
describe('Voice-reply session capability', () => {
  let client: Client;
  let projectId: string;
  const projectPath = `/tmp/khef-voice-cap-${Date.now()}`;
  const tempDirs: string[] = [];

  function claudeTranscript(sessionId: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-cap-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, '', 'utf8');
    return filePath;
  }

  async function rowFor(sessionId: string) {
    const rows = await getCachedActiveSessions({});
    return rows.find((r) => r.id === sessionId);
  }

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const handle = `voice-cap-${Date.now()}`;
    const proj = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path) VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Voice Capability Test', handle, 'Voice Capability Test', projectPath],
    );
    projectId = proj.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE file_path LIKE $1', ['%voice-cap-%']);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await client.end();
    for (const dir of tempDirs.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE file_path LIKE $1', ['%voice-cap-%']);
  });

  it('returns the saved summary timestamp in every active-session lookup', async () => {
    const id = '019de700-0000-7000-a000-00000000ca08';
    await heartbeatSession(id, claudeTranscript(id), { pid: process.pid });
    const { rows } = await client.query(
      "INSERT INTO session_summary_snapshots (session_id, content) VALUES ($1, 'summary') RETURNING id", [id],
    );
    await client.query('INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)', [id, rows[0].id]);
    try {
      const list = (await getCachedActiveSessions({})).find(row => row.id === id);
      const byId = await getActiveSessionBySessionId(id);
      const byPid = await getActiveSessionByPid(process.pid);
      for (const row of [list, byId, byPid]) {
        expect(row?.id).toBe(id);
        expect(formatActiveSession(row!).summary_updated_at).toEqual(expect.any(String));
      }
    } finally {
      await client.query('DELETE FROM session_summaries WHERE session_id = $1', [id]);
      await client.query('DELETE FROM session_summary_snapshots WHERE session_id = $1', [id]);
    }
  });

  // ── The pure freshness rule ────────────────────────────────────────────

  it('reports no capability when a session has never advertised one', () => {
    expect(voiceReplyCapability(null, null)).toBeNull();
  });

  it('reports no capability from a version with no timestamp', () => {
    // Guards the half-written row: a version without a seen-at cannot be aged,
    // so it must not be trusted rather than being treated as fresh.
    expect(voiceReplyCapability(1, null)).toBeNull();
  });

  it('reports a capability that was advertised just now', () => {
    const cap = voiceReplyCapability(1, new Date());
    expect(cap).toEqual({ version: 1, signal: 'prompt-stop-hooks' });
  });

  it('drops a capability once it passes its TTL', () => {
    const now = Date.now();
    const stale = new Date(now - VOICE_REPLY_CAPABILITY_TTL_MS - 1000);
    expect(voiceReplyCapability(1, stale, now)).toBeNull();
  });

  it('keeps a capability that is old but still inside its TTL', () => {
    // The boundary matters in the safe direction too: a session mid-turn must
    // not blink out of capability just because it has been quiet for a while.
    const now = Date.now();
    const recent = new Date(now - VOICE_REPLY_CAPABILITY_TTL_MS + 5000);
    expect(voiceReplyCapability(1, recent, now)).toEqual({
      version: 1,
      signal: 'prompt-stop-hooks',
    });
  });

  it('expires at exactly the TTL, not one millisecond later', () => {
    // Pins the comparator. With `>` instead of `>=` the boundary instant stayed
    // live, quietly turning "three missed reports" into three missed reports
    // plus a millisecond — and leaving the boundary itself unasserted.
    const now = Date.now();
    const oneMsInside = new Date(now - VOICE_REPLY_CAPABILITY_TTL_MS + 1);
    const exactlyAtTtl = new Date(now - VOICE_REPLY_CAPABILITY_TTL_MS);

    expect(voiceReplyCapability(1, oneMsInside, now), '89,999ms is live').not.toBeNull();
    expect(voiceReplyCapability(1, exactlyAtTtl, now), '90,000ms is expired').toBeNull();
  });

  // ── Reporting through a real heartbeat ─────────────────────────────────

  it('records the capability when a hook advertises it', async () => {
    const sessionId = `019de700-0000-7000-a000-00000000ca01`;
    await heartbeatSession(sessionId, claudeTranscript(sessionId), {
      pid: process.pid,
      voiceReplyVersion: 1,
    });

    const row = await rowFor(sessionId);
    expect(row?.voice_reply_version).toBe(1);
    expect(row?.voice_reply_seen_at).toBeTruthy();
    expect(formatActiveSession(row!).capabilities.voice_reply).toEqual({
      version: 1,
      signal: 'prompt-stop-hooks',
    });
  });

  it('leaves a session without a capability when no hook advertises one', async () => {
    // The fail-closed default, and the state every pre-existing session is in.
    const sessionId = `019de700-0000-7000-a000-00000000ca02`;
    await heartbeatSession(sessionId, claudeTranscript(sessionId), { pid: process.pid });

    const row = await rowFor(sessionId);
    expect(row?.voice_reply_version ?? null).toBeNull();
    expect(formatActiveSession(row!).capabilities.voice_reply).toBeNull();
  });

  it('does not clear an advertised capability when an ordinary heartbeat follows', async () => {
    // Khef heartbeats from several callers; only the voice hook reports a
    // version. If a plain heartbeat cleared the column, the capability would
    // flicker off on the very next prompt and the Voice app would stop
    // offering replies to a session that can still deliver them.
    const sessionId = `019de700-0000-7000-a000-00000000ca03`;
    const file = claudeTranscript(sessionId);

    await heartbeatSession(sessionId, file, { pid: process.pid, voiceReplyVersion: 1 });
    await heartbeatSession(sessionId, file, { pid: process.pid });

    const row = await rowFor(sessionId);
    expect(row?.voice_reply_version).toBe(1);
    expect(formatActiveSession(row!).capabilities.voice_reply).not.toBeNull();
  });

  it('refreshes the timestamp each time a hook re-advertises, reviving a lapsed capability', async () => {
    // Ages the row BEYOND the TTL, not merely partway. An earlier version of
    // this test aged it 10 minutes under a 15-minute TTL and asserted the new
    // timestamp exceeded `first - TTL` — arithmetic that holds even if the
    // refresh never happened, because the row was still inside its lease the
    // whole time. Both assertions passed without exercising the behaviour.
    //
    // Proving null FIRST is what makes the revival observable: the capability
    // must be genuinely gone, then come back solely because a hook re-reported.
    const sessionId = `019de700-0000-7000-a000-00000000ca04`;
    const file = claudeTranscript(sessionId);

    await heartbeatSession(sessionId, file, { pid: process.pid, voiceReplyVersion: 1 });

    await client.query(
      `UPDATE sessions SET voice_reply_seen_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [sessionId],
    );
    const lapsedRow = await rowFor(sessionId);
    const lapsedAt = new Date(lapsedRow!.voice_reply_seen_at!).getTime();
    expect(formatActiveSession(lapsedRow!).capabilities.voice_reply).toBeNull();

    await heartbeatSession(sessionId, file, { pid: process.pid, voiceReplyVersion: 1 });

    const revivedRow = await rowFor(sessionId);
    const revivedAt = new Date(revivedRow!.voice_reply_seen_at!).getTime();
    // The exact aged timestamp is the baseline, so a heartbeat that failed to
    // reassign seen_at leaves these equal and the test fails.
    expect(revivedAt).toBeGreaterThan(lapsedAt);
    expect(formatActiveSession(revivedRow!).capabilities.voice_reply).toEqual({
      version: 1,
      signal: 'prompt-stop-hooks',
    });
  });

  it('lapses the capability when the hook stops reporting, while the session stays active', async () => {
    // The whole reason the capability has its own clock. Removing the hook
    // leaves the session heartbeating normally; only the capability should go.
    const sessionId = `019de700-0000-7000-a000-00000000ca05`;
    const file = claudeTranscript(sessionId);

    await heartbeatSession(sessionId, file, { pid: process.pid, voiceReplyVersion: 1 });
    await client.query(
      `UPDATE sessions SET voice_reply_seen_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [sessionId],
    );
    // An ordinary heartbeat keeps the SESSION fresh but must not revive the
    // capability — this is the removed-hook case.
    await heartbeatSession(sessionId, file, { pid: process.pid });

    const row = await rowFor(sessionId);
    expect(row?.status).toBe('active');
    expect(formatActiveSession(row!).capabilities.voice_reply).toBeNull();
  });

  // ── The lease ──────────────────────────────────────────────────────────

  /**
   * The capability is a LEASE renewed by a session-scoped reporter running on a
   * fixed cadence, not by user activity. These fix the lease arithmetic now so
   * the reporter lands against settled expectations; they are written against
   * the cadence rather than the current placeholder TTL, so they stay true when
   * the constant moves to 90s.
   */
  describe('lease renewal arithmetic', () => {
    const CADENCE_MS = 30_000;
    const MISSED_REPORTS_BEFORE_LAPSE = 3;

    it('stays live across consecutive on-time reports', async () => {
      // Two reports one cadence apart: the second renews well inside the lease.
      const now = Date.now();
      const firstReport = new Date(now - CADENCE_MS * 2);
      const secondReport = new Date(now - CADENCE_MS);

      expect(voiceReplyCapability(1, firstReport, now)).not.toBeNull();
      expect(voiceReplyCapability(1, secondReport, now)).not.toBeNull();
    });

    it('lapses once the reporter misses its allowed number of intervals', async () => {
      // Expressed as a multiple of the cadence rather than a literal, so it
      // still reads correctly after the TTL constant changes.
      const ttl = CADENCE_MS * MISSED_REPORTS_BEFORE_LAPSE;
      const now = Date.now();
      const missedAll = new Date(now - ttl - 1_000);

      // Against the intended lease this is expired. Asserted through the same
      // pure function the API uses, with an explicit `now`, so it does not
      // depend on the placeholder constant still being 15m.
      expect(voiceReplyCapability(1, missedAll, now, ttl)).toBeNull();
      // One interval short of the limit is still live.
      const missedTwo = new Date(now - CADENCE_MS * 2 - 1_000);
      expect(voiceReplyCapability(1, missedTwo, now, ttl)).not.toBeNull();
    });

    it('cannot be renewed by an ordinary active-session heartbeat', async () => {
      // The load-bearing separation: khef heartbeats fire constantly from the
      // UserPromptSubmit hook regardless of whether the VOICE hooks exist. If
      // one of those renewed the lease, removing the voice hooks would leave
      // the capability advertised forever.
      const sessionId = `019de700-0000-7000-a000-00000000cc01`;
      const file = claudeTranscript(sessionId);

      await heartbeatSession(sessionId, file, { pid: process.pid, voiceReplyVersion: 1 });
      const advertised = new Date((await rowFor(sessionId))!.voice_reply_seen_at!).getTime();

      await heartbeatSession(sessionId, file, { pid: process.pid });
      const afterOrdinary = new Date((await rowFor(sessionId))!.voice_reply_seen_at!).getTime();

      expect(afterOrdinary).toBe(advertised);
    });
  });

  // ── Every read path must agree ─────────────────────────────────────────

  it('reports the same capability through every session read path', async () => {
    // The list query was fixed first because that is what the first test
    // happened to use; getActiveSessionBySessionId and getActiveSessionByPid
    // kept their own explicit SELECT lists and silently returned undefined
    // columns, so /by-session-id and /by-pid formatted a capable session as
    // voice_reply:null. A capability that depends on which endpoint you ask is
    // worse than none — parity is asserted here so the next added read path
    // cannot quietly diverge.
    const sessionId = `019de700-0000-7000-a000-00000000ca07`;
    await heartbeatSession(sessionId, claudeTranscript(sessionId), {
      pid: process.pid,
      voiceReplyVersion: 1,
    });

    const expected = { version: 1, signal: 'prompt-stop-hooks' };

    const listed = await rowFor(sessionId);
    expect(formatActiveSession(listed!).capabilities.voice_reply).toEqual(expected);

    const byId = await getActiveSessionBySessionId(sessionId);
    expect(byId, 'by-session-id must find the row').toBeTruthy();
    expect(formatActiveSession(byId!).capabilities.voice_reply).toEqual(expected);

    const byPid = await getActiveSessionByPid(process.pid);
    expect(byPid, 'by-pid must find the row').toBeTruthy();
    expect(formatActiveSession(byPid!).capabilities.voice_reply).toEqual(expected);
  });

  it('ignores a malformed version rather than treating it as capable', async () => {
    // Fails closed: a hook shipping garbage must not advertise a contract it
    // cannot honour.
    const sessionId = `019de700-0000-7000-a000-00000000ca06`;
    await heartbeatSession(sessionId, claudeTranscript(sessionId), {
      pid: process.pid,
      voiceReplyVersion: 0,
    });

    const row = await rowFor(sessionId);
    expect(formatActiveSession(row!).capabilities.voice_reply).toBeNull();
  });

  // ── The wire contract ──────────────────────────────────────────────────

  describe('heartbeat route payload validation', () => {
    let app: FastifyInstance;

    beforeAll(async () => {
      app = Fastify();
      await app.register(activeSessionRoutes, { prefix: '/api/active-sessions' });
      await app.ready();
    });

    afterAll(async () => {
      await app.close();
    });

    async function heartbeatVia(sessionId: string, body: Record<string, unknown>) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/active-sessions/heartbeat',
        payload: { session_id: sessionId, file_path: claudeTranscript(sessionId), pid: process.pid, ...body },
      });
      expect(res.statusCode).toBe(204);
      const row = await rowFor(sessionId);
      return formatActiveSession(row!).capabilities.voice_reply;
    }

    it('accepts a JSON number version', async () => {
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb01', { voice_reply_version: 1 }))
        .toEqual({ version: 1, signal: 'prompt-stop-hooks' });
    });

    it('rejects the STRING "1" rather than coercing it', async () => {
      // The contract is a JSON number. Number("1") would have accepted this,
      // widening the contract to whatever a caller happened to send — and a
      // hook that cannot emit a JSON number correctly is not one whose
      // capability claim should be trusted.
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb02', { voice_reply_version: '1' }))
        .toBeNull();
    });

    it('rejects a non-integer version', async () => {
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb03', { voice_reply_version: 1.5 }))
        .toBeNull();
    });

    it('rejects a zero or negative version', async () => {
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb04', { voice_reply_version: 0 }))
        .toBeNull();
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb05', { voice_reply_version: -1 }))
        .toBeNull();
    });

    it('rejects a non-numeric type', async () => {
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb06', { voice_reply_version: true }))
        .toBeNull();
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb07', { voice_reply_version: { v: 1 } }))
        .toBeNull();
    });

    it('records no capability when the field is absent', async () => {
      expect(await heartbeatVia('019de700-0000-7000-a000-00000000cb08', {})).toBeNull();
    });
  });
});
