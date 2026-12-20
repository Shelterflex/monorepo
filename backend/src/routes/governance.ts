/**
 * Governance API for reading proposals (#2266).
 *
 * Endpoints:
 *   GET /api/v1/governance/proposals          list governance proposals (paginated, filterable by status)
 *   GET /api/v1/governance/proposals/:id      read a specific proposal
 *
 * Gated behind GOVERNANCE_ENABLED feature flag.
 */

import { Router, Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { authenticateToken } from '../middleware/auth.js'
import { requireFlag } from '../middleware/requireFlag.js'
import { validate } from '../middleware/validate.js'
import { getGovernanceStore } from '../models/governanceStore.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'

const store = getGovernanceStore()

const proposalIdParamsSchema = z.object({
  id: z.string().uuid('Invalid proposal id'),
})

const listProposalsSchema = z.object({
  status: z.string().optional(),
  page: z.number().int().positive().default(1),
  limit: z.number().int().positive().max(100).default(20),
})

export function createGovernanceRouter(): Router {
  const router = Router()

  /**
   * GET /api/v1/governance/proposals
   * List governance proposals with optional filtering by status
   *
   * @authenticated
   * @requireFlag GOVERNANCE_ENABLED
   */
  router.get(
    '/proposals',
    authenticateToken,
    requireFlag('GOVERNANCE_ENABLED'),
    validate(listProposalsSchema, 'query'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { status, page, limit } = req.query as any
        const { proposals, total } = await store.listProposals(status, page, limit)

        res.json({
          success: true,
          data: {
            proposals,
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
   * GET /api/v1/governance/proposals/:id
   * Get a specific proposal by id
   *
   * @authenticated
   * @requireFlag GOVERNANCE_ENABLED
   */
  router.get(
    '/proposals/:id',
    authenticateToken,
    requireFlag('GOVERNANCE_ENABLED'),
    validate(proposalIdParamsSchema, 'params'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { id } = req.params
        const proposal = await store.getProposal(id)

        if (!proposal) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, 'Proposal not found')
        }

        res.json({
          success: true,
          data: proposal,
        })
      } catch (error) {
        next(error)
      }
    },
  )

  return router
}
