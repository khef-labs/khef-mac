/**
 * Shared internal entry points for creating (and optionally starting) kdag jobs
 * from a request body. Extracted from apps/api/src/routes/kdag-jobs.ts so the
 * task-runner background worker, future automation flows, and the existing HTTP
 * routes all go through one set of functions with identical validation and
 * side-effects.
 *
 * Three exports:
 *
 *   - resolveDefinitionId(body)         — derive kdag.job_definitions.id
 *   - createKdagJobFromRequest(body)    — create kdag.jobs row + inputs
 *   - createAndRunKdagJobFromRequest()  — create job AND start/queue a run
 *
 * Validation failures throw KdagJobRequestError with a numeric statusCode that
 * mirrors the HTTP status the route used to return. Route wrappers catch this
 * error and translate to reply.status().send().
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { query, querySingle } from '../../db/client';
import { executeJob, hasPoolCapacity, splitIntoBatches } from '../kdag-executor';
import { getStringSetting } from '../settings';
import { logger } from '../../lib/logger';
import { getSessionIdentityScopeForSession } from '../session-identities';
import { validateSessionSummaryOutput } from '../session-summary-output';

const log = logger.child({ component: 'kdag-job-request' });

export interface KdagJobRequestBody {
  assistant_handle?: string;
  job_type?: string;
  definition_key?: string;
  session_id?: string;
  prompt_text?: string;
  system_prompt_text?: string;
  model?: string;
  cli_flags?: Record<string, unknown>;
  mode?: 'full' | 'incremental' | 'consolidate';
  /**
   * Optional narrowing for `mode: 'consolidate'`. When present, only these
   * snapshots are merged (compactions are excluded). When absent, the gather
   * uses every live snapshot + every compaction for the session.
   *
   * Each id must exist, belong to the resolved session, and be live
   * (`trashed_at IS NULL`); at least 2 ids are required since consolidate
   * needs ≥2 sources.
   */
  snapshot_ids?: string[];
  project_id?: string;
  inputs?: Record<string, string>;
  notify_os_banner?: boolean;
}

export interface RunOptions {
  /** Whether to enqueue when the worker pool is full. Default true (matches POST /job/:id/run). */
  queue?: boolean;
  /** Override the per-step timeout used by the queue worker when starting later. */
  stepTimeoutMs?: number;
  /** Pacing between map_reduce batches when starting later. */
  batchDelayMs?: number;
}

/**
 * Identifies what caused a job to be created. Persisted on kdag.jobs.launched_by_kind
 * and launched_by_id. Used by the completion-notification hook to decide
 * whether (and on whose behalf) to alert the user — see
 * apps/api/src/services/kdag-completion-notify.ts.
 *
 * The schema CHECK accepts 'schedule' from day one so schedule-launched
 * notifications can be added later without a migration; today only 'trigger'
 * matters for notifications.
 */
export interface LaunchContext {
  kind: 'manual' | 'trigger' | 'schedule' | 'mcp';
  id: string | null;
}

/**
 * Delivery targets requested when the job completes. The notifier shim
 * (kdag-completion-notify.ts) reads kdag.jobs.notify_session_id and
 * kdag.jobs.notify_os_banner to decide which opt-in channels to fire.
 *
 * `liveSessionId` is the session id (`sessions.id`, varchar) — the value
 * sendLiveMessage / check_live_messages address by. There is one session
 * identifier now, so nothing needs resolving before it is passed in; note it
 * is not always uuid-shaped. `null` (or omitting the param entirely) leaves
 * notify_session_id NULL → no live message sent. osBanner defaults
 * false unless the request body explicitly carries notify_os_banner: true.
 */
export interface NotifyTarget {
  liveSessionId: string | null;
  osBanner?: boolean;
}

export class KdagJobRequestError extends Error {
  statusCode: number;
  extra?: Record<string, unknown>;
  constructor(statusCode: number, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'KdagJobRequestError';
    this.statusCode = statusCode;
    this.extra = extra;
  }
}

function isPathLikeInput(typeKey: string): boolean {
  return typeKey === 'path' || typeKey.endsWith('_path') || typeKey.endsWith('_dir');
}

function normalizeKdagInputContent(typeKey: string, content: string): string {
  if (!isPathLikeInput(typeKey)) return content;

  const trimmed = content.trim();
  if (!trimmed) return content;

  let normalized = trimmed;
  if (normalized === '~') {
    normalized = os.homedir();
  } else if (normalized.startsWith('~/')) {
    normalized = path.join(os.homedir(), normalized.slice(2));
  }

  return normalized;
}

function definitionKeyForBody(body: KdagJobRequestBody): string | undefined {
  if (body.definition_key) return body.definition_key;
  if (body.job_type === 'session_summary') {
    if (body.mode === 'consolidate') return 'consolidate-session-summaries';
    return 'session-summary';
  }
  return body.job_type;
}

/**
 * Resolve the kdag.job_definitions.id for this request, or null when the
 * request describes a job_type that has no associated definition (e.g. the
 * legacy 'custom' job_type with just a prompt_text). Used both by job-creation
 * and by schedule/trigger create/update routes to derive job_definition_id
 * from the kdag_job_request without trusting the client to keep them in sync.
 */
export async function resolveDefinitionId(body: KdagJobRequestBody): Promise<string | null> {
  const defKey = definitionKeyForBody(body);
  if (!defKey) return null;

  const def = await querySingle<{ id: string }>(
    'SELECT id FROM kdag.job_definitions WHERE key = $1',
    [defKey]
  );

  if (body.definition_key && !def) {
    throw new KdagJobRequestError(400, `Unknown definition_key: ${body.definition_key}`);
  }
  return def?.id ?? null;
}

interface PreparedInput {
  typeKey: string;
  content: string | null;
  refType: string | null;
  refId: string | null;
}

