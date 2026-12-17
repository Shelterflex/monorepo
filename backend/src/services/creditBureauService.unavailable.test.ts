import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { CreditBureauService } from "./creditBureauService.js";
import {
  initCreditBureauReportStore,
  InMemoryCreditBureauReportStore,
} from "../models/creditBureauReportStore.js";
import { resetProviderForTesting } from "./creditBureau/CreditBureauFactory.js";
import { logger } from "../utils/logger.js";
import { AppError } from "../errors/AppError.js";
import { ErrorCode } from "../errors/errorCodes.js";

const TENANT_ID = "tenant-1";
const BVN = "22123456789";
const NIN = "98765432109";

describe("CreditBureauService - provider configuration", () => {
  const originalProvider = process.env.CREDIT_BUREAU_PROVIDER;
  const originalNodeEnv = process.env.NODE_ENV;
  let store: InMemoryCreditBureauReportStore;

  beforeEach(() => {
    store = new InMemoryCreditBureauReportStore();
    initCreditBureauReportStore(store);
    resetProviderForTesting();
    delete process.env.CREDIT_BUREAU_PROVIDER;
    process.env.NODE_ENV = "production";
    vi.spyOn(logger, "info").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.spyOn(logger, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetProviderForTesting();
    if (originalProvider === undefined) {
      delete process.env.CREDIT_BUREAU_PROVIDER;
    } else {
      process.env.CREDIT_BUREAU_PROVIDER = originalProvider;
    }
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("returns a clear credit-check-unavailable outcome in production when no real provider is configured", async () => {
    const service = new CreditBureauService();

    let caught: unknown;
    try {
      await service.pullReport(TENANT_ID, BVN, NIN);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe(
      ErrorCode.CREDIT_CHECK_UNAVAILABLE,
    );
    expect((caught as AppError).status).toBe(503);
    expect((caught as AppError).message).toMatch(/credit check unavailable/i);
    expect(await store.findLatestByTenantId(TENANT_ID)).toBeNull();
  });

  it("does not treat an unknown provider as a valid production configuration", async () => {
    process.env.CREDIT_BUREAU_PROVIDER = "experian";
    const service = new CreditBureauService();

    await expect(service.pullReport(TENANT_ID, BVN, NIN)).rejects.toMatchObject({
      code: ErrorCode.CREDIT_CHECK_UNAVAILABLE,
      status: 503,
    });
  });

  it("keeps working outside production with the mock provider", async () => {
    process.env.NODE_ENV = "test";
    const service = new CreditBureauService();

    const report = await service.pullReport(TENANT_ID, BVN, NIN);

    expect(report.score).toBeGreaterThanOrEqual(600);
    const cached = await store.findLatestByTenantId(TENANT_ID);
    expect(cached?.report).toEqual(report);
  });
});
