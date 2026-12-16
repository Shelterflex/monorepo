import express from 'express'
import request from 'supertest'
import { createWalletBalanceRouter } from './walletBalance.js'

describe('GET /api/wallet/balance', () => {
  it('returns combined NGN and chain balances when chain is available', async () => {
    const app = express()
    app.use((req, _res, next) => {
      ;(req as express.Request & { user?: { id: string } }).user = { id: 'user-1' }
      next()
    })
    const ngnService = {
      getBalance: async () => ({ available: 5000, held: 1000, total: 6000 }),
    } as never
    const chainFetcher = async () => [
      { currency: 'USDC' as const, available: 25, held: 0, total: 25 },
    ]
    app.use('/api/wallet', createWalletBalanceRouter(ngnService, chainFetcher))

    const res = await request(app).get('/api/wallet/balance')
    expect(res.status).toBe(200)
    expect(res.body.chainStatus).toBe('ok')
    expect(res.body.balances).toEqual([
      { currency: 'NGN', available: 5000, held: 1000, total: 6000 },
      { currency: 'USDC', available: 25, held: 0, total: 25 },
    ])
  })

  it('still returns NGN balance with chainStatus=unavailable when chain fails', async () => {
    const app = express()
    app.use((req, _res, next) => {
      ;(req as express.Request & { user?: { id: string } }).user = { id: 'user-1' }
      next()
    })
    const ngnService = {
      getBalance: async () => ({ available: 5000, held: 0, total: 5000 }),
    } as never
    const chainFetcher = async () => {
      throw new Error('Soroban RPC timeout')
    }
    app.use('/api/wallet', createWalletBalanceRouter(ngnService, chainFetcher))

    const res = await request(app).get('/api/wallet/balance')
    expect(res.status).toBe(200)
    expect(res.body.chainStatus).toBe('unavailable')
    expect(res.body.balances).toEqual([
      { currency: 'NGN', available: 5000, held: 0, total: 5000 },
    ])
  })
})
