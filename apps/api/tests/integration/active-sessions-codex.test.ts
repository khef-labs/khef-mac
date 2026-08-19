import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { Client } from 'pg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import {
  heartbeatSession,
  registerCodexSessionFile,
  getActiveSessionBySessionId,
  assignNickname,
} from '../../src/services/active-sessions';

const TEMP_DIRS: string[] = [];

function writeCodexJsonl(payload: { id: string; cwd: string; timestamp?: string }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-register-'));
  TEMP_DIRS.push(dir);
  const filePath = path.join(
    dir,
    `rollout-2026-05-01T20-26-22-${payload.id}.jsonl`
  );
  const sessionMeta = {
    timestamp: '2026-05-02T01:27:37.903Z',
    type: 'session_meta',
    payload: {
      id: payload.id,
      cwd: payload.cwd,
      timestamp: payload.timestamp ?? '2026-05-02T01:26:22.968Z',
    },
  };
  const userMessage = {
    timestamp: '2026-05-02T01:27:39.000Z',
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'register me as active' }],
    },
  };
  fs.writeFileSync(filePath, [JSON.stringify(sessionMeta), JSON.stringify(userMessage)].join('\n'), 'utf8');
  return filePath;
}

describe('Codex session registration', () => {
  let client: Client;
  let projectId: string;
  const projectPath = `/Users/example/projects/example-org/example-project-codex-register-${Date.now()}`;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    // Create a project whose path matches the cwd we'll embed in session_meta
    // so registerCodexSessionFile can resolve project_id from the encoded cwd.
    const handle = `codex-test-${Date.now()}`;
    const projRow = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path) VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Codex Register Test', handle, 'Codex Register Test', projectPath]
    );
    projectId = projRow.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM session_chunks WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)', [projectId]);
    await client.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await client.end();
  });

  beforeEach(async () => {
    await client.query(
      `DELETE FROM session_chunks WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)`,
      [projectId]
    );
    await client.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  });

  afterEach(() => {
    for (const dir of TEMP_DIRS.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('registers a Codex session under the codex-cli assistant using the real session UUID', async () => {
    const sessionId = '019de64b-39f2-7e21-a056-33aa5c87c322';
    const filePath = writeCodexJsonl({ id: sessionId, cwd: projectPath });

    // Use a live PID — heartbeats now reject dead PIDs, so a fake one would be dropped.
    const livePid = process.pid;
    const result = await registerCodexSessionFile(filePath, { pid: livePid, syncTranscript: false });

    expect(result.session_id).toBe(sessionId);
    expect(result.cwd).toBe(projectPath);
    expect(result.project_id).toBe(projectId);
    expect(result.nickname).toBeTruthy();

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    expect(row!.assistant_handle).toBe('codex-cli');
    expect(row!.session_id).toBe(sessionId);
    expect(row!.project_id).toBe(projectId);
    expect(row!.status).toBe('active');
    expect(row!.pid).toBe(livePid);
    // project_dir is the cwd encoded with slash → dash, matching loadProjectMap()
    expect(row!.project_dir).toBe(projectPath.replace(/\//g, '-'));
  });

  it('preserves an existing nickname on re-registration', async () => {
    const sessionId = '019de64b-39f2-7e21-a056-aaaaaaaaaaaa';
    const filePath = writeCodexJsonl({ id: sessionId, cwd: projectPath });

    const first = await registerCodexSessionFile(filePath, { syncTranscript: false });
    const nickname = first.nickname;
    expect(nickname).toBeTruthy();

    const second = await registerCodexSessionFile(filePath, { syncTranscript: false });
    expect(second.nickname).toBe(nickname);
  });

  it('throws when session_meta is missing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-no-meta-'));
    TEMP_DIRS.push(dir);
    const filePath = path.join(dir, 'rollout-2026-05-01T20-26-22-019de64b-39f2-7e21-a056-bbbbbbbbbbbb.jsonl');
    fs.writeFileSync(filePath, JSON.stringify({ type: 'response_item', payload: {} }), 'utf8');

    await expect(registerCodexSessionFile(filePath, { syncTranscript: false })).rejects.toThrow(/session_meta/);
  });

  it('legacy heartbeat without opts still registers under claude-code', async () => {
    // Regression: heartbeatSession(sessionId, filePath) with no opts must keep
    // its historical Claude-only behavior so the existing UserPromptSubmit
    // hook payload continues to work.
    const sessionId = '019de64b-39f2-7e21-a056-cccccccccccc';
    const homeProjectsDir = path.join(os.homedir(), '.claude', 'projects', '-some-claude-project');
    const fakeFilePath = path.join(homeProjectsDir, `${sessionId}.jsonl`);

    await heartbeatSession(sessionId, fakeFilePath);

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    expect(row!.assistant_handle).toBe('claude-code');
    expect(row!.project_dir).toBe('-some-claude-project');

    // Cleanup since this row isn't tied to projectId
    await client.query('DELETE FROM sessions WHERE session_id = $1', [sessionId]);
  });
});

