import { apiPatch, apiPost } from '@/lib/apiClient'

/** Mirrors the backend limits in `schemas/apartmentReview.ts`. */
export const REVIEW_TEXT_MAX_LENGTH = 2000
export const REVIEW_RATING_MIN = 1
export const REVIEW_RATING_MAX = 5

export interface ApartmentReviewInput {
  rating: number
  text: string
}

export interface ApartmentReviewView {
  id: string
  listingId: string
  rating: number
  text: string
  verifiedStay: boolean
  createdAt: string
}

/** POST /api/apartment-reviews: only tenants with a deal or application for the listing may review. */
export async function createApartmentReview(
  listingId: string,
  input: ApartmentReviewInput,
): Promise<{ success: boolean; data: ApartmentReviewView }> {
  return apiPost('/api/apartment-reviews', { listingId, ...input }, { maxRetries: 0 })
}

/** PATCH /api/apartment-reviews/:id: the author edits their own review. */
export async function updateApartmentReview(
  reviewId: string,
  input: ApartmentReviewInput,
): Promise<{ success: boolean; data: ApartmentReviewView }> {
  return apiPatch(`/api/apartment-reviews/${encodeURIComponent(reviewId)}`, input, { maxRetries: 0 })
}

/** Client-side checks matching the server rules, keyed by field. */
export function validateReview(input: ApartmentReviewInput): Partial<Record<'rating' | 'text', string>> {
  const errors: Partial<Record<'rating' | 'text', string>> = {}
  if (!Number.isInteger(input.rating) || input.rating < REVIEW_RATING_MIN || input.rating > REVIEW_RATING_MAX) {
    errors.rating = 'Choose a rating from 1 to 5 stars'
  }
  const text = input.text.trim()
  if (!text) {
    errors.text = 'Write a few words about your stay'
  } else if (text.length > REVIEW_TEXT_MAX_LENGTH) {
    errors.text = `Reviews can be at most ${REVIEW_TEXT_MAX_LENGTH} characters`
  } else if (/[<>]/.test(text)) {
    errors.text = 'Reviews must be plain text and cannot contain < or >'
  }
  return errors
}
