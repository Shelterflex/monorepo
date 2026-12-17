import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  CreditBureauConfigurationError,
  getCreditBureauProvider,
  resetProviderForTesting,
} from "./CreditBureauFactory.js";
import { MockCreditBureauProvider } from "./MockCreditBureauProvider.js";
import { logger } from "../../utils/logger.js";

describe("CreditBureauFactory", () => {
  const originalProvider = process.env.CREDIT_BUREAU_PROVIDER;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    resetProviderForTesting();
    delete process.env.CREDIT_BUREAU_PROVIDER;
    process.env.NODE_ENV = "development";
    vi.spyOn(logger, "info").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});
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

  describe("outside production", () => {
    it("defaults to the mock provider when the variable is unset", () => {
      expect(getCreditBureauProvider()).toBeInstanceOf(MockCreditBureauProvider);
    });

    it.each(["mock", " MOCK ", "crc", "first_central"])(
      "resolves %j to the mock provider",
      (value) => {
        process.env.CREDIT_BUREAU_PROVIDER = value;
        expect(getCreditBureauProvider()).toBeInstanceOf(MockCreditBureauProvider);
      },
    );

    it("warns when an unimplemented placeholder provider falls back to the mock", () => {
      process.env.CREDIT_BUREAU_PROVIDER = "crc";
      getCreditBureauProvider();
      expect(logger.warn).toHaveBeenCalled();
    });

    it("treats an unknown provider value as a configuration error", () => {
      process.env.CREDIT_BUREAU_PROVIDER = "experian";
      expect(() => getCreditBureauProvider()).toThrow(
        CreditBureauConfigurationError,
      );
    });
  });

  describe("in production", () => {
    beforeEach(() => {
      process.env.NODE_ENV = "production";
    });

    it("refuses to resolve a provider when the variable is unset", () => {
      expect(() => getCreditBureauProvider()).toThrow(
        CreditBureauConfigurationError,
      );
    });

    it.each(["mock", "crc", "first_central", "experian", "banana"])(
      "refuses %j instead of falling back to the mock",
      (value) => {
        process.env.CREDIT_BUREAU_PROVIDER = value;
        expect(() => getCreditBureauProvider()).toThrow(
          CreditBureauConfigurationError,
        );
      },
    );
  });

  describe("provider cache", () => {
    it("re-resolves after resetProviderForTesting when the environment changes", () => {
      expect(getCreditBureauProvider()).toBeInstanceOf(MockCreditBureauProvider);

      process.env.NODE_ENV = "production";
      expect(() => getCreditBureauProvider()).toThrow(
        CreditBureauConfigurationError,
      );

      resetProviderForTesting();
      expect(() => getCreditBureauProvider()).toThrow(
        CreditBureauConfigurationError,
      );
    });
  });
});
