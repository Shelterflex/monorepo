import { describe, it, expect, beforeEach, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../app.js'
import { conversionStore } from '../models/conversionStore.js'
import { depositStore } from '../models/depositStore.js'
import { _resetDurableIdempotencyMemory } from '../services/durableIdempotencyService.js'

// Mock authenticateToken to bypass authentication for functional tests
vi.mock('../middleware/auth.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    req.user = {
      id: 'admin-user-id',
      role: 'admin',
      email: 'admin@example.com',
    }
    ;(req as any).isSuperAdmin = true
    ;(req as any).permissions = ['deposits:confirm']
    next()
  },
}))

// Mock requirePermission to pass for tests
vi.mock('../middleware/rbac.js', () => ({
  requirePermission: (resource: string, action: string) => {
    return (req: any, res: any, next: any) => {
      ;(req as any).isSuperAdmin = true
      ;(req as any).permissions = [`${resource}:${action}`]
      next()
    }
  },
}))

describe('POST /api/deposits/confirm', () => {
  const app = createApp()

  beforeEach(async () => {
    _resetDurableIdempotencyMemory()
    await conversionStore.clear()
    await depositStore.clear()
  })

  it('confirms a deposit and returns a completed conversion', async () => {
    const res = await request(app)
      .post('/api/deposits/confirm')
      .set('x-idempotency-key', 'test-dep-001')
      .send({
        depositId: 'onramp:dep_001',
        userId: 'user_1',
        amountNgn: 160000,
        provider: 'onramp',
        providerRef: 'provider-ref-001',
      })
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(res.body.deposit.depositId).toBe('onramp:dep_001')
    expect(res.body.conversion.depositId).toBe('onramp:dep_001')
    expect(res.body.conversion.amountUsdc).toMatch(/^\d+\.\d{6}$/)
    expect(res.body.conversion.fxRateNgnPerUsdc).toBeGreaterThan(0)
    expect(res.body.conversion.providerRef).toMatch(/^stub:/)
    expect(res.body.conversion.status).toBe('completed')
  })

  it('is idempotent by depositId (returns same conversion on retry)', async () => {
    const payload = {
      depositId: 'onramp:dep_002',
      userId: 'user_1',
      amountNgn: 80000,
      provider: 'onramp',
      providerRef: 'provider-ref-002',
    }

    const res1 = await request(app).post('/api/deposits/confirm').set('x-idempotency-key', 'test-dep-002-a').send(payload).expect(200)
    const res2 = await request(app).post('/api/deposits/confirm').set('x-idempotency-key', 'test-dep-002-b').send(payload).expect(200)

    expect(res1.body.conversion.conversionId).toBe(res2.body.conversion.conversionId)
    expect(res1.body.conversion.amountUsdc).toBe(res2.body.conversion.amountUsdc)
  })

  it('replays the original response for duplicate key + same payload', async () => {
    const payload = {
      depositId: 'onramp:dep_003',
      userId: 'user_1',
      amountNgn: 50000,
      provider: 'onramp',
      providerRef: 'provider-ref-003',
    }

    const res1 = await request(app)
      .post('/api/deposits/confirm')
      .set('x-idempotency-key', 'idem-key-003')
      .send(payload)
      .expect(200)

    const res2 = await request(app)
      .post('/api/deposits/confirm')
      .set('x-idempotency-key', 'idem-key-003')
      .send(payload)
      .expect(200)

    expect(res2.headers['x-idempotent-replay']).toBe('true')
    expect(res2.body.conversion.conversionId).toBe(res1.body.conversion.conversionId)
  })

  it('returns 409 for same idempotency key with a different payload', async () => {
    const payload = {
      depositId: 'onramp:dep_004',
      userId: 'user_1',
      amountNgn: 50000,
      provider: 'onramp',
      providerRef: 'provider-ref-004',
    }

    await request(app)
      .post('/api/deposits/confirm')
      .set('x-idempotency-key', 'idem-key-004')
      .send(payload)
      .expect(200)

    const conflictRes = await request(app)
      .post('/api/deposits/confirm')
      .set('x-idempotency-key', 'idem-key-004')
      .send({ ...payload, amountNgn: 99999 })
      .expect(409)

    expect(conflictRes.body.error.code).toBe('CONFLICT')
    expect(conflictRes.body.error.message).toMatch(/different request payload/)
  })

  it('handles concurrent duplicate requests rejecting one with 409 REQUEST_IN_FLIGHT', async () => {
    const payload = {
      depositId: 'onramp:dep_005',
      userId: 'user_1',
      amountNgn: 50000,
      provider: 'onramp',
      providerRef: 'provider-ref-005',
    }

    // Hold the first request inside its handler so the duplicate is guaranteed
    // to arrive while the key is still "processing". Without this the first
    // request usually finishes before the second is dispatched, and the second
    // is (correctly) served as a 200 replay instead of a 409.
    const realConfirm = depositStore.confirm.bind(depositStore)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const confirmSpy = vi
      .spyOn(depositStore, 'confirm')
      .mockImplementation(async (input) => {
        // Only the first call waits; a duplicate that slips through fails fast.
        if (confirmSpy.mock.calls.length === 1) await gate
        return realConfirm(input)
      })

    try {
      const first = request(app)
        .post('/api/deposits/confirm')
        .set('x-idempotency-key', 'idem-key-005')
        .send(payload)
        .then((res) => res)
      await vi.waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1))

      const resB = await request(app)
        .post('/api/deposits/confirm')
        .set('x-idempotency-key', 'idem-key-005')
        .send(payload)

      release()
      const resA = await first

      const statuses = [resA.status, resB.status].sort()
      expect(statuses).toEqual([200, 409])
      const rejected = resA.status === 409 ? resA : resB
      expect(rejected.body.error.code).toBe('REQUEST_IN_FLIGHT')
      // The duplicate must never reach the handler.
      expect(confirmSpy).toHaveBeenCalledTimes(1)
    } finally {
      release()
      confirmSpy.mockRestore()
    }
  })
})