describe('Active session heartbeat hardening', () => {
  let client: Client;
  let projectId: string;
  const projectPath = `/Users/example/projects/example-org/example-project-hardening-${Date.now()}`;
  const codexRoot = path.join(os.homedir(), '.codex', 'sessions');

  // A PID that is alive for the duration of the test run.
  const LIVE_PID = process.pid;
  // A PID very unlikely to map to a real process.
  const DEAD_PID = 2_000_000_000;

  function codexFilePath(sessionId: string): string {
    return path.join(codexRoot, '2026', '06', '30', `rollout-${sessionId}.jsonl`);
  }

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const handle = `hardening-test-${Date.now()}`;
    const projRow = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path) VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Hardening Test', handle, 'Hardening Test', projectPath]
    );
    projectId = projRow.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE project_dir = $1', [projectPath.replace(/\//g, '-')]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await client.end();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE project_dir = $1', [projectPath.replace(/\//g, '-')]);
  });

  it('drops a dead PID from a heartbeat instead of recording it', async () => {
    const sessionId = '019de999-0000-7000-a000-00000000d3ad';
    await heartbeatSession(sessionId, codexFilePath(sessionId), {
      pid: DEAD_PID,
      terminalSessionId: 'DEAD-TERM-GUID',
      assistantHandle: 'codex-cli',
      projectPath,
    });

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    // Session is still recorded (presence), but the dead PID and its terminal
    // are discarded so they cannot steal live-message delivery.
    expect(row!.pid).toBeNull();
    expect(row!.terminal_session_id).toBeNull();
    expect(row!.status).toBe('active');
  });

  it('refuses a takeover from a second live wrapper on the same session UUID', async () => {
    const sessionId = '019de999-0000-7000-a000-00000000aaaa';

    // First wrapper establishes ownership with a live PID and a terminal.
    await heartbeatSession(sessionId, codexFilePath(sessionId), {
      pid: LIVE_PID,
      terminalSessionId: 'OWNER-TERM-GUID',
      assistantHandle: 'codex-cli',
      projectPath,
    });

    let row = await getActiveSessionBySessionId(sessionId);
    expect(row!.pid).toBe(LIVE_PID);
    expect(row!.terminal_session_id).toBe('OWNER-TERM-GUID');

    // A second (orphaned) wrapper heartbeats the SAME session UUID with a
    // different live PID (the parent process, guaranteed alive and distinct)
    // and a different terminal. It must NOT overwrite the incumbent's
    // pid/terminal — otherwise delivery targets the wrong pane.
    const otherLivePid = process.ppid;
    expect(otherLivePid).not.toBe(LIVE_PID);
    await heartbeatSession(sessionId, codexFilePath(sessionId), {
      pid: otherLivePid,
      terminalSessionId: 'IMPOSTER-TERM-GUID',
      assistantHandle: 'codex-cli',
      projectPath,
    });

    row = await getActiveSessionBySessionId(sessionId);
    expect(row!.pid).toBe(LIVE_PID);
    expect(row!.terminal_session_id).toBe('OWNER-TERM-GUID');
  });

  it('allows takeover when the incumbent PID is dead', async () => {
    const sessionId = '019de999-0000-7000-a000-00000000bbbb';

    // Seed a row whose recorded PID is dead, with a stale terminal. We write it
    // directly so the heartbeat dead-PID guard does not strip it on the way in.
    const assistant = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'codex-cli'`
    );
    await client.query(
      `INSERT INTO sessions (session_id, assistant_id, project_dir, file_path, pid, terminal_session_id, status, last_seen_at, first_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW(), NOW())`,
      [sessionId, assistant.rows[0].id, projectPath.replace(/\//g, '-'), codexFilePath(sessionId), DEAD_PID, 'STALE-TERM-GUID']
    );

    // The real session now heartbeats with a live PID and its real terminal.
    await heartbeatSession(sessionId, codexFilePath(sessionId), {
      pid: LIVE_PID,
      terminalSessionId: 'REAL-TERM-GUID',
      assistantHandle: 'codex-cli',
      projectPath,
    });

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row!.pid).toBe(LIVE_PID);
    expect(row!.terminal_session_id).toBe('REAL-TERM-GUID');
  });

  it('getActiveSessionBySessionId prefers the active row over an inactive duplicate', async () => {
    const sessionId = '019de999-0000-7000-a000-00000000cccc';
    const claude = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code'`
    );
    const codex = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'codex-cli'`
    );

    // Same UUID on two assistant rows: an inactive claude-code phantom and the
    // live codex-cli row. Insert the inactive one first so a naive query (no
    // ordering) could return it.
    await client.query(
      `INSERT INTO sessions (session_id, assistant_id, project_dir, file_path, status, last_seen_at, first_seen_at)
       VALUES ($1, $2, $3, $4, 'inactive', NOW() - interval '1 hour', NOW() - interval '1 hour')`,
      [sessionId, claude.rows[0].id, projectPath.replace(/\//g, '-'), codexFilePath(sessionId)]
    );
    await client.query(
      `INSERT INTO sessions (session_id, assistant_id, project_dir, file_path, pid, terminal_session_id, status, last_seen_at, first_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW(), NOW())`,
      [sessionId, codex.rows[0].id, projectPath.replace(/\//g, '-'), codexFilePath(sessionId), LIVE_PID, 'ACTIVE-TERM-GUID']
    );

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    expect(row!.status).toBe('active');
    expect(row!.assistant_handle).toBe('codex-cli');
    expect(row!.terminal_session_id).toBe('ACTIVE-TERM-GUID');
  });

  it('getActiveSessionBySessionId prefers the delivery-capable active row over a newer no-target duplicate', async () => {
    const sessionId = '019de999-0000-7000-a000-00000000dddd';
    const claude = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code'`
    );
    const codex = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'codex-cli'`
    );

    // Two ACTIVE rows for the same UUID. The older codex-cli row has real
    // delivery info; the NEWER claude-code phantom has neither pid nor terminal.
    // Recency alone would pick the phantom — delivery capability must win.
    await client.query(
      `INSERT INTO sessions (session_id, assistant_id, project_dir, file_path, pid, terminal_session_id, status, last_seen_at, first_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW() - interval '1 hour', NOW() - interval '1 hour')`,
      [sessionId, codex.rows[0].id, projectPath.replace(/\//g, '-'), codexFilePath(sessionId), LIVE_PID, 'ACTIVE-TERM-GUID']
    );
    await client.query(
      `INSERT INTO sessions (session_id, assistant_id, project_dir, file_path, pid, terminal_session_id, status, last_seen_at, first_seen_at)
       VALUES ($1, $2, $3, $4, NULL, NULL, 'active', NOW(), NOW())`,
      [sessionId, claude.rows[0].id, projectPath.replace(/\//g, '-'), codexFilePath(sessionId)]
    );

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    expect(row!.status).toBe('active');
    expect(row!.assistant_handle).toBe('codex-cli');
    expect(row!.terminal_session_id).toBe('ACTIVE-TERM-GUID');
    expect(row!.pid).toBe(LIVE_PID);
  });

  it('records terminal_session_id for a terminal-only heartbeat (no PID)', async () => {
    const sessionId = '019de999-0000-7000-a000-00000000eeee';

    // Heartbeat carrying only a terminal GUID (pid is optional in the public
    // contract). With no live incumbent this must take over and persist the
    // terminal so delivery can target it.
    await heartbeatSession(sessionId, codexFilePath(sessionId), {
      terminalSessionId: 'TERMINAL-ONLY-GUID',
      assistantHandle: 'codex-cli',
      projectPath,
    });

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    expect(row!.status).toBe('active');
    expect(row!.pid).toBeNull();
    expect(row!.terminal_session_id).toBe('TERMINAL-ONLY-GUID');
  });
});

describe('Agent-view session nickname suppression', () => {
  let client: Client;
  let projectId: string;
  const projectPath = `/Users/example/projects/example-org/example-project-agentview-${Date.now()}`;
  const encodedDir = projectPath.replace(/\//g, '-');

  // Write a claude-code-style transcript whose head carries the agent-view
  // `agent-name` marker CC emits for `claude agents` / background sessions.
  function writeAgentViewJsonl(sessionId: string, agentName: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agentview-'));
    TEMP_DIRS.push(dir);
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'ai-title', aiTitle: agentName, sessionId }),
      JSON.stringify({ type: 'agent-name', agentName, sessionId }),
      JSON.stringify({ type: 'mode', mode: 'normal', sessionId }),
    ];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    return filePath;
  }

  // Write a plain interactive claude-code transcript — no agent-name marker.
  function writePlainJsonl(sessionId: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-plain-'));
    TEMP_DIRS.push(dir);
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const line = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'hello' },
      sessionId,
    });
    fs.writeFileSync(filePath, line, 'utf8');
    return filePath;
  }

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const handle = `agentview-test-${Date.now()}`;
    const projRow = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path) VALUES ($1, $2, $3, $4) RETURNING id`,
      ['Agent View Test', handle, 'Agent View Test', projectPath]
    );
    projectId = projRow.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE project_dir = $1', [encodedDir]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await client.end();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE project_dir = $1', [encodedDir]);
  });

  afterEach(() => {
    for (const dir of TEMP_DIRS.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('does not auto-nickname a session carrying the agent-name marker', async () => {
    const sessionId = '019df000-0000-7000-a000-0000000a6e01';
    const filePath = writeAgentViewJsonl(sessionId, "Fetch Helsa's summaries from khef project");
    await heartbeatSession(sessionId, filePath, { assistantHandle: 'claude-code', projectPath });

    const nickname = await assignNickname(sessionId);
    expect(nickname).toBeNull();

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row).not.toBeNull();
    expect(row!.nickname).toBeNull();
  });

  it('two agent-view clones of the same task both stay unnamed (no churn)', async () => {
    const task = "Fetch Helsa's summaries from khef project";
    const a = '019df000-0000-7000-a000-0000000a6e0a';
    const b = '019df000-0000-7000-a000-0000000a6e0b';
    await heartbeatSession(a, writeAgentViewJsonl(a, task), { assistantHandle: 'claude-code', projectPath });
    await heartbeatSession(b, writeAgentViewJsonl(b, task), { assistantHandle: 'claude-code', projectPath });

    expect(await assignNickname(a)).toBeNull();
    expect(await assignNickname(b)).toBeNull();
  });

  it('still auto-nicknames a plain interactive session (no agent-name marker)', async () => {
    const sessionId = '019df000-0000-7000-a000-0000000a6e02';
    const filePath = writePlainJsonl(sessionId);
    await heartbeatSession(sessionId, filePath, { assistantHandle: 'claude-code', projectPath });

    const nickname = await assignNickname(sessionId);
    expect(nickname).toBeTruthy();

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row!.nickname).toBe(nickname);
  });

  it('honors an explicit nickname claim even for an agent-view session', async () => {
    const sessionId = '019df000-0000-7000-a000-0000000a6e03';
    const filePath = writeAgentViewJsonl(sessionId, 'repo state check');
    await heartbeatSession(sessionId, filePath, { assistantHandle: 'claude-code', projectPath });

    const nickname = await assignNickname(sessionId, 'chosen');
    expect(nickname).toBe('chosen');

    const row = await getActiveSessionBySessionId(sessionId);
    expect(row!.nickname).toBe('chosen');
  });
});
