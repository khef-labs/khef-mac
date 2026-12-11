// The shared DB pool has 20 clients. Owners also use existing image/file helpers
// that acquire clients, so do not allow all pool slots to be held by sync owners.
const MAX_ACTIVE_SYNCS = 4
let active = 0

export function tryAcquireGoogleSync(): (() => void) | null {
  if (active >= MAX_ACTIVE_SYNCS) return null
  active++
  let released = false
  return () => { if (!released) { released = true; active-- } }
}
