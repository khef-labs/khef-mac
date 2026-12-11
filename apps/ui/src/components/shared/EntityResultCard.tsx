import { FolderOpen, Layers, MessageSquare } from 'lucide-preact'
import type { Project, SessionDetail } from '../../types'
import styles from './EntityResultCard.module.css'

interface ProjectResultCardProps {
  project: Project
  onClick: () => void
}

export function ProjectResultCard({ project, onClick }: ProjectResultCardProps) {
  return (
    <button
      class={styles.card}
      onClick={onClick}
      type="button"
      data-testid={`project-result-card--${project.id}`}
    >
      <div class={styles.header}>
        <span class={styles.kindBadge}>
          <FolderOpen size={12} /> Project
        </span>
        <span class={styles.handle}>{project.handle}</span>
      </div>

      <h3 class={styles.title}>{project.display_name || project.name}</h3>

      {project.description && <p class={styles.excerpt}>{project.description}</p>}
    </button>
  )
}

export interface CollectionResultCardData {
  id: string
  handle: string
  name: string
  description: string | null
  project_id: string | null
  team_id?: string | null
  home?: { name: string }
  url?: string
  project_handle: string
  memory_count: number
}

interface CollectionResultCardProps {
  collection: CollectionResultCardData
  onClick: () => void
}

export function CollectionResultCard({ collection, onClick }: CollectionResultCardProps) {
  return (
    <button
      class={styles.card}
      onClick={onClick}
      type="button"
      data-testid={`collection-result-card--${collection.id}`}
    >
      <div class={styles.header}>
        <span class={styles.kindBadge}>
          <Layers size={12} /> Collection
        </span>
        <span class={styles.handle}>{collection.home?.name || collection.project_handle}</span>
      </div>

      <h3 class={styles.title}>{collection.name}</h3>

      {collection.description && <p class={styles.excerpt}>{collection.description}</p>}

      <div class={styles.footer}>
        <span class={styles.metaText}>
          {collection.memory_count} {collection.memory_count === 1 ? 'memory' : 'memories'}
        </span>
      </div>
    </button>
  )
}

interface SessionResultCardProps {
  session: SessionDetail
  onClick: () => void
}

export function SessionResultCard({ session, onClick }: SessionResultCardProps) {
  const projectLabel =
    session.project?.handle || session.project?.display_name || session.project?.name || null
  const title = session.nickname || session.name || session.id.slice(0, 8)

  return (
    <button
      class={styles.card}
      onClick={onClick}
      type="button"
      data-testid={`session-result-card--${session.id}`}
    >
      <div class={styles.header}>
        <span class={styles.kindBadge}>
          <MessageSquare size={12} /> Session
        </span>
        {session.status && <span class={styles.handle}>{session.status}</span>}
      </div>

      <h3 class={styles.title}>{title}</h3>

      {session.summary && <p class={styles.excerpt}>{session.summary}</p>}

      <div class={styles.footer}>
        <span class={styles.metaText}>{session.id.slice(0, 8)}</span>
        {projectLabel && <span class={styles.metaText}>{projectLabel}</span>}
        {session.message_count != null && (
          <span class={styles.metaText}>
            {session.message_count} {session.message_count === 1 ? 'message' : 'messages'}
          </span>
        )}
      </div>
    </button>
  )
}
