import { describe, it, expect, beforeEach, vi } from 'vitest'
import request from 'supertest'
import express from 'express'

vi.mock('../middleware/auth.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    const id = req.headers['x-test-user']
    if (!id) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } })
      return
    }
    req.user = {
      id: String(id),
      email: 'user@example.test',
      name: 'User',
      role: String(req.headers['x-test-role'] ?? 'inspector'),
    }
    next()
  },
}))

vi.mock('../middleware/requireFlag.js', () => ({
  requireFlag: () => (_req: any, _res: any, next: any) => next(),
}))

// The store is picked at import time: keep these tests on the in-memory store.
delete process.env.DATABASE_URL

const { createInspectionJobsRouter } = await import('./inspectionJobs.js')
const { getInspectionJobStore } = await import('../models/inspectionJobStore.js')
const { errorHandler } = await import('../middleware/errorHandler.js')

function buildApp(): express.Application {
  const app = express()
  app.use(express.json())
  app.use('/api/v1', createInspectionJobsRouter())
  app.use(errorHandler)
  return app
}

describe('inspector job board (#2291)', () => {
  let app: express.Application

  beforeEach(() => {
    app = buildApp()
  })

  it('gives one winner and one 409 when two inspectors claim the same job at once', async () => {
    const job = await getInspectionJobStore().createJob('listing-1', 15000)

    const [a, b] = await Promise.all([
      request(app).post(`/api/v1/inspector/jobs/${job.id}/claim`).set('x-test-user', 'inspector-a'),
      request(app).post(`/api/v1/inspector/jobs/${job.id}/claim`).set('x-test-user', 'inspector-b'),
    ])

    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = a.status === 200 ? 'inspector-a' : 'inspector-b'
    const stored = await getInspectionJobStore().getJob(job.id)
    expect(stored?.inspectorId).toBe(winner)
    expect(stored?.status).toBe('claimed')
  })

  it('lets only the inspector role list or claim jobs', async () => {
    const job = await getInspectionJobStore().createJob('listing-2', 15000)

    for (const role of ['tenant', 'landlord', 'admin']) {
      const claim = await request(app)
        .post(`/api/v1/inspector/jobs/${job.id}/claim`)
        .set('x-test-user', `user-${role}`)
        .set('x-test-role', role)
      expect(claim.status).toBe(403)
    }
    const list = await request(app)
      .get('/api/v1/inspector/jobs')
      .set('x-test-user', 'tenant-1')
      .set('x-test-role', 'tenant')
    expect(list.status).toBe(403)

    expect((await getInspectionJobStore().getJob(job.id))?.status).toBe('available')
  })

  it('lists available jobs and the caller own claimed jobs', async () => {
    const job = await getInspectionJobStore().createJob('listing-3', 20000)

    const board = await request(app).get('/api/v1/inspector/jobs').set('x-test-user', 'inspector-c')
    expect(board.status).toBe(200)
    expect(board.body.data.jobs.map((j: { id: string }) => j.id)).toContain(job.id)

    await request(app).post(`/api/v1/inspector/jobs/${job.id}/claim`).set('x-test-user', 'inspector-c')
    const mine = await request(app).get('/api/v1/inspector/jobs/mine').set('x-test-user', 'inspector-c')
    expect(mine.status).toBe(200)
    expect(JSON.stringify(mine.body.data)).toContain(job.id)
  })

  it('requires authentication', async () => {
    const res = await request(app).get('/api/v1/inspector/jobs')
    expect(res.status).toBe(401)
  })
})
