import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ExecutionLayer } from "../src/el-kotak-neo-v3";
import {
  chooseKotakEntryStrikeInput,
  getBufferedLimitPrice,
  resolveKotakLmtPriceSource,
  validateMarketQuoteRetrySetting,
  validateScripMasterFallbackRetrySetting,
  retryScripMasterFallbackLookup,
} from "../src/kotak-market-price";

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    statusText: `HTTP ${status}`,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as Response;
}

function makeQuoteTestLayer(responses: Response[]) {
  const layer = new ExecutionLayer() as any;
  let calls = 0;
  layer.ready = true;
  layer.getEndpoint = () => ({ endpointPath: "/quotes" });
  layer.buildHeadersForEndpoint = () => ({});
  layer.executeRelayFetch = async () => responses[calls++] ?? fakeResponse(503, {});
  return { layer, get calls() { return calls; } };
}

test("entry strike input prefers a fresh SFeed index tick over Scrip Master parity", () => {
  assert.deepEqual(chooseKotakEntryStrikeInput(26_110, 26_000), {
    price: 26_110,
    source: "SFeed index spot",
  });
});

test("entry strike input falls back to Scrip Master parity and fails closed without either source", () => {
  assert.deepEqual(chooseKotakEntryStrikeInput(null, 26_000), {
    price: 26_000,
    source: "Scrip Master parity ATM",
  });
  assert.equal(chooseKotakEntryStrikeInput(null, null), null);
  assert.equal(chooseKotakEntryStrikeInput(Number.NaN, -1), null);
});

test("shared LMT buffer applies BUY/SELL direction and rounds to Kotak tick size", () => {
  assert.equal(getBufferedLimitPrice(5.13, "BUY", 0.1), "5.25");
  assert.equal(getBufferedLimitPrice(5.13, "SELL", 0.1), "5.05");
  assert.equal(getBufferedLimitPrice(5.13, "SELL", 100), "0.05");
  assert.equal(getBufferedLimitPrice(0, "BUY", 2), "0");
});

test("LMT source selection prefers an exact SFeed quote and skips later sources", async () => {
  const calls: string[] = [];
  const result = await resolveKotakLmtPriceSource([
    { source: "SFeed option tick", lookup: async () => { calls.push("sfeed"); return { price: 125.4 }; } },
    { source: "Scrip Master reference", lookup: async () => { calls.push("scrip"); return { price: 100 }; } },
    { source: "REST market quote", lookup: async () => { calls.push("rest"); return { price: 110 }; } },
  ]);

  assert.deepEqual(result, {
    success: true,
    source: "SFeed option tick",
    basePrice: 125.4,
    details: [],
  });
  assert.deepEqual(calls, ["sfeed"]);
});

test("LMT source selection falls from unusable SFeed to exact Scrip Master reference before REST", async () => {
  const calls: string[] = [];
  const result = await resolveKotakLmtPriceSource([
    { source: "SFeed option tick", lookup: async () => { calls.push("sfeed"); return { price: 0, error: "SFeed tick stale" }; } },
    { source: "Scrip Master reference", lookup: async () => { calls.push("scrip"); return { price: 3.8, details: ["exact contract matched"] }; } },
    { source: "REST market quote", lookup: async () => { calls.push("rest"); return { price: 4.1 }; } },
  ]);

  assert.deepEqual(result, {
    success: true,
    source: "Scrip Master reference",
    basePrice: 3.8,
    details: ["SFeed tick stale", "exact contract matched"],
  });
  assert.deepEqual(calls, ["sfeed", "scrip"]);
});

