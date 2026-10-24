import { open } from 'fs/promises';

/** Only lifecycle records are authoritative; quoted /compact text is not. */
export class CompactSummaryTranscript {
  idle = false;
  compactions = 0;
  loaded = false;
  activitySeen = false;
  private calls = new Set<string>();

  constructor(private snapshotId?: string, private since?: number) {}

  observe(row: any): void {
    if (row.isSidechain) return;
    if (this.since !== undefined) {
      const timestamp = Date.parse(row.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < this.since) return;
    }
    const payload = row.payload ?? {};
    if (row.type === 'compacted' || (row.type === 'system' && row.subtype === 'compact_boundary')) {
      this.compactions++;
      // Codex emits task_complete after its compacted record. Claude's
      // compact_boundary itself is the completed local command boundary.
      this.idle = row.type !== 'compacted';
      this.calls.clear();
      return;
    }
    if (row.type === 'event_msg') {
      if (payload.type === 'task_started') { this.idle = false; this.activitySeen = true; }
      if (['task_complete', 'turn_aborted'].includes(payload.type)) this.idle = true;
    }
    if (row.type === 'system' && row.subtype === 'turn_duration') this.idle = true;
    if (row.type === 'api-request') { this.idle = false; this.activitySeen = true; }
    if (row.type === 'assistant') {
      this.idle = ['end_turn', 'stop_sequence'].includes(row.message?.stop_reason);
    }
    if (row.type === 'user' && !row.isCompactSummary && !row.isMeta) {
      const content = row.message?.content;
      const localCommand = typeof content === 'string' &&
        /^\s*<(?:command-name|command-message|local-command-stdout|local-command-caveat)>/.test(content);
      if (!localCommand) { this.idle = false; this.activitySeen = true; }
    }

    // Claude tool calls and Codex direct MCP calls. Codex can also call MCP
    // through functions.exec, whose input/output is a custom_tool_call pair.
    for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
      if (block.type === 'tool_use') this.call(block.id, block.name, block.input);
      if (block.type === 'tool_result') this.result(block.tool_use_id, block.content, block.is_error);
    }
    if (row.type === 'response_item') {
      if (['function_call', 'custom_tool_call'].includes(payload.type)) {
        this.call(payload.call_id, payload.name, payload.arguments ?? payload.input);
      }
      if (['function_call_output', 'custom_tool_call_output'].includes(payload.type)) {
        this.result(payload.call_id, payload.output, false);
      }
    }
  }

  private call(id: string, name: string, input: unknown): void {
    this.idle = false;
    const text = `${name} ${JSON.stringify(input)}`;
    if (this.snapshotId && id && text.includes('get_session_summary') && text.includes(this.snapshotId)) {
      this.calls.add(id);
    }
  }

  private result(id: string, output: unknown, failed: boolean): void {
    if (!this.calls.delete(id) || failed) return;
    const text = typeof output === 'string' ? output : JSON.stringify(output);
    // Match the formatter's actual success header, not merely a UUID echoed
    // by an error. Summary bodies may legitimately contain JSON "error" keys.
    if (text?.includes('# Session Summary') && text.includes(`Snapshot: ${this.snapshotId}`)) {
      this.loaded = true;
    }
  }
}

/** Incremental byte cursor: incomplete JSONL records stay buffered until newline. */
export class CompactSummaryCursor {
  private pending = Buffer.alloc(0);
  constructor(readonly path: string, public offset = 0) {}

  async read(state: CompactSummaryTranscript): Promise<void> {
    const file = await open(this.path, 'r');
    try {
      const size = (await file.stat()).size;
      if (size < this.offset) throw new Error('Session transcript was replaced; check the terminal before retrying.');
      // Bound each poll; large tool results are picked up in successive polls.
      const buffer = Buffer.alloc(Math.min(size - this.offset, 4 * 1024 * 1024));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, this.offset);
      this.offset += bytesRead;
      this.pending = Buffer.concat([this.pending, buffer.subarray(0, bytesRead)]);
      let newline: number;
      while ((newline = this.pending.indexOf(10)) !== -1) {
        const line = this.pending.subarray(0, newline).toString('utf8');
        this.pending = this.pending.subarray(newline + 1);
        try { state.observe(JSON.parse(line)); } catch { /* Other malformed records are ignored. */ }
      }
      if (this.pending.length > 16 * 1024 * 1024) throw new Error('Session transcript record is too large to track.');
    } finally {
      await file.close();
    }
  }
}

const tailCache = new Map<string, { key: string; state: CompactSummaryTranscript }>();

export async function readCompactSummaryTail(path: string): Promise<CompactSummaryTranscript> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const size = info.size;
    const key = `${info.ino}:${size}:${info.mtimeMs}`;
    const cached = tailCache.get(path);
    if (cached?.key === key) return cached.state;
    const start = Math.max(0, size - 1024 * 1024);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const state = new CompactSummaryTranscript();
    for (const line of lines) {
      try { state.observe(JSON.parse(line)); } catch { /* Partial tail record. */ }
    }
    if (buffer.length > 0 && buffer[buffer.length - 1] !== 10) state.idle = false;
    if (tailCache.size >= 256) tailCache.delete(tailCache.keys().next().value!);
    tailCache.set(path, { key, state });
    return state;
  } finally {
    await file.close();
  }
}
