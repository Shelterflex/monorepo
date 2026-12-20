/**
 * Public property list and search routes (#2215).
 *
 * Serves the shapes frontend/lib/propertiesApi.ts parses:
 *   GET /api/properties          — list public listings (?listingIds=, page, pageSize)
 *   GET /api/properties/search   — search public listings (PropertySearchFilters)
 *
 * Only APPROVED listings are returned, and only publicly visible fields —
 * negotiated rates, review metadata, deal links and trust scores stay private.
 */

import { Router, Request, Response } from 'express'
import { listingStore } from '../models/listingStore.js'
import { Listing, ListingStatus, type ListingFilters } from '../models/listing.js'
import {
  publicPropertySearchSchema,
  propertyListQuerySchema,
  MAX_PROPERTY_LOOKUP_IDS,
} from '../schemas/listing.js'
import { AppError } from '../errors/AppError.js'
import { ErrorCode } from '../errors/errorCodes.js'

const router = Router()

/** The subset of a listing that is safe to expose publicly. */
function toPublicListing(listing: Listing) {
  return {
    listingId: listing.listingId,
    whistleblowerId: listing.whistleblowerId,
    address: listing.address,
    city: listing.city,
    area: listing.area,
    bedrooms: listing.bedrooms,
    bathrooms: listing.bathrooms,
    annualRentNgn: listing.annualRentNgn,
    outrightPriceNgn: listing.outrightPriceNgn,
    installmentBasePriceNgn: listing.installmentBasePriceNgn,
    hasApprovedInspection: listing.hasVerifiedInspection === true,
    description: listing.description,
    photos: listing.photos,
    status: listing.status,
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
  }
}

function paginatedResponse(
  listings: Listing[],
  total: number,
  page: number,
  pageSize: number,
) {
  return {
    success: true,
    data: listings.map(toPublicListing),
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  }
}

function toStoreFilters(filters: {
  city?: string
  area?: string
  minBedrooms?: number
  maxBedrooms?: number
  minBathrooms?: number
  maxBathrooms?: number
  minAnnualRent?: number
  maxAnnualRent?: number
  query?: string
  sortBy?: ListingFilters['sortBy']
  page: number
  pageSize: number
}): ListingFilters {
  return {
    status: ListingStatus.APPROVED,
    city: filters.city,
    // The store's `lga` filter matches the listing's `area` column.
    lga: filters.area,
    minBedrooms: filters.minBedrooms,
    maxBedrooms: filters.maxBedrooms,
    minBathrooms: filters.minBathrooms,
    maxBathrooms: filters.maxBathrooms,
    minAnnualRent: filters.minAnnualRent,
    maxAnnualRent: filters.maxAnnualRent,
    query: filters.query,
    sortBy: filters.sortBy,
    page: filters.page,
    pageSize: filters.pageSize,
  }
}

async function searchPublicProperties(filters: ListingFilters) {
  const result = await listingStore.search(filters)
  return paginatedResponse(
    result.listings as Listing[],
    result.total,
    result.page,
    result.pageSize,
  )
}

function parseQuery<T>(schema: { parse: (value: unknown) => T }, req: Request): T {
  try {
    return schema.parse(req.query)
  } catch (error) {
    if (error instanceof Error && error.name === 'ZodError') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 400, error.message)
    }
    throw error
  }
}

/**
 * GET /api/properties/search
 * Search approved listings with the filters propertiesApi.ts sends.
 */
router.get('/search', async (req: Request, res: Response, next) => {
  try {
    const filters = parseQuery(publicPropertySearchSchema, req)
    const result = await searchPublicProperties(toStoreFilters(filters))
    res.json(result)
  } catch (error) {
    next(error)
  }
})

/**
 * GET /api/properties
 * List approved listings. `listingIds` (comma-separated, max
 * MAX_PROPERTY_LOOKUP_IDS) restricts the result to those ids; without it the
 * route behaves like the search endpoint.
 */
router.get('/', async (req: Request, res: Response, next) => {
  try {
    const filters = parseQuery(propertyListQuerySchema, req)

    if (filters.listingIds !== undefined) {
      const ids = [
        ...new Set(
          filters.listingIds
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ),
      ]
      if (ids.length === 0) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 400, 'listingIds is empty')
      }
      if (ids.length > MAX_PROPERTY_LOOKUP_IDS) {
        throw new AppError(
          ErrorCode.VALIDATION_ERROR,
          400,
          `listingIds accepts at most ${MAX_PROPERTY_LOOKUP_IDS} ids`,
        )
      }

      const found = await Promise.all(ids.map((id) => listingStore.getById(id)))
      const approved = found.filter(
        (listing): listing is Listing =>
          listing !== null && listing.status === ListingStatus.APPROVED,
      )

      const start = (filters.page - 1) * filters.pageSize
      res.json(
        paginatedResponse(
          approved.slice(start, start + filters.pageSize),
          approved.length,
          filters.page,
          filters.pageSize,
        ),
      )
      return
    }

    const result = await searchPublicProperties(toStoreFilters(filters))
    res.json(result)
  } catch (error) {
    next(error)
  }
})

export function createPropertiesRouter(): Router {
  return router
}