test("LMT source selection uses REST after missing Scrip Master data and fails with all sources", async () => {
  const calls: string[] = [];
  const restResult = await resolveKotakLmtPriceSource([
    { source: "SFeed option tick", lookup: async () => { calls.push("sfeed"); return { error: "SFeed absent" }; } },
    { source: "Scrip Master reference", lookup: async () => { calls.push("scrip"); return { error: "Scrip Master missing" }; } },
    { source: "REST market quote", lookup: async () => { calls.push("rest"); return { price: 5.25, retryCount: 3, retryDelayMs: 1_000 }; } },
  ]);
  assert.equal(restResult.success, true);
  if (restResult.success) {
    assert.equal(restResult.source, "REST market quote");
    assert.equal(restResult.basePrice, 5.25);
    assert.deepEqual(restResult.details, ["SFeed absent", "Scrip Master missing"]);
    assert.equal(restResult.retryCount, 3);
  }
  assert.deepEqual(calls, ["sfeed", "scrip", "rest"]);

  const failed = await resolveKotakLmtPriceSource([
    { source: "SFeed option tick", lookup: async () => ({ price: Number.NaN, error: "SFeed invalid" }) },
    { source: "Scrip Master reference", lookup: async () => ({ price: -1, error: "Scrip Master invalid" }) },
    { source: "REST market quote", lookup: async () => ({ error: "REST unavailable", retryCount: 2, retryDelayMs: 250 }) },
  ]);
  assert.deepEqual(failed, {
    success: false,
    details: ["SFeed invalid", "Scrip Master invalid", "REST unavailable"],
    retryCount: 2,
    retryDelayMs: 250,
  });
});

test("protected entry and basket rollback use the shared exact-price resolver before buffered LMT placement", () => {
  const teSource = readFileSync(new URL("../src/te-kotak-neo-v3.ts", import.meta.url), "utf8");
  const protectedStart = teSource.indexOf("// 🔒 LOCKED BLOCK START — Invariant [5]:");
  const protectedEnd = teSource.indexOf("// 🔒 LOCKED BLOCK END", protectedStart);
  assert.ok(protectedStart >= 0 && protectedEnd > protectedStart, "Invariant [5] block should be present");
  const protectedBlock = teSource.slice(protectedStart, protectedEnd);

  const entryStart = protectedBlock.indexOf("let basePriceForLimit");
  const entryEnd = protectedBlock.indexOf("const orderResult = await EL.placeOrder", entryStart);
  const entryPricing = protectedBlock.slice(entryStart, entryEnd);
  assert.match(entryPricing, /if \(isOptionExchange\(ctx\.exchange\) && resolved\.priceMode === "LMT"\)/);
  assert.match(entryPricing, /getKotakLmtPriceBase\(storage, brokerConfig, ctx\.exchange, resolved\.tradingSymbol\)/);
  assert.match(entryPricing, /getBufferedLimitPrice\(basePriceForLimit, leg\.action, bufferPoints\)/);
  assert.match(entryPricing, /No valid exact-contract LMT price for/);
  assert.match(protectedBlock.slice(entryEnd), /priceType: mapPriceType\(resolved\.priceMode\)/);

  const rollbackStart = protectedBlock.indexOf("let rbBasePriceForLimit");
  const rollbackEnd = protectedBlock.indexOf("const rbResult = await EL.placeOrder", rollbackStart);
  const rollbackPricing = protectedBlock.slice(rollbackStart, rollbackEnd);
  assert.match(rollbackPricing, /if \(isOptionExchange\(ctx\.exchange\) && rbPriceMode === "LMT"\)/);
  assert.match(rollbackPricing, /getKotakLmtPriceBase\(storage, brokerConfig, ctx\.exchange, landed\.tradingSymbol\)/);
  assert.match(rollbackPricing, /getBufferedLimitPrice\(rbBasePriceForLimit, reverseAction, rbBufferPoints\)/);
  assert.match(rollbackPricing, /no rollback order was sent/);
  assert.match(protectedBlock.slice(rollbackEnd), /priceType: mapPriceType\(rbPriceMode\)/);
});

test("market quote retry settings validate bounded integer values", () => {
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_count", "3"), {
    kind: "valid",
    value: "3",
  });
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_count", "0").kind, "invalid");
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_count", "6").kind, "invalid");
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_count", "1.5").kind, "invalid");
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_delay_ms", "0"), {
    kind: "valid",
    value: "0",
  });
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_delay_ms", "30000").kind, "valid");
  assert.deepEqual(validateMarketQuoteRetrySetting("market_quote_rest_retry_delay_ms", "30001").kind, "invalid");
  assert.deepEqual(validateMarketQuoteRetrySetting("unrelated_setting", "abc"), { kind: "unrelated" });
});

test("Scrip Master fallback retry settings validate bounded integer values", () => {
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_count", "3"), {
    kind: "valid",
    value: "3",
  });
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_count", "0").kind, "invalid");
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_count", "6").kind, "invalid");
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_count", "1.5").kind, "invalid");
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_delay_ms", "0"), {
    kind: "valid",
    value: "0",
  });
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_delay_ms", "30000").kind, "valid");
  assert.deepEqual(validateScripMasterFallbackRetrySetting("scrip_master_fallback_retry_delay_ms", "30001").kind, "invalid");
  assert.deepEqual(validateScripMasterFallbackRetrySetting("unrelated_setting", "abc"), { kind: "unrelated" });
});