/**
 * What a session_summary gather actually pulled in. Captured at prepare time so
 * the dry-run plan can report it without re-running the queries.
 */
interface SummaryGatherMeta {
  sessionId: string;
  nickname: string | null;
  mode: 'full' | 'incremental' | 'consolidate';
  /** Index of the first session_chunks row included (0 for full). */
  chunkOffset: number;
  /** Number of session_chunks rows included in the transcript. */
  chunkCount: number;
  /** Whether the session already has a live summary snapshot. */
  existingSummary: boolean;
  /** Consolidate only: how many sources were gathered. */
  consolidate?: { snapshots: number; compactions: number; explicit: boolean };
}

interface PreparedJob {
  definitionId: string | null;
  defKey: string | null;
  jobTypeId: number;
  jobTypeKey: string;
  assistantId: string;
  projectId: string | null;
  inputs: PreparedInput[];
  summaryMeta?: SummaryGatherMeta;
}

/**
 * Validate the request and gather every row that needs to be inserted, without
 * actually inserting. Throws KdagJobRequestError on any validation failure.
 * The session_summary specialized path and the slack-channel-sync auto-resolve
 * happen here because both need to inspect / mutate `body.inputs` before
 * inserts run.
 */
async function prepareJob(body: KdagJobRequestBody): Promise<PreparedJob> {
  if (!body.job_type && !body.definition_key) {
    throw new KdagJobRequestError(400, 'job_type or definition_key is required');
  }

  const definitionId = await resolveDefinitionId(body);
  const defKey = definitionKeyForBody(body) ?? null;

  const jobTypeKey = body.job_type || (body.definition_key === 'session-summary' ? 'session_summary' : 'custom');
  const jobType = await querySingle<{ id: number }>(
    'SELECT id FROM kdag.job_types WHERE key = $1',
    [jobTypeKey]
  );
  if (!jobType) {
    throw new KdagJobRequestError(400, `Unknown job_type: ${jobTypeKey}`);
  }

  const assistantHandle = body.assistant_handle || 'claude-code';
  const assistant = await querySingle<{ id: string }>(
    'SELECT id FROM assistants WHERE handle = $1',
    [assistantHandle]
  );
  if (!assistant) {
    throw new KdagJobRequestError(400, `Unknown assistant: ${assistantHandle}`);
  }

  let promptText = body.prompt_text || '';
  let projectId: string | null = null;

  if (body.project_id) {
    const project = await querySingle<{ id: string }>(
      'SELECT id FROM projects WHERE id::text = $1 OR handle = $1 OR LOWER(name) = LOWER($1)',
      [body.project_id]
    );
    if (project) {
      projectId = project.id;
    }
  }

  const inputs: PreparedInput[] = [];
  let summaryMeta: SummaryGatherMeta | undefined;

  if (body.job_type === 'session_summary') {
    if (!body.session_id) {
      throw new KdagJobRequestError(400, 'session_id is required for session_summary jobs');
    }

    const session = await querySingle<{ project_id: string | null; nickname: string | null; name: string | null; session_id: string }>(
      'SELECT project_id, nickname, name, id AS session_id FROM sessions WHERE id = $1',
      [body.session_id]
    );
    if (!session) {
      throw new KdagJobRequestError(404, 'Session not found');
    }

    const identityScope = await getSessionIdentityScopeForSession(session.session_id);
    const identityMemberIds = identityScope?.members.map((member) => member.session_id) ?? [session.session_id];

    const existingRun = await querySingle<{ id: string; status: string }>(
      `SELECT jr.id, jr.status FROM kdag.job_runs jr
       JOIN kdag.jobs j ON j.id = jr.job_id
       JOIN kdag.job_types jt ON jt.id = j.job_type_id
       JOIN kdag.job_inputs ji ON ji.job_id = j.id
       JOIN kdag.input_types it ON it.id = ji.input_type_id
       WHERE jt.key = 'session_summary'
         AND it.key = 'transcript'
         AND ji.ref_type = 'session'
         AND ji.ref_id = ANY($1::text[])
         AND jr.status IN ('pending', 'running')
       LIMIT 1`,
      [identityMemberIds]
    );
    if (existingRun) {
      throw new KdagJobRequestError(409,
        `A ${existingRun.status} summary run already exists for this ${identityScope ? 'session identity' : 'session'}`,
        { run_id: existingRun.id }
      );
    }

    projectId = session.project_id;

    const isConsolidate = body.mode === 'consolidate';
    const isIncremental = body.mode === 'incremental';

    if (isConsolidate) {
      // Explicit selection: gather only the supplied snapshots and skip
      // compactions. Validation is strict — every id must exist, belong to
      // this session, and be live. The "≥2 sources" rule still applies but
      // now only counts the explicit set.
      const explicitIds = body.snapshot_ids;
      const useExplicit = Array.isArray(explicitIds) && explicitIds.length > 0;

      if (useExplicit && explicitIds!.length < 2) {
        throw new KdagJobRequestError(400, 'snapshot_ids must contain at least 2 ids');
      }

      let snapshots: Array<{
        id: string;
        content: string;
        assistant_handle: string | null;
        created_at: string;
        chunk_count: number | null;
        source_session_id: string;
      }>;

      if (useExplicit) {
        snapshots = identityScope
          ? await query<typeof snapshots[number]>(
              `SELECT sss.id,
                      sss.content,
                      COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                      sss.created_at,
                      sss.chunk_count,
                      COALESCE(sss.source_session_id, sss.session_id)::text AS source_session_id
                 FROM session_summary_snapshots sss
                 JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
                WHERE sss.id = ANY($1::uuid[])
                  AND (sss.identity_id = $2 OR (sss.identity_id IS NULL AND sss.session_id = ANY($3::text[])))
                  AND sss.trashed_at IS NULL
                ORDER BY sss.created_at ASC`,
              [explicitIds, identityScope.identity.id, identityMemberIds]
            )
          : await query<typeof snapshots[number]>(
              `SELECT sss.id,
                      sss.content,
                      COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                      sss.created_at,
                      sss.chunk_count,
                      COALESCE(sss.source_session_id, sss.session_id)::text AS source_session_id
                 FROM session_summary_snapshots sss
                 JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
                WHERE sss.id = ANY($1::uuid[])
                  AND sss.session_id = $2
                  AND sss.trashed_at IS NULL
                ORDER BY sss.created_at ASC`,
              [explicitIds, session.session_id]
            );

        if (snapshots.length !== explicitIds!.length) {
          // Surface the missing ids so the client can correct its selection
          // (UI should keep them in sync, but stale state happens). In identity
          // scope, "foreign" means outside the named identity's member set.
          const returned = new Set(snapshots.map(s => s.id));
          const missing = explicitIds!.filter(id => !returned.has(id));
          throw new KdagJobRequestError(400,
            `One or more snapshot_ids are invalid for this ${identityScope ? 'session identity' : 'session'} (missing, trashed, or foreign): ${missing.join(', ')}`
          );
        }
      } else {
        snapshots = identityScope
          ? await query<typeof snapshots[number]>(
              `SELECT sss.id,
                      sss.content,
                      COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                      sss.created_at,
                      sss.chunk_count,
                      COALESCE(sss.source_session_id, sss.session_id)::text AS source_session_id
                 FROM session_summary_snapshots sss
                 JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
                WHERE (sss.identity_id = $1 OR (sss.identity_id IS NULL AND sss.session_id = ANY($2::text[])))
                  AND sss.trashed_at IS NULL
                ORDER BY sss.created_at ASC`,
              [identityScope.identity.id, identityMemberIds]
            )
          : await query<typeof snapshots[number]>(
              `SELECT sss.id,
                      sss.content,
                      COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                      sss.created_at,
                      sss.chunk_count,
                      COALESCE(sss.source_session_id, sss.session_id)::text AS source_session_id
                 FROM session_summary_snapshots sss
                 JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
                WHERE sss.session_id = $1
                  AND sss.trashed_at IS NULL
                ORDER BY sss.created_at ASC`,
              [session.session_id]
            );
      }

      const compactions = useExplicit
        ? []
        : await query<{ chunk_index: number; content: string; source_session_id: string }>(
            `SELECT sc.chunk_index,
                    COALESCE(cs.content, sc.content) AS content,
                    sc.session_id::text AS source_session_id
               FROM session_compactions sc
               LEFT JOIN session_compaction_summaries cs
                 ON cs.session_id = sc.session_id AND cs.event_at = sc.event_at
               JOIN sessions s ON s.id = sc.session_id
               WHERE sc.session_id = ANY($1::text[])
               ORDER BY s.created_at ASC, sc.chunk_index ASC`,
            [identityScope ? identityMemberIds : [session.session_id]]
          );

      if (snapshots.length + compactions.length < 2) {
        throw new KdagJobRequestError(400, 'Consolidate requires at least 2 sources (summary snapshots + compactions combined)');
      }

      const snapshotParts = snapshots.map((snap, i) => {
        const date = new Date(snap.created_at).toISOString();
        const who = snap.assistant_handle || 'unknown';
        return `## Summary Snapshot ${i + 1} (${who}, ${date}, source ${snap.source_session_id})\n\n${snap.content}`;
      });

      const compactionParts = compactions.map((comp, i) => {
        return `## Compaction ${i + 1} (source ${comp.source_session_id}, chunk ${comp.chunk_index})\n\n${comp.content}`;
      });

      const joined = [...compactionParts, ...snapshotParts].join('\n\n---\n\n');

      const sessionLabel = identityScope?.identity.name || session.name || session.session_id;
      const metaLines: string[] = [];
      if (session.nickname) metaLines.push(`Session Nickname: ${session.nickname}`);
      metaLines.push(`${identityScope ? 'Session Identity' : 'Session'}: ${sessionLabel}`);
      if (identityScope) metaLines.push(`Current Physical Session ID: ${session.session_id}`);
      metaLines.push(`Summary snapshot count: ${snapshots.length}`);
      metaLines.push(`Compaction count: ${compactions.length}`);
      if (useExplicit) metaLines.push('Selection: explicit (compactions excluded)');
      const metaHeader = metaLines.join('\n') + '\n\n---\n\n';

      const consolidatedInput = metaHeader + joined;

      const promptRow = await querySingle<{ content: string }>(
        "SELECT content FROM prompts WHERE handle = 'consolidate-session-summaries'"
      );
      if (!promptRow) {
        throw new KdagJobRequestError(500, 'Prompt template consolidate-session-summaries not found. Run db:seed.');
      }

      inputs.push({ typeKey: 'prompt', content: promptRow.content, refType: null, refId: null });
      inputs.push({ typeKey: 'transcript', content: consolidatedInput, refType: 'session', refId: session.session_id });
      summaryMeta = {
        sessionId: session.session_id,
        nickname: session.nickname,
        mode: 'consolidate',
        chunkOffset: 0,
        chunkCount: 0,
        existingSummary: snapshots.length > 0,
        consolidate: { snapshots: snapshots.length, compactions: compactions.length, explicit: useExplicit },
      };

      // When the user picked a specific set, persist it so the post-step
      // soft-delete can scope to only those snapshots instead of trashing
      // every live snapshot for the session.
      if (useExplicit) {
        inputs.push({
          typeKey: 'consolidate_source_ids',
          content: snapshots.map(s => s.id).join('\n'),
          refType: null,
          refId: null,
        });
      }

      // Phase 0 — persist the chunk boundary this consolidate covers, computed
      // here at gather time so upsertSessionSummary writes it to the snapshot's
      // chunk_count instead of re-counting session_chunks at completion.
      //
      // chunk_count means "the next raw session chunk NOT represented by this
      // summary." A consolidated summary that bakes in a compaction chunk must
      // not let the next incremental start before that chunk and reconsume it,
      // so the boundary is the max over all baked-in sources:
      //   - explicit selection: max(selected snapshot.chunk_count) — compactions
      //     are excluded on this path.
      //   - all-sources: max( max(live snapshot.chunk_count),
      //                       max(included compaction.chunk_index) + 1 )
      const maxSnapshotBoundary = snapshots.reduce(
        (acc, s) => (s.chunk_count !== null && s.chunk_count > acc ? s.chunk_count : acc),
        0
      );
      const maxCurrentHolderSnapshotBoundary = snapshots.reduce(
        (acc, s) => (
          s.source_session_id === session.session_id &&
          s.chunk_count !== null &&
          s.chunk_count > acc
            ? s.chunk_count
            : acc
        ),
        0
      );
      const maxCompactionBoundary = compactions.reduce(
        (acc, c) => (c.chunk_index + 1 > acc ? c.chunk_index + 1 : acc),
        0
      );
      const maxCurrentHolderCompactionBoundary = compactions.reduce(
        (acc, c) => (
          c.source_session_id === session.session_id && c.chunk_index + 1 > acc
            ? c.chunk_index + 1
            : acc
        ),
        0
      );
      const consolidateBoundary = identityScope
        ? Math.max(maxCurrentHolderSnapshotBoundary, maxCurrentHolderCompactionBoundary)
        : Math.max(maxSnapshotBoundary, maxCompactionBoundary);
      inputs.push({
        typeKey: 'summary_input_chunk_count',
        content: String(consolidateBoundary),
        refType: null,
        refId: null,
      });
    } else {
      // Full / incremental modes.
      let existingSummary: string | null = null;
      let chunkOffset = 0;
      if (isIncremental) {
        let summaryRow: { content: string; chunk_count: number | null; source_session_id: string | null } | null = null;
        if (identityScope) {
          summaryRow = await querySingle<{ content: string; chunk_count: number | null; source_session_id: string | null }>(
            `SELECT sss.content,
                    sss.chunk_count,
                    COALESCE(sss.source_session_id, sss.session_id) AS source_session_id
               FROM session_identity_summaries sis
               JOIN session_summary_snapshots sss ON sss.id = sis.current_snapshot_id
              WHERE sis.identity_id = $1
                AND sss.trashed_at IS NULL`,
            [identityScope.identity.id]
          );
          if (!summaryRow) {
            summaryRow = await querySingle<{ content: string; chunk_count: number | null; source_session_id: string | null }>(
              `SELECT sss.content,
                      sss.chunk_count,
                      COALESCE(sss.source_session_id, sss.session_id) AS source_session_id
                 FROM session_summaries ss
                 JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
                WHERE ss.session_id = ANY($1::text[])
                  AND sss.trashed_at IS NULL
                ORDER BY ss.updated_at DESC
                LIMIT 1`,
              [identityMemberIds]
            );
          }
        } else {
          summaryRow = await querySingle<{ content: string; chunk_count: number | null; source_session_id: string | null }>(
            `SELECT sss.content,
                    sss.chunk_count,
                    COALESCE(sss.source_session_id, sss.session_id) AS source_session_id
             FROM session_summaries ss
             JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
             WHERE ss.session_id = $1`,
            [session.session_id]
          );
        }
        if (!summaryRow) {
          throw new KdagJobRequestError(400, 'No existing summary to update. Use full mode.', { code: 'no_existing_summary' });
        }
        try {
          // Old snapshots may be large but still complete; only the new output
          // has to fit the response budget. Reject a current pointer that saved
          // a tail fragment, then resume from the newest complete predecessor.
          validateSessionSummaryOutput(summaryRow.content, { allowLarge: true });
        } catch (validationError) {
          const candidates = await query<{ content: string; chunk_count: number | null; source_session_id: string | null }>(
            `SELECT content, chunk_count,
                    COALESCE(source_session_id, session_id) AS source_session_id
               FROM session_summary_snapshots
              WHERE trashed_at IS NULL
                AND (session_id = ANY($1::text[]) OR identity_id = $2)
              ORDER BY created_at DESC
              LIMIT 30`,
            [identityScope ? identityMemberIds : [session.session_id], identityScope?.identity.id ?? null]
          );
          const predecessor = candidates.find((candidate) => {
            try {
              validateSessionSummaryOutput(candidate.content, { allowLarge: true });
              return true;
            } catch {
              return false;
            }
          });
          if (!predecessor) {
            const reason = validationError instanceof Error ? validationError.message : String(validationError);
            throw new KdagJobRequestError(409,
              `Cannot update the current summary. ${reason} No complete summary was found in the saved snapshots checked (${candidates.length}, newest first, up to 30). Restore a complete snapshot or generate a full summary.`);
          }
          log.warn({ sessionId: session.session_id }, 'Current summary is incomplete; using the newest complete snapshot');
          summaryRow = predecessor;
        }
        existingSummary = summaryRow.content;
        if (summaryRow.chunk_count !== null && summaryRow.source_session_id === session.session_id) {
          chunkOffset = summaryRow.chunk_count;
        }
      }

      const chunks = await query<{ content: string }>(
        'SELECT content FROM session_chunks WHERE session_id = $1 AND chunk_index >= $2 ORDER BY chunk_index',
        [session.session_id, chunkOffset]
      );

      // Incremental summaries are now manual/UI/MCP only (the auto-summarize
      // trigger was removed). The old 8000-char "junk guard" was an auto-fire
      // backstop and would wrongly block a user who intentionally updates the
      // summary after a small exchange. Only reject when there is genuinely
      // nothing new to fold in.
      if (isIncremental && chunks.length === 0) {
        throw new KdagJobRequestError(
          400,
          'No new session content since the last summary. Nothing to update.',
          { code: 'no_new_content' }
        );
      }

      const metaLines: string[] = [];
      if (session.nickname) metaLines.push(`Session Nickname: ${session.nickname}`);
      if (session.name) metaLines.push(`Session Title: ${session.name}`);
      metaLines.push(`Session ID: ${session.session_id}`);
      const metaHeader = metaLines.length > 0 ? metaLines.join('\n') + '\n\n---\n\n' : '';
      const transcript = metaHeader + chunks.map(c => c.content).join('\n\n');

      if (!body.prompt_text) {
        const promptHandle = isIncremental ? 'update-session-summary' : 'summarize-session';
        const promptRow = await querySingle<{ content: string }>(
          'SELECT content FROM prompts WHERE handle = $1',
          [promptHandle]
        );
        if (!promptRow) {
          throw new KdagJobRequestError(500, `Prompt template ${promptHandle} not found. Run db:seed.`);
        }
        promptText = promptRow.content;
      }

      inputs.push({ typeKey: 'prompt', content: promptText, refType: null, refId: null });
      inputs.push({ typeKey: 'transcript', content: transcript, refType: 'session', refId: session.session_id });
      summaryMeta = {
        sessionId: session.session_id,
        nickname: session.nickname,
        mode: isIncremental ? 'incremental' : 'full',
        chunkOffset,
        chunkCount: chunks.length,
        existingSummary: isIncremental ? true : await sessionHasLiveSummary(session.session_id),
      };

      // Phase 0 — persist the chunk boundary this summary covers, computed here
      // at gather time. `chunkOffset` is where this run started (0 for full, the
      // prior summary's chunk_count for incremental) and `chunks.length` is how
      // many chunks were included, so `chunkOffset + chunks.length` is the index
      // just past the last chunk in the transcript — i.e. the next raw chunk NOT
      // represented by this summary. upsertSessionSummary writes this to the
      // snapshot's chunk_count instead of a completion-time COUNT(*), so a
      // session that grows mid-run does not inflate the recorded coverage.
      inputs.push({
        typeKey: 'summary_input_chunk_count',
        content: String(chunkOffset + chunks.length),
        refType: null,
        refId: null,
      });

      if (isIncremental && existingSummary) {
        inputs.push({ typeKey: 'existing_summary', content: existingSummary, refType: null, refId: null });
      }

      const chunkPromptRow = await querySingle<{ content: string }>(
        "SELECT content FROM prompts WHERE handle = 'summarize-session-chunk'",
        []
      );
      if (!chunkPromptRow) {
        throw new KdagJobRequestError(500, 'Prompt template summarize-session-chunk not found. Run db:seed.');
      }
      inputs.push({ typeKey: 'chunk_prompt', content: chunkPromptRow.content, refType: null, refId: null });
    }
  } else if (body.job_type === 'custom') {
    if (!body.prompt_text) {
      throw new KdagJobRequestError(400, 'prompt_text is required for custom jobs');
    }
    inputs.push({ typeKey: 'prompt', content: promptText, refType: null, refId: null });
  } else if (body.definition_key && body.inputs) {
    // Generic definition-driven job creation with explicit inputs.
    // For slack-channel-sync, honor the definition's promise of resolving
    // channel_id/workspace_id from the registered slack_channels row when only
    // channel_name is supplied. When channel_name is shared across workspaces,
    // any partial disambiguator the caller supplied narrows the lookup before
    // we declare ambiguity.
    if (defKey === 'slack-channel-sync' && body.inputs.channel_name) {
      const needsResolve = !body.inputs.channel_id || !body.inputs.workspace_id;
      if (needsResolve) {
        const filters: string[] = ['channel_name = $1'];
        const params: (string | undefined)[] = [String(body.inputs.channel_name)];
        const extraLabels: Array<{ field: string; value: string }> = [];
        const addFilter = (col: string, field: string, val: unknown) => {
          if (val) {
            params.push(String(val));
            filters.push(`${col} = $${params.length}`);
            extraLabels.push({ field, value: String(val) });
          }
        };
        addFilter('workspace_id', 'workspace_id', body.inputs.workspace_id);
        addFilter('workspace_name', 'workspace_name', body.inputs.workspace_name);
        addFilter('channel_id', 'channel_id', body.inputs.channel_id);
        addFilter('id', 'slack_channel_db_id', body.inputs.slack_channel_db_id);

        const candidates = await query<{
          id: string;
          channel_id: string;
          workspace_id: string;
          workspace_name: string | null;
          export_path: string | null;
          last_message_ts: string | null;
        }>(
          `SELECT id, channel_id, workspace_id, workspace_name, export_path, last_message_ts
           FROM slack_channels
           WHERE ${filters.join(' AND ')}`,
          params as string[]
        );
        if (candidates.length === 0) {
          const supplied = extraLabels.map(l => `${l.field}='${l.value}'`).join(', ');
          const suffix = supplied ? ` matching ${supplied}` : '';
          throw new KdagJobRequestError(400,
            `No registered Slack channel with channel_name='${body.inputs.channel_name}'${suffix}. Register it first or pass channel_id and workspace_id explicitly.`
          );
        }
        if (candidates.length > 1) {
          const workspaces = candidates.map(c => c.workspace_name ? `${c.workspace_name} (${c.workspace_id})` : c.workspace_id).join(', ');
          throw new KdagJobRequestError(400,
            `${candidates.length} registered Slack channels share channel_name='${body.inputs.channel_name}' across workspaces: ${workspaces}. Pass workspace_id or workspace_name to disambiguate.`
          );
        }
        const row = candidates[0];
        if (!body.inputs.channel_id) body.inputs.channel_id = row.channel_id;
        if (!body.inputs.workspace_id) body.inputs.workspace_id = row.workspace_id;
        if (!body.inputs.workspace_name && row.workspace_name) body.inputs.workspace_name = row.workspace_name;
        if (!body.inputs.slack_channel_db_id) body.inputs.slack_channel_db_id = row.id;
        if (!body.inputs.export_path && row.export_path) body.inputs.export_path = row.export_path;
        if (!body.inputs.last_message_ts && row.last_message_ts) body.inputs.last_message_ts = row.last_message_ts;
      }
    }

    const defInputs = await query<{ input_type: string; required: boolean }>(
      `SELECT it.key as input_type, jdi.required
       FROM kdag.job_definition_inputs jdi
       JOIN kdag.input_types it ON it.id = jdi.input_type_id
       WHERE jdi.definition_id = $1`,
      [definitionId]
    );
    for (const di of defInputs) {
      if (di.required && !body.inputs[di.input_type]) {
        throw new KdagJobRequestError(400, `Missing required input: ${di.input_type}`);
      }
    }
    for (const [typeKey, content] of Object.entries(body.inputs)) {
      if (content) {
        inputs.push({
          typeKey,
          content: normalizeKdagInputContent(typeKey, String(content)),
          refType: null,
          refId: null,
        });
      }
    }
  } else if (body.definition_key) {
    const requiredInputs = await query<{ input_type: string }>(
      `SELECT it.key as input_type
       FROM kdag.job_definition_inputs jdi
       JOIN kdag.input_types it ON it.id = jdi.input_type_id
       WHERE jdi.definition_id = $1 AND jdi.required = true`,
      [definitionId]
    );
    if (requiredInputs.length > 0) {
      throw new KdagJobRequestError(400,
        `Definition requires inputs: ${requiredInputs.map(i => i.input_type).join(', ')}`
      );
    }
  } else {
    throw new KdagJobRequestError(400, `Unknown job_type: ${body.job_type}`);
  }

  if (body.system_prompt_text) {
    inputs.push({ typeKey: 'system_prompt', content: body.system_prompt_text, refType: null, refId: null });
  }

  return {
    definitionId,
    defKey,
    jobTypeId: jobType.id,
    jobTypeKey,
    assistantId: assistant.id,
    projectId,
    inputs,
    summaryMeta,
  };
}

