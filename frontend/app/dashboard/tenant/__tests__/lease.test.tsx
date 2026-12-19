import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'

vi.mock('@/lib/tenantApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenantApi')>()
  return {
    ...actual,
    getTenantCurrentLease: vi.fn(),
    getPaymentSchedule: vi.fn(),
    getPaymentHistory: vi.fn(),
  }
})
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, apiFetch: vi.fn(() => new Promise(() => {})) }
})
vi.mock('@/lib/propertiesApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/propertiesApi')>()
  return { ...actual, listPublicListings: vi.fn(() => new Promise(() => {})) }
})
vi.mock('@/store/useAuthStore', () => ({
  default: vi.fn((selector?: (state: unknown) => unknown) => {
    const state = { user: { id: 'tenant-1', name: 'Ada Lovelace', email: 'ada@example.test' } }
    return selector ? selector(state) : state
  }),
}))
vi.mock('@/lib/featureFlags', () => ({ useFeatureFlag: () => false }))
vi.mock('@/components/dashboard/DashboardSidebar', () => ({ DashboardSidebar: () => null }))
vi.mock('@/components/dashboard-header', () => ({ DashboardHeader: () => null }))
vi.mock('@/components/tenant-rewards-summary-card', () => ({ TenantRewardsSummaryCard: () => null }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/tenant',
  useSearchParams: () => new URLSearchParams(),
}))

import TenantDashboard from '../page'
import { getTenantCurrentLease, getPaymentSchedule, getPaymentHistory } from '@/lib/tenantApi'

const lease = {
  dealId: 'deal-1',
  property: 'Sunrise Apartments, Unit 4B',
  location: 'Lekki, Lagos',
  monthlyPayment: 250000,
  nextPaymentDate: '2027-01-05',
  leaseEnd: '2027-12-31',
  totalPaid: 750000,
  totalOwed: 3000000,
  progress: 25,
  landlord: { name: 'Bola Ade' },
}

describe('tenant dashboard current lease (#2305)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getPaymentSchedule as Mock).mockResolvedValue({ success: true, data: { schedule: [] } })
    ;(getPaymentHistory as Mock).mockResolvedValue({ success: true, data: { payments: [] } })
  })

  it('loads the lease on mount and shows it to a tenant with an active deal', async () => {
    ;(getTenantCurrentLease as Mock).mockResolvedValue({ success: true, data: lease })

    render(<TenantDashboard />)

    expect(await screen.findByText(/Your next payment of/)).toBeInTheDocument()
    expect(getTenantCurrentLease).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('You have no active lease at the moment')).not.toBeInTheDocument()
  })

  it('shows the no-lease state when the tenant has no active deal', async () => {
    ;(getTenantCurrentLease as Mock).mockResolvedValue({ success: true, data: null })

    render(<TenantDashboard />)

    expect(await screen.findByText('You have no active lease at the moment')).toBeInTheDocument()
  })

  it('shows an error and refetches on retry', async () => {
    ;(getTenantCurrentLease as Mock)
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ success: true, data: lease })

    render(<TenantDashboard />)

    expect(await screen.findByText('Failed to load lease information')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(getTenantCurrentLease).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/Your next payment of/)).toBeInTheDocument()
  })
})
