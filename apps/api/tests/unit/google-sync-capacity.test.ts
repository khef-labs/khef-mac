import { expect, it } from 'vitest'
import { tryAcquireGoogleSync } from '../../src/services/google-sync-capacity'

it('limits simultaneous owners, releases capacity and tolerates duplicate release', () => {
  const owners = Array.from({ length: 4 }, () => tryAcquireGoogleSync())
  try {
    expect(owners.every(Boolean)).toBe(true)
    expect(tryAcquireGoogleSync()).toBeNull()
    owners[0]!(); owners[0]!()
    const replacement = tryAcquireGoogleSync()
    expect(replacement).not.toBeNull()
    expect(tryAcquireGoogleSync()).toBeNull()
    replacement!()
  } finally { owners.forEach(release => release?.()) }
})