/** True when the session (or its identity scope) currently has a live summary snapshot. */
async function sessionHasLiveSummary(sessionId: string): Promise<boolean> {
  const row = await querySingle<{ ok: boolean }>(
    `SELECT TRUE AS ok
       FROM session_summaries ss
       JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
      WHERE ss.session_id = $1 AND sss.trashed_at IS NULL
      LIMIT 1`,
    [sessionId]
  );
  return !!row;
}

export interface KdagJobPlan {
  job_type: string;
  definition_key: string | null;
  mode: 'full' | 'incremental' | 'consolidate' | null;
  session: { id: string; nickname: string | null } | null;
  /** Whether the session already has a live summary (a `full` run here is a regenerate). */
  existing_summary: boolean;
  /** session_chunks rows the transcript was built from. `total` is the boundary the new snapshot would record. */
  input_chunks: { offset: number; count: number; total: number } | null;
  consolidate_sources: { snapshots: number; compactions: number; explicit: boolean } | null;
  /** Every input the job would persist, with its size. */
  inputs: Array<{ type: string; chars: number }>;
  transcript_chars: number;
  /**
   * How the definition's map_reduce step would split the transcript. `batch_count`
   * is the number of map steps (1 when below threshold, no fan-out); `llm_calls`
   * adds the synthesis call when fan-out happens. Null when the definition has
   * no map_reduce step.
   */
  map_reduce: {
    step_key: string;
    threshold: number;
    chunk_size: number;
    below_threshold: boolean;
    batch_count: number;
    llm_calls: number;
  } | null;
  /**
   * Prompt steps that carry `config.max_input_chars` (e.g. the session-summary
   * `verify` step). `known_input_chars` is the step's template rendered with
   * the job inputs only — prior step outputs are unknown before the run, so it
   * is a lower bound. `would_skip` is true only when that bound already exceeds
   * the cap; otherwise the step runs unless prior outputs push it over.
   */
  size_gated_steps: Array<{
    step_key: string;
    max_input_chars: number;
    known_input_chars: number;
    would_skip: boolean;
    passthrough_step: string | null;
  }>;
}

