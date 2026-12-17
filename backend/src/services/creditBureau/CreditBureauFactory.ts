/**
 * Credit Bureau Provider Factory
 * Selects the appropriate provider based on configuration
 */

import { CreditBureauProvider } from "./CreditBureauProvider.js";
import { MockCreditBureauProvider } from "./MockCreditBureauProvider.js";
import { logger } from "../../utils/logger.js";

export class CreditBureauConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreditBureauConfigurationError";
  }
}

const KNOWN_PROVIDERS = ["mock", "crc", "first_central"] as const;
type KnownProvider = (typeof KNOWN_PROVIDERS)[number];

/**
 * Providers with a real integration implemented. Add a name here only once its
 * provider class exists; until then it is a placeholder that must not be used
 * in production.
 */
const IMPLEMENTED_PROVIDERS: readonly string[] = [];

let providerInstance: CreditBureauProvider | null = null;
let providerInstanceKey: string | null = null;

function resolveProviderConfig(): {
  provider: KnownProvider;
  production: boolean;
} {
  const raw = (process.env.CREDIT_BUREAU_PROVIDER ?? "").trim();
  const production = process.env.NODE_ENV === "production";
  const name = (raw || "mock").toLowerCase();

  if (!(KNOWN_PROVIDERS as readonly string[]).includes(name)) {
    throw new CreditBureauConfigurationError(
      `Unknown CREDIT_BUREAU_PROVIDER "${raw}". Valid values: ${KNOWN_PROVIDERS.join(", ")}.`,
    );
  }

  const provider = name as KnownProvider;
  if (production && !IMPLEMENTED_PROVIDERS.includes(provider)) {
    throw new CreditBureauConfigurationError(
      provider === "mock"
        ? "CREDIT_BUREAU_PROVIDER resolves to the mock provider; production requires a real credit bureau provider."
        : `CREDIT_BUREAU_PROVIDER "${provider}" is not implemented; production requires a real credit bureau provider.`,
    );
  }

  return { provider, production };
}

export function getCreditBureauProvider(): CreditBureauProvider {
  const { provider, production } = resolveProviderConfig();
  const key = `${production ? "production" : "non-production"}:${provider}`;
  if (providerInstance && providerInstanceKey === key) {
    return providerInstance;
  }

  if (provider !== "mock") {
    logger.warn(
      `Credit bureau provider "${provider}" is not yet implemented, falling back to mock outside production`,
    );
  }

  providerInstance = new MockCreditBureauProvider();
  providerInstanceKey = key;
  logger.info("Initialized MockCreditBureauProvider");
  return providerInstance;
}

export function resetProviderForTesting(): void {
  providerInstance = null;
  providerInstanceKey = null;
}
