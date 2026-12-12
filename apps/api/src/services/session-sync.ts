/**
 * Session sync service.
 * Parses session transcripts and stores in PostgreSQL for full-text search.
 * Supports both Claude Code and Codex CLI session formats.
 */

import { workerLogger } from '../lib/logger';
import * as fs from 'fs';
import { createHash } from 'crypto';

const log = workerLogger.child({ component: 'session-sync' });
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import pool, { query, querySingle } from '../db/client';
import { reconcileSessionDocsInBackground } from './summary-embeddings';
import { getStringSetting } from './settings';
import { CLAUDE_CONTINUATION_PROMPT_RE, CLAUDE_CONTINUATION_CHUNK_RE } from './session-compaction-markers';
import {
  buildUsageBuckets,
  hostTimezone,
  normalizeTimezone,
  type UsageBucket,
  type UsageEvent,
} from './usage';

/** md5 of a UTF-8 string, matching Postgres `md5(content)` for chunk diffing. */
function md5(content: string): string {
  return createHash('md5').update(content, 'utf8').digest('hex');
}

/** Parse transcript timestamps without allowing Invalid Date into sync state. */
function parseValidTimestamp(value: unknown): Date | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) {
    return undefined;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

const CHUNK_TARGET_SIZE = 2000; // Target characters per chunk
const CHUNK_MIN_SIZE = 500;    // Don't create tiny trailing chunks
const BATCH_SIZE = 20;         // Max sessions to process per sync cycle
// Periodic self-heal for incremental (tail) syncing: every time a session file
// crosses a multiple of this many bytes, do a full re-parse instead of a tail
// parse so any accumulated drift in the persisted offsets is corrected. 512 KB
// balances "rare enough to keep the O(tail) win" against "frequent enough to
// bound drift" without needing a separate sync-counter column (DBG-002 Phase 2).
const SELF_HEAL_BYTES = 512 * 1024;

/** The prompt Claude Code injects as the first user turn after /compact. */
const CONTINUATION_PROMPT_RE = CLAUDE_CONTINUATION_PROMPT_RE;

interface ContentComposition {
  proseChars: number;
  toolResultChars: number;
  /** True when the content is a /compact continuation prompt (a new context window starts here). */
  isContinuation: boolean;
}

/** Character length of a tool_result payload as the model would have seen it. */
export function measureToolResultChars(content: unknown): number {
  if (content === undefined || content === null) return 0;
  if (typeof content === 'string') return content.length;
  try {
    return JSON.stringify(content).length;
  } catch {
    return 0;
  }
}

/**
 * Split a Claude message's content into the characters a session summary can
 * see (text, thinking, tool-call inputs) and the characters it cannot (tool
 * results). Used for the context-composition counters on the sessions row.
 */
export function measureClaudeContentComposition(content: unknown): ContentComposition {
  const out: ContentComposition = { proseChars: 0, toolResultChars: 0, isContinuation: false };
  if (typeof content === 'string') {
    out.proseChars += content.length;
    out.isContinuation = CONTINUATION_PROMPT_RE.test(content);
    return out;
  }
  if (!Array.isArray(content)) return out;
  for (const block of content as Array<Record<string, unknown>>) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      out.proseChars += block.text.length;
      if (!out.isContinuation && CONTINUATION_PROMPT_RE.test(block.text)) out.isContinuation = true;
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      out.proseChars += block.thinking.length;
    } else if (block.type === 'tool_use') {
      out.proseChars += block.input === undefined ? 0 : JSON.stringify(block.input).length;
    } else if (block.type === 'tool_result') {
      out.toolResultChars += measureToolResultChars(block.content);
    }
  }
  return out;
}

// Tools whose results we want preserved in session chunks (most results are stripped for size).
const WHITELISTED_TOOL_RESULTS = new Set<string>([
  'mcp__khef__check_live_messages',
  'check_live_messages',
]);

/**
 * Synthetic live-message nudges that `deliverLiveMessage` types directly into
 * a session's terminal as user input (e.g. the kdag completion notifier).
 * Claude/Codex record these as ordinary user messages, so without filtering
 * they enter session_chunks and become summarizable transcript content — and
 * the next incremental session summary can end up summarizing its OWN
 * completion notification (the "Compaction complete. Standing by..." junk
 * summary that wedged session "delta"). Plan 019ecd70 follow-up.
 *
 * Matched against the START of a user message's text. Kept narrow — only the
 * machine-generated `Live message from <synthetic-sender>:` prefixes the
 * delivery path emits — so real user text that happens to quote a live
 * message is not dropped. Mirror new synthetic senders here if added.
 */
const SYNTHETIC_NUDGE_PREFIXES = [
  'Live message from kdag:notifier:',
  'Live message from agent-questions:',
  'Live message from system:',
];

/**
 * True when a user-message string is a synthetic delivery-path nudge that
 * should be excluded from session_chunks. Only inspects user messages; tool
 * results and assistant turns are never treated as nudges.
 */
function isSyntheticNudge(role: 'user' | 'assistant', content: string): boolean {
  if (role !== 'user') return false;
  const trimmed = content.trimStart();
  return SYNTHETIC_NUDGE_PREFIXES.some(prefix => trimmed.startsWith(prefix));
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c: any) => c.text as string)
      .join('\n');
  }
  return '';
}

// Base paths for each assistant's sessions
export const SESSION_PATHS: Record<string, { basePath: string; structure: 'project' | 'date' }> = {
  'claude-code': {
    basePath: path.join(os.homedir(), '.claude', 'projects'),
    structure: 'project', // <project-dir>/<session-id>.jsonl
  },
  'codex-cli': {
    basePath: path.join(os.homedir(), '.codex', 'sessions'),
    structure: 'date', // <year>/<month>/<day>/<name>-<timestamp>-<session-id>.jsonl
  },
};

export interface SessionSyncOptions {
  force?: boolean;
  /** Include only transcript files whose filesystem mtime is at or after this instant. */
  modifiedSince?: Date;
}

export interface SessionSyncResult {
  synced: number;
  updated: number;
  skipped: number;
  errors: number;
  chunks_created: number;
}

export interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: Date;
}

export interface UsageStats {
  model: string | null;
  currentModel?: string | null;
  reasoningEffort?: string | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheCreationTokens: number;
  totalCacheReadTokens: number;
  contextWindowTokens: number; // last turn's context fill (input + cache_creation + cache_read)
  /**
   * Characters of summarizable content (user/assistant text, thinking, tool-call
   * inputs) since the last compaction boundary. Estimates the part of the
   * context window a session summary can see.
   */
  contextProseChars: number;
  /**
   * Characters of tool results since the last compaction boundary. Tool results
   * are stripped from session chunks (except WHITELISTED_TOOL_RESULTS), so this
   * is the part of the context window a session summary never sees.
   */
  contextToolResultChars: number;
  /**
   * First non-zero assistant usage total after the last compaction boundary:
   * the window before any work in this cycle (system prompt, instructions,
   * tool schemas, first message). Null when not yet measured in this cycle.
   */
  contextBaselineTokens: number | null;
  /** Timestamp of the turn that produced contextBaselineTokens. */
  contextBaselineAt: Date | null;
  /**
   * Cache-read tokens on the baseline turn: the prefix shared with every other
   * session (the provider's own system prompt on Claude Code). Null with the
   * baseline.
   */
  contextBaselineSharedTokens: number | null;
  /** Per-turn deltas grouped by configured local calendar day, hour, and model. */
  buckets?: UsageBucket[];
  /** Latest provider-owned quota snapshot observed in the transcript. */
  providerRateLimits?: Record<string, unknown> | null;
  providerRateLimitsAt?: Date;
}

export interface ParsedSession {
  sessionId: string;
  name?: string;
  summary?: string;
  messages: ParsedMessage[];
  projectPath?: string;
  startedAt?: Date;
  endedAt?: Date;
  fileSize: number;
  filePath: string;
  usage: UsageStats;
}

/**
 * Prior state carried into a resumable (tail) parse so the parse can begin at a
 * byte offset instead of offset 0 and still produce output identical to a full
 * parse. Empty for a full parse.
 *
 * - `messageCountBefore` / prior usage totals: the state accumulated before the
 *   tail's starting record, as stored on the sessions row at the last sync.
 * - `toolUseIdToName`: the tool_use id → name map from before the tail, so a
 *   whitelisted tool_result in the tail can resolve a tool_use that appeared
 *   earlier. When resuming from chunk_boundary_offset the tool_use is usually in
 *   the re-read span, but the caller still passes the prior map and applies a
 *   fallback guard if any whitelisted tool_result can't be resolved.
 */
export interface ResumeState {
  messageCountBefore: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheCreationTokens: number;
  totalCacheReadTokens: number;
  contextWindowTokens: number;
  contextProseChars: number;
  contextToolResultChars: number;
  contextBaselineTokens: number | null;
  contextBaselineAt: Date | null;
  contextBaselineSharedTokens: number | null;
  model: string | null;
  currentModel?: string | null;
  reasoningEffort?: string | null;
  startedAt?: Date;
  endedAt?: Date;
  summary?: string;
  providerRateLimits: Record<string, unknown> | null;
  providerRateLimitsAt?: Date;
}

/**
 * Options controlling a resumable parse.
 * - `startByte`: byte offset to begin reading (0 = whole file).
 * - `usageFromByte`: only accumulate usage token deltas from records whose start
 *   offset is at or past this. The span [startByte, usageFromByte) is re-read for
 *   chunk CONTENT only — its usage was already counted into the stored totals at
 *   the previous sync, so counting it again would double-count the trailing chunk.
 * - `prior`: prior accumulated state (see ResumeState).
 */
export interface ParseOptions {
  startByte?: number;
  usageFromByte?: number;
  prior?: ResumeState;
  /** IANA timezone used to convert each usage event into a local day/hour bucket. */
  usageTimezone?: string;
}

/**
 * A parse result plus per-message byte offsets. `messageOffsets[i]` is the byte
 * start of the JSONL record that produced `messages[i]` — used to compute the
 * next chunk_boundary_offset for tail syncing. On a resumed parse, `messages`
 * already includes the prior message-count baseline as a numeric offset (the
 * first `prior.messageCountBefore` entries are NOT re-materialized; only tail
 * messages are present, with their real offsets).
 */
export interface ParsedSessionWithOffsets extends ParsedSession {
  /** Byte start offset of each message in `messages` (same length/order). */
  messageOffsets: number[];
  /** Total messages in the whole file (prior baseline + tail), for the sessions row. */
  totalMessageCount: number;
  /** True if a whitelisted tool_result referenced a tool_use not seen in this parse span. */
  unresolvedWhitelistedResult: boolean;
  /**
   * Byte offset just past the last SUCCESSFULLY-PARSED record. Persisted as
   * synced_bytes instead of stat.size at parse start: if the file was caught
   * mid-append, its final partial record fails JSON.parse and is excluded here,
   * so the recorded watermark lands on a clean record boundary. That makes the
   * next tail parse's usage gate exact — the completed record re-appears wholly
   * past this watermark and is counted then, with no under- or over-count.
   */
  lastConsumedOffset: number;
}

function parseEffort(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(value) ? value : null;
}

function emptyResumeState(): ResumeState {
  return {
    messageCountBefore: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheCreationTokens: 0,
    totalCacheReadTokens: 0,
    contextWindowTokens: 0,
    contextProseChars: 0,
    contextToolResultChars: 0,
    contextBaselineTokens: null,
    contextBaselineAt: null,
    contextBaselineSharedTokens: null,
    model: null,
    currentModel: null,
    reasoningEffort: null,
    providerRateLimits: null,
  };
}

interface SessionChunk {
  chunkIndex: number;
  content: string;
  messageCount: number;
  /**
   * Timestamp of the first message in this chunk whose formatted content
   * matches a compaction marker (a Claude /compact continuation prompt or a
   * Codex context-compaction marker). Undefined when the chunk contains no
   * marker, or when the matching message carried no timestamp. Used to stamp
   * session_compactions.event_at with the real time the /compact ran.
   */
  markerTimestamp?: Date;
  /** Exact marker message, without unrelated turns sharing its chunk. */
  markerContent?: string;
}