const PLAN_BATCH_CHAR_LIMIT = 50_000;
const PLAN_MAP_REDUCE_THRESHOLD = 100_000;

/**
 * Dry run: validate the request and gather inputs exactly as createKdagJobFromRequest
 * would, then report what the job would process — without inserting anything.
 * Same KdagJobRequestError surface as the real create (400 for "nothing new",
 * "no existing summary", bad consolidate sources, and so on).
 */
export async function planKdagJobFromRequest(body: KdagJobRequestBody): Promise<KdagJobPlan> {
  const prepared = await prepareJob(body);
  const inputs = prepared.inputs.map(i => ({ type: i.typeKey, chars: i.content?.length ?? 0 }));
  const transcriptInput = prepared.inputs.find(i => i.typeKey === 'transcript');
  const transcriptChars = transcriptInput?.content?.length ?? 0;

  let mapReduce: KdagJobPlan['map_reduce'] = null;
  if (prepared.definitionId) {
    const step = await querySingle<{ key: string; input_config: Record<string, unknown>; config: Record<string, unknown> }>(
      `SELECT key, input_config, config
         FROM kdag.job_definition_steps
        WHERE definition_id = $1 AND step_type = 'map_reduce'
        ORDER BY step_index
        LIMIT 1`,
      [prepared.definitionId]
    );
    if (step) {
      const inputType = (step.input_config?.input_type as string | undefined) || 'transcript';
      const content = prepared.inputs.find(i => i.typeKey === inputType)?.content ?? '';
      const chunkSize = (step.config?.chunk_size as number) || PLAN_BATCH_CHAR_LIMIT;
      const threshold = (step.config?.threshold as number) ?? PLAN_MAP_REDUCE_THRESHOLD;
      const belowThreshold = content.length <= threshold;
      const batchCount = belowThreshold ? 1 : splitIntoBatches(content, chunkSize).length;
      mapReduce = {
        step_key: step.key,
        threshold,
        chunk_size: chunkSize,
        below_threshold: belowThreshold,
        batch_count: batchCount,
        llm_calls: belowThreshold ? 1 : batchCount + 1,
      };
    }
  }

  const sizeGatedSteps: KdagJobPlan['size_gated_steps'] = [];
  if (prepared.definitionId) {
    const promptSteps = await query<{ key: string; input_source: string; input_config: Record<string, unknown>; config: Record<string, unknown> }>(
      `SELECT key, input_source, input_config, config
         FROM kdag.job_definition_steps
        WHERE definition_id = $1 AND step_type = 'prompt'
        ORDER BY step_index`,
      [prepared.definitionId]
    );
    for (const step of promptSteps) {
      const max = step.config?.max_input_chars;
      if (typeof max !== 'number' || !(max > 0)) continue;
      const knownChars = estimateKnownInputChars(step, prepared.inputs);
      const passthrough = step.config?.passthrough_step;
      sizeGatedSteps.push({
        step_key: step.key,
        max_input_chars: max,
        known_input_chars: knownChars,
        would_skip: knownChars > max,
        passthrough_step: typeof passthrough === 'string' && passthrough ? passthrough : null,
      });
    }
  }

  const meta = prepared.summaryMeta;
  return {
    job_type: prepared.jobTypeKey,
    definition_key: prepared.defKey,
    mode: meta?.mode ?? null,
    session: meta ? { id: meta.sessionId, nickname: meta.nickname } : null,
    existing_summary: meta?.existingSummary ?? false,
    input_chunks: meta && meta.mode !== 'consolidate'
      ? { offset: meta.chunkOffset, count: meta.chunkCount, total: meta.chunkOffset + meta.chunkCount }
      : null,
    consolidate_sources: meta?.consolidate ?? null,
    inputs,
    transcript_chars: transcriptChars,
    map_reduce: mapReduce,
    size_gated_steps: sizeGatedSteps,
  };
}

