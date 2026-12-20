import { beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../app.js'
import { RATE_LIMIT_BYPASS_TOKEN, expectErrorShape } from '../test-helpers.js'
import { seedAdminSession } from '../test-fixtures/adminAuth.js'
import { sessionStore } from '../models/authStore.js'
import { outboxStore } from '../outbox/index.js'
import { OutboxStatus, TxType } from '../outbox/types.js'
import { InMemoryJobStore, getJobStore, initJobStore } from '../jobs/scheduler/store.js'
import { JobStatus } from '../jobs/scheduler/types.js'

const BASE = '/api/v1/admin/alerts'
const BYPASS = { 'x-ratelimit-bypass': RATE_LIMIT_BYPASS_TOKEN }

async function seedDeadOutboxItem(ref: string) {
  const item = await outboxStore.create({
    txType: TxType.TENANT_REPAYMENT,
    source: 'test',
    ref,
    payload: { dealId: 'deal-1' },
  })
  await outboxStore.markDead(item.id, 'rpc timeout')
  return item
}

describe('GET /api/admin/alerts', () => {
  let app: ReturnType<typeof createApp>
  let adminHeaders: Record<string, string>
  let tenantHeaders: Record<string, string>

  beforeEach(async () => {
    initJobStore(new InMemoryJobStore())
    await outboxStore.clear()
    sessionStore.clear()
    const admin = await seedAdminSession({
      email: 'alerts-admin@example.com',
      token: 'test-token-alerts-admin',
      role: 'admin',
    })
    const tenant = await seedAdminSession({
      email: 'alerts-tenant@example.com',
      token: 'test-token-alerts-tenant',
      role: 'tenant',
    })
    adminHeaders = { ...BYPASS, ...admin.header }
    tenantHeaders = { ...BYPASS, ...tenant.header }
    app = createApp()
  })

  it('rejects a request without a token with 401', async () => {
    const res = await request(app).get(BASE).set(BYPASS)
    expectErrorShape(res, 'UNAUTHORIZED', 401)
  })

  it('rejects a non-admin with 403', async () => {
    const res = await request(app).get(BASE).set(tenantHeaders)
    expectErrorShape(res, 'FORBIDDEN', 403)
  })

  it('returns an empty page when no signals are firing', async () => {
    const res = await request(app).get(BASE).set(adminHeaders).expect(200)

    expect(res.body).toEqual({ data: [], hasNextPage: false, nextCursor: null })
  })

  it('surfaces a dead-lettered outbox item as an open high alert', async () => {
    const item = await seedDeadOutboxItem('ref-1')

    const res = await request(app).get(BASE).set(adminHeaders).expect(200)

    const alert = res.body.data.find((a: { id: string }) => a.id === `outbox-dead:${item.id}`)
    expect(alert).toMatchObject({
      severity: 'high',
      status: 'open',
      message: expect.stringContaining('Dead-lettered outbox item'),
    })
    expect(alert.message).toContain('rpc timeout')
    expect(typeof alert.occurredAt).toBe('string')
  })

  it('surfaces failed and dead scheduled jobs', async () => {
    const store = getJobStore()
    const failed = await store.create({ name: 'failing-job', handler: 'h' })
    await store.markFailed(failed.id, 'boom', new Date(Date.now() + 60_000))
    const dead = await store.create({ name: 'dead-job', handler: 'h' })
    await store.markDead(dead.id, 'gave up')

    const res = await request(app).get(BASE).set(adminHeaders).expect(200)

    const failedAlert = res.body.data.find((a: { id: string }) => a.id === `job:${failed.id}`)
    const deadAlert = res.body.data.find((a: { id: string }) => a.id === `job:${dead.id}`)
    expect(failedAlert).toMatchObject({ severity: 'medium', status: 'open' })
    expect(deadAlert).toMatchObject({ severity: 'high', status: 'open' })
  })

  it('filters by severity', async () => {
    await seedDeadOutboxItem('ref-sev')
    const store = getJobStore()
    const failed = await store.create({ name: 'sev-job', handler: 'h' })
    await store.markFailed(failed.id, 'boom', new Date(Date.now() + 60_000))

    const res = await request(app).get(`${BASE}?severity=high`).set(adminHeaders).expect(200)

    expect(res.body.data.length).toBeGreaterThan(0)
    expect(res.body.data.every((a: { severity: string }) => a.severity === 'high')).toBe(true)
  })

  it('filters by status — resolved returns an empty page since alerts are derived', async () => {
    await seedDeadOutboxItem('ref-status')

    const open = await request(app).get(`${BASE}?status=open`).set(adminHeaders).expect(200)
    expect(open.body.data.length).toBeGreaterThan(0)

    const resolved = await request(app).get(`${BASE}?status=resolved`).set(adminHeaders).expect(200)
    expect(resolved.body).toEqual({ data: [], hasNextPage: false, nextCursor: null })
  })

  it('paginates with limit and cursor', async () => {
    for (let i = 0; i < 5; i++) {
      await seedDeadOutboxItem(`ref-page-${i}`)
    }

    const first = await request(app).get(`${BASE}?limit=2`).set(adminHeaders).expect(200)
    expect(first.body.data).toHaveLength(2)
    expect(first.body.hasNextPage).toBe(true)
    expect(first.body.nextCursor).toBe('2')

    const second = await request(app)
      .get(`${BASE}?limit=2&cursor=${first.body.nextCursor}`)
      .set(adminHeaders)
      .expect(200)
    expect(second.body.data).toHaveLength(2)
    expect(second.body.hasNextPage).toBe(true)

    const third = await request(app)
      .get(`${BASE}?limit=2&cursor=${second.body.nextCursor}`)
      .set(adminHeaders)
      .expect(200)
    expect(third.body.data).toHaveLength(1)
    expect(third.body.hasNextPage).toBe(false)
    expect(third.body.nextCursor).toBeNull()

    const ids = new Set([
      ...first.body.data.map((a: { id: string }) => a.id),
      ...second.body.data.map((a: { id: string }) => a.id),
      ...third.body.data.map((a: { id: string }) => a.id),
    ])
    expect(ids.size).toBe(5)
  })

  it('rejects invalid filter values with a 400', async () => {
    const badSeverity = await request(app).get(`${BASE}?severity=bogus`).set(adminHeaders)
    expectErrorShape(badSeverity, 'VALIDATION_ERROR', 400)

    const badStatus = await request(app).get(`${BASE}?status=bogus`).set(adminHeaders)
    expectErrorShape(badStatus, 'VALIDATION_ERROR', 400)

    const badLimit = await request(app).get(`${BASE}?limit=0`).set(adminHeaders)
    expectErrorShape(badLimit, 'VALIDATION_ERROR', 400)

    const badCursor = await request(app).get(`${BASE}?cursor=abc`).set(adminHeaders)
    expectErrorShape(badCursor, 'VALIDATION_ERROR', 400)
  })
})
