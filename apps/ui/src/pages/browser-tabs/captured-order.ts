export interface CapturedOrder {
  sort?: 'count' | 'name' | 'manual'
  hosts?: string[]
  pages?: Record<string, string[]>
}

export function readOrder(machine: string): CapturedOrder {
  try {
    return JSON.parse(localStorage.getItem('khef:captured-order:' + machine) || '{}') || {}
  } catch {
    return {}
  }
}

export function saveOrder(machine: string, order: CapturedOrder) {
  localStorage.setItem('khef:captured-order:' + machine, JSON.stringify(order))
}

// Stable sort leaves newly captured entries in their original relative order.
export function ranked<T>(items: T[], order: string[] | undefined, id: (item: T) => string) {
  if (!Array.isArray(order)) return items
  const rank = new Map(order.map((key, index) => [key, index]))
  return items.slice().sort((a, b) =>
    (rank.get(id(a)) ?? Infinity) - (rank.get(id(b)) ?? Infinity),
  )
}

export function moved(ids: string[], from: string, to: string) {
  const result = ids.slice()
  const oldIndex = ids.indexOf(from)
  const newIndex = ids.indexOf(to)
  if (oldIndex >= 0 && newIndex >= 0) {
    result.splice(oldIndex, 1)
    result.splice(newIndex, 0, from)
  }
  return result
}
