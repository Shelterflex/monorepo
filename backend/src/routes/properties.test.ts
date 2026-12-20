import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { createPropertiesRouter } from "./properties.js";
import { errorHandler } from "../middleware/errorHandler.js";
import { requestIdMiddleware } from "../middleware/requestId.js";
import { listingStore } from "../models/listingStore.js";
import { ListingStatus, type CreateListingInput } from "../models/listing.js";

function buildApp(): express.Express {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json());
  app.use("/api/v1/properties", createPropertiesRouter());
  app.use("/api/properties", createPropertiesRouter());
  app.use(errorHandler);
  return app;
}

const BASE_INPUT: CreateListingInput = {
  whistleblowerId: "wb-1",
  address: "12 Marina Road, Lagos",
  city: "Lagos",
  area: "Ikeja",
  bedrooms: 2,
  bathrooms: 2,
  annualRentNgn: 1_200_000,
  outrightPriceNgn: 15_000_000,
  installmentBasePriceNgn: 18_000_000,
  negotiatedLandlordRateNgn: 14_000_000,
  description: "Sunny 2-bed apartment",
  photos: ["https://example.com/a.jpg", "https://example.com/b.jpg", "https://example.com/c.jpg"],
};

async function seedListing(
  overrides: Partial<CreateListingInput> = {},
  approve = true,
) {
  const listing = await listingStore.create({ ...BASE_INPUT, ...overrides });
  if (approve) {
    await listingStore.moderate(
      listing.listingId,
      ListingStatus.APPROVED,
      "admin-1",
    );
  }
  return listing;
}

describe("Public properties routes (#2215)", () => {
  let app: express.Express;

  beforeEach(async () => {
    app = buildApp();
    await listingStore.clear();
  });

  describe("GET /api/properties/search", () => {
    it("returns the paginated shape propertiesApi.ts parses", async () => {
      await seedListing();

      const res = await request(app).get("/api/v1/properties/search");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.total).toBe(1);
      expect(res.body.page).toBe(1);
      expect(res.body.pageSize).toBe(20);
      expect(res.body.totalPages).toBe(1);
      expect(res.body.data).toHaveLength(1);

      const item = res.body.data[0];
      expect(item).toMatchObject({
        address: BASE_INPUT.address,
        city: "Lagos",
        area: "Ikeja",
        bedrooms: 2,
        bathrooms: 2,
        annualRentNgn: 1_200_000,
        status: ListingStatus.APPROVED,
      });
      expect(typeof item.createdAt).toBe("string");
      expect(typeof item.updatedAt).toBe("string");
    });

    it("excludes listings that are not approved", async () => {
      await seedListing({}, false); // stays pending_review
      await seedListing({ address: "9 Other Street" });

      const res = await request(app).get("/api/v1/properties/search");

      expect(res.body.total).toBe(1);
      expect(res.body.data[0].address).toBe("9 Other Street");
    });

    it("withholds private fields from the public payload", async () => {
      await seedListing();

      const res = await request(app).get("/api/v1/properties/search");
      const item = res.body.data[0];

      for (const privateField of [
        "negotiatedLandlordRateNgn",
        "reviewedBy",
        "reviewedAt",
        "rejectionReason",
        "dealId",
        "trustScore",
        "hasVerifiedInspection",
        "highlightedSnippet",
        "rank",
      ]) {
        expect(item).not.toHaveProperty(privateField);
      }
    });

    it("applies the PropertySearchFilters query parameters", async () => {
      await seedListing({ city: "Abuja", area: "Garki", bedrooms: 3 });
      await seedListing({ city: "Lagos", area: "Ikeja", bedrooms: 1 });

      const res = await request(app).get(
        "/api/v1/properties/search?city=Lagos&minBedrooms=1&maxBedrooms=2&sortBy=price_asc",
      );

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data[0].city).toBe("Lagos");
    });

    it("maps the area filter onto the listing area", async () => {
      await seedListing({ area: "Garki" });
      await seedListing({ area: "Ikeja", address: "5 Another Road" });

      const res = await request(app).get("/api/v1/properties/search?area=Garki");

      expect(res.body.total).toBe(1);
      expect(res.body.data[0].area).toBe("Garki");
    });

    it("rejects invalid query parameters with a validation error", async () => {
      const res = await request(app).get("/api/v1/properties/search?page=0");

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("GET /api/properties", () => {
    it("lists approved listings with pagination metadata", async () => {
      await seedListing();
      await seedListing({ address: "7 Second Avenue" });

      const res = await request(app).get("/api/v1/properties?page=1&pageSize=1");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.total).toBe(2);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.totalPages).toBe(2);
    });

    it("filters by listingIds and skips unapproved or unknown ids", async () => {
      const first = await seedListing();
      const second = await seedListing({ address: "21 Third Lane" });
      const pending = await seedListing({ address: "Hidden Court" }, false);

      const res = await request(app).get(
        `/api/v1/properties?listingIds=${first.listingId},${pending.listingId},missing-id,${second.listingId}`,
      );

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(2);
      expect(res.body.data.map((l: any) => l.listingId).sort()).toEqual(
        [first.listingId, second.listingId].sort(),
      );
    });

    it("paginates listingIds results", async () => {
      const first = await seedListing();
      await seedListing({ address: "8 Fourth Road" });

      const res = await request(app).get(
        `/api/v1/properties?listingIds=${first.listingId}&page=2&pageSize=1`,
      );

      // Only one approved id was requested, so page 2 is empty.
      expect(res.body.total).toBe(1);
      expect(res.body.data).toHaveLength(0);
      expect(res.body.totalPages).toBe(1);
    });

    it("rejects an empty or oversized listingIds parameter", async () => {
      const empty = await request(app).get("/api/v1/properties?listingIds=,,");
      expect(empty.status).toBe(400);

      const tooMany = await request(app).get(
        `/api/v1/properties?listingIds=${Array.from({ length: 51 }, (_, i) => `id-${i}`).join(",")}`,
      );
      expect(tooMany.status).toBe(400);
    });
  });

  it("is also mounted at /api/properties in test mode", async () => {
    await seedListing();
    const res = await request(app).get("/api/properties/search");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
  });
});