/**
 * Lower bound on a prompt step's resolved input size, computed from job inputs
 * alone. `{{step.KEY}}` placeholders resolve to '' because prior outputs do not
 * exist at plan time. Mirrors resolveStepInput in kdag-executor for the three
 * input sources.
 */
function estimateKnownInputChars(
  step: { input_source: string; input_config: Record<string, unknown> },
  inputs: Array<{ typeKey: string; content?: string | null }>
): number {
  const inputChars = (typeKey: string) => inputs.find(i => i.typeKey === typeKey)?.content?.length ?? 0;
  if (step.input_source === 'job_input') {
    return inputChars(step.input_config?.input_type as string);
  }
  if (step.input_source === 'template') {
    const template = (step.input_config?.template as string) || '';
    return template.replace(
      /\{\{(job_input|step|job|meta)\.([^}.]+)(?:\.([^}]+))?\}\}/g,
      (_m, ns, key) => (ns === 'job_input' ? ' '.repeat(inputChars(key)) : '')
    ).length;
  }
  return 0;
}

/**
 * Create a kdag.jobs row and all of its kdag.job_inputs rows. Does NOT start
 * a kdag.job_runs run. Returns the new job id and metadata.
 *
 * Throws KdagJobRequestError on validation failure.
 */
export async function createKdagJobFromRequest(
  body: KdagJobRequestBody,
  launchContext: LaunchContext = { kind: 'manual', id: null },
  notifyTarget?: NotifyTarget
): Promise<{
  jobId: string;
  jobType: string;
  definitionKey: string | null;
  createdAt: string;
}> {
  const prepared = await prepareJob(body);

  const job = await querySingle<{ id: string; created_at: string }>(
    `INSERT INTO kdag.jobs (job_type_id, assistant_id, project_id, definition_id, launched_by_kind, launched_by_id, notify_session_id, notify_os_banner)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, created_at`,
    [
      prepared.jobTypeId,
      prepared.assistantId,
      prepared.projectId,
      prepared.definitionId,
      launchContext.kind,
      launchContext.id,
      notifyTarget?.liveSessionId ?? null,
      notifyTarget?.osBanner ?? body.notify_os_banner === true,
    ]
  );

  for (const input of prepared.inputs) {
    const inputType = await querySingle<{ id: number }>(
      'SELECT id FROM kdag.input_types WHERE key = $1',
      [input.typeKey]
    );
    if (!inputType) {
      // Surface a diagnostic instead of letting the non-null assertion below
      // crash with `Cannot read properties of null (reading 'id')`. This
      // happens when new code lands ahead of its migration — fail loud, not
      // silently. Plan 019eb31d follow-up #2.
      throw new KdagJobRequestError(
        500,
        `Input type '${input.typeKey}' not found. Run db:migrate / db:seed.`
      );
    }
    await query(
      'INSERT INTO kdag.job_inputs (job_id, input_type_id, content, ref_type, ref_id) VALUES ($1, $2, $3, $4, $5)',
      [job!.id, inputType.id, input.content, input.refType, input.refId]
    );
  }

  log.info(
    { jobId: job!.id, jobType: prepared.jobTypeKey, definitionKey: prepared.defKey },
    'Job created'
  );

  return {
    jobId: job!.id,
    jobType: prepared.jobTypeKey,
    definitionKey: prepared.defKey,
    createdAt: job!.created_at,
  };
}

