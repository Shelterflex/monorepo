import { z } from 'zod'

// Body sent by frontend/lib/ngnStakingApi.ts `getQuote`.
export const ngnStakingQuoteSchema = z.object({
  ngnAmount: z.number().positive(),
})

export type NgnStakingQuoteRequest = z.infer<typeof ngnStakingQuoteSchema>
