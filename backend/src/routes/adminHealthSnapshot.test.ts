import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import express, { type Express } from 'express'
import { errorHandler } from '../middleware/errorHandler.js'
import { requestIdMiddleware } from '../middleware/requestId.js'
import { createAdminHealthSnapshotRouter } from './adminHealthSnapshot.js'
import type { SorobanAdapter } from '../soroban/adapter.js'

const dbState = vi.hoisted(() => ({
  pool: null as null | { query: ReturnType<typeof vi.fn> },
}))

vi.mock('../db.js', () => ({
  getPool: vi.fn(async () => dbState.pool),
  getPoolMetrics: vi.fn(() => null),
}))

const outboxState = vi.hoisted(() => ({
  getHealthSummary: vi.fn(),
}))

vi.mock('../outbox/store.js', () => ({
  outboxStore: { getHealthSummary: outboxState.getHealthSummary },
}))

const jobState = vi.hoisted(() => ({
  listAll: vi.fn(),
}))

vi.mock('../jobs/scheduler/store.js', () => ({
  getJobStore: () => ({ listAll: jobState.listAll }),
}))

const authState = vi.hoisted(() => ({
  authenticated: true,
  role: 'admin' as string,
}))

vi.mock('../middleware/auth.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth.js')>()
  const { AppError } = await import('../errors/AppError.js')
  const { ErrorCode } = await import('../errors/errorCodes.js')
  return {
    ...original,
    authenticateToken: (req: any, _res: any, next: any) => {
      if (!authState.authenticated) {
        next(new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required'))
        return
      }
      req.user = { id: 'admin-user', email: 'admin@example.com', name: 'Admin', role: authState.role }
      next()
    },
  }
})

const fakeAdapter = { name: 'stub' } as unknown as SorobanAdapter

function buildApp(adapter: SorobanAdapter | null = fakeAdapter): Express {
  const app = express()
  app.use(requestIdMiddleware)
  app.use(express.json())
  app.use('/api/v1/admin/health-snapshot', createAdminHealthSnapshotRouter({ sorobanAdapter: adapter }))
  app.use('/api/admin/health-snapshot', createAdminHealthSnapshotRouter({ sorobanAdapter: adapter }))
  app.use(errorHandler)
  return app
}

describe('GET /api/admin/health-snapshot (#2216)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.authenticated = true
    authState.role = 'admin'
    dbState.pool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }
    outboxState.getHealthSummary.mockResolvedValue({
      pending: 3,
      sent: 10,
      failed: 1,
      dead: 0,
      total: 14,
      oldestPending: null,
      oldestFailed: null,
    })
    jobState.listAll.mockResolvedValue([{ id: 'j1' }, { id: 'j2' }])
  })

  it('returns the snapshot shape the admin health page renders', async () => {
    const res = await request(buildApp()).get('/api/v1/admin/health-snapshot')

    expect(res.status).toBe(200)
    expect(res.body.capturedAt).toBeTruthy()

    const services = Object.fromEntries(
      res.body.services.map((s: any) => [s.name, s]),
    )
    expect(services.api.status).toBe('healthy')
    expect(services.api.version).toBeTruthy()
    expect(services.api.uptimeSeconds).toBeGreaterThanOrEqual(0)
    expect(services.database.status).toBe('healthy')
    expect(services.soroban.status).toBe('healthy')

    const queues = Object.fromEntries(
      res.body.queues.map((q: any) => [q.name, q]),
    )
    expect(queues.outbox).toMatchObject({ depth: 3, workers: 0 })
    expect(queues['scheduled-jobs']).toMatchObject({ depth: 2, workers: 0 })

    expect(res.body.errorRate).toHaveProperty('window')
    expect(res.body.errorRate).toHaveProperty('rate')
    expect(res.body.errorRate).toHaveProperty('total')
  })

  it('is also reachable at /api/admin/health-snapshot', async () => {
    const res = await request(buildApp()).get('/api/admin/health-snapshot')
    expect(res.status).toBe(200)
  })

  it('rejects unauthenticated callers with 401', async () => {
    authState.authenticated = false
    const res = await request(buildApp()).get('/api/v1/admin/health-snapshot')
    expect(res.status).toBe(401)
  })

  it('rejects non-admin users with 403', async () => {
    authState.role = 'tenant'
    const res = await request(buildApp()).get('/api/v1/admin/health-snapshot')
    expect(res.status).toBe(403)
  })

  it('reports a failing database as degraded without failing the response', async () => {
    dbState.pool = {
      // RBAC permission lookups still succeed; only the health probe fails.
      query: vi.fn(async (text: string) => {
        if (typeof text === 'string' && text.includes('user_roles')) {
          return { rows: [], rowCount: 0 }
        }
        throw new Error('connection refused')
      }),
    }

    const res = await request(buildApp()).get('/api/v1/admin/health-snapshot')

    expect(res.status).toBe(200)
    const database = res.body.services.find((s: any) => s.name === 'database')
    expect(database.status).toBe('degraded')
    expect(res.body.services.find((s: any) => s.name === 'api').status).toBe('healthy')
  })

  it('reports a missing database pool as offline', async () => {
    dbState.pool = null

    const res = await request(buildApp()).get('/api/v1/admin/health-snapshot')

    expect(res.status).toBe(200)
    const database = res.body.services.find((s: any) => s.name === 'database')
    expect(database.status).toBe('offline')
  })

  it('reports soroban as degraded when its circuit breaker is half-open', async () => {
    const { CircuitBreakerAdapter } = await import('../soroban/circuit-breaker-adapter.js')
    const adapter = Object.assign(Object.create(CircuitBreakerAdapter.prototype), {
      getHealthStatus: () => ({ state: 'HALF_OPEN' }),
    }) as unknown as SorobanAdapter

    const res = await request(buildApp(adapter)).get('/api/v1/admin/health-snapshot')

    expect(res.status).toBe(200)
    const soroban = res.body.services.find((s: any) => s.name === 'soroban')
    expect(soroban.status).toBe('degraded')
  })

  it('reports soroban as offline when its circuit breaker is open', async () => {
    const { CircuitBreakerAdapter } = await import('../soroban/circuit-breaker-adapter.js')
    const adapter = Object.assign(Object.create(CircuitBreakerAdapter.prototype), {
      getHealthStatus: () => ({ state: 'OPEN' }),
    }) as unknown as SorobanAdapter

    const res = await request(buildApp(adapter)).get('/api/v1/admin/health-snapshot')

    expect(res.status).toBe(200)
    const soroban = res.body.services.find((s: any) => s.name === 'soroban')
    expect(soroban.status).toBe('offline')
  })

  it('still responds when the outbox and job-store probes fail', async () => {
    outboxState.getHealthSummary.mockRejectedValue(new Error('db down'))
    jobState.listAll.mockRejectedValue(new Error('db down'))

    const res = await request(buildApp()).get('/api/v1/admin/health-snapshot')

    expect(res.status).toBe(200)
    const queues = Object.fromEntries(
      res.body.queues.map((q: any) => [q.name, q]),
    )
    expect(queues.outbox.depth).toBe(0)
    expect(queues['scheduled-jobs'].depth).toBe(0)
  })
})
