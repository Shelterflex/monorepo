import { Router, type Request, type Response, type NextFunction } from 'express'
import { z } from 'zod'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { validate } from '../middleware/validate.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'
import { ngnWalletStore } from '../models/ngnWalletStore.js'
import type { LedgerEntry, LedgerEntryType } from '../models/ngnWallet.js'
import { logger } from '../utils/logger.js'

const searchQuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  page: z.coerce.number().int().min(1).default(1),
})

const TYPE_LABELS: Record<LedgerEntryType, string> = {
  TOPUP_PENDING: 'Wallet top-up (pending)',
  TOPUP_CONFIRMED: 'Wallet top-up',
  TOPUP_REVERSED: 'Wallet top-up reversal',
  STAKE_RESERVE: 'Stake reserve',
  STAKE_RELEASE: 'Stake release',
  CONVERSION_DEBIT: 'Currency conversion',
  WITHDRAWAL_PENDING: 'Withdrawal (pending)',
  WITHDRAWAL_CONFIRMED: 'Withdrawal',
  WITHDRAWAL_FAILED: 'Withdrawal (failed)',
  ADJUSTMENT: 'Balance adjustment',
}

function describe(entry: LedgerEntry): string {
  return `${TYPE_LABELS[entry.type] ?? entry.type} · ${entry.referenceType}:${entry.referenceId}`
}

/**
 * GET /api/transactions/search (#2219)
 *
 * Global-search endpoint over the caller's NGN ledger entries (top-ups,
 * withdrawals, conversions, stakes). Scoped to the authenticated user's own
 * wallet — entries belonging to anyone else are never returned.
 */
export function createTransactionsRouter(): Router {
  const router = Router()

  router.get(
    '/transactions/search',
    authenticateToken,
    validate(searchQuerySchema, 'query'),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'User not authenticated')
        }

        const { q, pageSize, page } = req.query as unknown as z.infer<typeof searchQuerySchema>

        if (!q) {
          return res.json({ data: [], page, pageSize, total: 0 })
        }

        const wallet = await ngnWalletStore.getWalletByUserId(userId)
        if (!wallet) {
          return res.json({ data: [], page, pageSize, total: 0 })
        }

        const needle = q.toLowerCase()
        const matches = (await ngnWalletStore.getLedgerEntriesByWalletId(wallet.walletId))
          .filter((entry) => {
            const haystack = `${describe(entry)} ${entry.referenceId}`.toLowerCase()
            return haystack.includes(needle)
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

        const total = matches.length
        const start = (page - 1) * pageSize
        const data = matches.slice(start, start + pageSize).map((entry) => ({
          id: entry.entryId,
          description: describe(entry),
          amount: String(entry.amountNgn),
        }))

        logger.info('Transaction search completed', {
          userId,
          queryLength: q.length,
          total,
          requestId: req.requestId,
        })

        res.json({ data, page, pageSize, total })
      } catch (error) {
        next(error)
      }
    },
  )

  return router
}
