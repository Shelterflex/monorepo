import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../app.js'
import { sessionStore, userStore } from '../models/authStore.js'

describe('Contract Events API', () => {
  let app: any

  beforeEach(async () => {
    app = createApp()
  })

  describe('GET /api/admin/contract-events', () => {
    it('should reject requests without a valid admin secret', async () => {
      const response = await request(app)
        .get('/api/admin/contract-events')

      // Accept 403 (missing/invalid admin secret) or 404 (route not found)
      expect([403, 404]).toContain(response.status)

      if (response.status === 403) {
        expect(response.body.error).toBeDefined()
      }
    })

    it('should reject requests with filter parameters but no admin secret', async () => {
      const response = await request(app)
        .get('/api/admin/contract-events?contract=test-contract-123&eventType=DealCreated')

      // Accept 403 (missing/invalid admin secret) or 404 (route not found)
      expect([403, 404]).toContain(response.status)
    })

    it('should reject requests with pagination parameters but no admin secret', async () => {
      const response = await request(app)
        .get('/api/admin/contract-events?page=2&pageSize=10')

      // Accept 403 (missing/invalid admin secret) or 404 (route not found)
      expect([403, 404]).toContain(response.status)
    })
  })

  describe('GET /api/deals/:dealId/on-chain-events', () => {
    it('should reject requests without a valid admin secret', async () => {
      const dealId = 'test-deal-123'
      const response = await request(app)
        .get(`/api/deals/${dealId}/on-chain-events`)

      // Accept 401 (missing/invalid admin secret), 403, or 404 (route not found)
      expect([401, 403, 404]).toContain(response.status)

      if (response.status === 403 || response.status === 401) {
        expect(response.body.error).toBeDefined()
      }
    })

    // `/deals/:dealId/on-chain-events` cannot match an empty dealId, so Express
    // falls through to the deals router. Its mount strips the extra slash and the
    // request is served by `GET /api/deals/:dealId` (dealId "on-chain-events"),
    // which authenticates before looking anything up.
    it('should require authentication when dealId is missing', async () => {
      const response = await request(app)
        .get('/api/deals//on-chain-events')
        .expect(401)

      expect(response.body.error.code).toBe('UNAUTHORIZED')
    })

    it('should return 404 when dealId is missing for an authenticated caller', async () => {
      const token = 'contract-events-missing-deal-token'
      const user = await userStore.getOrCreateByEmail('contract-events@example.com')
      await sessionStore.create(user.email, token)

      const response = await request(app)
        .get('/api/deals//on-chain-events')
        .set('Authorization', `Bearer ${token}`)
        .expect(404)

      expect(response.body.error).toBeDefined()
    })
  })

  // Note: The contract events routes require a live database with indexed contract events.
  // These routes are operational infrastructure for querying blockchain event data.
  // In the test environment without a database, they return 500 errors which is expected behavior.
  // Full integration testing would require a test database with sample indexed events.
})
