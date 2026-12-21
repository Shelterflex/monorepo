import type { QuoteRecord } from '../models/quote.js'

/** Quote shape the frontend NGN staking client expects (`Quote` in frontend/lib/ngnStakingApi.ts). */
export interface NgnStakingQuote {
  id: string
  ngnAmount: number
  usdcAmount: number
  fxRate: number
  fees: {
    conversionFee: number
    platformFee: number
    total: number
  }
  expiresAt: string
  createdAt: string
}

/**
 * Derives the client quote from a persisted quote record.
 *
 * The record already holds the platform fee and the USDC estimate (see
 * `quoteStore.create`). The conversion fee is the NGN value lost to the FX
 * slippage margin: the net amount minus what it would buy at the un-slipped
 * rate, i.e. `net * slippage / (1 + slippage)`.
 */
export function toNgnStakingQuote(record: QuoteRecord, slippagePercent: number): NgnStakingQuote {
  const platformFee = record.feesNgn
  const netNgn = record.amountNgn - platformFee
  const conversionFee = Math.round((netNgn * slippagePercent) / (1 + slippagePercent))

  return {
    id: record.quoteId,
    ngnAmount: record.amountNgn,
    usdcAmount: Number(record.estimatedAmountUsdc),
    fxRate: record.fxRateNgnPerUsdc,
    fees: {
      conversionFee,
      platformFee,
      total: platformFee + conversionFee,
    },
    expiresAt: record.expiresAt.toISOString(),
    createdAt: record.createdAt.toISOString(),
  }
}
