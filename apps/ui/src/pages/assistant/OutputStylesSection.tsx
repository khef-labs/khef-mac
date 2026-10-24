import { useState, useEffect, useCallback, useMemo } from 'preact/hooks'
import { Link } from 'wouter-preact'
import { Plus } from 'lucide-preact'
import { getCommands } from '../../lib/api'
import type { Command } from '../../types'
import { FilterInput, ResourceCard, ResourceGrid } from '../../components/assistant'
import styles from '../AssistantPage.module.css'

interface Props {
  handle: string
}

// Lists Claude Code output styles from ~/.claude/output-styles/. Claude Code's
// own styles (Default, Explanatory, Learning) are not files, so they do not
// appear here.
export function OutputStylesSection({ handle }: Props) {
  const [outputStyles, setOutputStyles] = useState<Command[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [filter, setFilter] = useState('')

  const loadOutputStyles = useCallback(async () => {
    setIsLoading(true)
    try {
      const res = await getCommands(handle, { scope: 'user', type: 'output-style' })
      setOutputStyles(res.commands.filter((c) => c.type === 'output-style'))
    } catch {
      // Silently fail
    } finally {
      setIsLoading(false)
    }
  }, [handle])

  useEffect(() => {
    loadOutputStyles()
  }, [loadOutputStyles])

  const filteredStyles = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return outputStyles
    return outputStyles.filter((s) =>
      [s.name, s.description, s.file_path].some((v) => v?.toLowerCase().includes(q))
    )
  }, [outputStyles, filter])

  if (isLoading) return <div class={styles.loading}>Loading...</div>

  const from = encodeURIComponent(`/assistants/${handle}/output-styles`)

  return (
    <>
      <div class={styles.sectionHeader}>
        <FilterInput
          value={filter}
          onChange={setFilter}
          placeholder="Filter output styles..."
          testId="output-styles-filter"
        />
        <Link
          href={`/assistants/${handle}/output-styles/new?from=${from}`}
          class={styles.addButton}
          title="Add Output Style"
          data-testid="output-styles-section--add"
        >
          <Plus size={16} />
        </Link>
      </div>
      {outputStyles.length === 0 ? (
        <div class={styles.empty}>No output styles configured.</div>
      ) : filteredStyles.length === 0 ? (
        <div class={styles.empty}>No output styles match the filter.</div>
      ) : (
        <ResourceGrid>
          {filteredStyles.map((style) => (
            <ResourceCard
              key={`${style.scope}-${style.name}`}
              kind="output-style"
              name={style.name}
              description={style.description}
              scope={style.scope}
              path={style.file_path}
              testId={`output-style-card--${style.name}`}
              href={`/assistants/${handle}/output-styles/${encodeURIComponent(style.name)}?scope=${style.scope}&type=output-style&from=${from}`}
            />
          ))}
        </ResourceGrid>
      )}
    </>
  )
}
