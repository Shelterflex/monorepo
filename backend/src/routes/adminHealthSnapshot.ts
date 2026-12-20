/**
 * GET /api/admin/health-snapshot (#2216)
 *
 * Composes the platform-health dashboard payload consumed by
 * frontend/app/admin/health/page.tsx:
 *   { capturedAt, services[], queues[], errorRate }
 *
 * Every probe is isolated: a failing dependency is reported as degraded (or
 * offline) and never fails the whole response.
 */

import { Router, Request, Response, NextFunction } from 'express'
import { env } from '../schemas/env.js'
import { getPool } from '../db.js'
import { getMetricsSnapshot } from '../utils/appMetrics.js'
import { outboxStore } from '../outbox/store.js'
import { getJobStore } from '../jobs/scheduler/store.js'
import { JobStatus } from '../jobs/scheduler/types.js'
import { CircuitBreakerAdapter } from '../soroban/circuit-breaker-adapter.js'
import type { SorobanAdapter } from '../soroban/adapter.js'
import { requireAdminAccess } from '../middleware/adminAccess.js'
import { logger } from '../utils/logger.js'

type ServiceStatus = 'healthy' | 'degraded' | 'offline'

interface ServicePanel {
  name: string
  status: ServiceStatus
  uptimeSeconds: number
  version?: string
}

interface QueuePanel {
  name: string
  depth: number
  workers: number
}

interface ErrorRatePanel {
  window: string
  rate: number
  total: number
}

export interface HealthSnapshotDeps {
  sorobanAdapter?: SorobanAdapter | null
  /** Whether the background workers (outbox, scheduler, etc.) are running. */
  backgroundWorkersActive?: boolean
}

async function probeDatabase(): Promise<ServicePanel> {
  const pool = await getPool()
  if (!pool) {
    return { name: 'database', status: 'offline', uptimeSeconds: 0 }
  }
  try {
    await pool.query('SELECT 1')
    return {
      name: 'database',
      status: 'healthy',
      uptimeSeconds: Math.floor(process.uptime()),
    };
  } catch (error) {
    logger.warn('health-snapshot.database_probe_failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return { name: 'database', status: 'degraded', uptimeSeconds: 0 }
  }
}

function probeSoroban(adapter: SorobanAdapter | null | undefined): ServicePanel {
  if (!adapter) {
    return { name: 'soroban', status: 'offline', uptimeSeconds: 0 }
  }
  if (adapter instanceof CircuitBreakerAdapter) {
    const metrics = adapter.getHealthStatus()
    const status: ServiceStatus =
      metrics.state === 'CLOSED' ? 'healthy' : metrics.state === 'HALF_OPEN' ? 'degraded' : 'offline'
    return { name: 'soroban', status, uptimeSeconds: Math.floor(process.uptime()) }
  }
  return { name: 'soroban', status: 'healthy', uptimeSeconds: Math.floor(process.uptime()) }
}

async function probeOutboxQueue(workers: number): Promise<QueuePanel> {
  try {
    const summary = await outboxStore.getHealthSummary()
    return { name: 'outbox', depth: summary.pending, workers }
  } catch (error) {
    logger.warn('health-snapshot.outbox_probe_failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return { name: 'outbox', depth: 0, workers }
  }
}

async function probeScheduledJobsQueue(workers: number): Promise<QueuePanel> {
  try {
    const jobs = await getJobStore().listAll({
      status: JobStatus.PENDING,
      limit: 500,
    })
    return { name: 'scheduled-jobs', depth: jobs.length, workers }
  } catch (error) {
    logger.warn('health-snapshot.jobs_probe_failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return { name: 'scheduled-jobs', depth: 0, workers }
  }
}

function buildErrorRate(): ErrorRatePanel {
  const snapshot = getMetricsSnapshot()
  const uptimeMinutes = Math.max(snapshot.uptimeSeconds / 60, 1 / 60)
  return {
    window: 'process lifetime',
    rate: Math.round((snapshot.totalErrors / uptimeMinutes) * 100) / 100,
    total: snapshot.totalErrors,
  }
}

export function createAdminHealthSnapshotRouter(deps: HealthSnapshotDeps = {}): Router {
  const router = Router()
  const workersActive = deps.backgroundWorkersActive ?? env.NODE_ENV !== 'test'
  const queueWorkers = workersActive ? 1 : 0

  /**
   * GET /api/admin/health-snapshot
   * Platform health snapshot for the admin dashboard. Requires an admin
   * session with the system:view permission.
   */
  router.get(
    '/',
    requireAdminAccess('system', 'view', { audit: false }),
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const uptimeSeconds = Math.floor(process.uptime())
        const services: ServicePanel[] = [
          {
            name: 'api',
            status: 'healthy',
            uptimeSeconds,
            version: env.VERSION,
          },
          await probeDatabase(),
          probeSoroban(deps.sorobanAdapter),
        ]

        const queues = await Promise.all([
          probeOutboxQueue(queueWorkers),
          probeScheduledJobsQueue(queueWorkers),
        ])

        res.json({
          capturedAt: new Date().toISOString(),
          services,
          queues,
          errorRate: buildErrorRate(),
        })
      } catch (error) {
        next(error)
      }
    },
  )

  return router
}
