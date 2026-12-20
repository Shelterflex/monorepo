import { Router, type Request, type Response, type NextFunction } from 'express'
import { validate } from '../middleware/validate.js'
import { durableApiIdempotency } from '../middleware/durableApiIdempotency.js'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { requirePermission } from '../middleware/rbac.js'
import { confirmPaymentSchema } from '../schemas/payment.js'
import { outboxStore, OutboxSender } from '../outbox/index.js'
import { SorobanAdapter } from '../soroban/adapter.js'
import { logger } from '../utils/logger.js'
import { auditWalletSigningUsed, auditAdminWalletAction } from '../utils/auditLogger.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'
import { TxType } from '../outbox/types.js'
import { settleFullPaymentIncentive, previewFullPaymentIncentive } from '../services/fullPaymentIncentiveSettlement.js'
import { enqueueDelivery } from '../services/webhookDeliveryService.js'
import { WebhookEventType } from '../models/webhookSubscription.js'
import { dealStore } from '../models/dealStore.js'
import { userStore } from '../models/authStore.js'
import { normalizeStellarAddress } from '../utils/wallet.js'

/** Convert a validated USDC decimal string to the contract's micro-USDC amount. */
function parseUsdcAmount(amountUsdc: string): bigint {
  const [whole, fraction = ''] = amountUsdc.split('.')
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))
}

