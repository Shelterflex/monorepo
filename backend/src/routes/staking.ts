import { Router, type Request, type Response, type NextFunction } from 'express'
import { outboxStore, OutboxSender, TxType } from '../outbox/index.js'
import { SorobanAdapter } from '../soroban/adapter.js'
import { logger } from '../utils/logger.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'
import { getPaymentProvider } from '../payments/index.js'
import { validate } from '../middleware/validate.js'
import { durableApiIdempotency } from '../middleware/durableApiIdempotency.js'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { depositStore } from '../models/depositStore.js'
import { LinkedAddressStore } from '../models/linkedAddressStore.js'
import { env } from '../schemas/env.js'
import { depositInitiateSchema, type DepositInitiateRequest } from '../schemas/deposit.js'
import { stakeFromDepositSchema, type StakeFromDepositRequest } from '../schemas/stakeFromDeposit.js'
import { stakeFinalizeSchema, type StakeFinalizeRequest } from '../schemas/stakeFinalize.js'
import { conversionStore } from '../models/conversionStore.js'
import { ConversionService } from '../services/conversionService.js'
import type { ConversionRateService } from '../services/conversionRateService.js'
import { getDisplayAmounts } from '../services/conversionUtils.js'
import { WalletService } from '../services/walletService.js'
import { NgnWalletService } from '../services/ngnWalletService.js'
import { stakingQuoteSchema, type StakingQuoteRequest } from '../schemas/stakingQuote.js'
import { quoteStore } from '../models/quoteStore.js'
import type { PaymentRail } from '../models/quote.js'
import { ngnStakingQuoteSchema, type NgnStakingQuoteRequest } from '../schemas/ngnStakingQuote.js'
import { toNgnStakingQuote } from '../services/ngnStakingQuote.js'
import { StakingService } from '../services/stakingService.js'
import { ReceiptRepository } from '../indexer/receipt-repository.js'

import {
  stakeSchema,
  unstakeSchema,
  claimStakeRewardSchema,
  stakingPositionSchema,
  stakeNgnSchema,
  type StakeRequest,
  type UnstakeRequest,
  type ClaimStakeRewardRequest,
  type StakingPositionResponse,
  type StakeNgnRequest,
} from '../schemas/staking.js'

