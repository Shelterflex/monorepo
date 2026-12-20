/**
 * Admin platform alerts (#2217)
 *
 * The admin health page shows an alert feed, but nothing persists alerts —
 * they are derived on read from the operational signals that already exist:
 *
 *  - dead-lettered outbox items (writes that exhausted retries),
 *  - the Soroban RPC circuit breaker while it is OPEN / HALF_OPEN,
 *  - the deal_escrow on-chain circuit breaker while it is frozen,
 *  - scheduled jobs in `failed` or `dead` state.
 *
 * Because every alert reflects current state, all of them are `open`: when the
 * underlying signal clears the alert simply disappears from the feed.
 */

import { outboxStore } from '../outbox/store.js'
import { OutboxStatus } from '../outbox/types.js'
import { getJobStore } from '../jobs/scheduler/store.js'
import { JobStatus, type ScheduledJob } from '../jobs/scheduler/types.js'
import type { SorobanAdapter } from '../soroban/adapter.js'
import type { CircuitBreakerMetrics } from '../soroban/circuit-breaker-errors.js'
import { logger } from '../utils/logger.js'

export type AdminAlertSeverity = 'critical' | 'high' | 'medium' | 'low'
export type AdminAlertStatus = 'open' | 'resolved'

export interface AdminAlert {
  id: string
  severity: AdminAlertSeverity
  message: string
  occurredAt: string
  resolvedAt?: string
  status: AdminAlertStatus
}

/** The metrics wrapper does not declare these; probe structurally. */
interface CircuitBreakerHealth {
  getHealthStatus?: () => CircuitBreakerMetrics
}

async function collectOutboxAlerts(): Promise<AdminAlert[]> {
  const dead = await outboxStore.listByStatus(OutboxStatus.DEAD)
  return dead.map((item) => ({
    id: `outbox-dead:${item.id}`,
    severity: 'high' as const,
    message: `Dead-lettered outbox item (${item.eventType || item.txType}): ${item.lastError || 'unknown error'}`,
    occurredAt: (item.processedAt ?? item.updatedAt ?? item.createdAt).toISOString(),
    status: 'open' as const,
  }))
}

async function collectRpcCircuitBreakerAlerts(adapter?: SorobanAdapter): Promise<AdminAlert[]> {
  const health = adapter as (SorobanAdapter & CircuitBreakerHealth) | undefined
  const metrics = health?.getHealthStatus?.()
  if (!metrics || (metrics.state !== 'OPEN' && metrics.state !== 'HALF_OPEN')) {
    return []
  }
  const occurredAt = metrics.openedAt ?? metrics.lastStateTransitionTime ?? new Date()
  return [
    {
      id: 'circuit-breaker:rpc',
      severity: metrics.state === 'OPEN' ? 'critical' : 'medium',
      message:
        metrics.state === 'OPEN'
          ? 'Soroban RPC circuit breaker is OPEN — chain calls are failing fast'
          : 'Soroban RPC circuit breaker is HALF_OPEN — probing for recovery',
      occurredAt: occurredAt.toISOString(),
      status: 'open',
    },
  ]
}

async function collectOnchainCircuitBreakerAlerts(adapter?: SorobanAdapter): Promise<AdminAlert[]> {
  if (!adapter?.isFrozen && !adapter?.getCircuitBreakerState) {
    return []
  }
  const [frozen, state] = await Promise.all([
    adapter.isFrozen?.() ?? Promise.resolve(false),
    adapter.getCircuitBreakerState?.() ?? Promise.resolve(undefined),
  ])
  const isFrozen = frozen || state?.frozen === true
  if (!isFrozen) {
    return []
  }
  return [
    {
      id: 'circuit-breaker:deal-escrow',
      severity: 'critical',
      message: 'deal_escrow circuit breaker is frozen — escrow operations are halted',
      occurredAt: new Date().toISOString(),
      status: 'open',
    },
  ]
}

function jobAlert(job: ScheduledJob): AdminAlert {
  const dead = job.status === JobStatus.DEAD
  return {
    id: `job:${job.id}`,
    severity: dead ? 'high' : 'medium',
    message: dead
      ? `Scheduled job "${job.name}" is dead-lettered: ${job.lastError ?? 'unknown error'}`
      : `Scheduled job "${job.name}" failed: ${job.lastError ?? 'unknown error'}`,
    occurredAt: job.updatedAt.toISOString(),
    status: 'open',
  }
}

async function collectJobAlerts(): Promise<AdminAlert[]> {
  const store = getJobStore()
  const [failed, dead] = await Promise.all([
    store.listAll({ status: JobStatus.FAILED }),
    store.listAll({ status: JobStatus.DEAD }),
  ])
  return [...failed, ...dead].map(jobAlert)
}

/**
 * Returns every currently-open alert, newest first. Each signal source is
 * isolated so one failing store cannot take down the whole feed.
 */
export async function collectAdminAlerts(adapter?: SorobanAdapter): Promise<AdminAlert[]> {
  const results = await Promise.allSettled([
    collectOutboxAlerts(),
    collectRpcCircuitBreakerAlerts(adapter),
    collectOnchainCircuitBreakerAlerts(adapter),
    collectJobAlerts(),
  ])

  const alerts: AdminAlert[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      alerts.push(...result.value)
    } else {
      logger.warn('admin alerts: signal source failed', {
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      })
    }
  }

  return alerts.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
}
