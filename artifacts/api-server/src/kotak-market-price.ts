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
