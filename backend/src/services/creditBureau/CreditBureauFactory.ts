/**
 * Credit Bureau Provider Factory
 * Selects the appropriate provider based on configuration
 */

import { CreditBureauProvider } from "./CreditBureauProvider.js";
import { MockCreditBureauProvider } from "./MockCreditBureauProvider.js";
import { AppError } from "../../errors/AppError.js";
import { ErrorCode } from "../../errors/errorCodes.js";
import { logger } from "../../utils/logger.js";

/** Provider names that are recognised but have no real implementation yet. */
const UNIMPLEMENTED_PROVIDERS = new Set(["crc", "first_central"]);

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

function creditCheckUnavailable(reason: string): AppError {
  return new AppError(
    ErrorCode.SERVICE_UNAVAILABLE,
    503,
    `Credit check unavailable: ${reason}`,
  );
}

let providerInstance: CreditBureauProvider | null = null;

export function getCreditBureauProvider(): CreditBureauProvider {
  if (providerInstance) {
    return providerInstance;
  }

  const configured = (process.env.CREDIT_BUREAU_PROVIDER || "mock")
    .trim()
    .toLowerCase();

  if (configured === "mock") {
    if (isProduction()) {
      throw creditCheckUnavailable(
        "CREDIT_BUREAU_PROVIDER is unset or 'mock' in production; configure a real credit bureau provider",
      );
    }
    providerInstance = new MockCreditBureauProvider();
    logger.info("Initialized MockCreditBureauProvider");
    return providerInstance;
  }

  if (UNIMPLEMENTED_PROVIDERS.has(configured)) {
    if (isProduction()) {
      throw creditCheckUnavailable(
        `CREDIT_BUREAU_PROVIDER=${configured} has no real implementation yet; credit checks cannot run in production`,
      );
    }
    logger.warn(
      `${configured} provider not yet implemented, falling back to mock`,
    );
    providerInstance = new MockCreditBureauProvider();
    return providerInstance;
  }

  throw creditCheckUnavailable(
    `unknown CREDIT_BUREAU_PROVIDER "${configured}"; expected 'mock', 'crc' or 'first_central'`,
  );
}

export function resetProviderForTesting(): void {
  providerInstance = null;
}
