import { useState } from 'preact/hooks'
import { syncProjectKnowledge, type SyncKnowledgeResponse } from '../../lib/api'
import styles from './SettingsShared.module.css'

export function AgentKnowledgeSection() {
  const [syncing, setSyncing] = useState(false)
  const [result, setResult] = useState<SyncKnowledgeResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleSync = async () => {
    setSyncing(true)
    setResult(null)
    setError(null)
    try {
      setResult(await syncProjectKnowledge('user'))
    } catch (err: any) {
      setError(err.message || 'Failed to sync knowledge')
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div class={styles.section}>
      <p class={styles.description}>
        User-level commands, context, and patterns live as Khef memories. Sync generates the
        Claude knowledge manifest consumed at session startup.
      </p>
      <div class={styles.field}>
        <button type="button" class={styles.syncButton} onClick={handleSync} disabled={syncing}>
          {syncing ? 'Syncing...' : 'Sync User Knowledge'}
        </button>
        {result && (
          <div class={styles.syncResult}>
            {result.results.length > 0
              ? `Updated ${result.results.length} knowledge target${result.results.length === 1 ? '' : 's'}.`
              : 'Knowledge is already up to date.'}
          </div>
        )}
        {error && <div class={styles.error}>{error}</div>}
      </div>
    </div>
  )
}