// ── Parsing ─────────────────────────────────────────────────────────

/**
 * One JSONL record read from a file, with its exact byte position. `startOffset`
 * is the absolute byte offset of the record's first byte; `endOffset` is the
 * offset just past its terminating newline (i.e. the start of the next record).
 * Byte offsets — not character offsets — so multi-byte UTF-8 content stays exact
 * and the offsets can be persisted and seeked to.
 */
interface JsonlRecord {
  text: string;
  startOffset: number;
  endOffset: number;
}

/**
 * Read newline-delimited JSON records from `filePath` starting at byte offset
 * `startByte`, yielding each record with its byte range. Splits on the raw `\n`
 * byte (0x0A) over Buffers so byte offsets are exact regardless of UTF-8 width.
 *
 * A trailing fragment with no terminating newline IS yielded (a complete JSONL
 * file's last record has no trailing newline). Correctness is enforced by the
 * caller's `JSON.parse` — an incomplete record still being written fails to parse
 * and is skipped. Its `endOffset` is EOF, which equals the `synced_bytes` the
 * caller records; once more is appended the record gains its newline and re-parses
 * cleanly from the chunk_boundary_offset on the next sync.
 *
 * `startByte` is assumed to sit on a record boundary (offset 0, or a persisted
 * chunk_boundary_offset produced by this same reader). The caller falls back to
 * a full parse if a record at that offset fails to JSON.parse.
 */
async function* readJsonlRecords(
  filePath: string,
  startByte: number
): AsyncGenerator<JsonlRecord> {
  const stream = fs.createReadStream(filePath, { start: startByte });
  const NL = 0x0a;
  let carry: Buffer = Buffer.alloc(0);
  let cursor = startByte; // absolute byte offset of carry[0]

  for await (const rawChunk of stream) {
    const chunk = rawChunk as Buffer;
    let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let searchFrom = 0;
    let nl: number;
    while ((nl = buf.indexOf(NL, searchFrom)) !== -1) {
      const lineBuf = buf.subarray(searchFrom, nl);
      const recStart = cursor + searchFrom;
      const recEnd = cursor + nl + 1; // past the newline
      const text = lineBuf.toString('utf-8');
      if (text.trim()) {
        yield { text, startOffset: recStart, endOffset: recEnd };
      }
      searchFrom = nl + 1;
    }
    // Keep the unterminated remainder for the next chunk.
    carry = buf.subarray(searchFrom);
    cursor += searchFrom;
  }

  // Yield the final unterminated record (a complete JSONL file ends without a
  // trailing newline). endOffset is EOF. If this record is actually incomplete
  // (mid-append), JSON.parse in the caller rejects it and it is skipped.
  if (carry.length) {
    const text = carry.toString('utf-8');
    if (text.trim()) {
      yield { text, startOffset: cursor, endOffset: cursor + carry.length };
    }
  }
}

/**
 * Extract session ID from filename.
 * Claude: <session-id>.jsonl
 * Codex: <name>-<timestamp>-<session-id>.jsonl
 */
function extractSessionId(filename: string, structure: 'project' | 'date'): { sessionId: string; name?: string } {
  const basename = filename.replace('.jsonl', '');

  if (structure === 'project') {
    return { sessionId: basename };
  }

  // Codex format: name-2026-01-31T17-49-39-00000000-0000-7000-8000-2e33fc11d0b2
  // The session ID is the UUID at the end
  const uuidMatch = basename.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/);
  if (uuidMatch) {
    const sessionId = uuidMatch[1];
    // Extract name (everything before the timestamp)
    const prefix = basename.slice(0, basename.indexOf(sessionId) - 1);
    // Remove timestamp portion (last part with T and dashes)
    const timestampMatch = prefix.match(/-\d{4}-\d{2}-\d{2}T[\d-]+$/);
    const name = timestampMatch ? prefix.slice(0, prefix.length - timestampMatch[0].length) : prefix;
    return { sessionId, name: name || undefined };
  }

  return { sessionId: basename };
}

/**
 * Parse a Claude Code session file.
 *
 * Resumable: with `opts.startByte` the parse begins at a byte offset instead of
 * offset 0, carrying `opts.prior` state so the result is identical to a full
 * parse of the whole file (the crux of DBG-002 Phase 2's incremental sync). With
 * no options it parses the whole file exactly as before. `opts.usageFromByte`
 * gates token accumulation so records re-read only for chunk content (already
 * counted at the last sync) don't double-count.
 */
export async function parseClaudeSession(
  filePath: string,
  opts: ParseOptions = {}
): Promise<ParsedSessionWithOffsets> {
  const stat = fs.statSync(filePath);
  const startByte = opts.startByte ?? 0;
  const usageFromByte = opts.usageFromByte ?? 0;
  const prior = opts.prior ?? emptyResumeState();
  const usageTimezone = normalizeTimezone(opts.usageTimezone);

  const messages: ParsedMessage[] = [];
  const messageOffsets: number[] = [];
  let summary: string | undefined = prior.summary;
  let startedAt: Date | undefined = prior.startedAt;
  let endedAt: Date | undefined = prior.endedAt;
  const modelCounts = new Map<string, number>();
  // Seed usage totals from prior so a tail parse adds its deltas on top.
  let totalInputTokens = prior.totalInputTokens;
  let totalOutputTokens = prior.totalOutputTokens;
  let totalCacheCreationTokens = prior.totalCacheCreationTokens;
  let totalCacheReadTokens = prior.totalCacheReadTokens;
  let lastContextWindowTokens = prior.contextWindowTokens;
  let contextProseChars = prior.contextProseChars ?? 0;
  let contextToolResultChars = prior.contextToolResultChars ?? 0;
  let contextBaselineTokens: number | null = prior.contextBaselineTokens ?? null;
  let contextBaselineAt: Date | null = prior.contextBaselineAt ?? null;
  let contextBaselineSharedTokens: number | null = prior.contextBaselineSharedTokens ?? null;
  let lastModel = prior.model;
  let latestModel = prior.currentModel ?? null;
  let reasoningEffort = prior.reasoningEffort ?? null;
  const usageEvents: UsageEvent[] = [];
  // `message.id`s whose usage has already been accrued this parse. See the
  // dedup note at the accrual site below.
  const seenUsageIds = new Set<string>();
  // Track tool_use id -> tool name so a tool_result can look up its originating
  // tool. On a tail parse this starts empty and is populated from the re-read
  // span; a whitelisted tool_result whose tool_use predates the span flips
  // `unresolvedWhitelistedResult`, telling the caller to fall back to a full parse.
  const toolUseIdToName = new Map<string, string>();
  let unresolvedWhitelistedResult = false;
  // endOffset of the last record that parsed cleanly — the persisted watermark.
  let lastConsumedOffset = startByte;

  for await (const rec of readJsonlRecords(filePath, startByte)) {
    // Gate on endOffset, not startOffset: if a prior sync recorded synced_bytes
    // mid-record (file caught during an append), the now-completed record starts
    // BEFORE that watermark but ends past it — endOffset > usageFromByte counts it
    // exactly once, while records already fully counted end at/before the watermark.
    const accrueUsage = rec.endOffset > usageFromByte;
    try {
      const entry = JSON.parse(rec.text);
      // Only advance the watermark on a clean parse, so a trailing partial record
      // (mid-append) leaves synced_bytes on the last good boundary.
      lastConsumedOffset = rec.endOffset;

      // Track timestamps
      if (entry.timestamp) {
        const ts = parseValidTimestamp(entry.timestamp);
        if (ts) {
          if (!startedAt || ts < startedAt) startedAt = ts;
          if (!endedAt || ts > endedAt) endedAt = ts;
        }
      }

      if (accrueUsage) {
        const model = entry.type === 'api-request' ? entry.params?.model
          : entry.type === 'assistant' ? entry.message?.model : undefined;
        if (typeof model === 'string' && model && !model.startsWith('<')) {
          const effort = entry.type === 'api-request' ? entry.params?.output_config?.effort
            : entry.effort ?? entry.perTurnEffort;
          if (model !== latestModel) reasoningEffort = null;
          latestModel = model;
          if (effort !== undefined) reasoningEffort = parseEffort(effort);
        }
      }

      // Capture summary
      if (entry.type === 'summary' && entry.summary) {
        summary = entry.summary;
        continue;
      }

      // Skip non-conversation entries
      if (!['user', 'assistant'].includes(entry.type)) continue;

      const message = entry.message;
      if (!message?.content) continue;

      // Track usage from assistant messages. Gated on accrueUsage so records in
      // the [startByte, usageFromByte) content-only span (already summed into the
      // stored totals last sync) don't get counted twice.
      // One API response is written to the transcript as several assistant
      // entries — a thinking/text block, then each tool_use — and every one of
      // them repeats the SAME `message.usage`. Accruing per entry counts a
      // single response two to eighteen times, which inflated estimated spend
      // by ~1.76x on this repo's transcripts. Accrue once per `message.id`.
      //
      // Ids are collected across the whole re-read span, including records
      // below `usageFromByte` that are not themselves accrued, so a response
      // whose entries straddle the tail watermark is not counted a second time.
      // Entries with no id (older transcripts) fall through to per-entry
      // accrual rather than being dropped.
      let usageIsRepeat = false;
      if (entry.type === 'assistant' && message.usage) {
        const usageId: string | undefined = message.id;
        if (usageId) {
          usageIsRepeat = seenUsageIds.has(usageId);
          seenUsageIds.add(usageId);
        }
      }

      if (accrueUsage && !usageIsRepeat && entry.type === 'assistant' && message.usage) {
        const u = message.usage;
        totalInputTokens += (u.input_tokens || 0);
        totalOutputTokens += (u.output_tokens || 0);
        totalCacheCreationTokens += (u.cache_creation_input_tokens || 0);
        totalCacheReadTokens += (u.cache_read_input_tokens || 0);
        // Track last turn's context fill (sum of all input token types). Skip
        // all-zero samples — tool-use-only turns and streaming-incomplete
        // turns can land here with no usage payload, and overwriting the
        // running value would clobber a real previous reading with 0, which
        // then poisons `sessions.context_window_tokens` (the value the session
        // UI's context-usage display reads). Post-/compact behavior is still
        // correct: the continuation prompt forces a model invocation whose
        // assistant message carries a real usage payload, overwriting the
        // stale pre-compact high.
        const computed = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        if (computed > 0) {
          lastContextWindowTokens = computed;
          // Baseline = first non-zero reading in this cycle. A later zero
          // sample never clears it (it is skipped above), and a later non-zero
          // sample never replaces it.
          if (contextBaselineTokens === null) {
            contextBaselineTokens = computed;
            contextBaselineAt = parseValidTimestamp(entry.timestamp) ?? null;
            contextBaselineSharedTokens = u.cache_read_input_tokens || 0;
          }
        }
        usageEvents.push({
          timestamp: parseValidTimestamp(entry.timestamp),
          model: message.model || lastModel,
          inputTokens: u.input_tokens || 0,
          outputTokens: u.output_tokens || 0,
          cacheCreationTokens: u.cache_creation_input_tokens || 0,
          cacheReadTokens: u.cache_read_input_tokens || 0,
        });
      }
      if (entry.type === 'assistant' && message.model) {
        lastModel = message.model;
        modelCounts.set(message.model, (modelCounts.get(message.model) || 0) + 1);
      }

      // Context composition accounting (UsageStats.contextProseChars /
      // contextToolResultChars). Gated on accrueUsage like the token totals so
      // a tail parse's re-read span is not double counted. A /compact
      // continuation prompt opens a fresh window, so the counters reset before
      // that prompt is counted.
      if (accrueUsage) {
        const comp = measureClaudeContentComposition(message.content);
        if (comp.isContinuation) {
          contextProseChars = 0;
          contextToolResultChars = 0;
          contextBaselineTokens = null;
          contextBaselineAt = null;
          contextBaselineSharedTokens = null;
        }
        contextProseChars += comp.proseChars;
        contextToolResultChars += comp.toolResultChars;
      }

      let content = '';

      // Handle string content (common for user messages)
      if (typeof message.content === 'string') {
        content = message.content;
      }
      // Handle array content (common for assistant messages)
      else if (Array.isArray(message.content)) {
        const textParts: string[] = [];
        const seenTools = new Set<string>();
        for (const block of message.content) {
          if (block.type === 'text' && block.text) {
            textParts.push(block.text);
          }
          // Include thinking for assistant messages
          if (block.type === 'thinking' && block.thinking && entry.type === 'assistant') {
            textParts.push(`[Thinking] ${block.thinking}`);
          }
          // Include tool usage (deduplicated within message)
          if (block.type === 'tool_use' && block.name) {
            if (block.id) toolUseIdToName.set(block.id, block.name);
            // Preserve full Bash commands; truncate other tool inputs for size.
            let inputKey: string;
            if (
              block.name === 'Bash'
              && block.input
              && typeof block.input === 'object'
              && typeof (block.input as { command?: unknown }).command === 'string'
            ) {
              inputKey = (block.input as { command: string }).command;
            } else {
              inputKey = block.input ? JSON.stringify(block.input).slice(0, 200) : '';
            }
            // Dedup key stays truncated so identical short prefixes collapse the same as before.
            const toolSig = `${block.name}:${inputKey.slice(0, 200)}`;
            if (!seenTools.has(toolSig)) {
              seenTools.add(toolSig);
              textParts.push(`[Tool: ${block.name}] ${inputKey}`);
            }
          }
          // Preserve tool results for whitelisted tools (e.g., live message reads).
          if (block.type === 'tool_result' && block.tool_use_id) {
            const toolName = toolUseIdToName.get(block.tool_use_id);
            if (toolName === undefined) {
              // tool_use for this result was not in the parsed span. On a full
              // parse this can't happen for a real pair; on a tail parse it means
              // the tool_use predates startByte — we can't tell if it was
              // whitelisted, so flag for a full-parse fallback to be safe.
              if (startByte > 0) unresolvedWhitelistedResult = true;
            } else if (WHITELISTED_TOOL_RESULTS.has(toolName)) {
              const resultText = extractToolResultText(block.content);
              if (resultText) {
                textParts.push(`[Tool Result: ${toolName}] ${resultText}`);
              }
            }
          }
        }
        content = textParts.join('\n');
      }

      if (content && !isSyntheticNudge(entry.type as 'user' | 'assistant', content)) {
        messages.push({
          role: entry.type as 'user' | 'assistant',
          content,
          timestamp: parseValidTimestamp(entry.timestamp),
        });
        messageOffsets.push(rec.startOffset);
      }
    } catch {
      // Skip unparseable lines
    }
  }

  const filename = path.basename(filePath);
  const { sessionId } = extractSessionId(filename, 'project');

  // Determine primary model (most frequent). On a tail parse, fold in the prior
  // model so a tail with no assistant turns keeps the established model.
  let primaryModel: string | null = null;
  let maxCount = 0;
  for (const [model, count] of modelCounts) {
    if (count > maxCount) {
      primaryModel = model;
      maxCount = count;
    }
  }
  if (primaryModel === null) primaryModel = prior.model;

  return {
    sessionId,
    summary,
    messages,
    startedAt,
    endedAt,
    fileSize: stat.size,
    filePath,
    usage: {
      model: primaryModel,
      currentModel: latestModel,
      reasoningEffort,
      totalInputTokens,
      totalOutputTokens,
      totalCacheCreationTokens,
      totalCacheReadTokens,
      contextWindowTokens: lastContextWindowTokens,
      contextProseChars,
      contextToolResultChars,
      contextBaselineTokens,
      contextBaselineAt,
      contextBaselineSharedTokens,
      buckets: buildUsageBuckets(
        usageEvents,
        startedAt && Number.isFinite(startedAt.getTime()) ? startedAt : stat.mtime,
        usageTimezone,
      ),
    },
    messageOffsets,
    totalMessageCount: prior.messageCountBefore + messages.length,
    unresolvedWhitelistedResult,
    lastConsumedOffset,
  };
}

