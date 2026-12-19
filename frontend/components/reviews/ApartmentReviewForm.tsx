'use client'

import { useState, type FormEvent } from 'react'
import { Star } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { ApiError } from '@/lib/apiClient'
import {
  createApartmentReview,
  updateApartmentReview,
  validateReview,
  REVIEW_TEXT_MAX_LENGTH,
  type ApartmentReviewView,
} from '@/lib/api/apartmentReviews'

type Field = 'rating' | 'text'

export interface ReviewEligibility {
  eligible: boolean
  /** Shown to the user when they cannot review. */
  reason?: string
}

export interface ApartmentReviewFormProps {
  listingId: string
  /** The author's existing review: the form opens in edit mode. */
  existingReview?: Pick<ApartmentReviewView, 'id' | 'rating' | 'text'>
  /** When known up front, an ineligible user sees why instead of the form. */
  eligibility?: ReviewEligibility
  onSaved?: (review: ApartmentReviewView) => void
}

const INELIGIBLE_DEFAULT =
  'Only tenants who have applied for or rented this apartment can review it.'

/** Write or edit an apartment review (#2297). */
export function ApartmentReviewForm({
  listingId,
  existingReview,
  eligibility,
  onSaved,
}: ApartmentReviewFormProps) {
  const isEdit = Boolean(existingReview)
  const [rating, setRating] = useState(existingReview?.rating ?? 0)
  const [text, setText] = useState(existingReview?.text ?? '')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [ineligibleReason, setIneligibleReason] = useState<string | null>(
    eligibility && !eligibility.eligible ? (eligibility.reason ?? INELIGIBLE_DEFAULT) : null,
  )
  const [submitting, setSubmitting] = useState(false)
  const [saved, setSaved] = useState(false)

  if (ineligibleReason) {
    return (
      <Card className="border-3 border-foreground p-6" role="status" data-testid="review-ineligible">
        <h2 className="text-lg font-bold">You can&apos;t review this apartment</h2>
        <p className="mt-2 text-sm text-muted-foreground">{ineligibleReason}</p>
      </Card>
    )
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setFormError(null)
    setSaved(false)
    const input = { rating, text: text.trim() }
    const clientErrors = validateReview(input)
    setFieldErrors(clientErrors)
    if (Object.keys(clientErrors).length > 0) return

    setSubmitting(true)
    try {
      const res = existingReview
        ? await updateApartmentReview(existingReview.id, input)
        : await createApartmentReview(listingId, input)
      setSaved(true)
      onSaved?.(res.data)
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setIneligibleReason(err.message || INELIGIBLE_DEFAULT)
      } else if (err instanceof ApiError && err.details) {
        // Server validation errors arrive as { field: message }; map them onto the form.
        const mapped: Partial<Record<Field, string>> = {}
        for (const [key, value] of Object.entries(err.details)) {
          if ((key === 'rating' || key === 'text') && typeof value === 'string') mapped[key] = value
        }
        setFieldErrors(mapped)
        setFormError(Object.keys(mapped).length > 0 ? 'Please fix the errors below.' : err.message)
      } else {
        setFormError(err instanceof Error && err.message ? err.message : 'Could not save your review. Please try again.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Card className="border-3 border-foreground p-6">
      <form onSubmit={handleSubmit} noValidate aria-labelledby="review-form-title">
        <h2 id="review-form-title" className="text-lg font-bold">
          {isEdit ? 'Edit your review' : 'Write a review'}
        </h2>

        <fieldset className="mt-4" aria-describedby={fieldErrors.rating ? 'review-rating-error' : undefined}>
          <legend className="text-sm font-bold">Rating</legend>
          <div className="mt-2 flex gap-1" role="radiogroup" aria-label="Rating">
            {[1, 2, 3, 4, 5].map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={rating === value}
                aria-label={`${value} star${value === 1 ? '' : 's'}`}
                onClick={() => {
                  setRating(value)
                  setFieldErrors((prev) => ({ ...prev, rating: undefined }))
                }}
                className="p-1"
              >
                <Star
                  aria-hidden="true"
                  className={`h-6 w-6 ${value <= rating ? 'fill-primary text-foreground' : 'text-muted-foreground'}`}
                />
              </button>
            ))}
          </div>
          {fieldErrors.rating && (
            <p id="review-rating-error" className="mt-1 text-sm text-destructive">
              {fieldErrors.rating}
            </p>
          )}
        </fieldset>

        <div className="mt-4">
          <label htmlFor="review-text" className="text-sm font-bold">
            Your review
          </label>
          <textarea
            id="review-text"
            value={text}
            maxLength={REVIEW_TEXT_MAX_LENGTH}
            onChange={(e) => {
              setText(e.target.value)
              setFieldErrors((prev) => ({ ...prev, text: undefined }))
            }}
            aria-invalid={Boolean(fieldErrors.text)}
            aria-describedby={fieldErrors.text ? 'review-text-error' : 'review-text-count'}
            rows={5}
            className="mt-2 w-full border-2 border-foreground p-2"
          />
          <p id="review-text-count" className="text-xs text-muted-foreground">
            {text.length}/{REVIEW_TEXT_MAX_LENGTH}
          </p>
          {fieldErrors.text && (
            <p id="review-text-error" className="mt-1 text-sm text-destructive">
              {fieldErrors.text}
            </p>
          )}
        </div>

        {formError && (
          <p role="alert" className="mt-4 text-sm font-bold text-destructive">
            {formError}
          </p>
        )}
        {saved && (
          <p role="status" className="mt-4 text-sm font-bold">
            {isEdit ? 'Your review was updated.' : 'Thanks, your review was posted.'}
          </p>
        )}

        <Button type="submit" disabled={submitting} className="mt-4 border-3 border-foreground font-bold">
          {submitting ? 'Saving…' : isEdit ? 'Save changes' : 'Post review'}
        </Button>
      </form>
    </Card>
  )
}
