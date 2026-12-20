import { beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../app.js'
import { RATE_LIMIT_BYPASS_TOKEN, expectErrorShape } from '../test-helpers.js'
import { seedAdminSession } from '../test-fixtures/adminAuth.js'
import { sessionStore } from '../models/authStore.js'
import { ngnWalletStore } from '../models/ngnWalletStore.js'

const BASE = '/api/transactions/search'
const BYPASS = { 'x-ratelimit-bypass': RATE_LIMIT_BYPASS_TOKEN }

async function seedLedgerEntry(
  userId: string,
  entry: { type: 'TOPUP_CONFIRMED' | 'WITHDRAWAL_CONFIRMED' | 'ADJUSTMENT'; amountNgn: number; referenceId: string },
) {
  const wallet = await ngnWalletStore.getWalletByUserId(userId)
  if (!wallet) throw new Error('wallet missing')
  return ngnWalletStore.createLedgerEntry({
    walletId: wallet.walletId,
    type: entry.type,
    amountNgn: entry.amountNgn,
    referenceType: entry.type === 'WITHDRAWAL_CONFIRMED' ? 'withdrawal' : 'deposit',
    referenceId: entry.referenceId,
  })
}

describe('GET /api/transactions/search', () => {
  let app: ReturnType<typeof createApp>
  let userId: string
  let userHeaders: Record<string, string>
  let otherUserId: string

  beforeEach(async () => {
    await ngnWalletStore.clear()
    sessionStore.clear()
    const user = await seedAdminSession({
      email: 'search-user@example.com',
      token: 'test-token-search-user',
      role: 'tenant',
    })
    const other = await seedAdminSession({
      email: 'search-other@example.com',
      token: 'test-token-search-other',
      role: 'tenant',
    })
    userId = user.id
    otherUserId = other.id
    userHeaders = { ...BYPASS, ...user.header }
    app = createApp()
  })

  it('rejects a request without a token with 401', async () => {
    const res = await request(app).get(`${BASE}?q=topup`).set(BYPASS)
    expectErrorShape(res, 'UNAUTHORIZED', 401)
  })

  it('returns an empty page for an empty query', async () => {
    const res = await request(app).get(BASE).set(userHeaders).expect(200)
    expect(res.body.data).toEqual([])
  })

  it('returns an empty page for a whitespace-only query', async () => {
    const res = await request(app).get(`${BASE}?q=%20%20`).set(userHeaders).expect(200)
    expect(res.body.data).toEqual([])
  })

  it('returns an empty page when the user has no wallet', async () => {
    const res = await request(app).get(`${BASE}?q=withdrawal`).set(userHeaders).expect(200)
    expect(res.body.data).toEqual([])
  })

  it('finds the caller\'s ledger entries by description and reference', async () => {
    await ngnWalletStore.createWallet(userId)
    await seedLedgerEntry(userId, {
      type: 'TOPUP_CONFIRMED',
      amountNgn: 50000,
      referenceId: 'dep-abc-123',
    })
    await seedLedgerEntry(userId, {
      type: 'WITHDRAWAL_CONFIRMED',
      amountNgn: -12000,
      referenceId: 'wd-xyz-9',
    })

    const byType = await request(app).get(`${BASE}?q=withdrawal`).set(userHeaders).expect(200)
    expect(byType.body.data).toHaveLength(1)
    expect(byType.body.data[0]).toMatchObject({
      description: expect.stringContaining('Withdrawal'),
      amount: '-12000',
    })
    expect(typeof byType.body.data[0].id).toBe('string')

    const byRef = await request(app).get(`${BASE}?q=dep-abc`).set(userHeaders).expect(200)
    expect(byRef.body.data).toHaveLength(1)
    expect(byRef.body.data[0].description).toContain('dep-abc-123')
  })

  it('never returns another user\'s entries', async () => {
    await ngnWalletStore.createWallet(userId)
    await ngnWalletStore.createWallet(otherUserId)
    await seedLedgerEntry(otherUserId, {
      type: 'TOPUP_CONFIRMED',
      amountNgn: 99000,
      referenceId: 'other-secret-ref',
    })

    const res = await request(app).get(`${BASE}?q=other-secret-ref`).set(userHeaders).expect(200)
    expect(res.body.data).toEqual([])
  })

  it('paginates by pageSize and page', async () => {
    await ngnWalletStore.createWallet(userId)
    for (let i = 0; i < 5; i++) {
      await seedLedgerEntry(userId, {
        type: 'ADJUSTMENT',
        amountNgn: i,
        referenceId: `adj-${i}`,
      })
    }

    const first = await request(app).get(`${BASE}?q=adj-&pageSize=2`).set(userHeaders).expect(200)
    expect(first.body.data).toHaveLength(2)
    expect(first.body.total).toBe(5)

    const second = await request(app)
      .get(`${BASE}?q=adj-&pageSize=2&page=3`)
      .set(userHeaders)
      .expect(200)
    expect(second.body.data).toHaveLength(1)

    const ids = new Set([
      ...first.body.data.map((t: { id: string }) => t.id),
      ...second.body.data.map((t: { id: string }) => t.id),
    ])
    expect(ids.size).toBe(3)
  })

  it('rejects an oversized pageSize with a 400', async () => {
    const res = await request(app).get(`${BASE}?q=x&pageSize=500`).set(userHeaders)
    expectErrorShape(res, 'VALIDATION_ERROR', 400)
  })
})
