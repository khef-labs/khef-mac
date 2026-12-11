import { query, querySingle } from '../db/client'
import type { Comment } from '../types'
import { isUuid } from '../utils/uuid'

export interface ThreadPageQuery { after?: string; parent_id?: string; target_id?: string }

/** Additive UI contract. Legacy row-based list endpoints retain their behavior.
 * UUID order gives a stable, unique cursor without timestamp precision loss. */
export async function listCommentThreads(entityType: 'memory' | 'plan', entityId: string, options: ThreadPageQuery) {
  for (const value of [options.after, options.parent_id, options.target_id]) {
    if (value && !isUuid(value)) throw Object.assign(new Error('Invalid comment cursor or ID'), { statusCode: 400 })
  }
  const base = [entityType, entityId]
  const counts = await querySingle<{ total_count: string; open_count: string; resolved_threads: string; resolved_comments: string }>(`SELECT COUNT(*) AS total_count,
    COUNT(*) FILTER (WHERE c.status='active') AS open_count,
    COUNT(*) FILTER (WHERE c.status='resolved') AS resolved_threads,
    (SELECT COUNT(*) FROM comments r WHERE r.entity_type=$1 AND r.entity_id=$2 AND r.status='resolved') AS resolved_comments FROM comments c
    WHERE entity_type=$1 AND entity_id=$2 AND parent_comment_id IS NULL`, base)
  if (options.parent_id) {
    const comments = await query<Comment>(`SELECT * FROM comments WHERE entity_type=$1 AND entity_id=$2
      AND parent_comment_id=$3 AND ($4::uuid IS NULL OR id>$4) ORDER BY id LIMIT 21`,
    [...base, options.parent_id, options.after || null])
    const hasMore = comments.length > 20
    if (hasMore) comments.pop()
    return { comments, next_cursor: hasMore ? comments[comments.length - 1].id : null }
  }
  // A direct link can retrieve one thread even if it has not been scrolled into view.
  const target = options.target_id ? await querySingle<{ id: string; parent_comment_id: string | null }>(
    'SELECT id,parent_comment_id FROM comments WHERE entity_type=$1 AND entity_id=$2 AND id=$3', [...base, options.target_id]) : null
  const parents = await query<Comment>(`SELECT * FROM comments WHERE entity_type=$1 AND entity_id=$2
    AND parent_comment_id IS NULL AND ($3::uuid IS NULL OR id>$3)
    AND ($4::uuid IS NULL OR id=$4) ORDER BY id LIMIT 21`,
  [...base, options.after || null, options.target_id ? target?.parent_comment_id || target?.id || options.target_id : null])
  const hasMore = parents.length > 20
  if (hasMore) parents.pop()
  const comments = [...parents]
  const replies: Record<string, { total_count: number; next_cursor: string | null }> = {}
  for (const parent of parents) {
    const rows = await query<Comment & { total_count: string }>(`SELECT *, COUNT(*) OVER () AS total_count FROM comments
      WHERE entity_type=$1 AND entity_id=$2 AND parent_comment_id=$3 ORDER BY id LIMIT 21`, [...base, parent.id])
    const total = Number(rows[0]?.total_count || 0)
    if (rows.length > 20) rows.pop()
    comments.push(...rows)
    // Include a linked reply without advancing the normal reply cursor.
    if (target?.parent_comment_id === parent.id && !rows.some(row => row.id === target.id)) {
      const linked = await querySingle<Comment>('SELECT * FROM comments WHERE id=$1', [target.id])
      if (linked) comments.push(linked)
    }
    replies[parent.id] = { total_count: total, next_cursor: total > 20 ? rows[rows.length - 1].id : null }
  }
  return { comments, next_cursor: hasMore ? parents[parents.length - 1].id : null,
    total_count: Number(counts?.total_count || 0), open_count: Number(counts?.open_count || 0), resolved_threads: Number(counts?.resolved_threads || 0),
    resolved_comments: Number(counts?.resolved_comments || 0), replies }
}
