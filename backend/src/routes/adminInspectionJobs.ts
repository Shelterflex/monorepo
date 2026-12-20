/**
 * Admin API for property inspection jobs (#2267).
 *
 * Endpoints:
 *   POST   /api/v1/admin/inspector/jobs              create a new inspection job
 *   GET    /api/v1/admin/inspector/jobs              list inspection jobs (filtered by status)
 *   POST   /api/v1/admin/inspector/jobs/:id/approve  approve an inspection submission
 *   POST   /api/v1/admin/inspector/jobs/:id/reject   reject an inspection submission
 *
 * Guards: requires 'inspections:review' permission (operations role or super_admin).
 */

import { Router, Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { requirePermission } from '../middleware/rbac.js'
import { getInspectionJobStore } from '../models/inspectionJobStore.js'
import {
  createInspectionJobSchema,
  rejectInspectionJobSchema,
} from '../schemas/inspectionJob.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'
import { extractAuditContext } from '../utils/auditLogger.js'

const store = getInspectionJobStore()

const jobIdParamsSchema = z.object({
  id: z.string().uuid('Invalid job id'),
})

const listJobsSchema = z.object({
  status: z.enum(['available', 'claimed', 'in_progress', 'submitted', 'approved', 'rejected']).optional(),
  page: z.number().int().positive().default(1),
  limit: z.number().int().positive().max(100).default(20),
})

export function createAdminInspectionJobsRouter(): Router {
  const router = Router()

  /**
   * POST /api/v1/admin/inspector/jobs
   * Create a new inspection job for a listing
   * @authenticated - must have 'inspections:review' permission
   */
  router.post(
    '/',
    authenticateToken,
    requirePermission('inspections', 'review'),
    validate(createInspectionJobSchema, 'body'),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { listingId, offeredFeeNgn } = req.body
        const job = await store.createJob(listingId, offeredFeeNgn)
        const audit = extractAuditContext(req, 'admin')

        res.status(201).json({
          success: true,
          data: job,
          audit: { action: 'INSPECTION_JOB_CREATED', jobId: job.id, ...audit },
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * GET /api/v1/admin/inspector/jobs
   * List inspection jobs with optional filtering by status
   * @authenticated - must have 'inspections:review' permission
   */
  router.get(
    '/',
    authenticateToken,
    requirePermission('inspections', 'review'),
    validate(listJobsSchema, 'query'),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { status, page, limit } = req.query as any
        const { jobs, total } = await store.listAvailableJobs(
          status,
          undefined,
          page,
          limit,
        )

        res.json({
          success: true,
          data: {
            jobs,
            pagination: {
              page,
              limit,
              total,
              pages: Math.ceil(total / limit),
            },
          },
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/v1/admin/inspector/jobs/:id/approve
   * Approve an inspection submission (transition from 'submitted' to 'approved')
   * @authenticated - must have 'inspections:review' permission
   */
  router.post(
    '/:id/approve',
    authenticateToken,
    requirePermission('inspections', 'review'),
    validate(jobIdParamsSchema, 'params'),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { id } = req.params
        const job = await store.getJob(id)

        if (!job) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, 'Inspection job not found')
        }

        if (job.status !== 'submitted') {
          throw new AppError(
            ErrorCode.INVALID_STATE_TRANSITION,
            409,
            `Cannot approve job in '${job.status}' status. Only 'submitted' jobs can be approved.`,
          )
        }

        const approved = await store.approveJob(id)
        const audit = extractAuditContext(req, 'admin')

        res.json({
          success: true,
          data: approved,
          audit: { action: 'INSPECTION_JOB_APPROVED', jobId: id, ...audit },
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/v1/admin/inspector/jobs/:id/reject
   * Reject an inspection submission (transition from 'submitted' to 'rejected')
   * @authenticated - must have 'inspections:review' permission
   */
  router.post(
    '/:id/reject',
    authenticateToken,
    requirePermission('inspections', 'review'),
    validate(jobIdParamsSchema, 'params'),
    validate(rejectInspectionJobSchema, 'body'),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { id } = req.params
        const { reason } = req.body
        const job = await store.getJob(id)

        if (!job) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, 'Inspection job not found')
        }

        if (job.status !== 'submitted') {
          throw new AppError(
            ErrorCode.INVALID_STATE_TRANSITION,
            409,
            `Cannot reject job in '${job.status}' status. Only 'submitted' jobs can be rejected.`,
          )
        }

        const rejected = await store.rejectJob(id, reason)
        const audit = extractAuditContext(req, 'admin')

        res.json({
          success: true,
          data: rejected,
          audit: { action: 'INSPECTION_JOB_REJECTED', jobId: id, reason, ...audit },
        })
      } catch (error) {
        next(error)
      }
    },
  )

  return router
}
