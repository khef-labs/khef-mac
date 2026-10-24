import { useCallback, useEffect, useState } from 'preact/hooks'
import {
  getAgentContextStatus,
  syncProjectKnowledge,
  syncProjectRules,
  syncUserGlossary,
  type AgentContextStatusGroup,
} from '../../lib/api'
import styles from './SettingsShared.module.css'

export function AgentContextSyncSection() {
  const [groups, setGroups] = useState<AgentContextStatusGroup[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [isSyncing, setIsSyncing] = useState(false)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const loadStatus = useCallback(async () => {
    setIsLoading(true)
    try {
      const status = await getAgentContextStatus()
      setGroups(status.groups)
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to load sync status' })
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    loadStatus()
  }, [loadStatus])

  const handleSyncAll = async () => {
    setIsSyncing(true)
    setMessage(null)
    try {
      // Each sync may reconcile imports in CLAUDE.md, so keep these writes
      // serialized to avoid one read-modify-write overwriting another.
      await syncUserGlossary()
      await syncProjectRules('user')
      await syncProjectKnowledge('user')
      await loadStatus()
      setMessage({ type: 'success', text: 'Agent context is synchronized.' })
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to sync agent context' })
    } finally {
      setIsSyncing(false)
    }
  }

  return (
    <div class={styles.section}>
      <p class={styles.description}>
        See the canonical glossary and the assistant files generated from shared Khef context on this machine.
      </p>
      <div class={styles.actions}>
        <button type="button" class={styles.syncButton} onClick={handleSyncAll} disabled={isSyncing}>
          {isSyncing ? 'Syncing...' : 'Sync All Context'}
        </button>
        <button type="button" class={styles.syncButton} onClick={loadStatus} disabled={isLoading}>
          Refresh Status
        </button>
      </div>
      {isLoading && groups.length === 0 ? (
        <div class={styles.description}>Loading status...</div>
      ) : (
        <div class={styles.statusGroups}>
          {groups.map((group) => (
            <section key={group.key} class={styles.statusGroup}>
              <h3 class={styles.sectionTitle}>{group.label}</h3>
              <p class={styles.description}>{group.description}</p>
              <div class={styles.statusFiles}>
                {group.files.map((file) => (
                  <div key={`${group.key}-${file.path}`} class={styles.statusFile}>
                    <span class={file.exists ? styles.statusReady : styles.statusMissing}>
                      {file.exists ? 'Ready' : 'Missing'}
                    </span>
                    <span class={styles.statusFileLabel}>{file.label}</span>
                    <code>{file.path}</code>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      {message && <div class={message.type === 'success' ? styles.success : styles.error}>{message.text}</div>}
    </div>
  )
}
