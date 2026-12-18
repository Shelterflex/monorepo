import { Router, type Response, type NextFunction } from 'express'
import type { NgnWalletService } from '../services/ngnWalletService.js'
import type { SorobanAdapter } from '../soroban/adapter.js'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'
import { logger } from '../utils/logger.js'

export type BalanceCurrency = 'NGN' | 'USDC' | 'REWARDS'

export interface CurrencyBalance {
  currency: BalanceCurrency
  available: number
  held: number
  total: number
}

export type UnavailableReason = 'CHAIN_UNAVAILABLE' | 'NO_WALLET'

export interface MultiCurrencyBalanceResponse {
  balances: CurrencyBalance[]
  /** true when a balance could not be read because a dependency (the chain) is down. */
  partial: boolean
  /** Currencies missing from `balances`, and why. */
  unavailable: Array<{ currency: BalanceCurrency; reason: UnavailableReason }>
}

/**
 * Resolves the Stellar account whose on-chain USDC balance belongs to the user.
 * Returns null when the user has no wallet. Never derived from request input.
 */
export type WalletAddressResolver = (userId: string) => Promise<string | null>

const USDC_DECIMALS = 6n

function microToNumber(amountMicro: bigint): number {
  const base = 10n ** USDC_DECIMALS
  const negative = amountMicro < 0n
  const abs = negative ? -amountMicro : amountMicro
  const value = Number(abs / base) + Number(abs % base) / Number(base)
  return negative ? -value : value
}

export function createWalletBalanceRouter(deps: {
  ngnWalletService: Pick<NgnWalletService, 'getBalance'>
  adapter: Pick<SorobanAdapter, 'getBalance'>
  resolveWalletAddress: WalletAddressResolver
}): Router {
  const router = Router()

  /**
   * GET /api/v1/wallet/balance
   * Combined balances for the authenticated user: the NGN wallet and the
   * on-chain USDC balance of the user's wallet. If the chain cannot be read,
   * the NGN balance is still returned and the response is marked partial.
   */
  router.get('/balance', authenticateToken, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const userId = req.user?.id
      if (!userId) {
        throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
      }

      const usdcPromise: Promise<CurrencyBalance | UnavailableReason> = (async () => {
        let address: string | null
        try {
          address = await deps.resolveWalletAddress(userId)
        } catch (error) {
          logger.warn('Wallet address lookup failed for multi-currency balance', {
            userId,
            requestId: req.requestId,
            error: error instanceof Error ? error.message : String(error),
          })
          return 'CHAIN_UNAVAILABLE'
        }
        if (!address) return 'NO_WALLET'
        try {
          const micro = await deps.adapter.getBalance(address)
          const amount = microToNumber(micro)
          return { currency: 'USDC', available: amount, held: 0, total: amount }
        } catch (error) {
          logger.warn('On-chain balance unavailable for multi-currency balance', {
            userId,
            requestId: req.requestId,
            error: error instanceof Error ? error.message : String(error),
          })
          return 'CHAIN_UNAVAILABLE'
        }
      })()

      const [ngn, usdc] = await Promise.all([deps.ngnWalletService.getBalance(userId), usdcPromise])

      const response: MultiCurrencyBalanceResponse = {
        balances: [{ currency: 'NGN', available: ngn.availableNgn, held: ngn.heldNgn, total: ngn.totalNgn }],
        partial: false,
        unavailable: [],
      }
      if (typeof usdc === 'string') {
        response.partial = usdc === 'CHAIN_UNAVAILABLE'
        response.unavailable.push({ currency: 'USDC', reason: usdc })
      } else {
        response.balances.push(usdc)
      }

      res.json(response)
    } catch (error) {
      next(error)
    }
  })

  return router
}
