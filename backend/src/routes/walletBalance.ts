import { Router, type Response, type NextFunction } from 'express'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { NgnWalletService } from '../services/ngnWalletService.js'
import { logger } from '../utils/logger.js'

export interface CurrencyBalanceItem {
  currency: 'NGN' | 'USDC' | 'XLM'
  available: number
  held: number
  total: number
}

export type ChainBalanceFetcher = (userId: string) => Promise<CurrencyBalanceItem[]>

/**
 * Router mounted at `/api/wallet` providing `GET /api/wallet/balance` for the
 * multi-currency wallet view. Composes NGN wallet balances with optional
 * Soroban chain balances; a chain outage degrades gracefully without hiding NGN.
 */
export function createWalletBalanceRouter(
  ngnWalletService: NgnWalletService,
  fetchChainBalances?: ChainBalanceFetcher,
): Router {
  const router = Router()

  router.get('/balance', authenticateToken, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.id
      const ngn = await ngnWalletService.getBalance(userId)

      const balances: CurrencyBalanceItem[] = [
        {
          currency: 'NGN',
          available: Number(ngn.available ?? 0),
          held: Number(ngn.held ?? 0),
          total: Number(ngn.total ?? 0),
        },
      ]

      let chainStatus: 'ok' | 'unavailable' = 'ok'
      if (fetchChainBalances) {
        try {
          const chainItems = await fetchChainBalances(userId)
          balances.push(...chainItems)
        } catch (err) {
          chainStatus = 'unavailable'
          logger.warn('Chain balance unavailable; returning NGN balance only', {
            userId,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      res.json({ balances, chainStatus })
    } catch (error) {
      next(error)
    }
  })

  return router
}