/**
 * Create a kdag.jobs row AND start (or queue) a kdag.job_runs run. Returns
 * both ids so the caller can record them in a fire ledger.
 *
 * - If the worker pool has capacity: pre-creates a run row with status='pending',
 *   then spawns executeJob in the background, which UPDATEs status='running'
 *   and started_at. The caller never has to wait on completion.
 * - If the pool is full and opts.queue is not false: creates the run as
 *   'queued' and inserts a kdag.job_queue entry; the queue worker picks it up.
 * - If the pool is full and opts.queue is false: throws KdagJobRequestError(409).
 *
 * Throws KdagJobRequestError(429) if the queue itself is full (>20 entries).
 */
/**
 * Resolve the model a run should use when the request carries none.
 *
 * Summary work (job type `session_summary`, or the `consolidate-session-summaries`
 * definition) uses the configured default for its assistant: `summary.defaultModel`
 * for Claude Code and `summary.codexDefaultModel` for Codex CLI. A blank Claude
 * setting resolves to Sonnet. Other assistants and non-summary jobs leave model
 * selection to their backend.
 *
 * Precedence at every call site: explicit request model → this fallback → CLI
 * default. Resolved BEFORE the kdag.job_runs insert so queued runs inherit it
 * from job_runs.model like any explicit model.
 */
