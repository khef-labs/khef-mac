import { Link } from 'wouter-preact'
import type { UrlMentionResponse } from '../../lib/urlMentionSearch'
import styles from './UrlMentionResults.module.css'

export function UrlMentionResults({
  result,
  loading,
  offset,
  onPage,
  onRefresh,
}: {
  result: UrlMentionResponse | null
  loading: boolean
  offset: number
  onPage: (offset: number) => void
  onRefresh: () => void
}) {
  if (loading) return <p role="status">Looking for URL mentions…</p>
  if (!result) return null
  const total = Math.max(
    result.meta.totals.sessions,
    result.meta.totals.memories,
  )
  return (
    <section aria-label="URL mentions" class={styles.results}>
      <p>
        Matching stored links in sessions and memories. Project filters apply.
      </p>
      {result.meta.indexing_pending && (
        <p role="status">
          Indexing is still in progress; results may be incomplete.{' '}
          <button type="button" onClick={onRefresh}>
            Check again
          </button>
        </p>
      )}
      {!result.sessions.length && !result.memories.length && (
        <p>
          {result.meta.indexing_pending
            ? 'No matches indexed yet.'
            : 'No matching URL mentions in the selected projects.'}
        </p>
      )}
      {(['sessions', 'memories'] as const).map(
        (backend) =>
          result[backend].length > 0 && (
            <section key={backend}>
              <h2>
                {backend === 'sessions' ? 'Sessions' : 'Memories'} (
                {result.meta.totals[backend]})
              </h2>
              {result[backend].map((owner) => (
                <article key={owner.id} class={styles.owner}>
                  <h3>{owner.title || owner.id}</h3>
                  <p class={styles.metadata}>
                    {owner.project_display_name ||
                      owner.project_handle ||
                      'No project'}
                    {owner.updated_at && (
                      <>
                        {' '}
                        ·{' '}
                        <time dateTime={owner.updated_at}>
                          {new Date(owner.updated_at).toLocaleString()}
                        </time>
                      </>
                    )}
                  </p>
                  <ul>
                    {owner.mentions.map((mention, index) => (
                      <li key={mention.href + index}>
                        <Link href={mention.href}>
                          {mention.evidence}
                          {backend === 'sessions'
                            ? ` · Mention ${index + 1}`
                            : ''}
                        </Link>
                        <p class={styles.excerpt}>{mention.excerpt}</p>
                      </li>
                    ))}
                  </ul>
                </article>
              ))}
            </section>
          ),
      )}
      {(offset > 0 || offset + result.meta.limit < total) && (
        <nav aria-label="URL result pages" class={styles.pages}>
          <button
            type="button"
            disabled={offset === 0}
            onClick={() => onPage(Math.max(0, offset - result.meta.limit))}
          >
            Previous
          </button>
          <span>Page {Math.floor(offset / result.meta.limit) + 1}</span>
          <button
            type="button"
            disabled={offset + result.meta.limit >= total}
            onClick={() => onPage(offset + result.meta.limit)}
          >
            Next
          </button>
        </nav>
      )}
    </section>
  )
}
