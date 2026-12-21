import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../app.js'
import { quoteStore } from '../models/quoteStore.js'
import { sessionStore, userStore } from '../models/authStore.js'
import { resetRateLimitStore } from '../middleware/comprehensiveRateLimit.js'
import { env } from '../schemas/env.js'
import { toNgnStakingQuote } from '../services/ngnStakingQuote.js'

const QUOTE_PATH = '/api/staking/ngn/quote'

describe('POST /api/staking/ngn/quote', () => {
  let app: any
  let authToken: string

  beforeEach(async () => {
    process.env.QUOTE_EXPIRY_MS = '50'
    process.env.FEATURE_FLAG_STAKING_ENABLED = 'true'
    await resetRateLimitStore()
    app = createApp()
    await quoteStore.clear()
    const email = 'ngn-quote-test@example.com'
    await userStore.getOrCreateByEmail(email)
    authToken = 'test-token-ngn-quote'
    await sessionStore.create(email, authToken)
  })

  afterEach(() => {
    delete process.env.FEATURE_FLAG_STAKING_ENABLED
    vi.restoreAllMocks()
  })

  it('returns a quote in the shape the frontend client expects', async () => {
    const res = await request(app)
      .post(QUOTE_PATH)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ ngnAmount: 100000 })
      .expect(201)

    expect(res.body.success).toBe(true)
    const quote = res.body.quote
    expect(quote.id).toEqual(expect.any(String))
    expect(quote.ngnAmount).toBe(100000)
    expect(quote.fxRate).toBe(env.FX_RATE_NGN_PER_USDC)
    expect(quote.usdcAmount).toBeGreaterThan(0)
    expect(quote.fees.platformFee).toBe(Math.round(100000 * env.QUOTE_FEE_PERCENT))
    expect(quote.fees.conversionFee).toBeGreaterThan(0)
    expect(quote.fees.total).toBe(quote.fees.platformFee + quote.fees.conversionFee)
    expect(quote.createdAt).toEqual(expect.any(String))
    expect(quote.expiresAt).toEqual(expect.any(String))
  })

  it('persists the quote with an expiry the client can redeem before it lapses', async () => {
    const res = await request(app)
      .post(QUOTE_PATH)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ ngnAmount: 100000 })
      .expect(201)

    const stored = await quoteStore.getById(res.body.quote.id)
    expect(stored).not.toBeNull()
    expect(stored!.status).toBe('active')
    expect(stored!.paymentRail).toBe('paystack')
    expect(stored!.expiresAt.toISOString()).toBe(res.body.quote.expiresAt)
    // QUOTE_EXPIRY_MS=50 is set in beforeEach
    expect(new Date(res.body.quote.expiresAt).getTime() - new Date(res.body.quote.createdAt).getTime()).toBe(50)
  })

  it('rejects an amount above QUOTE_MAX_AMOUNT_NGN', async () => {
    await request(app)
      .post(QUOTE_PATH)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ ngnAmount: env.QUOTE_MAX_AMOUNT_NGN + 1 })
      .expect(400)
  })

  it('rejects a non-positive amount', async () => {
    await request(app)
      .post(QUOTE_PATH)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ ngnAmount: 0 })
      .expect(400)
  })

  it('requires authentication', async () => {
    await request(app).post(QUOTE_PATH).send({ ngnAmount: 100000 }).expect(401)
  })

  it('is refused with 403 when STAKING_ENABLED is off', async () => {
    process.env.FEATURE_FLAG_STAKING_ENABLED = 'false'
    const disabledApp = createApp()

    await request(disabledApp)
      .post(QUOTE_PATH)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ ngnAmount: 100000 })
      .expect(403)
  })

  it('refuses to quote on a stale conversion rate', async () => {
    const service = app.get('conversionRateService')
    vi.spyOn(service, 'getRate').mockResolvedValue({
      rate: 1600,
      source: 'stub',
      fetchedAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
      isStale: true,
    })

    await request(app)
      .post(QUOTE_PATH)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ ngnAmount: 100000 })
      .expect(503)
  })
})

describe('toNgnStakingQuote', () => {
  const createdAt = new Date('2026-01-15T10:00:00Z')
  const expiresAt = new Date('2026-01-15T10:05:00Z')

  it('splits platform and FX slippage fees and derives USDC from the net amount', () => {
    const quote = toNgnStakingQuote(
      {
        quoteId: 'q_1',
        userId: 'u_1',
        amountNgn: 100000,
        paymentRail: 'paystack',
        estimatedAmountUsdc: '61.256219',
        fxRateNgnPerUsdc: 1600,
        feesNgn: 1500,
        expiresAt,
        status: 'active',
        createdAt,
        updatedAt: createdAt,
      },
      0.005,
    )

    // net = 100000 - 1500 = 98500; conversion fee = 98500 * 0.005 / 1.005 = 490.04 -> 490
    expect(quote).toEqual({
      id: 'q_1',
      ngnAmount: 100000,
      usdcAmount: 61.256219,
      fxRate: 1600,
      fees: { conversionFee: 490, platformFee: 1500, total: 1990 },
      expiresAt: '2026-01-15T10:05:00.000Z',
      createdAt: '2026-01-15T10:00:00.000Z',
    })
  })

  it('charges no conversion fee when there is no slippage margin', () => {
    const quote = toNgnStakingQuote(
      {
        quoteId: 'q_2',
        userId: 'u_1',
        amountNgn: 10000,
        paymentRail: 'paystack',
        estimatedAmountUsdc: '6.250000',
        fxRateNgnPerUsdc: 1600,
        feesNgn: 0,
        expiresAt,
        status: 'active',
        createdAt,
        updatedAt: createdAt,
      },
      0,
    )

    expect(quote.fees).toEqual({ conversionFee: 0, platformFee: 0, total: 0 })
  })
})
