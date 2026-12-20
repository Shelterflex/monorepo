import { describe, it, expect, beforeEach, vi } from 'vitest'
import request from 'supertest'
import { RATE_LIMIT_BYPASS_TOKEN, expectErrorShape } from '../test-helpers.js'

const BYPASS = { 'x-ratelimit-bypass': RATE_LIMIT_BYPASS_TOKEN }

describe('GET /api/payments/:paymentId/full-payment/preview', () => {
  let app: ReturnType<typeof import('../app.js').createApp>
  let dealStore: typeof import('../models/dealStore.js').dealStore
  let listingStore: typeof import('../models/listingStore.js').listingStore
  let sessionStore: typeof import('../models/authStore.js').sessionStore
  let userStore: typeof import('../models/authStore.js').userStore
  let tenant: { id: string; email: string }
  let otherTenant: { id: string; email: string }
  let tenantHeaders: Record<string, string>
  let otherHeaders: Record<string, string>

  beforeEach(async () => {
    process.env.NODE_ENV = 'test'
    process.env.FULL_PAYMENT_SPLIT_VERSION = 'test-v1'
    process.env.FULL_PAYMENT_PLATFORM_SHARE = '0.1'
    process.env.FULL_PAYMENT_REPORTER_SHARE = '0.05'
    vi.resetModules()

    const appModule = await import('../app.js')
    const dealStoreModule = await import('../models/dealStore.js')
    const listingStoreModule = await import('../models/listingStore.js')
    const authStoreModule = await import('../models/authStore.js')
    app = appModule.createApp()
    dealStore = dealStoreModule.dealStore
    listingStore = listingStoreModule.listingStore
    sessionStore = authStoreModule.sessionStore
    userStore = authStoreModule.userStore

    sessionStore.clear()
    await dealStore.clear()
    await listingStore.clear()

    tenant = await userStore.getOrCreateByEmail('preview-tenant@example.com')
    otherTenant = await userStore.getOrCreateByEmail('preview-other@example.com')
    await sessionStore.create(tenant.email, 'test-token-preview-tenant')
    await sessionStore.create(otherTenant.email, 'test-token-preview-other')
    tenantHeaders = { ...BYPASS, Authorization: 'Bearer test-token-preview-tenant' }
    otherHeaders = { ...BYPASS, Authorization: 'Bearer test-token-preview-other' }
  })

  async function createDeal(tenantId: string, listingId?: string) {
    return dealStore.create({
      tenantId,
      landlordId: 'landlord-1',
      listingId,
      annualRentNgn: 1200000,
      depositNgn: 240000,
      termMonths: 12,
    })
  }

  it('rejects a request without a token with 401', async () => {
    const deal = await createDeal(tenant.id)
    const res = await request(app)
      .get(`/api/payments/${deal.dealId}/full-payment/preview`)
      .set(BYPASS)
    expectErrorShape(res, 'UNAUTHORIZED', 401)
  })

  it('returns 404 for an unknown deal', async () => {
    const res = await request(app)
      .get('/api/payments/no-such-deal/full-payment/preview')
      .set(tenantHeaders)
    expectErrorShape(res, 'NOT_FOUND', 404)
  })

  it('returns 403 when a different tenant previews the deal', async () => {
    const deal = await createDeal(tenant.id)
    const res = await request(app)
      .get(`/api/payments/${deal.dealId}/full-payment/preview`)
      .set(otherHeaders)
    expectErrorShape(res, 'FORBIDDEN', 403)
  })

  it('returns the split breakdown matching the split service exactly', async () => {
    const deal = await createDeal(tenant.id)

    const res = await request(app)
      .get(`/api/payments/${deal.dealId}/full-payment/preview`)
      .set(tenantHeaders)
      .expect(200)

    // financedAmountNgn = 1200000 - 240000 = 960000; shares 10% / 5% (no reporter)
    expect(res.body.paymentId).toBe(deal.dealId)
    expect(res.body.breakdown).toEqual({
      totalAmount: 960000,
      platformShare: 96000,
      reporterShare: null,
      landlordAmount: 864000,
      currency: 'NGN',
    })
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now())
  })

  it('applies the reporter share when the listing has a whistleblower', async () => {
    const listing = await listingStore.create({
      whistleblowerId: 'wb-42',
      address: '1 Reporter Way',
      bedrooms: 2,
      bathrooms: 1,
      annualRentNgn: 1200000,
      photos: [],
    })
    const deal = await createDeal(tenant.id, listing.listingId)

    const res = await request(app)
      .get(`/api/payments/${deal.dealId}/full-payment/preview`)
      .set(tenantHeaders)
      .expect(200)

    expect(res.body.breakdown).toEqual({
      totalAmount: 960000,
      platformShare: 96000,
      reporterShare: 48000,
      landlordAmount: 816000,
      currency: 'NGN',
    })
  })

  it('writes no settlement ledger entries (read-only)', async () => {
    const { settlementLedgerStore } = await import('../models/settlementLedgerStore.js')
    await settlementLedgerStore.clear()
    const deal = await createDeal(tenant.id)

    await request(app)
      .get(`/api/payments/${deal.dealId}/full-payment/preview`)
      .set(tenantHeaders)
      .expect(200)

    const entries = await settlementLedgerStore.listByDealId(deal.dealId, 'full_payment_incentive')
    expect(entries).toHaveLength(0)
  })
})