export interface CodexSessionMeta {
  sessionId: string;
  cwd: string | null;
  startedAt: Date | null;
  filePath: string;
  mtime: Date;
}

/**
 * Read the Claude Code agent-view marker from a session JSONL, if present.
 *
 * Claude Code v2.1's agent view (the `claude agents` grid / background sessions)
 * writes an `{"type":"agent-name","agentName":"..."}` record near the top of the
 * transcript — and every switch/dispatch in that grid spawns a NEW session_id +
 * new file carrying the same agentName. These are not terminal-attached
 * interactive sessions; auto-nicknaming each one produces a churn of throwaway
 * nicknames (torie → gerda → sue → …) for what the user experiences as one task.
 *
 * Returns the agentName when the marker is found in the head-of-file window,
 * else null (a normal interactive session). Scans only a head-of-file window so
 * this is cheap to call at nickname-assignment time.
 *
 * The marker's position is not fixed: CC writes it as early as line 2 (grid
 * dispatch) or as deep as ~line 29 (sessions with a longer metadata preamble),
 * interleaved after the first message. The default 40-line window covers the
 * observed spread with margin while staying a cheap head read.
 */
export async function readClaudeAgentName(
  filePath: string,
  opts?: { maxLines?: number }
): Promise<string | null> {
  const maxLines = opts?.maxLines ?? 40;

  let stream: fs.ReadStream;
  try {
    stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
  } catch {
    return null; // file gone / unreadable — treat as non-agent
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let scanned = 0;
  try {
    for await (const line of rl) {
      if (scanned++ >= maxLines) break;
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === 'agent-name' && typeof entry.agentName === 'string' && entry.agentName.trim()) {
          return entry.agentName.trim();
        }
      } catch {
        // Malformed JSON line — skip and keep scanning the head window
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}

/**
 * Read just session_meta from a Codex JSONL without parsing the whole file.
 * Modern Codex transcripts emit session_meta as the first record; we still
 * scan a small head-of-file window in case future versions reorder.
 */
export async function readCodexSessionMeta(
  filePath: string,
  opts?: { maxLines?: number }
): Promise<CodexSessionMeta | null> {
  const stat = fs.statSync(filePath);
  const maxLines = opts?.maxLines ?? 20;

  const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let scanned = 0;
  try {
    for await (const line of rl) {
      if (scanned++ >= maxLines) break;
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type !== 'session_meta') continue;
        const payload = entry.payload ?? {};
        if (typeof payload.id !== 'string' || !payload.id) continue;
        const startedAt = parseValidTimestamp(payload.timestamp)
          ?? parseValidTimestamp(entry.timestamp)
          ?? null;
        return {
          sessionId: payload.id,
          cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : null,
          startedAt,
          filePath,
          mtime: stat.mtime,
        };
      } catch {
        // Malformed JSON line — skip and keep scanning the head window
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}

/**
 * Parse a Codex CLI session file.
 */
export async function parseCodexSession(
  filePath: string,
  opts: ParseOptions = {}
): Promise<ParsedSessionWithOffsets> {
  const stat = fs.statSync(filePath);
  const startByte = opts.startByte ?? 0;
  const usageFromByte = opts.usageFromByte ?? 0;
  const prior = opts.prior ?? emptyResumeState();
  const usageTimezone = normalizeTimezone(opts.usageTimezone);

  const messages: ParsedMessage[] = [];
  const messageOffsets: number[] = [];
  // Forks can include their parent's session_meta after their own header.
  // Match registration's first-header identity, including when a tail starts
  // after that header; inherited metadata must never redirect writes to a parent.
  const headMeta = startByte > 0 ? await readCodexSessionMeta(filePath) : null;
  let sessionIdFromMeta: string | undefined = headMeta?.sessionId;
  let projectPath: string | undefined = headMeta?.cwd ?? undefined;
  let startedAt: Date | undefined = prior.startedAt ?? headMeta?.startedAt ?? undefined;
  let endedAt: Date | undefined = prior.endedAt;
  const modelCounts = new Map<string, number>();
  let totalInputTokens = prior.totalInputTokens;
  let totalOutputTokens = prior.totalOutputTokens;
  let totalCacheCreationTokens = prior.totalCacheCreationTokens;
  let totalCacheReadTokens = prior.totalCacheReadTokens;
  let lastContextWindowTokens = prior.contextWindowTokens;
  let contextProseChars = prior.contextProseChars ?? 0;
  let contextToolResultChars = prior.contextToolResultChars ?? 0;
  let contextBaselineTokens: number | null = prior.contextBaselineTokens ?? null;
  let contextBaselineAt: Date | null = prior.contextBaselineAt ?? null;
  let contextBaselineSharedTokens: number | null = prior.contextBaselineSharedTokens ?? null;
  let currentModel = prior.model;
  let latestModel = prior.currentModel ?? null;
  let reasoningEffort = prior.reasoningEffort ?? null;
  let providerRateLimits = prior.providerRateLimits;
  let providerRateLimitsAt = prior.providerRateLimitsAt;
  const usageEvents: UsageEvent[] = [];
  const toolUseIdToName = new Map<string, string>();
  let unresolvedWhitelistedResult = false;
  // Byte offset of the record currently being processed, so addMessage can stamp
  // each message's origin for the tail-sync chunk_boundary_offset computation.
  let currentOffset = 0;
  // endOffset of the last cleanly-parsed record — the persisted synced_bytes.
  let lastConsumedOffset = startByte;

  const addMessage = (role: 'user' | 'assistant', content: string, timestamp?: string) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    // Drop synthetic delivery-path nudges so they never enter session_chunks.
    if (isSyntheticNudge(role, trimmed)) return;
    messages.push({
      role,
      content: trimmed,
      timestamp: parseValidTimestamp(timestamp),
    });
    messageOffsets.push(currentOffset);
  };

  const extractCodexContent = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';

    return content
      .map((block: any) => {
        if (!block || typeof block !== 'object') return '';
        if (
          ['text', 'input_text', 'output_text'].includes(block.type)
          && typeof block.text === 'string'
        ) {
          return block.text;
        }
        if (block.type === 'compaction') {
          const summary = typeof block.text === 'string'
            ? block.text
            : typeof block.summary === 'string'
              ? block.summary
              : typeof block.content === 'string'
                ? block.content
                : '';
          const detail = summary.trim()
            || (typeof block.encrypted_content === 'string' && block.encrypted_content
              ? 'Codex stored this compaction summary as encrypted_content; Khef cannot decrypt it.'
              : 'Codex compacted prior context.');
          return `[Tool: context_compaction] ${detail}`;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  };

  const trackTokenUsage = (usage: any, timestamp?: string) => {
    if (!usage || typeof usage !== 'object') return;
    const total = usage.total_token_usage ?? usage;
    const last = usage.last_token_usage ?? total;

    const totalCachedInput = total.cached_input_tokens || total.cache_read_input_tokens || 0;
    const lastCachedInput = last.cached_input_tokens || last.cache_read_input_tokens || 0;
    const totalCacheWrite = total.cache_write_input_tokens || total.cache_creation_input_tokens || 0;
    const lastCacheWrite = last.cache_write_input_tokens || last.cache_creation_input_tokens || 0;
    // Codex reports cache reads and writes as subsets of input_tokens. Normalize
    // the stored input column to uncached input so each category is priced once.
    totalInputTokens = Math.max(0, (total.input_tokens || 0) - totalCachedInput - totalCacheWrite);
    totalOutputTokens = total.output_tokens || 0;
    totalCacheCreationTokens = totalCacheWrite;
    totalCacheReadTokens = totalCachedInput;
    // Skip all-zero last-usage samples — see the Claude parser above for the
    // full rationale. Same defect class affects Codex sessions.
    const computed = last.input_tokens || 0;
    if (computed > 0) {
      lastContextWindowTokens = computed;
      // First non-zero reading in this cycle is the baseline; see the Claude
      // parser for the rules.
      if (contextBaselineTokens === null) {
        contextBaselineTokens = computed;
        contextBaselineAt = parseValidTimestamp(timestamp) ?? null;
        contextBaselineSharedTokens = lastCachedInput;
      }
    }
    usageEvents.push({
      timestamp: parseValidTimestamp(timestamp),
      model: currentModel,
      inputTokens: Math.max(0, (last.input_tokens || 0) - lastCachedInput - lastCacheWrite),
      outputTokens: last.output_tokens || 0,
      cacheCreationTokens: lastCacheWrite,
      cacheReadTokens: lastCachedInput,
    });
  };

  for await (const rec of readJsonlRecords(filePath, startByte)) {
    currentOffset = rec.startOffset;
    // Gate on endOffset (see the Claude parser) so a record whose prior sync was
    // caught mid-append is counted exactly once on the sync that completes it.
    const accrueUsage = rec.endOffset > usageFromByte;

    try {
      const entry = JSON.parse(rec.text);
      lastConsumedOffset = rec.endOffset;

      // Track timestamps
      if (entry.timestamp) {
        const ts = parseValidTimestamp(entry.timestamp);
        if (ts) {
          if (!startedAt || ts < startedAt) startedAt = ts;
          if (!endedAt || ts > endedAt) endedAt = ts;
        }
      }

      // Session meta
      if (entry.type === 'session_meta') {
        const payload = entry.payload ?? {};
        if (typeof payload.id === 'string' && payload.id) {
          if (sessionIdFromMeta && payload.id !== sessionIdFromMeta) continue;
          sessionIdFromMeta ??= payload.id;
        }
        if (typeof payload.cwd === 'string' && payload.cwd) {
          projectPath = payload.cwd;
        }
        if (typeof payload.timestamp === 'string' && payload.timestamp) {
          startedAt = parseValidTimestamp(payload.timestamp) ?? startedAt;
        }
        if (typeof payload.model === 'string' && payload.model) {
          currentModel = payload.model;
          if (accrueUsage) {
            latestModel = payload.model;
            reasoningEffort = parseEffort(payload.effort ?? payload.reasoning_effort);
          }
          modelCounts.set(payload.model, (modelCounts.get(payload.model) || 0) + 1);
        }
        continue;
      }

      // Modern Codex records the active model per turn rather than in
      // session_meta. Capture it before the following token_count event so the
      // daily bucket and price resolver retain the exact model identifier.
      if (entry.type === 'turn_context') {
        const model = entry.payload?.model;
        if (accrueUsage && typeof model === 'string' && model) {
          latestModel = model;
          reasoningEffort = parseEffort(entry.payload?.effort ?? entry.payload?.reasoning_effort);
        }
        if (typeof model === 'string' && model) {
          currentModel = model;
          modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
        }
        continue;
      }

      // Current Codex CLI JSONL format: response_item records wrap messages,
      // tool calls, tool outputs, and reasoning under payload.type.
      if (entry.type === 'response_item') {
        const payload = entry.payload ?? {};

        if (payload.type === 'message') {
          const role = payload.role as 'user' | 'assistant' | 'developer' | 'system';
          if (role !== 'user' && role !== 'assistant') continue;
          const codexText = extractCodexContent(payload.content);
          if (accrueUsage) contextProseChars += codexText.length;
          addMessage(role, codexText, entry.timestamp);
          continue;
        }

        if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
          const toolName = typeof payload.name === 'string' ? payload.name : payload.type;
          if (typeof payload.call_id === 'string') {
            toolUseIdToName.set(payload.call_id, toolName);
          }
          const rawInput = payload.arguments ?? payload.input ?? '';
          // The model saw the full arguments; the chunk keeps a 200-char preview.
          if (accrueUsage) contextProseChars += typeof rawInput === 'string' ? rawInput.length : JSON.stringify(rawInput).length;
          const inputText = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput).slice(0, 200);
          addMessage('assistant', `[Tool: ${toolName}] ${inputText}`, entry.timestamp);
          continue;
        }

        if (payload.type === 'tool_search_call') {
          const rawInput = payload.arguments ?? payload.query ?? payload.input ?? '';
          const inputText = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput).slice(0, 200);
          addMessage('assistant', `[Tool: tool_search] ${inputText}`, entry.timestamp);
          continue;
        }

        if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
          if (accrueUsage) contextToolResultChars += measureToolResultChars(payload.output);
          const hasCallId = typeof payload.call_id === 'string';
          const toolName = hasCallId ? toolUseIdToName.get(payload.call_id) : undefined;
          if (hasCallId && toolName === undefined && startByte > 0) {
            // The originating call predates the tail span — can't tell if it was
            // whitelisted. Flag for a full-parse fallback so chunk content matches.
            unresolvedWhitelistedResult = true;
          } else if (toolName && WHITELISTED_TOOL_RESULTS.has(toolName)) {
            const resultText = extractToolResultText(payload.output);
            if (resultText) {
              addMessage('user', `[Tool Result: ${toolName}] ${resultText}`, entry.timestamp);
            }
          }
          continue;
        }

        continue;
      }

      if (entry.type === 'event_msg' && entry.payload?.type === 'token_count') {
        // token_count carries cumulative totals. On a tail parse, apply only
        // snapshots past usageFromByte — an older snapshot in the content-only
        // re-read span would regress the stored totals below their true value.
        if (accrueUsage) trackTokenUsage(entry.payload.info, entry.timestamp);
        // rate_limits is a last-value-wins snapshot, not an accumulator, so it
        // is read outside the accrueUsage gate. Re-reading one cannot double
        // anything, and gating it meant a session fully synced before this
        // column existed could never backfill its quota: every record sat below
        // the watermark. The observedAt comparison already keeps the newest.
        const rateLimits = entry.payload.rate_limits;
        if (rateLimits && typeof rateLimits === 'object' && !Array.isArray(rateLimits)) {
          const observedAt = parseValidTimestamp(entry.timestamp) ?? stat.mtime;
          if (!providerRateLimitsAt || observedAt >= providerRateLimitsAt) {
            providerRateLimits = rateLimits as Record<string, unknown>;
            providerRateLimitsAt = observedAt;
          }
        }
        continue;
      }

      if (entry.type === 'event_msg' && entry.payload?.type === 'context_compacted') {
        // A fresh context window starts here — reset the composition counters.
        if (accrueUsage) {
          contextProseChars = 0;
          contextToolResultChars = 0;
          contextBaselineTokens = null;
          contextBaselineAt = null;
          contextBaselineSharedTokens = null;
        }
        addMessage('assistant', '[Tool: context_compaction] Codex reported that context compaction completed.', entry.timestamp);
        continue;
      }

      if (entry.type === 'compacted') {
        // Newer Codex rollouts record the boundary as a top-level event. The
        // replacement history commonly ends in an encrypted compaction item,
        // so the event time is usable even when its summary is not readable.
        if (accrueUsage) {
          contextProseChars = 0;
          contextToolResultChars = 0;
          contextBaselineTokens = null;
          contextBaselineAt = null;
          contextBaselineSharedTokens = null;
        }
        const history = entry.payload?.replacement_history;
        const compaction = Array.isArray(history)
          ? [...history].reverse().find((item: any) => item?.type === 'compaction')
          : null;
        const plaintext = [entry.payload?.message, compaction?.text, compaction?.summary, compaction?.content]
          .find((value) => typeof value === 'string' && value.trim());
        const detail = plaintext?.trim()
          || (compaction?.encrypted_content
            ? 'Codex stored this compaction summary as encrypted_content; Khef cannot decrypt it.'
            : 'Codex compacted prior context.');
        addMessage('assistant', `[Tool: context_compaction] ${detail}`, entry.timestamp);
        continue;
      }

      // Legacy Codex message format.
      if (entry.type === 'message') {
        const role = entry.role as 'user' | 'assistant';
        if (!['user', 'assistant'].includes(role)) continue;

        // Track usage from assistant messages (legacy per-turn additive format).
        // Gated so a re-read record already summed at the last sync isn't counted
        // twice.
        if (accrueUsage && role === 'assistant' && entry.usage) {
          const u = entry.usage;
          const cachedInput = u.cached_input_tokens || u.cache_read_input_tokens || 0;
          const cacheWrite = u.cache_write_input_tokens || u.cache_creation_input_tokens || 0;
          totalInputTokens += Math.max(0, (u.input_tokens || 0) - cachedInput - cacheWrite);
          totalOutputTokens += (u.output_tokens || 0);
          totalCacheCreationTokens += cacheWrite;
          totalCacheReadTokens += cachedInput;
          lastContextWindowTokens = u.input_tokens || 0;
          usageEvents.push({
            timestamp: parseValidTimestamp(entry.timestamp),
            model: entry.model || currentModel,
            inputTokens: Math.max(0, (u.input_tokens || 0) - cachedInput - cacheWrite),
            outputTokens: u.output_tokens || 0,
            cacheCreationTokens: cacheWrite,
            cacheReadTokens: cachedInput,
          });
        }
        if (role === 'assistant' && entry.model) {
          currentModel = entry.model;
          if (accrueUsage) {
            if (entry.model !== latestModel) reasoningEffort = null;
            latestModel = entry.model;
            if (entry.effort !== undefined) reasoningEffort = parseEffort(entry.effort);
          }
          modelCounts.set(entry.model, (modelCounts.get(entry.model) || 0) + 1);
        }

        let content = '';
        if (Array.isArray(entry.content)) {
          const parts: string[] = [];
          const seenTools = new Set<string>();
          for (const c of entry.content) {
            if ((c.type === 'text' || c.type === 'input_text' || c.type === 'output_text') && c.text) {
              parts.push(c.text);
              if (accrueUsage) contextProseChars += c.text.length;
            }
            if (c.type === 'tool_use' && c.name) {
              if (c.id) toolUseIdToName.set(c.id, c.name);
              if (accrueUsage && c.input !== undefined) contextProseChars += JSON.stringify(c.input).length;
              // Preserve full Bash commands; truncate other tool inputs for size.
              let inputKey: string;
              if (
                c.name === 'Bash'
                && c.input
                && typeof c.input === 'object'
                && typeof (c.input as { command?: unknown }).command === 'string'
              ) {
                inputKey = (c.input as { command: string }).command;
              } else {
                inputKey = c.input ? JSON.stringify(c.input).slice(0, 200) : '';
              }
              const toolSig = `${c.name}:${inputKey.slice(0, 200)}`;
              if (!seenTools.has(toolSig)) {
                seenTools.add(toolSig);
                parts.push(`[Tool: ${c.name}] ${inputKey}`);
              }
            }
            if (c.type === 'tool_result' && c.tool_use_id) {
              if (accrueUsage) contextToolResultChars += measureToolResultChars(c.content);
              const toolName = toolUseIdToName.get(c.tool_use_id);
              if (toolName === undefined) {
                if (startByte > 0) unresolvedWhitelistedResult = true;
              } else if (WHITELISTED_TOOL_RESULTS.has(toolName)) {
                const resultText = extractToolResultText(c.content);
                if (resultText) {
                  parts.push(`[Tool Result: ${toolName}] ${resultText}`);
                }
              }
            }
          }
          content = parts.filter(Boolean).join('\n');
        } else if (typeof entry.content === 'string') {
          content = entry.content;
          if (accrueUsage) contextProseChars += entry.content.length;
        }

        addMessage(role, content, entry.timestamp);
      }
    } catch {
      // Skip unparseable lines
    }
  }

  const filename = path.basename(filePath);
  const { sessionId, name } = extractSessionId(filename, 'date');

  // Determine primary model (most frequent); fold in prior model for a tail
  // parse with no new model-bearing records.
  let primaryModel: string | null = null;
  let maxCount = 0;
  for (const [model, count] of modelCounts) {
    if (count > maxCount) {
      primaryModel = model;
      maxCount = count;
    }
  }
  if (primaryModel === null) primaryModel = prior.model;

  return {
    sessionId: sessionIdFromMeta ?? sessionId,
    name,
    messages,
    projectPath,
    startedAt,
    endedAt,
    fileSize: stat.size,
    filePath,
    usage: {
      model: primaryModel,
      currentModel: latestModel,
      reasoningEffort,
      totalInputTokens,
      totalOutputTokens,
      totalCacheCreationTokens,
      totalCacheReadTokens,
      contextWindowTokens: lastContextWindowTokens,
      contextProseChars,
      contextToolResultChars,
      contextBaselineTokens,
      contextBaselineAt,
      contextBaselineSharedTokens,
      providerRateLimits,
      providerRateLimitsAt,
      buckets: buildUsageBuckets(
        usageEvents,
        startedAt && Number.isFinite(startedAt.getTime()) ? startedAt : stat.mtime,
        usageTimezone,
      ),
    },
    messageOffsets,
    totalMessageCount: prior.messageCountBefore + messages.length,
    unresolvedWhitelistedResult,
    lastConsumedOffset,
  };
}

