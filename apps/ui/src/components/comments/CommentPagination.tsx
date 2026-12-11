import { useEffect, useRef } from 'preact/hooks'
import type { useComments } from '../../hooks/useComments'
import styles from '../../pages/MemoryPage.module.css'

type Comments = ReturnType<typeof useComments>

export function CommentPagination({ comments }: { comments: Comments }) {
  const sentinel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!sentinel.current || !comments.hasMore || comments.isLoading || comments.loadError) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void comments.loadMore()
    }, { rootMargin: '160px' })
    observer.observe(sentinel.current)
    return () => observer.disconnect()
  }, [comments.hasMore, comments.isLoading, comments.loadError, comments.loadMore])
  return <div ref={sentinel} data-testid="comment-pagination" aria-live="polite">
    {comments.totalThreads > 0 && <p>{comments.threads.length} of {comments.totalThreads} threads loaded</p>}
    {comments.loadError && <p role="alert">{comments.loadError}</p>}
    {comments.loadError && <button class={styles.commentActionButton} onClick={() => comments.fetchComments()} disabled={comments.isLoading}>Retry comments</button>}
    {comments.hasMore && <button class={styles.resolvedToggle} onClick={() => comments.loadMore()} disabled={comments.isLoading}>Load more comments</button>}
    {comments.isLoading && <p>Loading comments…</p>}
  </div>
}

export function ReplyPagination({ comments, parentId }: { comments: Comments; parentId: string }) {
  const page = comments.replies[parentId]
  if (!page?.next_cursor) return null
  return <button class={styles.replyToggle} onClick={() => comments.loadMore(parentId)} disabled={comments.isLoading}>
    Load more replies ({comments.comments.filter(row => row.parent_comment_id === parentId).length} of {page.total_count})
  </button>
}
