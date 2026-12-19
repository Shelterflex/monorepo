import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api/apartmentReviews', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/apartmentReviews')>()
  return { ...actual, createApartmentReview: vi.fn(), updateApartmentReview: vi.fn() }
})

import { ApartmentReviewForm } from '../ApartmentReviewForm'
import { createApartmentReview, updateApartmentReview } from '@/lib/api/apartmentReviews'
import { ApiError } from '@/lib/apiClient'

const LISTING = '11111111-1111-4111-8111-111111111111'
const saved = {
  success: true,
  data: { id: 'r1', listingId: LISTING, rating: 4, text: 'Quiet and clean', verifiedStay: true, createdAt: '2026-12-01' },
}

function apiError(status: number, message: string, details?: Record<string, unknown>) {
  return new ApiError({ status, message, details })
}

describe('ApartmentReviewForm (#2297)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('posts a rating and text for an eligible tenant', async () => {
    ;(createApartmentReview as Mock).mockResolvedValue(saved)
    render(<ApartmentReviewForm listingId={LISTING} />)

    fireEvent.click(screen.getByRole('radio', { name: '4 stars' }))
    await userEvent.type(screen.getByLabelText('Your review'), 'Quiet and clean')
    fireEvent.click(screen.getByRole('button', { name: 'Post review' }))

    await waitFor(() =>
      expect(createApartmentReview).toHaveBeenCalledWith(LISTING, { rating: 4, text: 'Quiet and clean' }),
    )
    expect(await screen.findByText('Thanks, your review was posted.')).toBeInTheDocument()
  })

  it('validates rating and text before sending', async () => {
    render(<ApartmentReviewForm listingId={LISTING} />)
    fireEvent.click(screen.getByRole('button', { name: 'Post review' }))

    expect(await screen.findByText('Choose a rating from 1 to 5 stars')).toBeInTheDocument()
    expect(screen.getByText('Write a few words about your stay')).toBeInTheDocument()
    expect(createApartmentReview).not.toHaveBeenCalled()
  })

  it('maps server validation errors onto the fields', async () => {
    ;(createApartmentReview as Mock).mockRejectedValue(
      apiError(400, 'Invalid request data', { text: 'Review text must be plain text and cannot contain HTML' }),
    )
    render(<ApartmentReviewForm listingId={LISTING} />)

    fireEvent.click(screen.getByRole('radio', { name: '5 stars' }))
    await userEvent.type(screen.getByLabelText('Your review'), 'Great place')
    fireEvent.click(screen.getByRole('button', { name: 'Post review' }))

    expect(
      await screen.findByText('Review text must be plain text and cannot contain HTML'),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Your review')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByLabelText('Your review')).toHaveValue('Great place')
  })

  it('tells an ineligible user why they cannot review', async () => {
    ;(createApartmentReview as Mock).mockRejectedValue(
      apiError(403, 'Only a tenant with a deal or application for this listing can review it'),
    )
    render(<ApartmentReviewForm listingId={LISTING} />)

    fireEvent.click(screen.getByRole('radio', { name: '3 stars' }))
    await userEvent.type(screen.getByLabelText('Your review'), 'Hmm')
    fireEvent.click(screen.getByRole('button', { name: 'Post review' }))

    const notice = await screen.findByTestId('review-ineligible')
    expect(notice).toHaveTextContent('Only a tenant with a deal or application for this listing can review it')
  })

  it('shows the reason up front when eligibility is known', () => {
    render(
      <ApartmentReviewForm listingId={LISTING} eligibility={{ eligible: false, reason: 'You never applied here.' }} />,
    )
    expect(screen.getByTestId('review-ineligible')).toHaveTextContent('You never applied here.')
    expect(screen.queryByRole('button', { name: 'Post review' })).not.toBeInTheDocument()
  })

  it('edits the author own review', async () => {
    ;(updateApartmentReview as Mock).mockResolvedValue(saved)
    render(
      <ApartmentReviewForm listingId={LISTING} existingReview={{ id: 'r1', rating: 2, text: 'Noisy' }} />,
    )

    expect(screen.getByText('Edit your review')).toBeInTheDocument()
    expect(screen.getByLabelText('Your review')).toHaveValue('Noisy')
    fireEvent.click(screen.getByRole('radio', { name: '4 stars' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(updateApartmentReview).toHaveBeenCalledWith('r1', { rating: 4, text: 'Noisy' }))
    expect(await screen.findByText('Your review was updated.')).toBeInTheDocument()
  })
})
