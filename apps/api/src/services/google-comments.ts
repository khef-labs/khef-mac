import type { PoolClient } from 'pg'
import { capAnchorText, findAnchorContext, type GoogleComment, type GoogleCommentReply } from './google'

function formatAuthor(remote: GoogleCommentReply) {
  return (remote.createdTime
    ? `${remote.author} (${new Date(remote.createdTime).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })})`
    : remote.author).slice(0, 50)
}

/** Transactional, conservative reconciliation: absent remote rows are retained.
 * Drive pagination is not a consistent snapshot of remote deletions. */
export async function reconcileGoogleComments(client: PoolClient, memoryId: string, documentId: string,
  content: string, comments: GoogleComment[], legacyMatches: Record<string, string> = {}, preferRemoteStatus = false) {
  let count = 0
  const seenRemoteIds: string[] = []
  const fields = ['content', 'author', 'status', 'anchor_text', 'anchor_prefix', 'anchor_suffix', 'anchor_valid'] as const
  for (const parent of comments) {
    const save = async (remote: GoogleCommentReply, parentId: string | null) => {
      if (Array.from(remote.content).length > 5000) throw Object.assign(new Error(
        `Google comment ${remote.id} exceeds 5000 characters; no sync changes were applied`), { statusCode: 422 })
      const remoteId = parentId ? `${parent.id}/reply/${remote.id}` : `comment/${remote.id}`
      seenRemoteIds.push(remoteId)
      const quote = parentId ? null : parent.quotedText
      const capped = quote ? capAnchorText(quote) : null
      const unique = quote && capped && content.indexOf(quote) >= 0 && content.indexOf(quote) === content.lastIndexOf(quote)
        && content.indexOf(capped) === content.lastIndexOf(capped)
      const context = unique && capped ? findAnchorContext(content, capped) : null
      const state = {
        content: remote.content, author: formatAuthor(remote),
        status: parent.resolved ? 'resolved' : 'active',
        anchor_valid: !quote || !!unique,
        anchor_text: capped,
        anchor_prefix: context?.anchorPrefix || null, anchor_suffix: context?.anchorSuffix || null,
      }
      const mapping = await client.query<{ comment_id: string; remote_state: typeof state }>(
        'SELECT comment_id,remote_state FROM google_comment_sources WHERE memory_id=$1 AND document_id=$2 AND remote_id=$3',
        [memoryId, documentId, remoteId])
      let id: string | undefined = mapping.rows[0]?.comment_id
      if (!id) {
        const choice = legacyMatches[remoteId]
        const explicit = choice === 'new' ? undefined : choice
        const candidates = await client.query<{ id: string }>(`SELECT c.id FROM comments c
          WHERE c.entity_type='memory' AND c.entity_id=$1
          AND c.parent_comment_id IS NOT DISTINCT FROM $2::uuid
          AND (($3::uuid IS NOT NULL AND c.id=$3) OR ($3::uuid IS NULL AND c.author=$4 AND c.content=$5))
          AND NOT EXISTS (SELECT 1 FROM google_comment_sources s WHERE s.comment_id=c.id)`,
        [memoryId, parentId, explicit || null, state.author, remote.content])
        const remoteDuplicates = parentId ? parent.replies.filter(row => formatAuthor(row) === state.author && row.content === remote.content).length
          : comments.filter(row => formatAuthor(row) === state.author && row.content === remote.content).length
        if (choice !== 'new' && ((explicit && candidates.rows.length !== 1) || candidates.rows.length > 1 || (!explicit && candidates.rows.length && remoteDuplicates > 1))) {
          throw Object.assign(new Error(`Ambiguous legacy Google comment ${remoteId}. Review local candidates ${candidates.rows.map(row => row.id).join(', ')} and retry with legacy_matches mapping remote keys to local comment UUIDs; no sync changes were applied`), { statusCode: 409 })
        }
        id = choice === 'new' ? undefined : candidates.rows[0]?.id
        if (!id && choice !== 'new') {
          const uncertain = await client.query<{ id: string }>(`SELECT c.id FROM comments c
            WHERE c.entity_type='memory' AND c.entity_id=$1
            AND c.parent_comment_id IS NOT DISTINCT FROM $2::uuid
            AND c.author NOT IN ('user','claude-code','codex-cli')
            AND NOT EXISTS (SELECT 1 FROM google_comment_sources s WHERE s.comment_id=c.id)`, [memoryId, parentId])
          if (uncertain.rows.length) throw Object.assign(new Error(
            `Legacy Google comment ${remoteId} has no exact match. Review local candidates ${uncertain.rows.map(row => row.id).join(', ')} and retry with legacy_matches: choose a local UUID or the explicit value new; no sync changes were applied`), { statusCode: 409 })
        }
        if (id) {
          // No remote baseline exists during legacy adoption. Initialize status
          // from Google now, before recording it as the comparison baseline.
          await client.query('UPDATE comments SET status=$2 WHERE id=$1', [id, state.status])
        }
        if (!id) {
          const inserted = await client.query<{ id: string }>(`INSERT INTO comments
            (entity_type,entity_id,content,author,parent_comment_id,status,anchor_text,anchor_prefix,anchor_suffix,anchor_valid)
            VALUES ('memory',$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [memoryId, state.content, state.author, parentId, state.status, state.anchor_text, state.anchor_prefix, state.anchor_suffix, state.anchor_valid])
          id = inserted.rows[0].id
        }
        if (!state.anchor_valid) await client.query('UPDATE comments SET anchor_valid=false WHERE id=$1', [id]);
        // Adoption preserves local content and child links; Google initializes status.
        await client.query(`INSERT INTO google_comment_sources
          (memory_id,document_id,remote_id,comment_id,remote_state,quoted_text) VALUES ($1,$2,$3,$4,$5,$6)`,
        [memoryId, documentId, remoteId, id, JSON.stringify(state), quote])
      } else {
        // Update a field only if it still matches the last remote value: local
        // edits win independently for content, resolution and anchors.
        const params: unknown[] = [id]
        const assignments = fields.map(field => {
          if (field === 'status' && preferRemoteStatus) {
            params.push(state.status)
            return `status=$${params.length}`
          }
          params.push(mapping.rows[0].remote_state[field], state[field])
          return `${field}=CASE WHEN ${field} IS NOT DISTINCT FROM $${params.length - 1} THEN $${params.length} ELSE ${field} END`
        })
        await client.query(`UPDATE comments SET ${assignments.join(',')} WHERE id=$1`, params)
        await client.query('UPDATE google_comment_sources SET remote_state=$4,quoted_text=$5 WHERE memory_id=$1 AND document_id=$2 AND remote_id=$3',
          [memoryId, documentId, remoteId, JSON.stringify(state), quote])
      }
      count++
      return id!
    }
    const id = await save(parent, null)
    for (const reply of parent.replies) await save(reply, id)
  }
  const retained = await client.query<{ count: string }>('SELECT COUNT(*) AS count FROM google_comment_sources WHERE memory_id=$1 AND document_id=$2 AND remote_id <> ALL($3::text[])', [memoryId, documentId, seenRemoteIds])
  return { synced: count, retained: Number(retained.rows[0].count) }
}