export async function resolveSummaryModelFallback(jobId: string): Promise<string | undefined> {
  const row = await querySingle<{ job_type_key: string; definition_key: string | null; assistant_handle: string | null }>(
    `SELECT jt.key AS job_type_key, jd.key AS definition_key, a.handle AS assistant_handle
     FROM kdag.jobs j
     JOIN kdag.job_types jt ON jt.id = j.job_type_id
     LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
     LEFT JOIN assistants a ON a.id = j.assistant_id
     WHERE j.id = $1`,
    [jobId]
  );
  if (!row) return undefined;
  const isSummaryJob =
    row.job_type_key === 'session_summary' || row.definition_key === 'consolidate-session-summaries';
  if (!isSummaryJob) return undefined;
  if (row.assistant_handle === 'codex-cli') {
    const configured = (await getStringSetting('summary.codexDefaultModel', 'gpt-6.1-sol')).trim();
    return configured || undefined;
  }
  if (row.assistant_handle && row.assistant_handle !== 'claude-code') return undefined;
  const configured = (await getStringSetting('summary.defaultModel', 'sonnet')).trim();
  return configured || 'sonnet';
}

export async function createAndRunKdagJobFromRequest(
  body: KdagJobRequestBody,
  opts: RunOptions = {},
  launchContext: LaunchContext = { kind: 'manual', id: null },
  notifyTarget?: NotifyTarget
): Promise<{
  jobId: string;
  runId: string;
  status: 'started' | 'queued';
  position?: number;
  jobType: string;
  definitionKey: string | null;
}> {
  const shouldQueue = opts.queue !== false;
  const created = await createKdagJobFromRequest(body, launchContext, notifyTarget);

  // Explicit request model wins; summary jobs fall back to summary.defaultModel.
  const model = body.model || (await resolveSummaryModelFallback(created.jobId)) || null;

  if (!hasPoolCapacity()) {
    if (!shouldQueue) {
      // Job was already created above — carry its id so a fire ledger row can
      // link the orphaned job instead of recording `failed_to_run` without it.
      throw new KdagJobRequestError(409, 'Worker pool is full', { jobId: created.jobId });
    }
    const queueSize = await querySingle<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM kdag.job_queue",
      []
    );
    if (parseInt(queueSize!.count, 10) >= 20) {
      throw new KdagJobRequestError(429, 'Queue is full (max 20)', { jobId: created.jobId });
    }
    const run = await querySingle<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model, cli_flags)
       VALUES ($1, 'queued', $2, $3)
       RETURNING id`,
      [created.jobId, model, body.cli_flags ? JSON.stringify(body.cli_flags) : null]
    );
    await query(
      `INSERT INTO kdag.job_queue (job_id, run_id, step_timeout_ms, batch_delay_ms, is_retry)
       VALUES ($1, $2, $3, $4, false)`,
      [created.jobId, run!.id, opts.stepTimeoutMs || null, opts.batchDelayMs || null]
    );
    const posResult = await querySingle<{ position: string }>(
      "SELECT COUNT(*)::text AS position FROM kdag.job_queue WHERE created_at <= (SELECT created_at FROM kdag.job_queue WHERE run_id = $1)",
      [run!.id]
    );
    const position = parseInt(posResult!.position, 10);
    log.info({ jobId: created.jobId, runId: run!.id, position }, 'Job queued');
    return { jobId: created.jobId, runId: run!.id, status: 'queued', position, jobType: created.jobType, definitionKey: created.definitionKey };
  }

  // Capacity available — pre-create a pending run so the caller has a runId
  // before executeJob takes over.
  const run = await querySingle<{ id: string }>(
    `INSERT INTO kdag.job_runs (job_id, status, model, cli_flags)
     VALUES ($1, 'pending', $2, $3)
     RETURNING id`,
    [created.jobId, model, body.cli_flags ? JSON.stringify(body.cli_flags) : null]
  );

  executeJob(created.jobId, {
    model: model || undefined,
    cliFlags: body.cli_flags,
    stepTimeoutMs: opts.stepTimeoutMs,
    batchDelayMs: opts.batchDelayMs,
    existingRunId: run!.id,
  }).catch(err => {
    log.error({ jobId: created.jobId, runId: run!.id, err: err.message }, 'Unhandled job execution error');
  });

  return {
    jobId: created.jobId,
    runId: run!.id,
    status: 'started',
    jobType: created.jobType,
    definitionKey: created.definitionKey,
  };
}
