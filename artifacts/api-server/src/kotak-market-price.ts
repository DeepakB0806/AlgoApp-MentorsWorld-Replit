export type KotakEntryStrikeInput = {
  price: number;
  source: "SFeed index spot" | "Scrip Master parity ATM";
};

export type KotakLmtPriceSource = "SFeed option tick" | "Scrip Master reference" | "REST market quote";

export type KotakLmtPriceCandidate = {
  price?: number;
  details?: string[];
  error?: string;
  retryCount?: number;
  retryDelayMs?: number;
};

export function getBufferedLimitPrice(currentPrice: number, action: string, bufferPoints: number): string {
  if (!currentPrice || currentPrice <= 0) return "0";
  const rawPrice = action.toUpperCase() === "BUY"
    ? currentPrice + bufferPoints
    : Math.max(0.05, currentPrice - bufferPoints);
  const roundedPrice = Math.round(rawPrice * 20) / 20;
  return roundedPrice.toFixed(2);
}

export async function resolveKotakLmtPriceSource(
  lookups: Array<{ source: KotakLmtPriceSource; lookup: () => Promise<KotakLmtPriceCandidate> }>,
): Promise<
  | { success: true; source: KotakLmtPriceSource; basePrice: number; details: string[]; retryCount?: number; retryDelayMs?: number }
  | { success: false; details: string[]; retryCount?: number; retryDelayMs?: number }
> {
  const failures: string[] = [];
  for (const { source, lookup } of lookups) {
    let candidate: KotakLmtPriceCandidate;
    try {
      candidate = await lookup();
    } catch (error) {
      failures.push(`${source} lookup failed: ${error instanceof Error ? error.message : "unknown error"}`);
      continue;
    }

    if (Number.isFinite(candidate.price) && (candidate.price ?? 0) > 0) {
      return {
        success: true,
        source,
        basePrice: candidate.price!,
        details: [...failures, ...(candidate.details ?? [])],
        ...(candidate.retryCount === undefined ? {} : { retryCount: candidate.retryCount }),
        ...(candidate.retryDelayMs === undefined ? {} : { retryDelayMs: candidate.retryDelayMs }),
      };
    }

    failures.push(candidate.error || `${source} returned no valid positive price.`);
    if (candidate.retryCount !== undefined) {
      return { success: false, details: failures, retryCount: candidate.retryCount, retryDelayMs: candidate.retryDelayMs };
    }
  }
  return { success: false, details: failures };
}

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