// ── Chunking ────────────────────────────────────────────────────────

/**
 * Compaction markers, matched only at a *message-line boundary*. Messages are
 * formatted "User: <content>" / "Assistant: <content>" and joined by "\n\n"
 * (see chunkMessages), so a genuine marker always begins a chunk or follows a
 * "\n\n" separator. Anchoring this way avoids false positives from chunks that
 * merely *quote* these markers in conversation — e.g. a chat discussing the
 * detection SQL would otherwise be mis-tagged context_compaction.
 *
 * Defined at module scope so both chunkMessages (to capture the matching
 * message's timestamp for session_compactions.event_at) and detectCompactions
 * (to tag the chunk) share one source of truth.
 */
const CONTINUATION_RE = CLAUDE_CONTINUATION_CHUNK_RE;
const CONTEXT_COMPACTION_RE = /(^|\n\n)Assistant: \[Tool: context_compaction\]/;

/**
 * Chunk messages into groups targeting CHUNK_TARGET_SIZE.
 * Breaks at message boundaries for context coherence.
 *
 * Exported for unit testing of the compaction marker-timestamp capture.
 */
export function chunkMessages(messages: ParsedMessage[]): SessionChunk[] {
  if (messages.length === 0) return [];

  const chunks: SessionChunk[] = [];
  let currentContent: string[] = [];
  let currentSize = 0;
  let currentMessageCount = 0;
  let currentMarkerTs: Date | undefined;
  let currentMarkerContent: string | undefined;
  let chunkIndex = 0;

  for (const msg of messages) {
    const formatted = `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`;
    const msgSize = formatted.length;
    const isMarker = CONTINUATION_RE.test(formatted) || CONTEXT_COMPACTION_RE.test(formatted);

    // Each compaction starts its own chunk. Two short compactions can otherwise
    // land in one chunk, while session_compactions stores only one event there.
    if ((isMarker || currentSize + msgSize > CHUNK_TARGET_SIZE) && currentContent.length > 0) {
      chunks.push({
        chunkIndex,
        content: currentContent.join('\n\n'),
        messageCount: currentMessageCount,
        markerTimestamp: currentMarkerTs,
        markerContent: currentMarkerContent,
      });
      chunkIndex++;
      currentContent = [];
      currentSize = 0;
      currentMessageCount = 0;
      currentMarkerTs = undefined;
      currentMarkerContent = undefined;
    }

    // Record the timestamp of the first marker message in this chunk so the
    // compaction row can carry the real time the /compact ran. The formatted
    // string begins with "User: " / "Assistant: ", so the marker (if present)
    // sits at the start of the string and the `^` branch of the regex matches.
    if (currentMarkerContent === undefined && isMarker) {
      currentMarkerContent = formatted;
      currentMarkerTs = msg.timestamp;
    }

    currentContent.push(formatted);
    currentSize += msgSize + 2; // +2 for \n\n separator
    currentMessageCount++;
  }

  // Don't leave tiny trailing chunks - merge with previous if too small
  if (currentContent.length > 0) {
    if (currentSize < CHUNK_MIN_SIZE && chunks.length > 0
        && currentMarkerContent === undefined && chunks[chunks.length - 1].markerContent === undefined) {
      const lastChunk = chunks[chunks.length - 1];
      lastChunk.content += '\n\n' + currentContent.join('\n\n');
      lastChunk.messageCount += currentMessageCount;
      // Preserve the earlier chunk's marker timestamp if it already had one;
      // otherwise adopt the trailing fragment's marker (if any).
      if (lastChunk.markerTimestamp === undefined && currentMarkerTs !== undefined) {
        lastChunk.markerTimestamp = currentMarkerTs;
      }
      if (lastChunk.markerContent === undefined) lastChunk.markerContent = currentMarkerContent;
    } else {
      chunks.push({
        chunkIndex,
        content: currentContent.join('\n\n'),
        messageCount: currentMessageCount,
        markerTimestamp: currentMarkerTs,
        markerContent: currentMarkerContent,
      });
    }
  }

  return chunks;
}

