export type KotakEntryStrikeInput = {
  price: number;
  source: "SFeed index spot" | "Scrip Master parity ATM";
};

export function chooseKotakEntryStrikeInput(
  freshSFeedIndexValue: number | null,
  scripMasterParityAtmStrike: number | null,
): KotakEntryStrikeInput | null {
  if (freshSFeedIndexValue != null && Number.isFinite(freshSFeedIndexValue) && freshSFeedIndexValue > 0) {
    return { price: freshSFeedIndexValue, source: "SFeed index spot" };
  }
  if (scripMasterParityAtmStrike != null && Number.isFinite(scripMasterParityAtmStrike) && scripMasterParityAtmStrike > 0) {
    return { price: scripMasterParityAtmStrike, source: "Scrip Master parity ATM" };
  }
  return null;
}

export type MarketQuoteSettingValidation =
  | { kind: "unrelated" }
  | { kind: "valid"; value: string }
  | { kind: "invalid"; error: string };

export type ScripMasterFallbackSettingValidation =
  | { kind: "unrelated" }
  | { kind: "valid"; value: string }
  | { kind: "invalid"; error: string };

export function validateMarketQuoteRetrySetting(key: string, value: string): MarketQuoteSettingValidation {
  const normalized = value.trim();
  if (key === "market_quote_rest_retry_count") {
    if (!/^\d+$/.test(normalized)) {
      return { kind: "invalid", error: "REST market quote retry attempts must be a whole number from 1 to 5" };
    }
    const count = Number(normalized);
    if (count < 1 || count > 5) {
      return { kind: "invalid", error: "REST market quote retry attempts must be a whole number from 1 to 5" };
    }
    return { kind: "valid", value: String(count) };
  }
  if (key === "market_quote_rest_retry_delay_ms") {
    if (!/^\d+$/.test(normalized)) {
      return { kind: "invalid", error: "REST market quote retry delay must be a whole number from 0 to 30000 ms" };
    }
    const delayMs = Number(normalized);
    if (delayMs < 0 || delayMs > 30_000) {
      return { kind: "invalid", error: "REST market quote retry delay must be a whole number from 0 to 30000 ms" };
    }
    return { kind: "valid", value: String(delayMs) };
  }
  return { kind: "unrelated" };
}

export function validateScripMasterFallbackRetrySetting(
  key: string,
  value: string,
): ScripMasterFallbackSettingValidation {
  const normalized = value.trim();
  if (key === "scrip_master_fallback_retry_count") {
    if (!/^\d+$/.test(normalized)) {
      return { kind: "invalid", error: "Scrip Master fallback attempts must be a whole number from 1 to 5" };
    }
    const count = Number(normalized);
    if (count < 1 || count > 5) {
      return { kind: "invalid", error: "Scrip Master fallback attempts must be a whole number from 1 to 5" };
    }
    return { kind: "valid", value: String(count) };
  }
  if (key === "scrip_master_fallback_retry_delay_ms") {
    if (!/^\d+$/.test(normalized)) {
      return { kind: "invalid", error: "Scrip Master fallback delay must be a whole number from 0 to 30000 ms" };
    }
    const delayMs = Number(normalized);
    if (delayMs > 30_000) {
      return { kind: "invalid", error: "Scrip Master fallback delay must be a whole number from 0 to 30000 ms" };
    }
    return { kind: "valid", value: String(delayMs) };
  }
  return { kind: "unrelated" };
}

export async function retryScripMasterFallbackLookup<T>(
  lookup: () => T | null,
  options: {
    retryCount: number;
    retryDelayMs: number;
    wait?: (delayMs: number) => Promise<void>;
  },
): Promise<{ value: T | null; attempts: number; lastError?: string }> {
  const retryCount = Math.min(5, Math.max(1, Math.trunc(options.retryCount)));
  const retryDelayMs = Math.min(30_000, Math.max(0, Math.trunc(options.retryDelayMs)));
  const wait = options.wait ?? ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= retryCount; attempt++) {
    try {
      const value = lookup();
      if (value != null) return { value, attempts: attempt };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < retryCount && retryDelayMs > 0) await wait(retryDelayMs);
  }

  return { value: null, attempts: retryCount, ...(lastError ? { lastError } : {}) };
}
