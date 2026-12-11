import { CLAUDE_CONTINUATION_CHUNK_START_SQL_RE } from './session-compaction-markers';

// Match complete user turns, not quoted text or messages discussing pings.
// The lookahead preserves the separator so consecutive pings all match.
const PING_TURN_SQL_RE = String.raw`(^|\n\n)User: (?:Live message from kdag: )?ping[\t\r\n ]*(?=\n\n(?:User|Assistant): |$)`;

/**
 * The marker is the first message in chunks written by current session sync.
 * Older mixed chunks can contain earlier messages; return null rather than an
 * inflated count until they are resynced.
 */
export const MESSAGES_SINCE_COMPACTION_SQL = `(
  SELECT CASE
    WHEN marker.content ~ '${CLAUDE_CONTINUATION_CHUNK_START_SQL_RE.replace(/'/g, "''")}'
      OR marker.content LIKE 'Assistant: [Tool: context_compaction]%'
      THEN (SELECT SUM(ch.message_count - (
                     SELECT COUNT(*) FROM regexp_matches(ch.content, '${PING_TURN_SQL_RE}', 'g')
                   ))::int - 1
            FROM session_chunks ch
           WHERE ch.session_id = s.id AND ch.chunk_index >= marker.chunk_index)
    ELSE NULL
  END
    FROM session_chunks marker
   WHERE marker.session_id = s.id
     AND marker.chunk_index = (SELECT MAX(sc.chunk_index)
                                 FROM session_compactions sc
                                WHERE sc.session_id = s.id)
)`;
