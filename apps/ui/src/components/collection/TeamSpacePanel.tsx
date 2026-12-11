import { useEffect, useRef, useState } from 'preact/hooks'
import { Link, useLocation, useSearch } from 'wouter-preact'
import { Folder, Unlink } from 'lucide-preact'
import { ConfirmModal } from '../ui'
import { getProjects, type GlobalCollection } from '../../lib/api'
import { teamSpaceRequest, type TeamSpaceSearch } from '../../lib/teamSpace'
import type { Project } from '../../types'
import styles from './TeamSpacePanel.module.css'

export function TeamSpacePanel({
  team,
}: {
  team: { id: string; name: string }
}) {
  const search = useSearch(),
    [, navigate] = useLocation()
  const params = new URLSearchParams(search)
  const submitted = params.get('space_q') || '',
    mode = params.get('space_mode') || 'keyword'
  const [offset, setOffset] = useState(0)
  const scopeKey = `${team.id}:${submitted}:${mode}:${offset}`
  const [draft, setDraft] = useState(submitted)
  const [storedCollections, setCollections] = useState<GlobalCollection[]>([])
  const [storedResults, setResults] = useState<TeamSpaceSearch | null>(null)
  const [visibleKey, setVisibleKey] = useState('')
  const collections = visibleKey === scopeKey ? storedCollections : []
  const results = visibleKey === scopeKey ? storedResults : null
  const [browsePage, setBrowsePage] = useState<{
    total_count: number
    has_more: boolean
  } | null>(null)
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [modal, setModal] = useState<
    'create' | 'link' | GlobalCollection | null
  >(null)
  const [modalError, setModalError] = useState(''),
    [saving, setSaving] = useState(false)
  const [name, setName] = useState(''),
    [home, setHome] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const [picker, setPicker] = useState(''),
    [choices, setChoices] = useState<GlobalCollection[]>([])
  const [selected, setSelected] = useState(''),
    [pickerLoading, setPickerLoading] = useState(false)
  const [pickerReady, setPickerReady] = useState('')
  const pickerKey = `${team.id}:${picker}`
  const generation = useRef(0)
  useEffect(() => {
    setDraft(submitted)
    setOffset(0)
  }, [submitted, mode, team.id])
  useEffect(() => {
    const controller = new AbortController(),
      current = ++generation.current
    setLoading(true)
    setError('')
    setCollections([])
    setResults(null)
    setBrowsePage(null)
    const url = submitted
      ? `/search?${new URLSearchParams({ q: submitted, team_id: team.id, mode, limit: '20', offset: String(offset) })}`
      : `/session-teams/${team.id}/space?limit=20&offset=${offset}`
    teamSpaceRequest<any>(url, undefined, 'GET', controller.signal)
      .then((data) => {
        if (current !== generation.current) return
        if (submitted && data.meta?.team_id !== team.id)
          throw new Error(
            'Team search is unavailable in the running API. Restart the API and retry.',
          )
        setCollections(data.collections || [])
        setResults(submitted ? data : null)
        setBrowsePage(submitted ? null : (data.pagination ?? null))
        setVisibleKey(scopeKey)
      })
      .catch((error) => {
        if (!controller.signal.aborted && current === generation.current) {
          setCollections([])
          setResults(null)
          setError(error.message)
        }
      })
      .finally(() => {
        if (current === generation.current) setLoading(false)
      })
    return () => controller.abort()
  }, [team.id, submitted, mode, offset, refresh])
  useEffect(() => {
    if (modal !== 'create') return
    let active = true
    getProjects()
      .then((rows) => {
        if (active) setProjects(rows)
      })
      .catch((error) => {
        if (active) setModalError(error.message)
      })
    return () => {
      active = false
    }
  }, [modal])
  useEffect(() => {
    if (modal !== 'link') return
    const controller = new AbortController()
    setPickerLoading(true)
    setPickerReady('')
    setChoices([])
    setSelected('')
    setModalError('')
    teamSpaceRequest<{ collections: GlobalCollection[] }>(
      `/collections?${new URLSearchParams({ q: picker, exclude_team: team.id, limit: '100' })}`,
      undefined,
      'GET',
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return
        setChoices(data.collections)
        setPickerReady(pickerKey)
        setSelected((current) =>
          data.collections.some((row) => row.id === current) ? current : '',
        )
      })
      .catch((error) => {
        if (!controller.signal.aborted) setModalError(error.message)
      })
      .finally(() => {
        if (!controller.signal.aborted) setPickerLoading(false)
      })
    return () => controller.abort()
  }, [modal, picker, team.id])
  function setQuery(value: string, nextMode = mode) {
    const next = new URLSearchParams(search)
    next.set('view', 'space')
    next.set('space_mode', nextMode)
    if (value.trim()) next.set('space_q', value.trim())
    else next.delete('space_q')
    navigate(`/teams/${team.id}?${next}`)
  }
  function open(value: typeof modal) {
    setModal(value)
    setModalError('')
    setName('')
    setHome('')
    setPicker('')
    setSelected('')
    setChoices([])
  }
  async function save() {
    if (!modal || saving) return
    if (
      modal === 'link' &&
      (pickerReady !== pickerKey ||
        pickerLoading ||
        !choices.some((row) => row.id === selected))
    )
      return
    setSaving(true)
    setModalError('')
    generation.current++
    try {
      if (modal === 'create') {
        const handle = name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
        if (!handle)
          throw new Error('Use a name with at least one letter or number.')
        await teamSpaceRequest(`/session-teams/${team.id}/space/collections`, {
          name: name.trim(),
          handle,
          ...(home ? { project_id: home } : {}),
        })
      } else if (modal === 'link')
        await teamSpaceRequest(`/session-teams/${team.id}/space/links`, {
          collection_id: selected,
        })
      else
        await teamSpaceRequest(
          `/session-teams/${team.id}/space/links/${modal.id}`,
          undefined,
          'DELETE',
        )
      setModal(null)
      setRefresh((value) => value + 1)
    } catch (error: any) {
      setModalError(error.message)
      setRefresh((value) => value + 1)
    } finally {
      setSaving(false)
    }
  }
  const contextualUrl = (url: string) =>
    `${url}?${new URLSearchParams({ from_team: team.id, space_q: submitted, space_mode: mode })}`
  const groups = new Map<string, { title: string; rows: GlobalCollection[] }>()
  for (const collection of collections) {
    const owned = collection.team_id === team.id
    const key = owned
      ? 'owned'
      : collection.team_id
        ? `team:${collection.team_id}`
        : `project:${collection.project_id}`
    if (!groups.has(key))
      groups.set(key, {
        title: owned
          ? 'Owned by this team'
          : collection.team_id
            ? `Shared by ${collection.home?.name || collection.team_name}`
            : collection.home?.name || collection.project_name,
        rows: [],
      })
    groups.get(key)!.rows.push(collection)
  }
  const more = Boolean(
    results?.meta.memory_pagination?.has_more ||
    results?.meta.collection_pagination?.has_more ||
    (visibleKey === scopeKey && browsePage?.has_more),
  )
  return (
    <section class={styles.scroller} aria-label="Team Space">
      <div class={styles.content}>
        <form
          class={styles.search}
          onSubmit={(event) => {
            event.preventDefault()
            setQuery(draft)
          }}
        >
          <label for="team-space-search">Search Team Space</label>
          <div>
            <input
              id="team-space-search"
              type="search"
              value={draft}
              onInput={(event) => setDraft(event.currentTarget.value)}
              placeholder="Search collections and their memories"
            />
            <select
              aria-label="Team search mode"
              value={mode}
              onChange={(event) => setQuery(draft, event.currentTarget.value)}
            >
              <option value="keyword">Keyword</option>
              <option value="hybrid">Hybrid</option>
              <option value="semantic">Semantic</option>
            </select>
            <button type="submit">Search</button>
          </div>
        </form>
        <div class={styles.bar}>
          <h2>Collections</h2>
          <div class={styles.actions}>
            <button type="button" onClick={() => open('create')}>
              Create collection
            </button>
            <button
              type="button"
              class={styles.primary}
              onClick={() => open('link')}
            >
              Link existing collection
            </button>
          </div>
        </div>
        {error && (
          <p role="alert">
            {error}{' '}
            <button onClick={() => setRefresh((value) => value + 1)}>
              Retry
            </button>
          </p>
        )}
        {loading && <p role="status">Loading Team Space…</p>}
        {!loading && !error && collections.length === 0 && (
          <p class={styles.empty}>
            {submitted
              ? 'No matching collections.'
              : 'No collections in this Team Space yet. Create one or link an existing collection.'}
          </p>
        )}
        {[...groups.entries()].map(([key, group]) => (
          <section key={key} class={styles.group} aria-label={group.title}>
            <h3>
              {group.title}
              <small>
                {group.rows.length}{' '}
                {group.rows.length === 1 ? 'collection' : 'collections'}
              </small>
            </h3>
            {group.rows.map((collection) => (
              <div class={styles.row} key={collection.id}>
                <Link
                  class={styles.open}
                  href={contextualUrl(
                    collection.url || `/collections/${collection.id}`,
                  )}
                >
                  <Folder size={22} />
                  <span>
                    <strong>{collection.name}</strong>
                    <small>
                      {collection.memory_count}{' '}
                      {collection.memory_count === 1 ? 'memory' : 'memories'}
                      {collection.relationship === 'inherited'
                        ? ' · Included via parent'
                        : ''}
                    </small>
                  </span>
                </Link>
                {collection.relationship === 'linked' && (
                  <button
                    type="button"
                    aria-label={`Unlink ${collection.name}`}
                    title="Unlink collection"
                    onClick={() => open(collection)}
                  >
                    <Unlink size={17} />
                  </button>
                )}
              </div>
            ))}
          </section>
        ))}
        {submitted && (
          <section aria-label="Matching memories">
            <h2>
              Memories (
              {results?.meta.memory_pagination?.total_count ??
                results?.memories.length ??
                0}
              )
            </h2>
            {results?.meta.memory_search_meta?.degraded && (
              <p role="status">
                Semantic search is unavailable; showing keyword matches (
                {results.meta.memory_search_meta.reason}).
              </p>
            )}
            {results?.meta.memory_pagination?.total_count_is_exact ===
              false && (
              <p>
                More matches may exist outside this search window. Refine the
                query to narrow the results.
              </p>
            )}
            {results?.meta.indexing_pending && (
              <p role="status">
                URL indexing is still in progress; results may be incomplete.
              </p>
            )}
            {!loading && !error && !results?.memories.length && (
              <p>No matching memories in this Team Space.</p>
            )}
            {results?.memories.map((memory) => (
              <article class={styles.memory} key={memory.id}>
                <Link href={`/memories/${memory.id}`}>
                  <strong>{memory.title}</strong>
                </Link>
                <p>
                  <Link href={contextualUrl(memory.collection.url)}>
                    {memory.path}
                  </Link>
                </p>
                <p>{memory.content_excerpt}</p>
                {memory.mentions?.map((mention, index) => (
                  <p key={index}>
                    {mention.evidence}: {mention.excerpt}
                  </p>
                ))}
              </article>
            ))}
          </section>
        )}
        {(offset > 0 || more) && (
          <nav aria-label="Team Space result pages" class={styles.actions}>
            <button
              disabled={offset === 0 || loading}
              onClick={() => setOffset((value) => Math.max(0, value - 20))}
            >
              Previous
            </button>
            <button
              disabled={!more || loading}
              onClick={() => setOffset((value) => value + 20)}
            >
              Next
            </button>
          </nav>
        )}
        {modal && (
          <ConfirmModal
            title={
              modal === 'create'
                ? 'Create collection'
                : modal === 'link'
                  ? 'Link existing collection'
                  : 'Unlink collection?'
            }
            message={
              typeof modal === 'object'
                ? `Remove ${modal.name} from ${team.name}? The collection stays in ${modal.home?.name || modal.project_name || modal.team_name}.`
                : ''
            }
            confirmLabel={
              saving
                ? 'Saving…'
                : modal === 'create'
                  ? 'Create collection'
                  : modal === 'link'
                    ? 'Link collection'
                    : 'Unlink'
            }
            confirmDisabled={
              saving ||
              (modal === 'create'
                ? !name.trim()
                : modal === 'link'
                  ? !selected || pickerLoading || pickerReady !== pickerKey
                  : false)
            }
            cancelDisabled={saving}
            initialFocus="field"
            onCancel={() => setModal(null)}
            onConfirm={save}
          >
            {modalError && <p role="alert">{modalError}</p>}
            {modal === 'create' && (
              <div class={styles.fields}>
                <label>
                  Collection home
                  <select
                    value={home}
                    onChange={(event) => setHome(event.currentTarget.value)}
                  >
                    <option value="">This team · {team.name}</option>
                    <optgroup label="Projects">
                      {projects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.display_name || project.name}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>
                <label>
                  Collection name
                  <input
                    value={name}
                    maxLength={120}
                    onInput={(event) => setName(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void save()
                      }
                    }}
                  />
                </label>
              </div>
            )}
            {modal === 'link' && (
              <div class={styles.fields}>
                <label>
                  Search collections
                  <input
                    type="search"
                    value={picker}
                    onInput={(event) => setPicker(event.currentTarget.value)}
                  />
                </label>
                {pickerLoading && <p role="status">Finding collections…</p>}
                <fieldset class={styles.choices}>
                  <legend>Available collections</legend>
                  {(pickerReady === pickerKey ? choices : []).map(
                    (collection) => (
                      <label key={collection.id}>
                        <input
                          type="radio"
                          name="team-space-choice"
                          value={collection.id}
                          checked={selected === collection.id}
                          onChange={() => setSelected(collection.id)}
                        />
                        <span>
                          {collection.name}
                          <small>
                            {collection.home?.kind === 'team'
                              ? 'Team'
                              : 'Project'}{' '}
                            · {collection.home?.name || collection.project_name}
                          </small>
                        </span>
                      </label>
                    ),
                  )}
                  {!pickerLoading && !choices.length && (
                    <p>No matching collections.</p>
                  )}
                </fieldset>
              </div>
            )}
          </ConfirmModal>
        )}
      </div>
    </section>
  )
}
