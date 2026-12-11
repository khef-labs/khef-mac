/**
 * Claude may prefix its continuation with an artifact-authorship notice. Keep
 * that exception anchored and limited to the known notice paragraph; quoted
 * continuation text elsewhere in a message must not start a new context window.
 * This source is also valid in PostgreSQL's regular-expression dialect.
 */
export const CLAUDE_CONTINUATION_SOURCE = String.raw`\s*(?:<artifact-content-authored-by-others/>\s*The summarized conversation included Artifact content written by people other than you,[^\r\n]*(?:\r?\n[^\r\n]+)*\s*)?This session is being continued`;

export const CLAUDE_CONTINUATION_PROMPT_RE = new RegExp(`^${CLAUDE_CONTINUATION_SOURCE}`);
export const CLAUDE_CONTINUATION_CHUNK_RE = new RegExp(`(^|\\n\\n)User: ${CLAUDE_CONTINUATION_SOURCE}`);
export const CLAUDE_CONTINUATION_CHUNK_START_SQL_RE = `^User: ${CLAUDE_CONTINUATION_SOURCE}`;
