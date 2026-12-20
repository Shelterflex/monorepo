import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import React from 'react'

vi.mock('next-intl', () => ({ useLocale: () => 'en' }))

const authState = { authenticated: true }
vi.mock('@/lib/auth', () => ({
  isAuthenticated: vi.fn(async () => authState.authenticated),
}))

import { CurrencyProvider, persistDisplayCurrency, useCurrency } from '@/contexts/CurrencyContext'

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:4000'

function okResponse(body: unknown = { success: true }) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
}

function errorResponse(status: number) {
  const body = { error: { code: 'INTERNAL_ERROR', message: 'boom' } }
  return { ok: false, status, json: async () => body, text: async () => JSON.stringify(body) }
}

function patchCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')
}

describe('persistDisplayCurrency', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    authState.authenticated = true
    fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the PATCH to the configured backend URL, not the Next.js server', async () => {
    await persistDisplayCurrency('USDC')

    const calls = patchCalls(fetchMock)
    expect(calls).toHaveLength(1)
    const [url, init] = calls[0] as [string, RequestInit]
    expect(url).toBe(`${BACKEND_URL}/api/v1/user/preferences`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ displayCurrency: 'USDC' })
  })

  it('does not call the backend for a signed-out user', async () => {
    authState.authenticated = false
    await persistDisplayCurrency('USDC')
    expect(patchCalls(fetchMock)).toHaveLength(0)
  })

  it('rejects when the backend rejects the save', async () => {
    fetchMock.mockResolvedValue(errorResponse(500))
    await expect(persistDisplayCurrency('NGN')).rejects.toThrow()
  })
})

describe('CurrencyProvider setDisplayCurrency', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function Probe({ onResult }: { onResult: (r: 'ok' | 'failed') => void }) {
    const { setDisplayCurrency } = useCurrency()
    return (
      <button
        onClick={() =>
          setDisplayCurrency('USDC').then(
            () => onResult('ok'),
            () => onResult('failed'),
          )
        }
      >
        save
      </button>
    )
  }

  it('reports a failed save instead of treating it as success', async () => {
    authState.authenticated = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'PATCH' ? errorResponse(500) : okResponse())),
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onResult = vi.fn()

    render(
      <CurrencyProvider>
        <Probe onResult={onResult} />
      </CurrencyProvider>,
    )
    fireEvent.click(screen.getByText('save'))

    await waitFor(() => expect(onResult).toHaveBeenCalledWith('failed'))
    expect(consoleError).toHaveBeenCalledWith('Failed to save display currency preference', expect.anything())
  })
})
