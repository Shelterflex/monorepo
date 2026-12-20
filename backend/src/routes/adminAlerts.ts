import { Router, type Request, type Response, type NextFunction } from 'express'
import { z } from 'zod'
import { validate } from '../middleware/validate.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'
import { requireAdminAccess } from '../middleware/adminAccess.js'
import { collectAdminAlerts, type AdminAlertSeverity, type AdminAlertStatus } from '../services/adminAlerts.js'
import type { SorobanAdapter } from '../soroban/adapter.js'
import { logger } from '../utils/logger.js'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

const listAlertsQuerySchema = z.object({
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  status: z.enum(['open', 'resolved']).optional(),
  cursor: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
})

/**
 * GET /api/admin/alerts (#2217)
 *
 * Alert feed for the admin health page. Alerts are derived from live signals
 * (dead-lettered outbox items, open circuit breakers, failed jobs) rather than
 * stored, so `status=resolved` currently always returns an empty page — an
 * alert stops existing once its signal clears.
 */
export function createAdminAlertsRouter(adapter?: SorobanAdapter) {
  const router = Router()

  router.get(
    '/alerts',
    requireAdminAccess('jobs', 'view'),
    validate(listAlertsQuerySchema, 'query'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { severity, status, cursor, limit } = req.query as unknown as z.infer<typeof listAlertsQuerySchema>
        const offset = cursor ? parseInt(cursor, 10) : 0

        let alerts = await collectAdminAlerts(adapter)
        if (severity) {
          alerts = alerts.filter((a) => a.severity === (severity as AdminAlertSeverity))
        }
        if (status) {
          alerts = alerts.filter((a) => a.status === (status as AdminAlertStatus))
        }

        const page = alerts.slice(offset, offset + limit)
        const hasNextPage = offset + limit < alerts.length
        const nextCursor = hasNextPage ? String(offset + limit) : null

        logger.info('Admin alerts listed', {
          total: alerts.length,
          returned: page.length,
          severity: severity ?? 'all',
          status: status ?? 'all',
          requestId: req.requestId,
        })

        res.json({
          data: page,
          hasNextPage,
          nextCursor,
        })
      } catch (error) {
        next(error)
      }
    },
  )

  return router
}