/**
 * The chunk write plan handed to upsertSession: the chunks to reconcile (with
 * GLOBAL chunk_index values), the index below which stored chunks are left
 * untouched, the total message count for the session row, and the byte offsets
 * to persist for the next tail sync.
 */
export interface ChunkPlan {
  chunks: SessionChunk[];
  /** Stored chunks with chunk_index < this are prefix-stable and never touched. */
  tailStartIndex: number;
  /** Total messages across the whole file (prior baseline + this parse). */
  totalMessageCount: number;
  /** File size at this sync — persisted as synced_bytes. */
  syncedBytes: number;
  /** Byte offset of the first message of the trailing chunk — persisted for the next tail parse. NULL if unknown. */
  chunkBoundaryOffset: number | null;
}

/**
 * Byte offset of the first message of the LAST chunk in `chunks`, given the
 * per-message byte offsets. This becomes the next sync's chunk_boundary_offset:
 * the tail parse seeks here to rebuild the trailing (still-growable) chunk plus
 * whatever was appended after it. `messageOffsets[i]` is the byte start of
 * message i (0-based over the messages that produced `chunks`, in order).
 *
 * `chunks[k].messageCount` sums to the message count; walking those counts finds
 * the first message index of the last chunk. Returns null when offsets are
 * unavailable (a plain ParsedSession with no offsets) — the caller then leaves
 * the boundary NULL, forcing a full parse next time (safe, just not incremental).
 */
export function chunkBoundaryOffset(
  chunks: SessionChunk[],
  messageOffsets: number[] | undefined
): number | null {
  if (!messageOffsets || chunks.length === 0) return null;
  let firstMsgOfLast = 0;
  for (let k = 0; k < chunks.length - 1; k++) {
    firstMsgOfLast += chunks[k].messageCount;
  }
  if (firstMsgOfLast >= messageOffsets.length) return null;
  return messageOffsets[firstMsgOfLast];
}

/**
 * Build a full-parse chunk plan: chunk every message from index 0, boundary at
 * the last chunk. Used when a session is new or a tail parse isn't eligible.
 */
export function buildFullChunkPlan(parsed: ParsedSession): ChunkPlan {
  const chunks = chunkMessages(parsed.messages);
  const withOffsets = parsed as Partial<ParsedSessionWithOffsets>;
  // Watermark at the last cleanly-parsed record, not stat.size — see
  // ParsedSessionWithOffsets.lastConsumedOffset. Fall back to fileSize for a
  // plain ParsedSession (no reader offsets, e.g. the diff-upsert unit tests).
  const syncedBytes = withOffsets.lastConsumedOffset ?? parsed.fileSize;
  return {
    chunks,
    tailStartIndex: 0,
    totalMessageCount: parsed.messages.length,
    syncedBytes,
    chunkBoundaryOffset: chunkBoundaryOffset(chunks, withOffsets.messageOffsets),
  };
}

/**
 * Build a tail chunk plan: `tailParsed.messages` are the messages from
 * chunk_boundary_offset onward (the trailing stored chunk plus new appends).
 * Re-chunk them locally, then rebase the local indices by `tailStartIndex` so
 * they line up with the stored global indices. Everything below tailStartIndex
 * is prefix-stable and omitted from the plan.
 */
export function buildTailChunkPlan(
  tailParsed: ParsedSessionWithOffsets,
  tailStartIndex: number,
  priorMessageCount: number
): ChunkPlan {
  const local = chunkMessages(tailParsed.messages);
  const rebased = local.map((c) => ({ ...c, chunkIndex: c.chunkIndex + tailStartIndex }));
  return {
    chunks: rebased,
    tailStartIndex,
    totalMessageCount: priorMessageCount + tailParsed.messages.length,
    // Watermark at the last cleanly-parsed record (mid-append safe), not stat.size.
    syncedBytes: tailParsed.lastConsumedOffset,
    chunkBoundaryOffset: chunkBoundaryOffset(rebased, tailParsed.messageOffsets),
  };
}

/**
 * Compute the minimal set of chunk writes needed to turn the currently-stored
 * chunks (keyed by chunk_index → md5 hash of content) into `newChunks`.
 *
 * Pure and side-effect free so the append/shrink/mid-edit cases can be unit
 * tested without a database. For a plain append this returns just the trailing
 * (previously-partial) chunk plus the brand-new ones, instead of the whole
 * session — the crux of the DBG-002 hot-path fix.
 *
 * `existingHashes` maps chunk_index to the md5 of that row's content, exactly
 * as `md5(content)` returns in Postgres. `hashOf` must produce the same digest
 * for a given string (callers pass a Node crypto md5). Returns the indices to
 * upsert (hash differs or index absent) and the indices to delete (stored rows
 * whose chunk_index is not in the new set — the shrink/merge case).
 *
 * Index-set based (not `idx >= count`) so it works for both a full plan (new
 * indices 0..N-1) and a tail plan (new indices tailStartIndex..tailStartIndex+M-1
 * with `existingHashes` scoped to that same range). In the full case the two are
 * equivalent; the set form is what makes tail rebasing correct.
 */
export function diffSessionChunks(
  newChunks: SessionChunk[],
  existingHashes: Map<number, string>,
  hashOf: (content: string) => string
): { upsertIndices: number[]; deleteIndices: number[] } {
  const upsertIndices: number[] = [];
  const newIndexSet = new Set<number>();
  for (const chunk of newChunks) {
    newIndexSet.add(chunk.chunkIndex);
    const prior = existingHashes.get(chunk.chunkIndex);
    if (prior === undefined || prior !== hashOf(chunk.content)) {
      upsertIndices.push(chunk.chunkIndex);
    }
  }

  const deleteIndices: number[] = [];
  for (const idx of existingHashes.keys()) {
    if (!newIndexSet.has(idx)) deleteIndices.push(idx);
  }

  return { upsertIndices, deleteIndices };
}

interface DetectedCompaction {
  chunkIndex: number;
  kind: 'continuation' | 'context_compaction';
  content: string;
  /**
   * Real time the /compact ran, sourced from the matching message's JSONL
   * timestamp (carried via SessionChunk.markerTimestamp). Undefined when the
   * matching message had no timestamp — the row then keeps event_at NULL.
   */
  eventAt?: Date;
}

/**
 * Detect compaction events among a session's chunks: a Claude /compact
 * continuation prompt ("This session is being continued") or a Codex context
 * compaction marker ("[Tool: context_compaction]"). One entry per matching chunk.
 *
 * Matching uses the module-scope CONTINUATION_RE / CONTEXT_COMPACTION_RE, which
 * anchor at a message-line boundary (see their definition above chunkMessages).
 */
export function detectCompactions(chunks: SessionChunk[]): DetectedCompaction[] {
  const out: DetectedCompaction[] = [];
  for (const chunk of chunks) {
    const marker = chunk.markerContent ?? chunk.content;
    if (CONTINUATION_RE.test(marker)) {
      out.push({ chunkIndex: chunk.chunkIndex, kind: 'continuation', content: marker, eventAt: chunk.markerTimestamp });
    } else if (CONTEXT_COMPACTION_RE.test(marker)) {
      out.push({ chunkIndex: chunk.chunkIndex, kind: 'context_compaction', content: marker, eventAt: chunk.markerTimestamp });
    }
  }
  return out;
}

// ── Database Operations ─────────────────────────────────────────────

/**
 * Get assistant ID by handle.
 */
async function getAssistantId(handle: string): Promise<string | null> {
  const result = await querySingle<{ id: string }>(
    'SELECT id FROM assistants WHERE handle = $1',
    [handle]
  );
  return result?.id ?? null;
}

