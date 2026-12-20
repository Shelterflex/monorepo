import { describe, it, expect, vi } from 'vitest'
import request from 'supertest'
import express from 'express'

vi.mock('../middleware/auth.js', () => ({
  authenticateToken: vi.fn((req: any, res: any, next: any) => {
    if (req.headers.authorization !== 'Bearer ok') {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } })
    }
    req.user = { id: 'user-1', email: 'u@example.com', role: 'tenant' }
    next()
  }),
}))

vi.mock('../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { createWalletBalanceRouter } from './walletBalance.js'
import { errorHandler } from '../middleware/errorHandler.js'
import { requestIdMiddleware } from '../middleware/requestId.js'

const NGN = { availableNgn: 1500, heldNgn: 500, totalNgn: 2000 }

function buildApp(overrides: {
  getNgn?: () => Promise<typeof NGN>
  getChain?: (account: string) => Promise<bigint>
  resolve?: (userId: string) => Promise<string | null>
} = {}) {
  const ngnWalletService = { getBalance: vi.fn(overrides.getNgn ?? (async () => NGN)) }
  const adapter = { getBalance: vi.fn(overrides.getChain ?? (async () => 12_345_678n)) }
  const resolveWalletAddress = vi.fn(overrides.resolve ?? (async () => 'GUSERWALLET'))
  const app = express()
  app.use(requestIdMiddleware)
  app.use('/api/v1/wallet', createWalletBalanceRouter({ ngnWalletService, adapter, resolveWalletAddress }))
  app.use(errorHandler)
  return { app, ngnWalletService, adapter, resolveWalletAddress }
}

const get = (app: express.Express) => request(app).get('/api/v1/wallet/balance').set('Authorization', 'Bearer ok')

describe('GET /api/v1/wallet/balance', () => {
  it('requires authentication', async () => {
    const { app } = buildApp()
    const res = await request(app).get('/api/v1/wallet/balance')
    expect(res.status).toBe(401)
  })

  it('returns NGN and on-chain USDC balances in the client shape', async () => {
    const { app, ngnWalletService, adapter, resolveWalletAddress } = buildApp()
    const res = await get(app)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      balances: [
        { currency: 'NGN', available: 1500, held: 500, total: 2000 },
        { currency: 'USDC', available: 12.345678, held: 0, total: 12.345678 },
      ],
      partial: false,
      unavailable: [],
    })
    expect(ngnWalletService.getBalance).toHaveBeenCalledWith('user-1')
    expect(resolveWalletAddress).toHaveBeenCalledWith('user-1')
    expect(adapter.getBalance).toHaveBeenCalledWith('GUSERWALLET')
  })

  it('still returns the NGN balance when the chain is unavailable, marked partial', async () => {
    const { app } = buildApp({
      getChain: async () => {
        throw new Error('RPC timeout')
      },
    })
    const res = await get(app)

    expect(res.status).toBe(200)
    expect(res.body.balances).toEqual([{ currency: 'NGN', available: 1500, held: 500, total: 2000 }])
    expect(res.body.partial).toBe(true)
    expect(res.body.unavailable).toEqual([{ currency: 'USDC', reason: 'CHAIN_UNAVAILABLE' }])
  })

  it('treats a failed wallet lookup as a partial result, not an error', async () => {
    const { app } = buildApp({
      resolve: async () => {
        throw new Error('db down')
      },
    })
    const res = await get(app)

    expect(res.status).toBe(200)
    expect(res.body.balances).toHaveLength(1)
    expect(res.body.partial).toBe(true)
  })

  it('reports a user without a wallet without querying the chain', async () => {
    const { app, adapter } = buildApp({ resolve: async () => null })
    const res = await get(app)

    expect(res.status).toBe(200)
    expect(res.body.balances).toEqual([{ currency: 'NGN', available: 1500, held: 500, total: 2000 }])
    expect(res.body.partial).toBe(false)
    expect(res.body.unavailable).toEqual([{ currency: 'USDC', reason: 'NO_WALLET' }])
    expect(adapter.getBalance).not.toHaveBeenCalled()
  })

  it('ignores a client-supplied wallet address', async () => {
    const { app, adapter } = buildApp()
    await get(app).set('x-wallet-address', 'GSOMEONEELSE')
    expect(adapter.getBalance).toHaveBeenCalledWith('GUSERWALLET')
  })

  it('fails when the NGN wallet service fails', async () => {
    const { app } = buildApp({
      getNgn: async () => {
        throw new Error('ledger unavailable')
      },
    })
    const res = await get(app)
    expect(res.status).toBe(500)
  })
})
