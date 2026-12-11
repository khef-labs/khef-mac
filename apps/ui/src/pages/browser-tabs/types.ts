export interface Topic {
  id: string
  parent_id: string | null
  name: string
  position: number
  page_count: number
}
export function counted(count: number, word: string) {
  const plural = word.endsWith('batch') ? word + 'es' : word + 's'
  return `${count} ${count === 1 ? word : plural}`
}
export interface Tab {
  page_id: string
  state_id?: string
  tab_id?: string
  title: string
  url: string
  host: string
  window_position?: number
  tab_position?: number
  selected?: boolean
  front_window?: boolean
  scope?: string
  topics?: { id: string; name: string }[]
  copies?: number
  batch_id?: string
  parking_window_id?: string
  original_state_id?: string
  topic_id?: string
}
export interface Latest {
  library_version?: string
  id?: string
  observed_at?: string
  outcome?: string
  tabs: Tab[]
  latest_attempt?: { outcome: string; message: string; observed_at: string }
}
export function stamp(value: string | number) {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}