function formatAmount6(amountMicro: bigint): string {
  const negative = amountMicro < 0n
  const abs = negative ? -amountMicro : amountMicro
  const whole = abs / 1_000_000n
  const frac = (abs % 1_000_000n).toString().padStart(6, '0')
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`
}

/** The frontend's `initiateDeposit` defaults to paystack, so NGN staking quotes are issued for that rail. */
const NGN_STAKING_PAYMENT_RAIL: PaymentRail = 'paystack'

export function createStakingRouter(
  adapter: SorobanAdapter,
  walletService: WalletService,
  linkedAddressStore: LinkedAddressStore,
  ngnWalletService?: NgnWalletService,
  conversionService?: ConversionService,
  stakingService?: StakingService,
  receiptRepo?: ReceiptRepository,
  conversionRateService?: ConversionRateService,
) {
  const router = Router()
  const sender = new OutboxSender(adapter)

  router.post(
    '/quote',
    authenticateToken,
    validate(stakingQuoteSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { amountNgn, paymentRail } = req.body as StakingQuoteRequest
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }
        if (amountNgn <= 0) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'amountNgn must be positive')
        }
        if (amountNgn > env.QUOTE_MAX_AMOUNT_NGN) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'Quote amount exceeds maximum')
        }
        const expiryMs = process.env.QUOTE_EXPIRY_MS !== undefined
          ? Number(process.env.QUOTE_EXPIRY_MS)
          : env.QUOTE_EXPIRY_MS
        const quote = await quoteStore.create({
          userId,
          amountNgn,
          paymentRail,
          fxRateNgnPerUsdc: env.FX_RATE_NGN_PER_USDC,
          feePercent: env.QUOTE_FEE_PERCENT,
          slippagePercent: env.QUOTE_SLIPPAGE_PERCENT,
          expiryMs,
        })
        res.status(201).json({
          quoteId: quote.quoteId,
          amountNgn: quote.amountNgn,
          estimatedAmountUsdc: quote.estimatedAmountUsdc,
          fxRateNgnPerUsdc: quote.fxRateNgnPerUsdc,
          feesNgn: quote.feesNgn,
          expiresAt: quote.expiresAt.toISOString(),
          disclaimer: 'Final USDC may differ slightly due to FX movements',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  // NGN staking quote for the frontend flow (frontend/lib/ngnStakingApi.ts).
  // Priced from ConversionRateService and persisted in quoteStore, so the
  // quoteId can be redeemed through /deposit/initiate until it expires.
  // Mounted under /api/staking, so STAKING_ENABLED gates it like the other routes.
  router.post(
    '/ngn/quote',
    authenticateToken,
    validate(ngnStakingQuoteSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }
        if (!conversionRateService) {
          throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, 503, 'Conversion rate service is unavailable')
        }
        const { ngnAmount } = req.body as NgnStakingQuoteRequest
        if (ngnAmount > env.QUOTE_MAX_AMOUNT_NGN) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'Quote amount exceeds maximum')
        }
        const rate = await conversionRateService.getRate()
        if (rate.isStale) {
          throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, 503, 'Conversion rate is stale, try again shortly')
        }
        const expiryMs = process.env.QUOTE_EXPIRY_MS !== undefined
          ? Number(process.env.QUOTE_EXPIRY_MS)
          : env.QUOTE_EXPIRY_MS
        const record = await quoteStore.create({
          userId,
          amountNgn: ngnAmount,
          paymentRail: NGN_STAKING_PAYMENT_RAIL,
          fxRateNgnPerUsdc: rate.rate,
          feePercent: env.QUOTE_FEE_PERCENT,
          slippagePercent: env.QUOTE_SLIPPAGE_PERCENT,
          expiryMs,
        })
        res.status(201).json({
          success: true,
          quote: toNgnStakingQuote(record, env.QUOTE_SLIPPAGE_PERCENT),
        })
      } catch (error) {
        next(error)
      }
    },
  )

  router.post(
    '/deposit/initiate',
    authenticateToken,
    durableApiIdempotency(),
    validate(depositInitiateSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { quoteId, paymentRail, customerMeta } = req.body as DepositInitiateRequest
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }

        const quote = await quoteStore.getById(quoteId)
        if (!quote) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, 'Quote not found')
        }
        if (quote.userId !== userId) {
          throw new AppError(ErrorCode.FORBIDDEN, 403, 'Quote does not belong to user')
        }
        if (quote.status !== 'active') {
          throw new AppError(ErrorCode.CONFLICT, 409, 'Quote is already used or expired')
        }
        if (Date.now() >= quote.expiresAt.getTime()) {
          await quoteStore.markExpired(quote.quoteId)
          throw new AppError(ErrorCode.CONFLICT, 409, 'Quote has expired')
        }
        if (quote.paymentRail !== paymentRail) {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'Payment rail mismatch with quote')
        }

        const amountNgn = quote.amountNgn

        await quoteStore.markUsed(quote.quoteId)

        const deposit = await depositStore.create({
          quoteId,
          userId,
          paymentRail,
          amountNgn,
          customerMeta,
        })

        const pspRail = paymentRail === 'bank_transfer' ? 'bank' : paymentRail
        const internalRail = (pspRail === 'bank') ? 'bank' : 'psp'

        let externalRefSource: string | undefined
        let externalRef: string | undefined
        let redirectUrl: string | undefined
        let bankDetails: Record<string, string> | undefined

        if (internalRail === 'psp') {
          const provider = getPaymentProvider(paymentRail)
          const init = await provider.initiatePayment({
            amountNgn,
            userId,
            internalRef: deposit.depositId,
            rail: paymentRail,
            customerMeta,
          })
          externalRefSource = init.externalRefSource
          externalRef = init.externalRef
          redirectUrl = init.redirectUrl
        } else if (internalRail === 'bank') {
          externalRefSource = 'bank'
          externalRef = `bnk_${deposit.depositId}`
          bankDetails = { accountNumber: '1234567890', bankName: 'Example Bank' }
        } else {
          throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'Unsupported payment rail')
        }
        await depositStore.attachExternalRef(deposit.depositId, externalRefSource, externalRef)
        logger.info('Deposit initiated', {
          depositId: deposit.depositId,
          paymentRail,
          requestId: req.requestId,
        })
        res.status(201).json({
          success: true,
          depositId: deposit.depositId,
          externalRefSource,
          externalRef,
          ...(redirectUrl ? { redirectUrl } : {}),
          ...(bankDetails ? { bankDetails } : {}),
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/staking/finalize
   *
   * Finalizes staking using the canonical USDC amount produced by a conversion.
   * - If conversion not completed -> 409
   * - Idempotent by conversionId
   */
  router.post(
    '/finalize',
    durableApiIdempotency(),
    validate(stakeFinalizeSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!stakingService) {
          throw new AppError(ErrorCode.INTERNAL_ERROR, 503, 'Staking service not available')
        }
        const { conversionId } = req.body as StakeFinalizeRequest

        const result = await stakingService.finalizeStaking(conversionId)

        logger.info('Staking finalized', {
          conversionId,
          outboxId: result.outboxId,
          txId: result.txId,
          status: result.status,
          requestId: req.requestId,
        })

        res.status(result.sent ? 200 : 202).json({
          success: true,
          outboxId: result.outboxId,
          txId: result.txId,
          status: result.status,
          message: result.sent
            ? 'Staking finalized and receipt written to chain'
            : 'Staking finalized, receipt queued for retry',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/staking/stake_from_deposit
   *
   * Stakes using the canonical USDC amount produced by a prior deposit conversion.
   * Idempotent by depositId (conversion is unique per deposit).
   */
  router.post(
    '/stake_from_deposit',
    durableApiIdempotency(),
    validate(stakeFromDepositSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { conversionId } = req.body as StakeFromDepositRequest

        const conversion = await conversionStore.getByConversionId(conversionId)
        if (!conversion) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, 'Conversion not found')
        }
        if (conversion.status !== 'completed') {
          throw new AppError(ErrorCode.CONFLICT, 409, 'Conversion not completed')
        }

        const deposit = await depositStore.getById(conversion.depositId)
        if (!deposit) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, 'Deposit not found')
        }

        // Mark deposit consumed (idempotent)
        await depositStore.markConsumed(deposit.depositId)

        // Create outbox item idempotent by depositId
        const outboxItem = await outboxStore.create({
          txType: TxType.STAKE,
          source: 'deposit',
          ref: deposit.depositId,
          payload: {
            txType: TxType.STAKE,
            amountUsdc: conversion.amountUsdc,

            // Include FX metadata so the on-chain receipt can carry NGN fields deterministically.
            amountNgn: conversion.amountNgn,
            fxRateNgnPerUsdc: conversion.fxRateNgnPerUsdc,
            fxProvider: conversion.provider,

            depositId: deposit.depositId,
            conversionId: conversion.conversionId,
            conversionProviderRef: conversion.providerRef,
            userId: conversion.userId,
          },
        })

        const sent = await sender.send(outboxItem)

        const updatedItem = await outboxStore.getById(outboxItem.id)
        if (!updatedItem) {
          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            500,
            'Failed to retrieve outbox item after send attempt',
          )
        }

        res.status(sent ? 200 : 202).json({
          success: true,
          outboxId: updatedItem.id,
          txId: updatedItem.txId,
          status: updatedItem.status,
          message: sent
            ? 'Staking confirmed and receipt written to chain'
            : 'Staking confirmed, receipt queued for retry',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/staking/stake
   * 
   * Stake USDC tokens and record the transaction on-chain.
   * 
   * Idempotent by externalRefSource:externalRef combination.
   */
  router.post(
    '/stake',
    durableApiIdempotency(),
    validate(stakeSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { amountUsdc, externalRefSource, externalRef } = req.body as StakeRequest

        logger.info('Staking request received', {
          amountUsdc,
          externalRefSource,
          requestId: req.requestId,
        })

        // Create outbox item (idempotent by source+ref)
        const outboxItem = await outboxStore.create({
          txType: TxType.STAKE,
          source: externalRefSource,
          ref: externalRef,
          payload: {
            txType: TxType.STAKE,
            amountUsdc,
            externalRefSource,
            externalRef,
          },
        })

        logger.info('Outbox item created for staking', {
          outboxId: outboxItem.id,
          txId: outboxItem.txId,
          status: outboxItem.status,
          requestId: req.requestId,
        })

        // Attempt immediate on-chain write
        const sent = await sender.send(outboxItem)

        const updatedItem = await outboxStore.getById(outboxItem.id)
        if (!updatedItem) {
          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            500,
            'Failed to retrieve outbox item after send attempt',
          )
        }

        res.status(sent ? 200 : 202).json({
          success: true,
          outboxId: updatedItem.id,
          txId: updatedItem.txId,
          status: updatedItem.status,
          message: sent
            ? 'Staking confirmed and receipt written to chain'
            : 'Staking confirmed, receipt queued for retry',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/staking/stake-ngn
   * 
   * Stake using NGN balance from internal wallet.
   * Flow:
   * 1. Reserve NGN (move from available to held)
   * 2. Convert NGN to USDC
   * 3. Debit NGN from held (after conversion)
   * 4. Create on-chain stake transaction
   * 
   * Idempotent by externalRefSource:externalRef combination.
   * Never stakes on-chain without NGN reserve.
   */
  router.post(
    '/stake-ngn',
    authenticateToken,
    durableApiIdempotency(),
    validate(stakeNgnSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        if (!ngnWalletService || !conversionService) {
          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            503,
            'NGN staking service not available'
          )
        }

        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }

        const { amountNgn, externalRefSource, externalRef } = req.body as StakeNgnRequest

        logger.info('NGN staking request received', {
          userId,
          amountNgn,
          externalRefSource,
          externalRef,
          requestId: req.requestId,
        })

        // Step 1: Reserve NGN (idempotent by canonical ref)
        // This moves funds from available to held and creates STAKE_RESERVE ledger entry
        const reserveResult = await ngnWalletService.reserveNgnForStaking(
          userId,
          externalRefSource,
          externalRef,
          amountNgn
        )

        if (!reserveResult.reserved) {
          // Already reserved - idempotent return
          logger.info('NGN already reserved for this staking request', {
            userId,
            externalRefSource,
            externalRef,
            requestId: req.requestId,
          })

          // Check if conversion already completed
          const syntheticDepositId = `stake:${externalRefSource}:${externalRef}`
          const existingConversion = await conversionStore.getByDepositId(syntheticDepositId)

          if (existingConversion?.status === 'completed') {
            // Conversion already done, check if outbox item exists
            const existingOutbox = await outboxStore.getByExternalRef(
              externalRefSource,
              externalRef
            )

            return res.status(200).json({
              success: true,
              message: 'Staking already processed',
              conversionId: existingConversion.conversionId,
              amountUsdc: existingConversion.amountUsdc,
              outboxId: existingOutbox?.id,
            })
          }

          // Still processing, return current status
          return res.status(202).json({
            success: true,
            message: 'Staking in progress',
            status: existingConversion?.status || 'reserved',
          })
        }

        let conversion: any = null
        try {
          // Step 2: Create and execute conversion (idempotent)
          conversion = await conversionService.convertForStaking({
            externalRefSource,
            externalRef,
            userId,
            amountNgn,
          })

          // Step 3: Debit NGN from held after successful conversion
          await ngnWalletService.debitNgnForConversion(
            userId,
            externalRefSource,
            externalRef,
            amountNgn
          )

          // Step 4: Create outbox item for on-chain stake (idempotent)
          const outboxItem = await outboxStore.create({
            txType: TxType.STAKE,
            source: externalRefSource,
            ref: externalRef,
            payload: {
              txType: TxType.STAKE,
              amountUsdc: conversion.amountUsdc,
              amountNgn: conversion.amountNgn,
              fxRateNgnPerUsdc: conversion.fxRateNgnPerUsdc,
              externalRefSource,
              externalRef,
              userId,
            },
          })

          // Attempt immediate on-chain write
          const sent = await sender.send(outboxItem)

          const updatedItem = await outboxStore.getById(outboxItem.id)
          if (!updatedItem) {
            throw new AppError(
              ErrorCode.INTERNAL_ERROR,
              500,
              'Failed to retrieve outbox item after send attempt'
            )
          }

          logger.info('NGN staking completed successfully', {
            userId,
            amountNgn,
            amountUsdc: conversion.amountUsdc,
            conversionId: conversion.conversionId,
            outboxId: updatedItem.id,
            requestId: req.requestId,
          })

          res.status(sent ? 200 : 202).json({
            success: true,
            conversionId: conversion.conversionId,
            amountUsdc: conversion.amountUsdc,
            fxRateNgnPerUsdc: conversion.fxRateNgnPerUsdc,
            outboxId: updatedItem.id,
            txId: updatedItem.txId,
            status: updatedItem.status,
            message: sent
              ? 'NGN staking confirmed and receipt written to chain'
              : 'NGN staking confirmed, receipt queued for retry',
          })
        } catch (conversionError) {
          // Conversion failed - release NGN reserve
          logger.error('Conversion failed, releasing NGN reserve', {
            userId,
            externalRefSource,
            externalRef,
            error: conversionError instanceof Error ? conversionError.message : String(conversionError),
            requestId: req.requestId,
          })

          await ngnWalletService.releaseNgnReserve(
            userId,
            externalRefSource,
            externalRef,
            amountNgn
          )

          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            500,
            `Conversion failed: ${conversionError instanceof Error ? conversionError.message : String(conversionError)}`
          )
        }
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/staking/unstake
   * 
   * Unstake USDC tokens and record the transaction on-chain.
   * 
   * Idempotent by externalRefSource:externalRef combination.
   */
  router.post(
    '/unstake',
    durableApiIdempotency(),
    validate(unstakeSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { amountUsdc, externalRefSource, externalRef } = req.body as UnstakeRequest

        logger.info('Unstaking request received', {
          amountUsdc,
          externalRefSource,
          requestId: req.requestId,
        })

        // Create outbox item (idempotent by source+ref)
        const outboxItem = await outboxStore.create({
          txType: TxType.UNSTAKE,
          source: externalRefSource,
          ref: externalRef,
          payload: {
            txType: TxType.UNSTAKE,
            amountUsdc,
            externalRefSource,
            externalRef,
          },
        })

        logger.info('Outbox item created for unstaking', {
          outboxId: outboxItem.id,
          txId: outboxItem.txId,
          status: outboxItem.status,
          requestId: req.requestId,
        })

        // Attempt immediate on-chain write
        const sent = await sender.send(outboxItem)

        const updatedItem = await outboxStore.getById(outboxItem.id)
        if (!updatedItem) {
          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            500,
            'Failed to retrieve outbox item after send attempt',
          )
        }

        res.status(sent ? 200 : 202).json({
          success: true,
          outboxId: updatedItem.id,
          txId: updatedItem.txId,
          status: updatedItem.status,
          message: sent
            ? 'Unstaking confirmed and receipt written to chain'
            : 'Unstaking confirmed, receipt queued for retry',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/staking/claim
   * 
   * Claim staking rewards and record the transaction on-chain.
   * 
   * Idempotent by externalRefSource:externalRef combination.
   */
  router.post(
    '/claim',
    durableApiIdempotency(),
    validate(claimStakeRewardSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { externalRefSource, externalRef } = req.body as ClaimStakeRewardRequest

        logger.info('Staking reward claim request received', {
          externalRefSource,
          requestId: req.requestId,
        })

        // Create outbox item (idempotent by source+ref)
        const outboxItem = await outboxStore.create({
          txType: TxType.STAKE_REWARD_CLAIM,
          source: externalRefSource,
          ref: externalRef,
          payload: {
            txType: TxType.STAKE_REWARD_CLAIM,
            externalRefSource,
            externalRef,
          },
        })

        logger.info('Outbox item created for staking reward claim', {
          outboxId: outboxItem.id,
          txId: outboxItem.txId,
          status: outboxItem.status,
          requestId: req.requestId,
        })

        // Attempt immediate on-chain write
        const sent = await sender.send(outboxItem)

        const updatedItem = await outboxStore.getById(outboxItem.id)
        if (!updatedItem) {
          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            500,
            'Failed to retrieve outbox item after send attempt',
          )
        }

        res.status(sent ? 200 : 202).json({
          success: true,
          outboxId: updatedItem.id,
          txId: updatedItem.txId,
          status: updatedItem.status,
          message: sent
            ? 'Staking reward claim confirmed and receipt written to chain'
            : 'Staking reward claim confirmed, receipt queued for retry',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * GET /api/staking/position
   * 
   * Get current staking position (staked amount and claimable rewards).
   * 
   * Note: This is a mock implementation. In a real system, this would query
   * the staking contract or a database to get actual staking positions.
   */
  router.get(
    '/position',
    authenticateToken,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }

        const accountHeader = req.headers['x-wallet-address']
        let account: string
        if (typeof accountHeader === 'string' && accountHeader.length > 0) {
          account = accountHeader
        } else if (env.CUSTODIAL_MODE_ENABLED) {
          try {
            account = await walletService.getPublicAddress(userId)
          } catch (error) {
            if (error instanceof Error && error.message.includes('Wallet not found')) {
              throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'User wallet not found')
            }
            throw error
          }
        } else {
          const linked = await linkedAddressStore.getLinkedAddress(userId)
          if (!linked) {
            throw new AppError(
              ErrorCode.VALIDATION_ERROR,
              400,
              'No linked wallet address found for user',
            )
          }
          account = linked
        }

        const [stakedMicro, claimableMicro] = await Promise.all([
          adapter.getStakedBalance(account),
          adapter.getClaimableRewards(account),
        ])

        const stakedUsdc = Number(formatAmount6(stakedMicro))
        const claimableUsdc = Number(formatAmount6(claimableMicro))
        let dualFields: Record<string, string | number> = {}
        if (conversionRateService) {
          const { rate } = await conversionRateService.getRate()
          const stakedDual = getDisplayAmounts(0, stakedUsdc, rate)
          const claimableDual = getDisplayAmounts(0, claimableUsdc, rate)
          dualFields = {
            stakedAmountNgn: stakedDual.ngn,
            stakedAmountUsdc: stakedDual.usdc,
            claimableAmountNgn: claimableDual.ngn,
            claimableAmountUsdc: claimableDual.usdc,
            rateUsed: rate,
          }
        }

        const position: StakingPositionResponse = stakingPositionSchema.parse({
          staked: formatAmount6(stakedMicro),
          claimable: formatAmount6(claimableMicro),
          warming: "0.000000",
          cooling: "0.000000",
          lockExpiry: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(), // 2 days lock
          ...dualFields,
        })


        logger.info('Staking position requested', {
          requestId: req.requestId,
          userId,
        })

        res.status(200).json({
          success: true,
          position,
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * GET /api/staking/mvp-position
   *
   * Reads the additive MVP pool. Unlike the legacy position endpoint, this
   * exposes the stake partition enforced by mvp_staking_pool.
   */
  router.get(
    '/mvp-position',
    authenticateToken,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }
        if (!adapter.mvpStakedBalance || !adapter.usedStake || !adapter.unusedStake || !adapter.claimable) {
          throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, 503, 'MVP staking pool is not available')
        }

        const accountHeader = req.headers['x-wallet-address']
        let account: string
        if (typeof accountHeader === 'string' && accountHeader.length > 0) {
          account = accountHeader
        } else if (env.CUSTODIAL_MODE_ENABLED) {
          account = await walletService.getPublicAddress(userId)
        } else {
          const linked = await linkedAddressStore.getLinkedAddress(userId)
          if (!linked) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'No linked wallet address found for user')
          }
          account = linked
        }

        const [total, used, unused, claimable] = await Promise.all([
          adapter.mvpStakedBalance(account),
          adapter.usedStake(account),
          adapter.unusedStake(account),
          adapter.claimable(account),
        ])

        res.status(200).json({
          success: true,
          position: {
            staked: formatAmount6(total),
            used: formatAmount6(used),
            unused: formatAmount6(unused),
            claimable: formatAmount6(claimable),
          },
        })
      } catch (error) {
        next(error)
      }
    },
  )

  router.get(
    '/history',
    authenticateToken,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'Authentication required')
        }

        const accountHeader = req.headers['x-wallet-address']
        let account: string
        if (typeof accountHeader === 'string' && accountHeader.length > 0) {
          account = accountHeader
        } else if (env.CUSTODIAL_MODE_ENABLED) {
          try {
            account = await walletService.getPublicAddress(userId)
          } catch (error) {
            if (error instanceof Error && error.message.includes('Wallet not found')) {
              throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'User wallet not found')
            }
            throw error
          }
        } else {
          const linked = await linkedAddressStore.getLinkedAddress(userId)
          if (!linked) {
            throw new AppError(
              ErrorCode.VALIDATION_ERROR,
              400,
              'No linked wallet address found for user',
            )
          }
          account = linked
        }

        if (!receiptRepo) {
          return res.status(200).json({ success: true, history: [] })
        }

        const paged = await receiptRepo.query({
          fromAddress: account,
          pageSize: 100,
        })

        const pagedTo = await receiptRepo.query({
          toAddress: account,
          pageSize: 100,
        })

        const allReceipts = [...paged.data, ...pagedTo.data]
        const stakingReceipts = allReceipts.filter(r => 
          r.txType === TxType.STAKE || 
          r.txType === TxType.UNSTAKE || 
          r.txType === TxType.STAKE_REWARD_CLAIM
        )

        const uniqueMap = new Map<string, typeof stakingReceipts[0]>()
        for (const r of stakingReceipts) {
          uniqueMap.set(r.txId, r)
        }

        const sorted = [...uniqueMap.values()].sort((a, b) => b.indexedAt.getTime() - a.indexedAt.getTime())

        res.status(200).json({
          success: true,
          history: sorted.map(r => ({
            txId: r.txId,
            txType: r.txType,
            amountUsdc: r.amountUsdc,
            amountNgn: r.amountNgn,
            fxRate: r.fxRate,
            indexedAt: r.indexedAt.toISOString(),
          }))
        })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