/**
 * Existing-session row used to decide full vs. tail sync and to seed the resume
 * state for a tail parse. The offset/token columns are read as strings by pg and
 * coerced here.
 */
interface ExistingSession {
  id: string;
  file_size: number;
  synced_bytes: number | null;
  chunk_boundary_offset: number | null;
  message_count: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_creation_tokens: number;
  total_cache_read_tokens: number;
  context_window_tokens: number;
  context_prose_chars: number;
  context_tool_result_chars: number;
  context_baseline_tokens: number | null;
  context_baseline_at: Date | null;
  context_baseline_shared_tokens: number | null;
  model: string | null;
  model_settings_synced: boolean;
  current_model: string | null;
  reasoning_effort: string | null;
  started_at: Date | null;
  ended_at: Date | null;
  summary: string | null;
  provider_rate_limits: Record<string, unknown> | null;
  provider_rate_limits_at: Date | null;
}

function toInt(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'number' ? v : parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Get existing session by assistant and session ID, including the fields needed
 * to seed an incremental (tail) parse.
 */
async function getExistingSession(
  // Retained for call-site symmetry, but no longer part of the lookup: id is the
  // primary key now, so scoping by assistant would MISS a row owned by a different
  // assistant and let the follow-up INSERT violate the PK.
  _assistantId: string,
  sessionId: string
): Promise<ExistingSession | null> {
  const result = await querySingle<{
    id: string;
    file_size: string;
    synced_bytes: string | null;
    chunk_boundary_offset: string | null;
    message_count: string;
    total_input_tokens: string;
    total_output_tokens: string;
    total_cache_creation_tokens: string;
    total_cache_read_tokens: string;
    context_window_tokens: string;
    context_prose_chars: string;
    context_tool_result_chars: string;
    context_baseline_tokens: string | null;
    context_baseline_at: Date | null;
    context_baseline_shared_tokens: string | null;
    model: string | null;
  model_settings_synced: boolean;
  current_model: string | null;
  reasoning_effort: string | null;
    started_at: Date | null;
    ended_at: Date | null;
    summary: string | null;
    provider_rate_limits: Record<string, unknown> | null;
    provider_rate_limits_at: Date | null;
  }>(
    `SELECT id, file_size, synced_bytes, chunk_boundary_offset, message_count,
            total_input_tokens, total_output_tokens, total_cache_creation_tokens,
            total_cache_read_tokens, context_window_tokens, model, current_model, reasoning_effort, model_settings_synced,
            context_prose_chars, context_tool_result_chars,
            context_baseline_tokens, context_baseline_at, context_baseline_shared_tokens,
            started_at, ended_at, summary, provider_rate_limits, provider_rate_limits_at
       FROM sessions WHERE id = $1`,
    [sessionId]
  );
  if (!result) return null;
  return {
    id: result.id,
    file_size: toInt(result.file_size),
    synced_bytes: result.synced_bytes === null ? null : toInt(result.synced_bytes),
    chunk_boundary_offset: result.chunk_boundary_offset === null ? null : toInt(result.chunk_boundary_offset),
    message_count: toInt(result.message_count),
    total_input_tokens: toInt(result.total_input_tokens),
    total_output_tokens: toInt(result.total_output_tokens),
    total_cache_creation_tokens: toInt(result.total_cache_creation_tokens),
    total_cache_read_tokens: toInt(result.total_cache_read_tokens),
    context_window_tokens: toInt(result.context_window_tokens),
    context_prose_chars: toInt(result.context_prose_chars),
    context_tool_result_chars: toInt(result.context_tool_result_chars),
    context_baseline_tokens: result.context_baseline_tokens === null ? null : toInt(result.context_baseline_tokens),
    context_baseline_at: result.context_baseline_at ?? null,
    context_baseline_shared_tokens: result.context_baseline_shared_tokens === null ? null : toInt(result.context_baseline_shared_tokens),
    model: result.model,
    model_settings_synced: result.model_settings_synced,
    current_model: result.current_model,
    reasoning_effort: result.reasoning_effort,
    started_at: result.started_at,
    ended_at: result.ended_at,
    summary: result.summary,
    provider_rate_limits: result.provider_rate_limits,
    provider_rate_limits_at: result.provider_rate_limits_at,
  };
}

/**
 * Load all projects with paths from DB (cached per sync cycle).
 */
async function loadProjectMap(): Promise<Map<string, string>> {
  const projects = await query<{ id: string; path: string }>(
    `SELECT id, path FROM projects WHERE path IS NOT NULL AND path != ''`
  );

  // Map encoded dir name -> project ID
  const map = new Map<string, string>();
  for (const proj of projects) {
    const resolvedPath = proj.path.startsWith('~')
      ? path.join(os.homedir(), proj.path.slice(1))
      : proj.path;
    const encoded = encodeProjectPath(resolvedPath);
    map.set(encoded, proj.id);
  }
  return map;
}

function encodeProjectPath(projectPath: string): string {
  const resolvedPath = projectPath.startsWith('~')
    ? path.join(os.homedir(), projectPath.slice(1))
    : projectPath;
  return resolvedPath.replace(/\//g, '-');
}

/**
 * Try to match a session file path to a khef project.
 * Uses pre-loaded project map to avoid per-session DB queries.
 */
export function matchProject(filePath: string, projectMap: Map<string, string>, projectPath?: string): string | null {
  // Codex CLI stores transcripts under ~/.codex/sessions, so the file path
  // carries no project identity. Use session_meta.payload.cwd when available.
  if (projectPath) {
    const projectId = projectMap.get(encodeProjectPath(projectPath));
    if (projectId) return projectId;
  }

  // For Claude Code: extract dir name from session path
  // e.g., ~/.claude/projects/-Users-roger-projects-khef/session.jsonl
  const claudeMatch = filePath.match(/\.claude\/projects\/(-[^/]+)\//);
  if (claudeMatch) {
    return projectMap.get(claudeMatch[1]) ?? null;
  }

  return null;
}

/**
 * Upsert a session and its chunks. Exported for integration tests that verify
 * the diff-aware chunk write and reconcile gating (DBG-002).
 */
export async function upsertSession(
  assistantId: string,
  parsed: ParsedSession,
  projectId: string | null,
  plan?: ChunkPlan
): Promise<{ isNew: boolean; chunksCreated: number; chunksWritten: number }> {
  const existing = await getExistingSession(assistantId, parsed.sessionId);
  // Full-parse plan by default (also the path the integration tests exercise);
  // syncOneSessionFile passes a tail plan when incremental sync is eligible.
  const effectivePlan = plan ?? buildFullChunkPlan(parsed);
  const chunks = effectivePlan.chunks;
  const compactions = detectCompactions(chunks);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let sessionId: string;
    let isNew = false;

    // Look up nickname from sessions (may be null if session already exists)
    const nicknameRow = await client.query<{ nickname: string | null }>(
      `SELECT nickname FROM sessions WHERE id = $1`,
      [parsed.sessionId]
    );
    const nickname = nicknameRow.rows[0]?.nickname ?? null;

    if (existing) {
      // Update existing session
      await client.query(
        `UPDATE sessions SET
          project_id = COALESCE($1, project_id),
          name = COALESCE($2, name),
          summary = COALESCE($3, summary),
          message_count = $4,
          file_size = $5,
          file_path = $6,
          started_at = $7,
          ended_at = $8,
          nickname = COALESCE($9, nickname),
          model = COALESCE($10, model),
          model_settings_synced = true,
          current_model = $26,
          reasoning_effort = $27,
          total_input_tokens = $11,
          total_output_tokens = $12,
          total_cache_creation_tokens = $13,
          total_cache_read_tokens = $14,
          context_window_tokens = $15,
          context_prose_chars = $21,
          context_tool_result_chars = $22,
          context_baseline_tokens = $23,
          context_baseline_at = $24,
          context_baseline_shared_tokens = $25,
          synced_bytes = $17,
          chunk_boundary_offset = $18,
          provider_rate_limits = CASE
            WHEN $20::timestamptz IS NOT NULL
              AND (provider_rate_limits_at IS NULL OR $20::timestamptz >= provider_rate_limits_at)
            THEN $19::jsonb
            ELSE provider_rate_limits
          END,
          provider_rate_limits_at = CASE
            WHEN $20::timestamptz IS NOT NULL
              AND (provider_rate_limits_at IS NULL OR $20::timestamptz >= provider_rate_limits_at)
            THEN $20::timestamptz
            ELSE provider_rate_limits_at
          END,
          updated_at = NOW()
        WHERE id = $16`,
        [
          projectId,
          parsed.name,
          parsed.summary,
          effectivePlan.totalMessageCount,
          // file_size = true EOF (stat.size) for the polled-syncer skip gate
          // (existing.file_size === stat.size). Distinct from synced_bytes, the
          // usage watermark, which is the last cleanly-parsed record's endOffset.
          // Decoupling them stops a file with permanent trailing garbage (a
          // crashed session) from re-syncing every poll cycle forever, since its
          // watermark stays < stat.size but file_size now matches stat.size.
          parsed.fileSize,
          parsed.filePath,
          parsed.startedAt,
          parsed.endedAt,
          nickname,
          parsed.usage.model,
          parsed.usage.totalInputTokens,
          parsed.usage.totalOutputTokens,
          parsed.usage.totalCacheCreationTokens,
          parsed.usage.totalCacheReadTokens,
          parsed.usage.contextWindowTokens,
          existing.id,
          effectivePlan.syncedBytes,
          effectivePlan.chunkBoundaryOffset,
          parsed.usage.providerRateLimits ?? null,
          parsed.usage.providerRateLimitsAt ?? null,
          parsed.usage.contextProseChars ?? 0,
          parsed.usage.contextToolResultChars ?? 0,
          parsed.usage.contextBaselineTokens ?? null,
          parsed.usage.contextBaselineAt ?? null,
          parsed.usage.contextBaselineSharedTokens ?? null,
          parsed.usage.currentModel ?? null,
          parsed.usage.reasoningEffort ?? null,
        ]
      );
      sessionId = existing.id;
    } else {
      // Insert new session
      const result = await client.query<{ id: string }>(
        `INSERT INTO sessions (
          id, assistant_id, project_id, name, summary,
          message_count, file_size, file_path, started_at, ended_at, nickname,
          model, total_input_tokens, total_output_tokens,
          total_cache_creation_tokens, total_cache_read_tokens, context_window_tokens,
          synced_bytes, chunk_boundary_offset, provider_rate_limits, provider_rate_limits_at,
          context_prose_chars, context_tool_result_chars,
          context_baseline_tokens, context_baseline_at, context_baseline_shared_tokens,
          current_model, reasoning_effort, model_settings_synced
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, true)
        RETURNING id`,
        [
          parsed.sessionId,
          assistantId,
          projectId,
          parsed.name,
          parsed.summary,
          effectivePlan.totalMessageCount,
          // file_size = true EOF for the skip gate; synced_bytes = usage watermark.
          // See the UPDATE branch above for why these must be distinct.
          parsed.fileSize,
          parsed.filePath,
          parsed.startedAt,
          parsed.endedAt,
          nickname,
          parsed.usage.model,
          parsed.usage.totalInputTokens,
          parsed.usage.totalOutputTokens,
          parsed.usage.totalCacheCreationTokens,
          parsed.usage.totalCacheReadTokens,
          parsed.usage.contextWindowTokens,
          effectivePlan.syncedBytes,
          effectivePlan.chunkBoundaryOffset,
          parsed.usage.providerRateLimits ?? null,
          parsed.usage.providerRateLimitsAt ?? null,
          parsed.usage.contextProseChars ?? 0,
          parsed.usage.contextToolResultChars ?? 0,
          parsed.usage.contextBaselineTokens ?? null,
          parsed.usage.contextBaselineAt ?? null,
          parsed.usage.contextBaselineSharedTokens ?? null,
          parsed.usage.currentModel ?? null,
          parsed.usage.reasoningEffort ?? null,
        ]
      );
      sessionId = result.rows[0].id;
      isNew = true;
    }

    // Full parses represent the complete transcript and therefore replace all
    // prior local-day buckets. Tail parses contain only newly accrued usage and
    // add their deltas. Keeping this in the session transaction prevents the
    // aggregate totals and daily detail from drifting apart.
    if (!plan) {
      await client.query('DELETE FROM session_usage_daily WHERE session_id = $1', [sessionId]);
    }

    const usageBuckets = parsed.usage.buckets ?? [];
    const USAGE_UPSERT_BATCH = 500;
    for (let start = 0; start < usageBuckets.length; start += USAGE_UPSERT_BATCH) {
      const slice = usageBuckets.slice(start, start + USAGE_UPSERT_BATCH);
      const values: string[] = [];
      const params: unknown[] = [sessionId];
      let p = 2;
      for (const bucket of slice) {
        values.push(`($1, $${p++}::date, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`);
        params.push(
          bucket.day,
          bucket.hour,
          bucket.model,
          bucket.inputTokens,
          bucket.outputTokens,
          bucket.cacheCreationTokens,
          bucket.cacheReadTokens,
          bucket.turnCount,
        );
      }
      await client.query(
        `INSERT INTO session_usage_daily (
          session_id, day, hour, model, input_tokens, output_tokens,
          cache_creation_tokens, cache_read_tokens, turn_count
        ) VALUES ${values.join(', ')}
        ON CONFLICT (session_id, day, hour, model) DO UPDATE SET
          input_tokens = session_usage_daily.input_tokens + EXCLUDED.input_tokens,
          output_tokens = session_usage_daily.output_tokens + EXCLUDED.output_tokens,
          cache_creation_tokens = session_usage_daily.cache_creation_tokens + EXCLUDED.cache_creation_tokens,
          cache_read_tokens = session_usage_daily.cache_read_tokens + EXCLUDED.cache_read_tokens,
          turn_count = session_usage_daily.turn_count + EXCLUDED.turn_count`,
        params,
      );
    }

    // Diff-aware chunk write. For an existing session, only touch chunk rows
    // whose content actually changed (the trailing partial chunk on a plain
    // append) plus brand-new indices, and delete indices past the new count.
    // A brand-new session has no stored chunks, so every chunk is an insert.
    // This is the crux of the DBG-002 fix: a 1-message append to an 8,600-chunk
    // session now writes ~1 row instead of rewriting all 8,600.
    // On a tail plan, only chunks at/after tailStartIndex are in play; the
    // earlier chunks are prefix-stable and must not be loaded, diffed, or pruned.
    const tailStartIndex = effectivePlan.tailStartIndex;
    let existingHashes = new Map<number, string>();
    if (existing) {
      const hashRows = await client.query<{ chunk_index: number; h: string }>(
        `SELECT chunk_index, md5(content) AS h FROM session_chunks WHERE session_id = $1 AND chunk_index >= $2`,
        [sessionId, tailStartIndex]
      );
      for (const row of hashRows.rows) {
        existingHashes.set(Number(row.chunk_index), row.h);
      }
    }

    const { upsertIndices, deleteIndices } = diffSessionChunks(chunks, existingHashes, md5);
    const chunksByIndex = new Map(chunks.map((c) => [c.chunkIndex, c]));

    if (deleteIndices.length > 0) {
      await client.query(
        `DELETE FROM session_chunks WHERE session_id = $1 AND chunk_index = ANY($2::int[])`,
        [sessionId, deleteIndices]
      );
    }

    // Batch the chunk upserts into multi-row INSERTs. A steady-state append
    // touches 1-3 chunks, but the FIRST sync of a large or pre-existing session
    // (e.g. daveen: ~222k chunks) upserts every index — one round-trip per chunk
    // would be ~60s in a single transaction, which on a strained box times out or
    // drops mid-transaction, rolls back, and never reaches the offset-persist step
    // (DBG-002: permanent NULL offsets + full re-parse every change). Batching
    // collapses that to a few hundred round-trips.
    const CHUNK_UPSERT_BATCH = 500;
    for (let start = 0; start < upsertIndices.length; start += CHUNK_UPSERT_BATCH) {
      const slice = upsertIndices.slice(start, start + CHUNK_UPSERT_BATCH);
      const values: string[] = [];
      const params: unknown[] = [sessionId];
      let p = 2;
      for (const idx of slice) {
        const chunk = chunksByIndex.get(idx)!;
        values.push(`($1, $${p++}, $${p++}, $${p++})`);
        params.push(chunk.chunkIndex, chunk.content, chunk.messageCount);
      }
      await client.query(
        `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
        VALUES ${values.join(', ')}
        ON CONFLICT (session_id, chunk_index)
        DO UPDATE SET content = EXCLUDED.content, message_count = EXCLUDED.message_count`,
        params
      );
    }

    const chunksWritten = upsertIndices.length + deleteIndices.length;

    // Upsert compaction events detected among the chunks. These rows back the
    // Compactions tab on the session Summaries page (each row is a /compact
    // continuation or Codex context-compaction marker, with its real event_at).
    // Instead of the old delete-all/reinsert, upsert by (session_id, chunk_index)
    // and prune any stored row in the re-chunked range whose chunk_index is NOT
    // in the freshly detected set. Pruning only rows past chunks.length is not
    // enough: chunkMessages merges a sub-CHUNK_MIN_SIZE trailing fragment into the
    // previous chunk, so a marker sitting merged in chunk N-1 today can move to
    // its own chunk N once that fragment grows — leaving a stale row that
    // ON CONFLICT DO NOTHING would never correct (a duplicate on the Compactions
    // tab / in kvec). Deleting every index outside the detected set fixes the shift.
    //
    // CRITICAL for tail syncs: the prune is scoped to chunk_index >= tailStartIndex.
    // Under a tail parse `detected` only covers the re-chunked tail, so an
    // unscoped `!= ALL(detected)` would delete every pre-tail compaction row on
    // each sync. Scoping keeps old markers (below the tail) intact. On a full plan
    // tailStartIndex is 0, so this reduces to the whole-session prune, and an empty
    // detected set still deletes all in-range rows (`x != ALL('{}')` is vacuously
    // true). `compactionsChanged` gates the reconcile-into-kvec below.
    let compactionsChanged = false;

    const detectedIndices = compactions.map((c) => c.chunkIndex);
    const prunedCompactions = await client.query(
      `DELETE FROM session_compactions
        WHERE session_id = $1 AND chunk_index >= $3 AND chunk_index != ALL($2::int[])`,
      [sessionId, detectedIndices, tailStartIndex]
    );
    if ((prunedCompactions.rowCount ?? 0) > 0) compactionsChanged = true;

    for (const compaction of compactions) {
      const res = await client.query(
        `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (session_id, chunk_index) DO UPDATE SET
          kind = EXCLUDED.kind,
          content = EXCLUDED.content,
          event_at = EXCLUDED.event_at
        WHERE (session_compactions.kind, session_compactions.content, session_compactions.event_at)
          IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED.content, EXCLUDED.event_at)`,
        [sessionId, compaction.chunkIndex, compaction.kind, compaction.content, compaction.eventAt ?? null]
      );
      if ((res.rowCount ?? 0) > 0) compactionsChanged = true;
    }

    // A marker can disappear after truncation or parser corrections. Keep the
    // model account only while the exact event still exists; chunk moves do not
    // matter because the account is keyed by event_at.
    await client.query(
      `DELETE FROM session_compaction_summaries cs
        WHERE cs.session_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM session_compactions sc
             WHERE sc.session_id = cs.session_id AND sc.event_at = cs.event_at
          )`,
      [sessionId]
    );

    await client.query('COMMIT');

    // Mirror compaction records into kvec for semantic search, but only when the
    // compaction set actually changed — a steady stream of appends to a
    // compaction-bearing session must not fire a reconcile on every sync (the
    // per-sync DB churn added in bd0693e0). Fire-and-forget: sync must never
    // fail because the embed sidecar is down.
    if (compactionsChanged) {
      reconcileSessionDocsInBackground(sessionId);
    }

    return { isNew, chunksCreated: chunks.length, chunksWritten };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ── Directory Scanning ──────────────────────────────────────────────

/**
 * Find all session files for Claude Code.
 */
export function findClaudeSessions(basePath: string): string[] {
  const files: string[] = [];

  if (!fs.existsSync(basePath)) return files;

  const projectDirs = fs.readdirSync(basePath, { withFileTypes: true })
    .filter(e => e.isDirectory());

  for (const dir of projectDirs) {
    const dirPath = path.join(basePath, dir.name);
    try {
      const jsonlFiles = fs.readdirSync(dirPath)
        .filter(f => f.endsWith('.jsonl'));

      for (const file of jsonlFiles) {
        files.push(path.join(dirPath, file));
      }
    } catch {
      // Directory may be inaccessible
    }
  }

  return files;
}

/**
 * Find all session files for Codex CLI (recursive date structure).
 */
export function findCodexSessions(basePath: string): string[] {
  const files: string[] = [];

  function scanDir(dir: string) {
    if (!fs.existsSync(dir)) return;

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          files.push(fullPath);
        }
      }
    } catch {
      // Directory may be inaccessible
    }
  }

  scanDir(basePath);
  return files;
}

// ── Main Sync ───────────────────────────────────────────────────────

/**
 * Sync sessions for a specific assistant.
 * Processes at most BATCH_SIZE sessions per call to avoid overwhelming first-time syncs.
 */
export async function syncAssistantSessions(
  assistantHandle: string,
  projectMap: Map<string, string>,
  options?: SessionSyncOptions
): Promise<SessionSyncResult> {
  const result: SessionSyncResult = {
    synced: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    chunks_created: 0,
  };

  const config = SESSION_PATHS[assistantHandle];
  if (!config) return result;

  const assistantId = await getAssistantId(assistantHandle);
  if (!assistantId) return result;
  const usageTimezone = normalizeTimezone(
    await getStringSetting('usage.timezone', hostTimezone())
  );

  // Find session files
  const files = config.structure === 'project'
    ? findClaudeSessions(config.basePath)
    : findCodexSessions(config.basePath);

  const batchLimit = options?.force ? Infinity : BATCH_SIZE;
  const modifiedSinceMs = options?.modifiedSince?.getTime();
  const validModifiedSinceMs = Number.isFinite(modifiedSinceMs) ? modifiedSinceMs : undefined;
  let processed = 0;

  for (const filePath of files) {
    // Stop after batch limit (unlimited for force syncs)
    if (processed >= batchLimit) break;

    try {
      const synced = await withSessionFileLock(filePath, async () => {
        const stat = fs.statSync(filePath);
        if (validModifiedSinceMs !== undefined && stat.mtime.getTime() < validModifiedSinceMs) {
          return null;
        }
        const filename = path.basename(filePath);
        const { sessionId } = extractSessionId(filename, config.structure);

        // Check after acquiring the lock: a watcher may have synced this file.
        if (!options?.force) {
          const existing = await getExistingSession(assistantId, sessionId);
          if (existing && existing.model_settings_synced && existing.file_size === stat.size) return null;
        }

        const parsed = config.structure === 'project'
          ? await parseClaudeSession(filePath, { usageTimezone })
          : await parseCodexSession(filePath, { usageTimezone });
        if (parsed.messages.length === 0) return null;

        const projectId = matchProject(filePath, projectMap, parsed.projectPath);
        return upsertSession(assistantId, parsed, projectId);
      });

      if (!synced) {
        result.skipped++;
        continue;
      }
      if (synced.isNew) {
        result.synced++;
      } else {
        result.updated++;
      }
      result.chunks_created += synced.chunksCreated;
      processed++;
    } catch (err) {
      log.error({ err, filePath }, 'Error processing session');
      result.errors++;
      processed++;
    }
  }

  return result;
}

/**
 * Determine which assistant handle owns a session file based on its path.
 * Returns null if the path doesn't match any known assistant.
 */
export function assistantHandleForFile(filePath: string): string | null {
  for (const [handle, config] of Object.entries(SESSION_PATHS)) {
    if (filePath.startsWith(config.basePath + path.sep) || filePath.startsWith(config.basePath + '/')) {
      return handle;
    }
  }
  return null;
}

export interface SingleFileSyncResult {
  skipped: boolean;
  isNew: boolean;
  chunksCreated: number;
  /** Chunk rows actually written (upserted + deleted) this sync — for logging. */
  chunksWritten: number;
  messageDelta: number;
  tokenInputDelta: number;
  tokenOutputDelta: number;
  parseMs: number;
  upsertMs: number;
  sessionId: string;
  projectId: string | null;
  messageCount: number;
  model: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

const fileSyncTails = new Map<string, Promise<void>>();

/** Serialize all sync callers for one transcript, including watcher and HTTP. */
export async function withSessionFileLock<T>(filePath: string, action: () => Promise<T>): Promise<T> {
  const previous = fileSyncTails.get(filePath) ?? Promise.resolve();
  const current = previous.then(action);
  const tail = current.then(() => undefined, () => undefined);
  fileSyncTails.set(filePath, tail);
  try {
    return await current;
  } finally {
    if (fileSyncTails.get(filePath) === tail) fileSyncTails.delete(filePath);
  }
}

/**
 * Parse and upsert a single session file. Used by the file watcher to react
 * to fs events without scanning the whole directory tree.
 */
export function syncOneSessionFile(
  filePath: string,
  projectMap: Map<string, string>
): Promise<SingleFileSyncResult | null> {
  return withSessionFileLock(filePath, () => syncOneSessionFileUnlocked(filePath, projectMap));
}

async function syncOneSessionFileUnlocked(
  filePath: string,
  projectMap: Map<string, string>
): Promise<SingleFileSyncResult | null> {
  const handle = assistantHandleForFile(filePath);
  if (!handle) return null;

  const config = SESSION_PATHS[handle];
  const assistantId = await getAssistantId(handle);
  if (!assistantId) return null;
  const usageTimezone = normalizeTimezone(
    await getStringSetting('usage.timezone', hostTimezone())
  );

  const parseFile = (opts: ParseOptions = {}) => config.structure === 'project'
    ? parseClaudeSession(filePath, { ...opts, usageTimezone })
    : parseCodexSession(filePath, { ...opts, usageTimezone });

  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  const filename = path.basename(filePath);
  const { sessionId: sessionIdFromFile } = extractSessionId(filename, config.structure);

  const existing = await getExistingSession(assistantId, sessionIdFromFile);
  if (existing && existing.model_settings_synced && existing.file_size === stat.size) {
    return {
      skipped: true,
      isNew: false,
      chunksCreated: 0,
      chunksWritten: 0,
      messageDelta: 0,
      tokenInputDelta: 0,
      tokenOutputDelta: 0,
      parseMs: 0,
      upsertMs: 0,
      sessionId: sessionIdFromFile,
      projectId: null,
      messageCount: 0,
      model: null,
      startedAt: null,
      endedAt: null,
    };
  }

  // ── Decide full vs. incremental (tail) parse ──────────────────────
  // Tail-eligible when we have a prior sync with persisted offsets, the file
  // GREW (not shrank/rewrote), and we are not on a periodic self-heal tick.
  const priorTokensRow = existing
    ? {
        input: existing.total_input_tokens,
        output: existing.total_output_tokens,
        cacheCreation: existing.total_cache_creation_tokens,
        cacheRead: existing.total_cache_read_tokens,
      }
    : null;
  const priorMessageCount = existing ? existing.message_count : 0;

  const grew = existing !== null && stat.size > existing.file_size;
  const haveOffsets =
    existing !== null &&
    existing.synced_bytes !== null &&
    existing.chunk_boundary_offset !== null &&
    stat.size > existing.synced_bytes &&
    stat.size >= existing.chunk_boundary_offset;
  // Periodic self-heal: force a full parse each time the file crosses a
  // SELF_HEAL_BYTES boundary, so any accumulated drift is corrected without a
  // separate counter column.
  const crossesSelfHeal =
    existing !== null &&
    existing.synced_bytes !== null &&
    Math.floor(stat.size / SELF_HEAL_BYTES) !== Math.floor(existing.synced_bytes / SELF_HEAL_BYTES);
  const wantTail = grew && haveOffsets && !crossesSelfHeal && existing?.model_settings_synced;

  const parseStart = Date.now();
  let parsed: ParsedSessionWithOffsets;
  let plan: ChunkPlan | undefined;
  let usedTail = false;

  if (wantTail && existing) {
    // tailStartIndex = the last stored chunk index (the trailing, growable one).
    const maxIdxRow = await querySingle<{ max_idx: number | null }>(
      'SELECT MAX(chunk_index) AS max_idx FROM session_chunks WHERE session_id = $1',
      [existing.id]
    );
    const tailStartIndex = maxIdxRow?.max_idx ?? null;
    if (tailStartIndex !== null) {
      const prior: ResumeState = {
        messageCountBefore: existing.message_count,
        totalInputTokens: existing.total_input_tokens,
        totalOutputTokens: existing.total_output_tokens,
        totalCacheCreationTokens: existing.total_cache_creation_tokens,
        totalCacheReadTokens: existing.total_cache_read_tokens,
        contextWindowTokens: existing.context_window_tokens,
        contextProseChars: existing.context_prose_chars,
        contextToolResultChars: existing.context_tool_result_chars,
        contextBaselineTokens: existing.context_baseline_tokens,
        contextBaselineAt: existing.context_baseline_at,
        contextBaselineSharedTokens: existing.context_baseline_shared_tokens,
        model: existing.model,
        currentModel: existing.current_model,
        reasoningEffort: existing.reasoning_effort,
        startedAt: existing.started_at ?? undefined,
        endedAt: existing.ended_at ?? undefined,
        summary: existing.summary ?? undefined,
        providerRateLimits: existing.provider_rate_limits,
        providerRateLimitsAt: existing.provider_rate_limits_at ?? undefined,
      };
      // messageCountBefore is the count of messages BEFORE the trailing chunk's
      // first message (i.e. excluding the trailing chunk itself, which the tail
      // re-parses). Derive it from stored chunk message_counts below tailStartIndex.
      const priorBeforeRow = await querySingle<{ c: string | null }>(
        'SELECT SUM(message_count) AS c FROM session_chunks WHERE session_id = $1 AND chunk_index < $2',
        [existing.id, tailStartIndex]
      );
      const messagesBeforeTail = toInt(priorBeforeRow?.c ?? 0);
      prior.messageCountBefore = messagesBeforeTail;

      try {
        const tailParsed = await parseFile({
          startByte: existing.chunk_boundary_offset!,
          usageFromByte: existing.synced_bytes!,
          prior,
        });
        // Fall back to a full parse if a whitelisted tool_result in the tail
        // referenced a tool_use before the boundary (chunk content could differ),
        // or if the tail produced no messages at the boundary (offset stale).
        if (!tailParsed.unresolvedWhitelistedResult && tailParsed.messages.length > 0) {
          parsed = tailParsed;
          plan = buildTailChunkPlan(tailParsed, tailStartIndex, messagesBeforeTail);
          usedTail = true;
        } else {
          parsed = await parseFile();
        }
      } catch {
        // Any tail-parse failure (unreadable offset, bad JSONL at boundary) →
        // full re-parse.
        parsed = await parseFile();
      }
    } else {
      parsed = await parseFile();
    }
  } else {
    parsed = await parseFile();
  }

  const parseMs = Date.now() - parseStart;
  const sessionId = parsed.sessionId;

  if (sessionId !== sessionIdFromFile) {
    const existingByParsedId = await getExistingSession(assistantId, sessionId);
    if (existingByParsedId && existingByParsedId.model_settings_synced && existingByParsedId.file_size === stat.size) {
      return {
        skipped: true,
        isNew: false,
        chunksCreated: 0,
        chunksWritten: 0,
        messageDelta: 0,
        tokenInputDelta: 0,
        tokenOutputDelta: 0,
        parseMs,
        upsertMs: 0,
        sessionId,
        projectId: null,
        messageCount: 0,
        model: null,
        startedAt: parsed.startedAt ? parsed.startedAt.toISOString() : null,
        endedAt: parsed.endedAt ? parsed.endedAt.toISOString() : null,
      };
    }
  }

  const priorTokens = priorTokensRow ?? { input: 0, output: 0 };

  // A full parse has parsed.messages = all messages; a tail parse has only the
  // tail. Use the plan's totalMessageCount for the true count either way.
  const effectiveMessageCount = usedTail && plan ? plan.totalMessageCount : parsed.messages.length;

  if (effectiveMessageCount === 0) {
    return {
      skipped: true,
      isNew: false,
      chunksCreated: 0,
      chunksWritten: 0,
      messageDelta: 0,
      tokenInputDelta: 0,
      tokenOutputDelta: 0,
      parseMs,
      upsertMs: 0,
      sessionId,
      projectId: null,
      messageCount: 0,
      model: null,
      startedAt: null,
      endedAt: null,
    };
  }

  const projectId = matchProject(filePath, projectMap, parsed.projectPath);
  const upsertStart = Date.now();
  const { isNew, chunksCreated, chunksWritten } = await upsertSession(assistantId, parsed, projectId, plan);
  const upsertMs = Date.now() - upsertStart;

  return {
    skipped: false,
    isNew,
    chunksCreated,
    chunksWritten,
    messageDelta: effectiveMessageCount - priorMessageCount,
    tokenInputDelta: parsed.usage.totalInputTokens - priorTokens.input,
    tokenOutputDelta: parsed.usage.totalOutputTokens - priorTokens.output,
    parseMs,
    upsertMs,
    sessionId,
    projectId,
    messageCount: effectiveMessageCount,
    model: parsed.usage.model,
    startedAt: parsed.startedAt ? parsed.startedAt.toISOString() : null,
    endedAt: parsed.endedAt ? parsed.endedAt.toISOString() : null,
  };
}

/**
 * Expose the cached project map loader so the watcher can refresh periodically.
 */
export async function loadSessionProjectMap(): Promise<Map<string, string>> {
  return loadProjectMap();
}

/**
 * Sync sessions for all supported assistants.
 */
export async function syncAllSessions(
  options?: SessionSyncOptions
): Promise<SessionSyncResult> {
  const total: SessionSyncResult = {
    synced: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    chunks_created: 0,
  };

  // Load project map once for the entire cycle
  const projectMap = await loadProjectMap();

  for (const handle of Object.keys(SESSION_PATHS)) {
    const result = await syncAssistantSessions(handle, projectMap, options);
    total.synced += result.synced;
    total.updated += result.updated;
    total.skipped += result.skipped;
    total.errors += result.errors;
    total.chunks_created += result.chunks_created;
  }

  // Only log when actual work was done
  if (total.synced > 0 || total.updated > 0 || total.errors > 0) {
    log.info({ synced: total.synced, updated: total.updated, errors: total.errors, chunks: total.chunks_created }, 'Sync complete');
  }

  return total;
}

/**
 * Get sync status.
 */
export async function getSessionSyncStatus(): Promise<{
  total_sessions: number;
  total_chunks: number;
  by_assistant: Array<{ assistant_handle: string; session_count: number; chunk_count: number }>;
}> {
  const result = await query<{
    assistant_handle: string;
    session_count: string;
    chunk_count: string;
  }>(`
    SELECT
      a.handle as assistant_handle,
      COUNT(DISTINCT s.id) as session_count,
      COALESCE(SUM(sc.chunk_count), 0) as chunk_count
    FROM assistants a
    LEFT JOIN sessions s ON s.assistant_id = a.id
    LEFT JOIN (
      SELECT session_id, COUNT(*) as chunk_count
      FROM session_chunks
      GROUP BY session_id
    ) sc ON sc.session_id = s.id
    GROUP BY a.handle
    ORDER BY a.handle
  `);

  const byAssistant = result.map(r => ({
    assistant_handle: r.assistant_handle,
    session_count: parseInt(r.session_count, 10),
    chunk_count: parseInt(r.chunk_count, 10),
  }));

  return {
    total_sessions: byAssistant.reduce((sum, a) => sum + a.session_count, 0),
    total_chunks: byAssistant.reduce((sum, a) => sum + a.chunk_count, 0),
    by_assistant: byAssistant,
  };
}
