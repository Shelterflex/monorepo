import { describe, it, expect } from 'vitest'
import { InMemoryTenantRatingCardStore, hashShareToken } from './tenantRatingCardStore.js'

describe('rating card share tokens are stored hashed (#2298)', () => {
  it('returns the raw token once and keeps only its SHA-256 hash', async () => {
    const store = new InMemoryTenantRatingCardStore()
    const created = await store.createShareToken('tenant-1', 7)

    expect(created.token).toMatch(/^[0-9a-f]{64}$/)
    const stored = JSON.stringify([...(store as unknown as { tokens: Map<string, unknown> }).tokens.values()])
    expect(stored).not.toContain(created.token)
    expect(stored).toContain(hashShareToken(created.token))
  })

  it('stops resolving a token as soon as it is revoked', async () => {
    const store = new InMemoryTenantRatingCardStore()
    const created = await store.createShareToken('tenant-1', 7)
    expect(await store.getPublicRatingCard(created.token)).not.toBeNull()

    expect(await store.revokeShareToken('tenant-1', created.id)).toBe(true)
    expect(await store.getPublicRatingCard(created.token)).toBeNull()
  })

  it('does not accept the stored hash in place of the token', async () => {
    const store = new InMemoryTenantRatingCardStore()
    const created = await store.createShareToken('tenant-1', 7)
    expect(await store.getPublicRatingCard(hashShareToken(created.token))).toBeNull()
  })
})