export function createPaymentsRouter(adapter: SorobanAdapter) {
  const router = Router()
  const sender = new OutboxSender(adapter)

  /**
   * GET /api/payments/:paymentId/full-payment/preview
   *
   * Read-only preview of the full-payment payout split for the FullPaymentModal
   * (#2220). `paymentId` is the deal being paid off in full; only the tenant
   * that owns the deal may preview it. No ledger writes happen here — the split
   * is computed with the same service the confirm path settles with.
   */
  router.get(
    '/:paymentId/full-payment/preview',
    authenticateToken,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id
        if (!userId) {
          throw new AppError(ErrorCode.UNAUTHORIZED, 401, 'User not authenticated')
        }

        const { paymentId } = req.params
        const deal = await dealStore.findById(paymentId)
        if (!deal) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, `Deal '${paymentId}' not found`)
        }
        if (deal.tenantId !== userId) {
          throw new AppError(ErrorCode.FORBIDDEN, 403, 'Only the deal tenant can preview a full payment')
        }

        const preview = await previewFullPaymentIncentive({
          dealId: paymentId,
          grossAmountNgn: deal.financedAmountNgn,
        })
        if (!preview) {
          throw new AppError(ErrorCode.NOT_FOUND, 404, `Deal '${paymentId}' not found`)
        }

        res.json({
          paymentId,
          breakdown: {
            totalAmount: preview.grossAmountNgn,
            platformShare: preview.platformAmountNgn,
            reporterShare: preview.reporterApplied ? preview.reporterAmountNgn : null,
            landlordAmount: preview.landlordNetAmountNgn,
            currency: 'NGN',
          },
          expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        })
      } catch (error) {
        next(error)
      }
    },
  )

  /**
   * POST /api/payments/confirm
   *
   * Confirm an off-chain or on-chain payment and write a USDC receipt to the Soroban ledger.
   * On-chain accounting is standardized in USDC; NGN values are optional metadata.
   *
   * This endpoint is for manual operator confirmation when automated webhook processing fails.
   * Requires admin permission 'payments:confirm'.
   *
   * Flow:
   * 1. Validate request (Zod schema)
   * 2. Build canonical external ref: "{externalRefSource}:{externalRef}"
   * 3. Persist outbox item (idempotent — returns existing if duplicate)
   * 4. Attempt immediate on-chain write via adapter.recordReceipt()
   * 5. If write succeeds → 200; if queued for retry → 202
   */
  router.post(
    '/confirm',
    authenticateToken,
    requirePermission('payments', 'confirm'),
    durableApiIdempotency(),
    validate(confirmPaymentSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const {
          dealId,
          txType,
          amountUsdc,
          tokenAddress,
          externalRefSource,
          externalRef,
          amountNgn,
          fxRateNgnPerUsdc,
          fxProvider,
        } = req.body

        // Log non-sensitive fields only — no amounts, no external refs
        logger.info('Payment confirmation requested', {
          dealId,
          txType,
          requestId: req.requestId,
          // Manual confirmation by admin
          manualConfirmation: true,
        })

        // Create outbox item (idempotent by source+ref)
        const outboxItem = await outboxStore.create({
          txType,
          source: externalRefSource,
          ref: externalRef,
          payload: {
            dealId,
            txType,
            amountUsdc,
            tokenAddress,
            ...(amountNgn != null && { amountNgn }),
            ...(fxRateNgnPerUsdc != null && { fxRateNgnPerUsdc }),
            ...(fxProvider != null && { fxProvider }),
          },
          requestId: req.requestId,
        })

        // Audit log: admin payment confirmation action
        auditAdminWalletAction(req, {
          action: 'MANUAL_PAYMENT_CONFIRM',
          details: { dealId, txType, txId: outboxItem.txId },
        })

        logger.info('Outbox item created or retrieved', {
          outboxId: outboxItem.id,
          txId: outboxItem.txId,
          status: outboxItem.status,
          requestId: req.requestId,
        })

        // Attempt immediate on-chain write
        const sent = await sender.send(outboxItem)

        // Audit log: wallet signing used for transaction
        auditWalletSigningUsed(req, {
          dealId,
          txType,
          txId: outboxItem.txId,
        })

        const updatedItem = await outboxStore.getById(outboxItem.id)
        if (!updatedItem) {
          throw new AppError(
            ErrorCode.INTERNAL_ERROR,
            500,
            'Failed to retrieve outbox item after send attempt',
          )
        }

        const payoutBreakdown =
          txType === TxType.TENANT_REPAYMENT && typeof amountNgn === 'number' && amountNgn > 0
            ? await settleFullPaymentIncentive({ dealId, grossAmountNgn: amountNgn })
            : null

        if (payoutBreakdown) {
          logger.info('full_payment_incentive.split_applied', {
            dealId,
            splitConfigVersion: payoutBreakdown.splitConfigVersion,
            reporterApplied: payoutBreakdown.reporterApplied,
            requestId: req.requestId,
          })
        }

        if (txType === TxType.TENANT_REPAYMENT) {
          await enqueueDelivery(WebhookEventType.PAYMENT_RECEIVED, {
            dealId,
            amountUsdc,
            externalRef,
            amountNgn,
            fxRateNgnPerUsdc
          }, { requestId: req.requestId }).catch(err => logger.error('Failed to enqueue payment.received webhook:', err))

          // A receipt mirrors an already accepted payment, so receipt failures are
          // deliberately logged without changing the payment response or retry state.
          if (adapter.createRentPaymentReceipt) {
            try {
              const deal = await dealStore.findById(dealId)
              if (!deal) {
                throw new Error(`Deal ${dealId} not found while creating rent payment receipt`)
              }

              const [tenant, landlord] = await Promise.all([
                userStore.getById(deal.tenantId),
                userStore.getById(deal.landlordId),
              ])
              if (!tenant?.walletAddress) {
                throw new Error(`Tenant ${deal.tenantId} has no linked Stellar wallet address`)
              }
              if (!landlord?.walletAddress) {
                throw new Error(`Landlord ${deal.landlordId} has no linked Stellar wallet address`)
              }

              await adapter.createRentPaymentReceipt(
                dealId,
                parseUsdcAmount(amountUsdc),
                normalizeStellarAddress(tenant.walletAddress),
                normalizeStellarAddress(landlord.walletAddress),
                Math.floor(Date.now() / 1000),
              )
              logger.info('Rent payment receipt created on rent_payments contract', {
                dealId,
                requestId: req.requestId,
              })
            } catch (err) {
              logger.error('Failed to create rent payment receipt', {
                dealId,
                requestId: req.requestId,
                error: err instanceof Error ? err.message : String(err),
              })
            }
          }
        } else if (txType === TxType.LANDLORD_PAYOUT) {
          await enqueueDelivery(WebhookEventType.PAYOUT_DISBURSED, {
            dealId,
            amountUsdc,
            externalRef,
            amountNgn
          }, { requestId: req.requestId }).catch(err => logger.error('Failed to enqueue payout.disbursed webhook:', err))
        }

        res.status(sent ? 200 : 202).json({
          success: true,
          outboxId: updatedItem.id,
          txId: updatedItem.txId,
          status: updatedItem.status,
          payoutBreakdown: payoutBreakdown
            ? {
                platformAmountNgn: payoutBreakdown.platformAmountNgn,
                reporterAmountNgn: payoutBreakdown.reporterAmountNgn,
                landlordNetAmountNgn: payoutBreakdown.landlordNetAmountNgn,
                splitConfigVersion: payoutBreakdown.splitConfigVersion,
                reporterApplied: payoutBreakdown.reporterApplied,
              }
            : null,
          message: sent
            ? 'Payment confirmed and USDC receipt written to chain'
            : 'Payment confirmed, USDC receipt queued for retry',
        })
      } catch (error) {
        next(error)
      }
    },
  )

  return router
}