test("Scrip Master fallback retries local lookup and waits only between failed attempts", async () => {
  let calls = 0;
  const waits: number[] = [];
  const result = await retryScripMasterFallbackLookup(
    () => (++calls < 3 ? null : { parityAtmStrike: 25_200 }),
    {
      retryCount: 4,
      retryDelayMs: 50,
      wait: async (delayMs) => { waits.push(delayMs); },
    },
  );

  assert.deepEqual(result, { value: { parityAtmStrike: 25_200 }, attempts: 3 });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [50, 50]);
});

test("Scrip Master fallback reports exhaustion and the last local lookup error", async () => {
  let calls = 0;
  const result = await retryScripMasterFallbackLookup(
    () => {
      calls++;
      throw new Error("temporary Scrip Master read failure");
    },
    {
      retryCount: 2,
      retryDelayMs: 0,
      wait: async () => {},
    },
  );

  assert.equal(result.value, null);
  assert.equal(result.attempts, 2);
  assert.equal(result.lastError, "temporary Scrip Master read failure");
  assert.equal(calls, 2);
});

test("Current v3 preflight uses exact Scrip Master contracts and logs fallback outcomes", () => {
  const source = readFileSync(new URL("../src/te-kotak-neo-v3.ts", import.meta.url), "utf8");
  assert.match(source, /storage\.getSetting\("scrip_master_fallback_retry_count"\)/);
  assert.match(source, /getNearestScripMasterExpiry\(ticker, targetExpiryDate\)/);
  assert.match(source, /cmBuildTokenAndPriceMap\(\s*ticker,\s*exchange,\s*expiry/);
  assert.match(source, /const cacheKey = `\$\{ctx\.ticker\}_\$\{expiryDateStr\}_\$\{targetStrike\}_\$\{leg\.type\}`/);
  assert.match(source, /Scrip Master fallback resolved ATM .*?after \$\{scripMasterAttempts\} attempt\(s\).*?exact option LMT price still requires a REST quote/);
  assert.match(source, /Entry held: SFeed index spot is .*?Scrip Master parity fallback failed after \$\{scripMasterAttempts\} attempt\(s\)/);
  assert.match(source, /storage\.getSetting\("market_quote_rest_retry_count"\)/);
  assert.match(source, /EL\.getQuote\(brokerConfig, exchange, token, \{ retryCount, retryDelayMs \}\)/);
});

test("REST quote retries use the configured market-quote attempt count without live broker access", async () => {
  const mock = makeQuoteTestLayer([
    fakeResponse(503, { error: "temporary" }),
    fakeResponse(502, { error: "temporary" }),
    fakeResponse(200, { data: { ltp: 123.45 } }),
  ]);
  const result = await mock.layer.getQuote(
    { baseUrl: "https://kotak.example.test" },
    "nse_fo",
    "12345",
    { retryCount: 3, retryDelayMs: 0 },
  );

  assert.equal(result.success, true);
  assert.equal(result.ltp, 123.45);
  assert.equal(mock.calls, 3);
});

test("REST quote stops immediately on authentication failures", async () => {
  const mock = makeQuoteTestLayer([fakeResponse(401, { error: "unauthorized" })]);
  const result = await mock.layer.getQuote(
    { baseUrl: "https://kotak.example.test" },
    "nse_fo",
    "12345",
    { retryCount: 5, retryDelayMs: 0 },
  );

  assert.equal(result.success, false);
  assert.match(result.error || "", /API auth error: 401/);
  assert.equal(mock.calls, 1);
});

test("REST quote retries non-positive LTP responses and reports attempts exhausted", async () => {
  const mock = makeQuoteTestLayer([fakeResponse(200, { ltp: 0 }), fakeResponse(200, { ltp: 0 })]);
  const result = await mock.layer.getQuote(
    { baseUrl: "https://kotak.example.test" },
    "nse_fo",
    "12345",
    { retryCount: 2, retryDelayMs: 0 },
  );

  assert.equal(result.success, false);
  assert.match(result.error || "", /after 2 attempt/);
  assert.equal(mock.calls, 2);
});
