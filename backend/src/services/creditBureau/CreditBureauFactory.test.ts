import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getCreditBureauProvider,
  resetProviderForTesting,
} from "./CreditBureauFactory.js";
import { MockCreditBureauProvider } from "./MockCreditBureauProvider.js";
import { AppError } from "../../errors/AppError.js";
import { ErrorCode } from "../../errors/errorCodes.js";
import { logger } from "../../utils/logger.js";

describe("CreditBureauFactory", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetProviderForTesting();
    delete process.env.CREDIT_BUREAU_PROVIDER;
    vi.spyOn(logger, "info").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.spyOn(logger, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    resetProviderForTesting();
  });

  describe("non-production", () => {
    it("defaults to the mock provider when CREDIT_BUREAU_PROVIDER is unset", () => {
      process.env.NODE_ENV = "development";
      const provider = getCreditBureauProvider();
      expect(provider).toBeInstanceOf(MockCreditBureauProvider);
    });

    it("uses the mock provider when explicitly configured", () => {
      process.env.NODE_ENV = "test";
      process.env.CREDIT_BUREAU_PROVIDER = "mock";
      expect(getCreditBureauProvider()).toBeInstanceOf(MockCreditBureauProvider);
    });

    it.each(["crc", "first_central"])(
      "falls back to the mock for the unimplemented %s provider with a warning",
      (value) => {
        process.env.NODE_ENV = "development";
        process.env.CREDIT_BUREAU_PROVIDER = value;
        const provider = getCreditBureauProvider();
        expect(provider).toBeInstanceOf(MockCreditBureauProvider);
        expect(logger.warn).toHaveBeenCalled();
      },
    );

    it("rejects an unknown provider value as a configuration error", () => {
      process.env.NODE_ENV = "development";
      process.env.CREDIT_BUREAU_PROVIDER = "not-a-bureau";
      expect(() => getCreditBureauProvider()).toThrow(AppError);
    });
  });

  describe("production", () => {
    beforeEach(() => {
      process.env.NODE_ENV = "production";
    });

    it("refuses to resolve the mock when CREDIT_BUREAU_PROVIDER is unset", () => {
      expect(() => getCreditBureauProvider()).toThrow(AppError);
      try {
        getCreditBureauProvider();
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).status).toBe(503);
        expect((error as AppError).code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
        expect((error as AppError).message).toContain(
          "Credit check unavailable",
        );
      }
    });

    it("refuses the mock provider explicitly", () => {
      process.env.CREDIT_BUREAU_PROVIDER = "mock";
      expect(() => getCreditBureauProvider()).toThrow(/Credit check unavailable/);
    });

    it.each(["crc", "first_central"])(
      "refuses the unimplemented %s provider instead of mocking it",
      (value) => {
        process.env.CREDIT_BUREAU_PROVIDER = value;
        expect(() => getCreditBureauProvider()).toThrow(/Credit check unavailable/);
      },
    );

    it("rejects an unknown provider value", () => {
      process.env.CREDIT_BUREAU_PROVIDER = "experian";
      expect(() => getCreditBureauProvider()).toThrow(/unknown CREDIT_BUREAU_PROVIDER/);
    });
  });

  it("caches the resolved provider until resetProviderForTesting is called", () => {
    process.env.NODE_ENV = "development";
    const first = getCreditBureauProvider();
    expect(getCreditBureauProvider()).toBe(first);
    resetProviderForTesting();
    expect(getCreditBureauProvider()).not.toBe(first);
  });
});
