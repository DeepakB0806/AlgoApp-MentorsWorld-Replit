// ═══════════════════════════════════════════════════════════════════════════════
// CAPITAL MANAGER  (cm-kotak-neo-v3)
// Refreshes available capital per UCC from the broker API and persists
// snapshots to broker_capital_snapshots. TE reads these instead of calling
// getLimits live.
//
// calculatePlanMargins — Distance-SPAN margin engine. Primary-broker only.
//   Reads per-index spanRate + exposureRate from index_margin_settings.
//   Long BUY : premium × lotSize × lots (no SPAN/Exposure charge).
//   Naked SELL: (atmStrike × lotSize) × (spanRate + exposureRate) × lots.
//   Hedged SELL+BUY: (|sellStrike−buyStrike| × lotSize + atmStrike × lotSize × exposureRate) × lots.
//   Expiry day: effectiveSpanRate = spanRate × expiryMultiplier (SEBI ELM).
//   UT = uptrendLegs + neutralLegs combined; DT = downtrendLegs + neutralLegs.
//   estimatedMargin = max(UT, DT).
// ═══════════════════════════════════════════════════════════════════════════════
import fs from "fs";
import path from "path";
import type { IStorage } from "./storage";
import type { BrokerConfig } from "@workspace/db";
import EL from "./kotak-api-adapter";
import {
  getTargetExpiry,
  parseStrikeSpec,
  getOTMStrike,
  getATMStrike,
  isOptionExchange,
} from "./option-symbol-builder";
import { tradingCache } from "./cache";
import { broadcast } from "./sse-hub";
import {
  getAnyConfiguredExchangeSessionStatus,
  getISTDatetimeNow,
  onMarketCalendarChange,
} from "./market-calendar";
import {
  getSFeedIndexSpotDiagnostics,
  subscribeNativeIndex,
} from "./kotak-native-feed";

const LOG = "[CAPITAL-MGR]";
const BATCH_SIZE = 10;
const BATCH_GAP_MS = 200;

// ─── extractAvailableCash ────────────────────────────────────────────────────
// Moved here from te-kotak-neo-v3.ts so TE can import from cm-kotak-neo-v3.
// Walks any nesting depth looking for the first positive cash-like field.
export function extractAvailableCash(data: unknown): number {
  if (!data || typeof data !== "object") return 0;
  const search = (obj: any, depth = 0): number => {
    if (depth > 5 || typeof obj !== "object" || obj === null) return 0;
    for (const k of [
      "cashmarginavailable", "cash_margin_available",
      "net", "Net", "NetAmount", "netAmount",
      "available_cash", "availableCash",
      "payin", "cashAvailable",
    ]) {
      if (obj[k] !== undefined) {
        const v = Number(obj[k]);
        if (!isNaN(v) && v > 0) return v;
      }
    }
    for (const v of Object.values(obj)) {
      const f = search(v, depth + 1);
      if (f > 0) return f;
    }
    return 0;
  };
  return search(data);
}

// ─── Core refresh ────────────────────────────────────────────────────────────
export async function refreshAllCapital(storage: IStorage): Promise<void> {
  try {
    const allConfigs = await storage.getBrokerConfigs();
    const allPlans = await storage.getStrategyPlans();

    // Only refresh UCCs that have at least one active or deployed plan
    const activeBrokerIds = new Set(
      allPlans
        .filter(p => p.deploymentStatus === "active" || p.deploymentStatus === "deployed")
        .map(p => p.brokerConfigId)
        .filter(Boolean) as string[],
    );

    const activeBrokers = allConfigs.filter(
      bc => bc.isConnected && bc.brokerName === "kotak_neo" && bc.ucc && activeBrokerIds.has(bc.id),
    );

    if (activeBrokers.length === 0) {
      console.log(`${LOG} No connected Kotak brokers with active/deployed plans — skipping`);
      return;
    }

    console.log(`${LOG} Refreshing capital for ${activeBrokers.length} UCC(s)`);

    for (let i = 0; i < activeBrokers.length; i += BATCH_SIZE) {
      const batch = activeBrokers.slice(i, i + BATCH_SIZE);

      await Promise.all(
        batch.map(async (bc) => {
          try {
            const limitsRes = await EL.getLimits(bc);
            const cash = limitsRes.success ? extractAvailableCash(limitsRes.data) : 0;
            await storage.upsertCapitalSnapshot({
              ucc: bc.ucc!,
              brokerName: bc.brokerName,
              brokerConfigId: bc.id,
              availableCapital: cash > 0 ? String(cash) : null,
              snapshotAt: Date.now(),
              rawResponse: limitsRes.success
                ? JSON.stringify(limitsRes.data).slice(0, 2000)
                : null,
            });
            console.log(`${LOG} UCC ${bc.ucc}: ₹${cash > 0 ? cash.toFixed(0) : "∞ (zero/failed)"}`);
          } catch (err) {
            console.warn(`${LOG} Failed for UCC ${bc.ucc}: ${err}`);
            try {
              await storage.upsertCapitalSnapshot({
                ucc: bc.ucc!,
                brokerName: bc.brokerName,
                brokerConfigId: bc.id,
                availableCapital: null,
                snapshotAt: Date.now(),
                rawResponse: null,
              });
            } catch {}
          }
        }),
      );

      if (i + BATCH_SIZE < activeBrokers.length) {
        await new Promise(r => setTimeout(r, BATCH_GAP_MS));
      }
    }

    console.log(`${LOG} Capital refresh complete`);
  } catch (err) {
    console.error(`${LOG} refreshAllCapital error: ${err}`);
  }
}

// ─── Single-UCC refresh (manual/intraday) ───────────────────────────────────
// 30s server-side debounce — returns existing snapshot if still fresh.
// Per-brokerConfigId in-flight coalescing — concurrent callers share one broker call.
const REFRESH_DEBOUNCE_MS = 30_000;
const inFlightRefresh = new Map<string, Promise<{ refreshed: boolean; snapshot: any | null; reason?: string }>>();

export async function refreshCapitalForBrokerConfig(
  storage: IStorage,
  brokerConfigId: string,
): Promise<{ refreshed: boolean; snapshot: any | null; reason?: string }> {
  const existingPromise = inFlightRefresh.get(brokerConfigId);
  if (existingPromise) return existingPromise;

  const promise = doRefreshCapitalForBrokerConfig(storage, brokerConfigId)
    .finally(() => { inFlightRefresh.delete(brokerConfigId); });
  inFlightRefresh.set(brokerConfigId, promise);
  return promise;
}

async function doRefreshCapitalForBrokerConfig(
  storage: IStorage,
  brokerConfigId: string,
): Promise<{ refreshed: boolean; snapshot: any | null; reason?: string }> {
  const bc = await storage.getBrokerConfig(brokerConfigId);
  if (!bc || !bc.ucc) {
    return { refreshed: false, snapshot: null, reason: "broker not found or missing UCC" };
  }
  if (bc.brokerName !== "kotak_neo") {
    return { refreshed: false, snapshot: null, reason: "only kotak_neo supported" };
  }
  if (!bc.isConnected) {
    const existing = await storage.getCapitalSnapshot(bc.ucc);
    return { refreshed: false, snapshot: existing ?? null, reason: "broker not connected" };
  }

  const existing = await storage.getCapitalSnapshot(bc.ucc);
  if (existing?.snapshotAt && Date.now() - Number(existing.snapshotAt) < REFRESH_DEBOUNCE_MS) {
    return { refreshed: false, snapshot: existing, reason: "debounced (snapshot < 30s old)" };
  }

  try {
    const limitsRes = await EL.getLimits(bc);
    const cash = limitsRes.success ? extractAvailableCash(limitsRes.data) : 0;
    const snap = await storage.upsertCapitalSnapshot({
      ucc: bc.ucc!,
      brokerName: bc.brokerName,
      brokerConfigId: bc.id,
      availableCapital: cash > 0 ? String(cash) : null,
      snapshotAt: Date.now(),
      rawResponse: limitsRes.success ? JSON.stringify(limitsRes.data).slice(0, 2000) : null,
    });
    console.log(`${LOG} Manual refresh UCC ${bc.ucc}: ₹${cash > 0 ? cash.toFixed(0) : "∞ (zero/failed)"}`);
    return { refreshed: true, snapshot: snap };
  } catch (err) {
    console.warn(`${LOG} Manual refresh failed for UCC ${bc.ucc}: ${err}`);
    try {
      const snap = await storage.upsertCapitalSnapshot({
        ucc: bc.ucc!,
        brokerName: bc.brokerName,
        brokerConfigId: bc.id,
        availableCapital: null,
        snapshotAt: Date.now(),
        rawResponse: null,
      });
      return { refreshed: true, snapshot: snap, reason: "broker call failed; snapshot cleared" };
    } catch {
      return { refreshed: false, snapshot: existing ?? null, reason: "broker call + persist both failed" };
    }
  }
}

// ─── Scheduler ───────────────────────────────────────────────────────────────
let capitalRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let intradayRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let intradayLastRunMs = 0;

function scheduleNextCapitalRefresh(storage: IStorage): void {
  if (capitalRefreshTimer !== null) { clearTimeout(capitalRefreshTimer); capitalRefreshTimer = null; }

  // Fire at 09:00 IST (= 03:30 UTC)
  const nowUTC = Date.now();
  const target = new Date(nowUTC);
  target.setUTCHours(3, 30, 0, 0);
  if (target.getTime() <= nowUTC) target.setUTCDate(target.getUTCDate() + 1);

  const msUntil = target.getTime() - nowUTC;
  console.log(`${LOG} Next refresh at 09:00 IST (in ${Math.round(msUntil / 60000)} min)`);

  capitalRefreshTimer = setTimeout(async () => {
    await refreshAllCapital(storage);
    scheduleNextCapitalRefresh(storage);
  }, msUntil);
}

// Intraday refresh — fires every N minutes during market hours (09:15-15:30 IST).
// N is read from settings on every tick, so admin can change without restart.
function startIntradayCapitalRefresh(storage: IStorage): void {
  if (intradayRefreshTimer !== null) clearTimeout(intradayRefreshTimer);
  let running = false;
  let runAgain = false;

  const schedule = (delayMs: number) => {
    if (intradayRefreshTimer !== null) clearTimeout(intradayRefreshTimer);
    intradayRefreshTimer = setTimeout(() => { void tick(); }, delayMs);
  };

  const tick = async () => {
    if (running) {
      runAgain = true;
      return;
    }
    running = true;
    let nextDelay = 60_000;
    try {
      const { time: istTime, date: istDate } = getISTDatetimeNow();
      const session = await getAnyConfiguredExchangeSessionStatus(storage, istTime, istDate);
      // No exchange session is open: do not wake the database every minute just
      // to read the capital-refresh setting. Unknown calendars keep the old cadence.
      if (!session.isOpen && session.known) {
        nextDelay = 10 * 60_000;
        return;
      }

      const setting = await storage.getSetting("cm_intraday_refresh_mins");
      const intervalMins = Math.max(1, parseInt(setting?.value || "5", 10) || 5);
      const intervalMs = intervalMins * 60 * 1000;

      if (!session.isOpen) return;

      if (Date.now() - intradayLastRunMs < intervalMs) return;
      intradayLastRunMs = Date.now();

      console.log(`${LOG} Intraday refresh tick (every ${intervalMins} min)`);
      await refreshAllCapital(storage);
    } catch (err) {
      console.warn(`${LOG} Intraday tick error: ${err}`);
    } finally {
      running = false;
      if (runAgain) {
        runAgain = false;
        schedule(0);
      } else {
        schedule(nextDelay);
      }
    }
  };

  onMarketCalendarChange(() => {
    if (running) runAgain = true;
    else schedule(0);
  });
  schedule(60_000);
}

export async function startCapitalManager(storage: IStorage): Promise<void> {
  try {
    await refreshAllCapital(storage);
  } catch (err) {
    console.warn(`${LOG} Startup refresh warning: ${err}`);
  }
  scheduleNextCapitalRefresh(storage);
  startIntradayCapitalRefresh(storage);
  scheduleMarginCalc(storage);
  scheduleFitCheck(storage);
}

// ═══════════════════════════════════════════════════════════════════════════════
// CAPITAL MANAGER — calculatePlanMargins  (Distance-SPAN Engine)
// Primary-only: returns immediately for non-primary broker configs.
// Rates (spanRate, exposureRate, expiryMultiplier) read per-index from
// index_margin_settings; falls back to app_settings global values.
// UT = uptrendLegs+neutralLegs; DT = downtrendLegs+neutralLegs; max(UT,DT).
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Private helpers ──────────────────────────────────────────────────────────

function cmSelectLegs(tradeParams: Record<string, any>, blockType: string): any[] {
  const legs = tradeParams[blockType];
  return Array.isArray(legs) ? legs : [];
}

function cmIsExpiryDay(targetExpiryDate: string): boolean {
  const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  return todayIST === targetExpiryDate;
}

// Local tradeParams parser — no TE import needed.
function cmParseTradeParams(plan: { tradeParams?: any }): Record<string, any> | null {
  if (!plan.tradeParams) return null;
  try {
    return typeof plan.tradeParams === "string"
      ? JSON.parse(plan.tradeParams)
      : plan.tradeParams;
  } catch {
    return null;
  }
}

// Kotak 1980 epoch → YYYY-MM-DD. Mirrors SMC [SMC-1] without importing it.
function cmParseExpiryEpoch(raw: string): string | null {
  const sec = Number(raw.trim().replace(/"/g, ""));
  if (isNaN(sec) || sec <= 946684800 || sec >= 4102444800) return null;
  const d = new Date((sec + 315_532_800) * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}


export interface CsvTokenAndPriceMap {
  parityAtmStrike: number | null;
  tokenMap: Map<string, string>;
  symbolMap: Map<string, string>;
  priceMap: Map<number, { CE?: number; PE?: number }>;
}

export type ExactScripMasterOptionPrice = {
  ticker: string;
  expiryDate: string;
  strike: number;
  optionType: "CE" | "PE";
  tradingSymbol: string;
  token: string;
  referencePrice: number;
};

export function cmGetExactScripMasterOptionPrice(
  tradingSymbol: string,
  token: string | null,
  exchange: string,
  options: { csvText?: string; todayIST?: string } = {},
): ExactScripMasterOptionPrice | null {
  const normalizedSymbol = tradingSymbol.trim().toUpperCase();
  const normalizedToken = token?.trim() || null;
  if (!normalizedSymbol) return null;

  const todayIST = options.todayIST
    ?? new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let rawCsv = options.csvText;
  if (rawCsv === undefined) {
    const normalizedExchange = exchange.toUpperCase();
    const segment = normalizedExchange === "BFO" || normalizedExchange === "BSE_FO" ? "bfo" : "nfo";
    const csvFilename = `scrip_master_${segment}_${todayIST}.csv`;
    const csvFilePath = path.resolve(process.cwd(), csvFilename);
    if (!fs.existsSync(csvFilePath)) return null;
    rawCsv = fs.readFileSync(csvFilePath, "utf-8");
  }

  const lines = rawCsv.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return null;
  const headers = lines[0].split(",").map((header) => header.trim().replace(/;$/, "").toLowerCase());
  const indexOf = (name: string) => headers.indexOf(name.toLowerCase());
  const indexes = {
    token: indexOf("pSymbol"),
    exchange: indexOf("pExchSeg"),
    ticker: indexOf("pSymbolName"),
    tradingSymbol: indexOf("pTrdSymbol"),
    optionType: indexOf("pOptionType"),
    expiry: indexOf("lExpiryDate"),
    strike: indexOf("dStrikePrice"),
    basePrice: indexOf("pScripBasePrice"),
  };
  if (Object.values(indexes).some((index) => index < 0)) return null;

  const normalizedExchange = exchange.trim().toUpperCase();
  const expectedExchange = ["BFO", "BSE_FO", "BSEFO"].includes(normalizedExchange)
    ? "bse_fo"
    : ["NFO", "NSE_FO", "NSEFO"].includes(normalizedExchange)
      ? "nse_fo"
      : EL.mapExchange(exchange).toLowerCase();
  const matches: ExactScripMasterOptionPrice[] = [];
  for (const line of lines.slice(1)) {
    const columns = line.split(",");
    const value = (index: number) => columns[index]?.trim().replace(/^"|"$/g, "") ?? "";
    if (
      (normalizedToken && value(indexes.token) !== normalizedToken)
      || value(indexes.tradingSymbol).toUpperCase() !== normalizedSymbol
      || value(indexes.exchange).toLowerCase() !== expectedExchange
    ) continue;

    const rawOptionType = value(indexes.optionType).toUpperCase();
    if (rawOptionType !== "CE" && rawOptionType !== "PE") continue;
    const expiryDate = cmParseExpiryEpoch(value(indexes.expiry));
    if (!expiryDate || expiryDate < todayIST) continue;
    const strike = Math.round(Number(value(indexes.strike)) / 100);
    const rawBasePrice = Number(value(indexes.basePrice));
    // Preserve the scaling already used by the Scrip Master parser. This remains
    // a reference price, not a live quote or a fill.
    const referencePrice = rawBasePrice / 100;
    const ticker = value(indexes.ticker).toUpperCase();
    if (
      !ticker
      || !Number.isFinite(strike)
      || strike <= 0
      || !Number.isFinite(referencePrice)
      || referencePrice <= 0
    ) continue;

    matches.push({
      ticker,
      expiryDate,
      strike,
      optionType: rawOptionType,
      tradingSymbol: value(indexes.tradingSymbol),
      token: value(indexes.token),
      referencePrice,
    });
  }

  return matches.length === 1 ? matches[0] : null;
}

// Single CSV pass (cols 1,5,6,7,18,21,58) → tokenMap + symbolMap + priceMap + parity ATM fallback.
export function cmBuildTokenAndPriceMap(
  ticker: string,
  exchange: string,
  targetExpiryDate: string,
  strikeInterval: number,
  options: { csvText?: string; todayIST?: string } = {},
): CsvTokenAndPriceMap | null {
  const MLOG = "[MARGIN-CALC]";
  const normalizedTicker = ticker.trim().toUpperCase();

  let rawCsv: string;
  if (typeof options.csvText === "string") {
    rawCsv = options.csvText;
  } else {
    const todayIST = options.todayIST ?? new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const csvFilename = `scrip_master_${exchange.toLowerCase()}_${todayIST}.csv`;
    const csvFilePath = path.resolve(process.cwd(), csvFilename);
    if (!fs.existsSync(csvFilePath)) {
      console.warn(`${MLOG} cmBuildTokenAndPriceMap: CSV not found (${csvFilename}) — run scrip sync first`);
      return null;
    }
    rawCsv = fs.readFileSync(csvFilePath, "utf-8");
  }

  const tokenMap = new Map<string, string>();
  const symbolMap = new Map<string, string>();
  const priceMap = new Map<number, { CE?: number; PE?: number }>();

  for (const line of rawCsv.split("\n")) {
    if (!line.trim()) continue;
    const cols = line.split(",");
    if (cols.length < 58) continue;

    // Exact ticker match only — prevents overlapping names such as NIFTYNXT50 matching NIFTY.
    const rowTicker = cols[4]?.trim().replace(/"/g, "").toUpperCase();
    if (rowTicker !== normalizedTicker) continue;

    const optType = cols[6]?.trim().replace(/"/g, "").toUpperCase();
    if (optType !== "CE" && optType !== "PE") continue;

    const expiryDate = cmParseExpiryEpoch(cols[17] ?? "");
    if (expiryDate !== targetExpiryDate) continue;

    const token = cols[0]?.trim().replace(/"/g, "");
    if (!token) continue;

    const tradingSymbol = cols[5]?.trim().replace(/"/g, "") || "";
    const strike = Math.round(Number(cols[20]?.trim().replace(/"/g, "")) / 100);
    if (!strike || strike <= 0) continue;

    tokenMap.set(`${strike}_${optType}`, token);
    if (tradingSymbol) symbolMap.set(`${strike}_${optType}`, tradingSymbol);

    const price = Number(cols[57]?.trim().replace(/"/g, "")) / 100;
    if (!isNaN(price) && price > 0) {
      const existing = priceMap.get(strike) ?? {};
      if (optType === "CE") existing.CE = price;
      else existing.PE = price;
      priceMap.set(strike, existing);
    }
  }

  if (tokenMap.size === 0) {
    console.warn(`${MLOG} cmBuildTokenAndPriceMap: no entries for ${normalizedTicker} ${targetExpiryDate} (${exchange})`);
    return null;
  }

  let bestStrike: number | null = null;
  let bestDiff = Infinity;
  for (const [strike, prices] of priceMap) {
    if (prices.CE === undefined || prices.PE === undefined) continue;
    const diff = Math.abs(prices.CE - prices.PE);
    if (diff < bestDiff) { bestDiff = diff; bestStrike = strike; }
  }

  let parityAtmStrike: number | null = null;
  if (bestStrike !== null) {
    parityAtmStrike = getATMStrike(bestStrike, strikeInterval);
    const pair = priceMap.get(bestStrike)!;
    console.log(
      `${MLOG} Parity candidate ATM=${parityAtmStrike} (|CE-PE|=${bestDiff.toFixed(2)}, CE=${pair.CE?.toFixed(2)}, PE=${pair.PE?.toFixed(2)}) — ${priceMap.size} priced strikes for ${targetExpiryDate}`,
    );
  } else {
    console.warn(`${MLOG} cmBuildTokenAndPriceMap: no paired CE+PE found for ${normalizedTicker} ${targetExpiryDate}`);
  }

  return { parityAtmStrike, tokenMap, symbolMap, priceMap };
}

// ─── Distance-SPAN: pair SELL legs with BUY legs, compute block margin ────────
interface LegR { strike: number; effectiveLots: number; premium: number }

function cmPairLegs(
  sells: LegR[],
  buys:  LegR[],
  atmStrike: number,
  lotSize: number,
  effectiveSpanRate: number,
  exposureRate: number,
  typeLabel: string,
  blockLabel: string,
): { riskMargin: number; buyPremium: number } {
  const MLOG = "[DISTANCE-SPAN]";
  // Sort ascending by |strike − ATM| — closest-to-ATM sell paired with closest-to-ATM buy first
  const sortedSells = [...sells].sort((a, b) => Math.abs(a.strike - atmStrike) - Math.abs(b.strike - atmStrike));
  const sortedBuys  = [...buys ].sort((a, b) => Math.abs(a.strike - atmStrike) - Math.abs(b.strike - atmStrike));
  const remS = sortedSells.map(s => s.effectiveLots);
  const remB = sortedBuys .map(b => b.effectiveLots);
  let riskMargin = 0, buyPremium = 0, si = 0, bi = 0;

  // Hedged pairs: risk = strike distance + exposure buffer. Premium tracked separately for SPAN netting.
  while (si < sortedSells.length && bi < sortedBuys.length) {
    const sell = sortedSells[si], buy = sortedBuys[bi];
    const hedgeLots = Math.min(remS[si], remB[bi]);
    const spreadRiskAndExposure = Math.abs(sell.strike - buy.strike) * lotSize + atmStrike * lotSize * exposureRate;
    const buyLegPremiumCost = buy.premium * lotSize;
    riskMargin += spreadRiskAndExposure * hedgeLots;
    buyPremium += buyLegPremiumCost * hedgeLots;
    console.log(`${MLOG} ${blockLabel} HEDGED ${typeLabel} S@${sell.strike}/B@${buy.strike} lots=${hedgeLots} risk=₹${(spreadRiskAndExposure * hedgeLots).toFixed(2)} prem=₹${(buyLegPremiumCost * hedgeLots).toFixed(2)}`);
    remS[si] -= hedgeLots; remB[bi] -= hedgeLots;
    if (remS[si] <= 0) si++;
    if (remB[bi] <= 0) bi++;
  }

  // Leftover naked sells: full SPAN + Exposure on atmStrike (pure risk, no premium)
  while (si < sortedSells.length) {
    const nakedM = atmStrike * lotSize * (effectiveSpanRate + exposureRate);
    riskMargin += nakedM * remS[si];
    console.log(`${MLOG} ${blockLabel} NAKED SELL ${typeLabel} @${sortedSells[si].strike} lots=${remS[si]} risk=₹${(nakedM * remS[si]).toFixed(2)}`);
    si++;
  }

  // Leftover long buys: premium cost only (no SPAN/Exposure, pure premium)
  while (bi < sortedBuys.length) {
    const buyM = sortedBuys[bi].premium * lotSize;
    buyPremium += buyM * remB[bi];
    console.log(`${MLOG} ${blockLabel} LONG ${typeLabel} @${sortedBuys[bi].strike} prem=₹${sortedBuys[bi].premium.toFixed(2)} lots=${remB[bi]} prem=₹${(buyM * remB[bi]).toFixed(2)}`);
    bi++;
  }

  return { riskMargin, buyPremium };
}

export type DistanceSpanBlockResult =
  | { ok: true; margin: number }
  | { ok: false; reason: string };

export type QuoteFetcher = (
  config: BrokerConfig,
  exchange: string,
  token: string,
) => Promise<{ success: boolean; ltp?: number; error?: string }>;

// ─── Distance-SPAN block ───────────────────────────────────────────────────────
// Resolves each leg against Scrip Master contracts and validates premiums strictly:
// Live LTP (EL.getQuote, 50ms gap between calls) → CSV priceMap → explicit error (no ₹150 default).
// effectiveSpanRate must already encode the expiry multiplier (applied once before calling).
export async function cmDistanceSpanBlock(
  legs: any[],
  atmStrike: number,
  strikeInterval: number,
  tokenMap: Map<string, string>,
  symbolMap: Map<string, string>,
  priceMap: Map<number, { CE?: number; PE?: number }>,
  effectiveSpanRate: number,
  exposureRate: number,
  lotSize: number,
  lotMultiplier: number,
  brokerConfig: BrokerConfig,
  exchange: string,
  blockLabel: string,
  options: { getQuoteFn?: QuoteFetcher; quoteGapMs?: number } = {},
): Promise<DistanceSpanBlockResult> {
  const MLOG = "[DISTANCE-SPAN]";
  const mappedEx = EL.mapExchange(exchange);
  const quoteFn = options.getQuoteFn ?? EL.getQuote.bind(EL);
  const quoteGapMs = options.quoteGapMs ?? 50;
  const ceSells: LegR[] = [], ceBuys: LegR[] = [], peSells: LegR[] = [], peBuys: LegR[] = [];

  for (const leg of legs) {
    const legType = String(leg?.type || "").trim().toUpperCase();
    if (legType !== "CE" && legType !== "PE") {
      return { ok: false, reason: `${blockLabel}: unsupported leg type "${leg?.type ?? ""}" (only CE and PE are supported)` };
    }
    const legAction = String(leg?.action || "SELL").trim().toUpperCase();
    if (legAction !== "BUY" && legAction !== "SELL") {
      return { ok: false, reason: `${blockLabel}: unsupported leg action "${leg?.action ?? ""}"` };
    }
    const rawLots = Number(leg?.lots ?? 1);
    if (!Number.isFinite(rawLots) || rawLots <= 0) {
      return { ok: false, reason: `${blockLabel}: invalid lot count "${leg?.lots}" for ${legType}` };
    }
    const effectiveLots = rawLots * lotMultiplier;
    const spec          = parseStrikeSpec(leg.strike || "ATM");
    const resolvedStrike = getOTMStrike(atmStrike, spec, strikeInterval, legType as "CE" | "PE");

    const contractKey = `${resolvedStrike}_${legType}`;
    const token = tokenMap.get(contractKey);
    const tradingSymbol = symbolMap.get(contractKey) || `${resolvedStrike}_${legType}`;
    if (!token) {
      return { ok: false, reason: `${blockLabel}: Scrip Master contract not found for ${resolvedStrike} ${legType}` };
    }

    // Premium: CSV priceMap → live LTP override (50ms gap) → fail explicitly (never default to ₹150)
    let premium: number | null = null;
    const csvEntry = priceMap.get(resolvedStrike);
    if (csvEntry) {
      const csvP = legType === "CE" ? csvEntry.CE : csvEntry.PE;
      if (csvP !== undefined && Number.isFinite(csvP) && csvP > 0) premium = csvP;
    }
    if (brokerConfig.isConnected && brokerConfig.accessToken) {
      try {
        if (quoteGapMs > 0) await new Promise(r => setTimeout(r, quoteGapMs));
        const qRes = await quoteFn(brokerConfig, mappedEx, token);
        if (qRes.success && qRes.ltp !== undefined && Number.isFinite(qRes.ltp) && qRes.ltp > 0 && qRes.ltp < strikeInterval * 200) {
          premium = qRes.ltp;
        }
      } catch { /* non-fatal — keep validated CSV price if present */ }
    }

    if (premium === null || !Number.isFinite(premium) || premium <= 0) {
      return { ok: false, reason: `${blockLabel}: missing or invalid premium for ${tradingSymbol} (token=${token})` };
    }

    const resolved: LegR = { strike: resolvedStrike, effectiveLots, premium };
    if (legType === "CE") { if (legAction === "SELL") ceSells.push(resolved); else ceBuys.push(resolved); }
    else                   { if (legAction === "SELL") peSells.push(resolved); else peBuys.push(resolved); }
  }

  const ce = cmPairLegs(ceSells, ceBuys, atmStrike, lotSize, effectiveSpanRate, exposureRate, "CE", blockLabel);
  const pe = cmPairLegs(peSells, peBuys, atmStrike, lotSize, effectiveSpanRate, exposureRate, "PE", blockLabel);

  // SPAN netting: index cannot move enough to cause max loss on both CE and PE simultaneously.
  // Risk = MAX(CE risk, PE risk). Buy premiums are always additive (already paid out of pocket).
  const maxRisk      = Math.max(ce.riskMargin, pe.riskMargin);
  const totalPremium = ce.buyPremium + pe.buyPremium;
  const blockTotal   = maxRisk + totalPremium;

  console.log(`${MLOG} ${blockLabel} CE(risk=₹${ce.riskMargin.toFixed(2)} prem=₹${ce.buyPremium.toFixed(2)}) PE(risk=₹${pe.riskMargin.toFixed(2)} prem=₹${pe.buyPremium.toFixed(2)})`);
  console.log(`${MLOG} ${blockLabel} NETTED → maxRisk=₹${maxRisk.toFixed(2)} + totalPrem=₹${totalPremium.toFixed(2)} = ₹${blockTotal.toFixed(2)}`);
  return { ok: true, margin: blockTotal };
}

export interface CalculatePlanMarginsOptions {
  skipPrimaryGuard?: boolean;
  csvTextByExchange?: Record<string, string>;
  getQuoteFn?: QuoteFetcher;
  quoteGapMs?: number;
  now?: number;
  targetExpiryOverride?: string;
}

// ─── calculatePlanMargins ────────────────────────────────────────────────────
export async function calculatePlanMargins(
  storage: IStorage,
  brokerConfig: BrokerConfig,
  {
    skipPrimaryGuard = false,
    csvTextByExchange,
    getQuoteFn,
    quoteGapMs,
    now,
    targetExpiryOverride,
  }: CalculatePlanMarginsOptions = {},
): Promise<void> {
  const MLOG = "[MARGIN-CALC]";
  const currentMs = now ?? Date.now();
  const todayIST = new Date(currentMs + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    // Primary-only guard — prevents runScripMasterSyncPhaseB and other multi-broker
    // paths from triggering a full recalc for every broker in parallel.
    // The scheduler and startup paths pass skipPrimaryGuard=true after selecting
    // the correct broker themselves (primary if set, connected fallback otherwise).
    if (!skipPrimaryGuard && !brokerConfig.isPrimary) {
      console.log(`${MLOG} Skipping — not primary broker (${brokerConfig.name})`);
      return;
    }

    const allPlans = await storage.getStrategyPlans();
    // Primary broker calculates margins for ALL active/deployed/paused plans across all users —
    // not just plans belonging to its own brokerConfigId.
    // autoResume is a fit-check flag only — all non-draft plans need current margin figures.
    const plansToCalc = allPlans
      .filter(p => p.deploymentStatus === "active" || p.deploymentStatus === "deployed" || p.deploymentStatus === "paused")
      .filter(p => {
        if (p.tradedStatus === "traded") {
          console.log(`${MLOG} Plan "${p.name}" — status=Traded, skipping recalculation`);
          return false;
        }
        return true;
      })
      .sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));

    if (plansToCalc.length === 0) {
      console.log(`${MLOG} No active/deployed/paused plans for broker ${brokerConfig.name}`);
      return;
    }
    console.log(`${MLOG} Calculating margins for ${plansToCalc.length} plan(s) — primary broker [all users] [DISTANCE-SPAN]`);

    for (const plan of plansToCalc) {
      try {
        // 1. Parse tradeParams (local, no TE import)
        const tradeParams = cmParseTradeParams(plan);
        if (!tradeParams) { console.warn(`${MLOG} Plan "${plan.name}" — tradeParams missing, skipping`); continue; }

        const ticker   = plan.ticker;
        const exchange = plan.exchange;
        if (!ticker || !exchange || !isOptionExchange(exchange)) {
          console.warn(`${MLOG} Plan "${plan.name}" — no ticker/exchange or non-option exchange, skipping`);
          continue;
        }

        // 2. Per-index config — single source of truth for all index-level fields (Task #220)
        const idxSetting = await storage.getIndexMarginSetting(ticker);
        if (!idxSetting) {
          console.warn(`${MLOG} Plan "${plan.name}" — no index_margin_settings row for ${ticker}, skipping`);
          continue;
        }
        const strikeInterval   = idxSetting.strikeInterval ?? 50;
        const lotSize          = idxSetting.lotSize ?? 1;
        const lotMultiplier    = plan.lotMultiplier || 1;
        const expiryDay        = idxSetting.expiryDay || "Thursday";
        const spanPct          = parseFloat(idxSetting.spanRate);
        const expPct           = parseFloat(idxSetting.exposureRate);
        const expMultParsed    = parseFloat(idxSetting.expiryMultiplier);
        const baseSpanRate     = (isNaN(spanPct)       || spanPct       <= 0) ? 0.10  : spanPct  / 100;
        const exposureRate     = (isNaN(expPct)        || expPct        <= 0) ? 0.02  : expPct   / 100;
        const expiryMultiplier = (isNaN(expMultParsed) || expMultParsed <  1) ? 1.25  : expMultParsed;
        console.log(`${MLOG} Plan "${plan.name}" — rates: span=${(baseSpanRate * 100).toFixed(1)}% exp=${(exposureRate * 100).toFixed(1)}% expMult=${expiryMultiplier} [index_margin_settings]`);

        // 3. Resolve target expiry (respects expiryWeekOffset)
        const timeLogic        = tradeParams.timeLogic as { expiryType?: string; expiryWeekOffset?: number; weeklyEndDay?: string } | undefined;
        const expiryType       = timeLogic?.expiryType || "weekly";
        const weekOffset       = timeLogic?.expiryWeekOffset || 0;
        const weeklyEndDay     = timeLogic?.weeklyEndDay;
        const targetDate       = getTargetExpiry(expiryDay, expiryType, weekOffset);
        const targetExpiryDate = targetExpiryOverride
          ?? `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, "0")}-${String(targetDate.getDate()).padStart(2, "0")}`;
        console.log(`${MLOG} Plan "${plan.name}" — expiry: ${expiryDay} ${expiryType} offset=${weekOffset} → ${targetExpiryDate}`);

        // 4. Expiry-day multiplier applied once before calling the block (SEBI ELM)
        // #277: For weekly offset-0 strategies, only apply the multiplier when the strategy's
        // weeklyEndDay matches the index expiryDay. A Monday-exit NIFTY plan should never get
        // the Tuesday-expiry multiplier. Monthly/custom/next-week paths are already correct.
        const exitDayMatchesExpiry =
          expiryType === "weekly" && weekOffset === 0 && weeklyEndDay
            ? weeklyEndDay === expiryDay
            : true;
        if (!exitDayMatchesExpiry) {
          console.log(`${MLOG} Plan "${plan.name}" — weeklyEndDay (${weeklyEndDay}) ≠ expiryDay (${expiryDay}), skipping expiry multiplier`);
        }
        const isExpiry          = exitDayMatchesExpiry && (todayIST === targetExpiryDate);
        const effectiveSpanRate = baseSpanRate * (isExpiry ? expiryMultiplier : 1);
        if (isExpiry) console.log(`${MLOG} Plan "${plan.name}" — EXPIRY DAY: spanRate ×${expiryMultiplier} → ${(effectiveSpanRate * 100).toFixed(2)}%`);

        // 5. Build token map + symbol map + price map from Scrip Master CSV
        const csvText = csvTextByExchange?.[exchange.toUpperCase()] ?? csvTextByExchange?.[exchange.toLowerCase()];
        const csvResult = cmBuildTokenAndPriceMap(ticker, exchange, targetExpiryDate, strikeInterval, { csvText, todayIST });
        if (!csvResult) {
          console.warn(`${MLOG} Plan "${plan.name}" — Scrip Master CSV data unavailable for ${ticker} ${targetExpiryDate}; skipping DB update`);
          continue;
        }
        const { parityAtmStrike, tokenMap, symbolMap, priceMap } = csvResult;

        // 6. Resolve ATM: prefer fresh SFeed index spot; otherwise use explicit Scrip Master parity fallback
        subscribeNativeIndex(ticker, brokerConfig.id);
        const sfeedDiag = getSFeedIndexSpotDiagnostics(ticker, { brokerConfigId: brokerConfig.id, now: currentMs });
        let resolvedAtmStrike: number;
        if (sfeedDiag.status === "fresh" && sfeedDiag.spot) {
          resolvedAtmStrike = getATMStrike(sfeedDiag.spot.value, strikeInterval);
          console.log(
            `${MLOG} Plan "${plan.name}" — ATM=${resolvedAtmStrike} [source=SFeed index_value=${sfeedDiag.spot.value} age=${sfeedDiag.spot.ageMs}ms, ${ticker} ${targetExpiryDate}]`,
          );
        } else if (parityAtmStrike !== null) {
          resolvedAtmStrike = parityAtmStrike;
          const reasonDetail = sfeedDiag.status === "stale" && sfeedDiag.ageMs !== null
            ? `stale (${Math.round(sfeedDiag.ageMs / 1000)}s old)`
            : sfeedDiag.status;
          console.log(
            `${MLOG} Plan "${plan.name}" — ATM=${resolvedAtmStrike} [source=ScripMaster parity fallback; SFeed ${reasonDetail}, ${ticker} ${targetExpiryDate}]`,
          );
        } else {
          console.warn(
            `${MLOG} Plan "${plan.name}" — cannot resolve ATM (SFeed ${sfeedDiag.status} and no Scrip Master parity strike for ${ticker} ${targetExpiryDate}); skipping DB update`,
          );
          continue;
        }

        // 7. Combine legs: UT = uptrendLegs+neutralLegs, DT = downtrendLegs+neutralLegs
        const utLegs = [...cmSelectLegs(tradeParams, "uptrendLegs"),   ...cmSelectLegs(tradeParams, "neutralLegs")];
        const dtLegs = [...cmSelectLegs(tradeParams, "downtrendLegs"), ...cmSelectLegs(tradeParams, "neutralLegs")];
        if (utLegs.length === 0 && dtLegs.length === 0) {
          console.warn(`${MLOG} Plan "${plan.name}" — no option legs configured; skipping DB update`);
          continue;
        }

        // 8. Distance-SPAN engine (UT then DT, sequential to respect 50ms/call API rate)
        const utResult: DistanceSpanBlockResult = utLegs.length > 0
          ? await cmDistanceSpanBlock(utLegs, resolvedAtmStrike, strikeInterval, tokenMap, symbolMap, priceMap, effectiveSpanRate, exposureRate, lotSize, lotMultiplier, brokerConfig, exchange, "UT", { getQuoteFn, quoteGapMs })
          : { ok: true, margin: 0 };
        if (!utResult.ok) {
          console.warn(`${MLOG} Plan "${plan.name}" — invalid margin inputs (${utResult.reason}); skipping DB update`);
          continue;
        }

        const dtResult: DistanceSpanBlockResult = dtLegs.length > 0
          ? await cmDistanceSpanBlock(dtLegs, resolvedAtmStrike, strikeInterval, tokenMap, symbolMap, priceMap, effectiveSpanRate, exposureRate, lotSize, lotMultiplier, brokerConfig, exchange, "DT", { getQuoteFn, quoteGapMs })
          : { ok: true, margin: 0 };
        if (!dtResult.ok) {
          console.warn(`${MLOG} Plan "${plan.name}" — invalid margin inputs (${dtResult.reason}); skipping DB update`);
          continue;
        }

        const totalMargin = Math.max(utResult.margin, dtResult.margin);
        if (!Number.isFinite(totalMargin) || totalMargin <= 0) {
          console.warn(`${MLOG} Plan "${plan.name}" — computed non-positive margin (${totalMargin}); skipping DB update`);
          continue;
        }

        console.log(`${MLOG} Plan "${plan.name}" [DISTANCE-SPAN] UT=₹${utResult.margin.toFixed(2)} DT=₹${dtResult.margin.toFixed(2)} → estimatedMargin=₹${totalMargin.toFixed(2)}`);

        // 9. Persist — only after a valid calculation; isExpiryMargin records SEBI ELM uplift
        await storage.updateStrategyPlan(plan.id, {
          estimatedMargin: String(totalMargin.toFixed(2)),
          marginCalculatedAt: new Date(currentMs).toISOString(),
          isExpiryMargin: isExpiry,
        });

      } catch (planErr: any) {
        console.error(`${MLOG} Plan "${plan.name}" — unexpected error: ${planErr.message}`);
      }
    }

    tradingCache.invalidatePlans(brokerConfig.id);
    console.log(`${MLOG} Cache invalidated for broker ${brokerConfig.name}`);
  } catch (err: any) {
    console.error(`${MLOG} calculatePlanMargins outer error: ${err.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MARGIN CALC DAILY SCHEDULER  (#247)
// Fires at `margin_calc_time` IST (default 09:12) once per day.
// Guard (source of truth): marginCalculatedAt on active/deployed plans for primary broker.
// Fast cache: "margin_calc_last_run" settings key (YYYY-MM-DD IST) — set only after verified calc.
// After calc: chains fit check 30s later ONLY as catch-up (when fit_check_time already past today).
// Primary fit-check trigger is always the scheduleFitCheck() daily timer at fit_check_time.
// Config: calling scheduleMarginCalc() re-reads setting and reschedules immediately.
// ═══════════════════════════════════════════════════════════════════════════════

let marginCalcTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

function istDateStr(): string {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function utcIsoToISTDate(isoStr: string): string {
  return new Date(new Date(isoStr).getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Data-derived guard: returns true if the primary Kotak broker's active/deployed plans
// have marginCalculatedAt matching today's IST date.
// Falls back to fast-cache settings key to avoid full plan scan on every restart.
async function isMarginsCalculatedToday(storage: IStorage): Promise<boolean> {
  const todayIST = istDateStr();

  // Fast-cache check first (O(1) — avoids full plan scan)
  const lastRun = await storage.getSetting("margin_calc_last_run").catch(() => null);
  if (lastRun?.value === todayIST) return true;

  // Data-derived: check primary broker's active/deployed plans
  const allConfigs = await storage.getBrokerConfigs().catch(() => [] as BrokerConfig[]);
  // Use primary if set, otherwise any Kotak Neo broker as reference
  const primaryBroker =
    allConfigs.find(bc => bc.isPrimary && bc.brokerName === "kotak_neo") ||
    allConfigs.find(bc => bc.brokerName === "kotak_neo");
  if (!primaryBroker) return false; // no Kotak Neo broker at all

  const allPlans = await storage.getStrategyPlans().catch(() => []);
  const plansToCheck = allPlans.filter(p =>
    p.deploymentStatus === "active" || p.deploymentStatus === "deployed" || p.deploymentStatus === "paused"
  );
  if (plansToCheck.length === 0) return false; // no non-draft plans = nothing to calc

  return plansToCheck.some(p =>
    p.marginCalculatedAt && utcIsoToISTDate(p.marginCalculatedAt) === todayIST
  );
}

async function runMarginCalcForAllBrokers(storage: IStorage, timeStr: string): Promise<void> {
  try {
    const allConfigs = await storage.getBrokerConfigs();
    // Run against one Kotak Neo broker per cycle. Prefer primary if set; fall back to
    // any connected Kotak Neo broker so the calc never silently skips when no primary is set.
    const primaryBroker =
      allConfigs.find(bc => bc.isPrimary && bc.brokerName === "kotak_neo") ||
      allConfigs.find(bc => bc.isConnected && bc.brokerName === "kotak_neo");
    if (!primaryBroker) {
      console.log(`[MARGIN-SCHED] ${timeStr} IST — no Kotak Neo broker found (none configured or connected), skipping`);
      return;
    }
    const brokerLabel = primaryBroker.isPrimary ? "primary" : "connected (no primary set)";
    console.log(`[MARGIN-SCHED] ${timeStr} IST — running calculatePlanMargins for ${brokerLabel} broker ${primaryBroker.ucc || primaryBroker.id}`);
    await calculatePlanMargins(storage, primaryBroker, { skipPrimaryGuard: true }).catch(err =>
      console.warn(`[MARGIN-SCHED] calculatePlanMargins error for ${primaryBroker.ucc}: ${err}`)
    );
  } catch (err) {
    console.error(`[MARGIN-SCHED] Daily margin calc error: ${err}`);
  }
}

async function runAndRescheduleMarginCalc(storage: IStorage): Promise<void> {
  const setting = await storage.getSetting("margin_calc_time").catch(() => null);
  const timeStr = setting?.value || "09:12";

  await runMarginCalcForAllBrokers(storage, timeStr);

  // Persist fast-cache guard ONLY if data confirms plans were actually updated today.
  // This prevents guard from being set when no primary/no connected broker existed.
  const calcRanToday = await isMarginsCalculatedToday(storage);
  if (calcRanToday) {
    await storage.setSetting("margin_calc_last_run", istDateStr()).catch(() => null);
    console.log(`[MARGIN-SCHED] Margins verified via marginCalculatedAt — guard persisted for today`);
    // #262: notify browser tabs only when plans were actually updated today
    broadcast("margin_calc_complete", { t: Date.now() });
  } else {
    console.log(`[MARGIN-SCHED] No plans updated today (no primary broker or no active plans) — scheduling tomorrow`);
  }

  // Chain: 30s after margin calc, check if fit_check_time has already passed today AND
  // fit check hasn't run yet. If fit_check_time is still in the future, do nothing —
  // the daily scheduleFitCheck() timer is the primary trigger and will fire at the right time.
  // This chain only acts as a catch-up for the case where margin calc ran but the fit-check
  // scheduler missed or the server started after fit_check_time.
  console.log(`[MARGIN-SCHED] Margin calc done — will check fit-check chain in 30s`);
  setTimeout(async () => {
    const lastFit = await storage.getSetting("fit_check_last_run").catch(() => null);
    if (lastFit?.value === istDateStr()) {
      console.log(`[MARGIN-SCHED] Fit check already ran today — skipping chain`);
      return;
    }
    // Only chain if fit_check_time is already past (otherwise the scheduler handles it)
    const fitSetting = await storage.getSetting("fit_check_time").catch(() => null);
    const fitTimeStr = fitSetting?.value || "09:15";
    const [fhh, fmm] = fitTimeStr.split(":").map(Number);
    const fitTargetIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    fitTargetIST.setUTCHours(fhh - 5, fmm - 30, 0, 0);
    const msFitUntil = fitTargetIST.getTime() - Date.now();
    if (msFitUntil > 0) {
      console.log(`[MARGIN-SCHED] ${fitTimeStr} IST still ${Math.round(msFitUntil / 60000)} min away — scheduleFitCheck() will handle it`);
      return;
    }
    // fit_check_time already past and not yet run today — chain as catch-up
    console.log(`[MARGIN-SCHED] ${fitTimeStr} IST already passed, fit check not yet run — chaining now (catch-up)`);
    await runDailyFitCheck(storage).catch(err => console.error(`[FIT-CHECK] Chain error: ${err}`));
    // #262: notify browser tabs after chained fit check
    broadcast("fit_check_complete", { t: Date.now() });
    await storage.setSetting("fit_check_last_run", istDateStr()).catch(() => null);
  }, 30 * 1000);

  // Always schedule for TOMORROW directly — never re-call scheduleMarginCalc() here.
  // Re-calling scheduleMarginCalc() would re-evaluate the past-time guard and could
  // trigger another setImmediate if plans weren't updated, causing an infinite loop.
  const [hh, mm] = timeStr.split(":").map(Number);
  const tomorrowTarget = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  tomorrowTarget.setUTCHours(hh - 5, mm - 30, 0, 0);
  tomorrowTarget.setUTCDate(tomorrowTarget.getUTCDate() + 1);
  const msUntilTomorrow = tomorrowTarget.getTime() - Date.now();
  if (marginCalcTimeoutHandle !== null) clearTimeout(marginCalcTimeoutHandle);
  marginCalcTimeoutHandle = setTimeout(() => runAndRescheduleMarginCalc(storage), msUntilTomorrow);
  console.log(`[MARGIN-SCHED] Next margin calc at ${timeStr} IST tomorrow (in ${Math.round(msUntilTomorrow / 60000)} min)`);
}

export async function scheduleMarginCalc(storage: IStorage): Promise<void> {
  if (marginCalcTimeoutHandle !== null) {
    clearTimeout(marginCalcTimeoutHandle);
    marginCalcTimeoutHandle = null;
  }

  const setting = await storage.getSetting("margin_calc_time").catch(() => null);
  const timeStr = setting?.value || "09:12";
  const [hh, mm] = timeStr.split(":").map(Number);

  const targetIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  targetIST.setUTCHours(hh - 5, mm - 30, 0, 0);
  const msUntil = targetIST.getTime() - Date.now();

  if (msUntil <= 0) {
    // Past target time today — use data-derived guard as source of truth
    if (await isMarginsCalculatedToday(storage)) {
      // Plans already have today's marginCalculatedAt — schedule for tomorrow
      targetIST.setUTCDate(targetIST.getUTCDate() + 1);
      const msUntilTomorrow = targetIST.getTime() - Date.now();
      console.log(`[MARGIN-SCHED] Already ran today — next margin calc at ${timeStr} IST tomorrow (in ${Math.round(msUntilTomorrow / 60000)} min)`);
      marginCalcTimeoutHandle = setTimeout(() => runAndRescheduleMarginCalc(storage), msUntilTomorrow);
    } else {
      // No plans updated today — startup catch-up
      console.log(`[MARGIN-SCHED] Past ${timeStr} IST — firing margin calc immediately (startup catch-up)`);
      setImmediate(() => runAndRescheduleMarginCalc(storage));
    }
  } else {
    console.log(`[MARGIN-SCHED] Scheduled daily margin calc at ${timeStr} IST (in ${Math.round(msUntil / 60000)} min)`);
    marginCalcTimeoutHandle = setTimeout(() => runAndRescheduleMarginCalc(storage), msUntil);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DAILY FIT CHECK SCHEDULER  (#247)
// Fires at `fit_check_time` IST (default 09:15) once per day.
// Guard: persisted DB key "fit_check_last_run" (YYYY-MM-DD IST).
// Also triggered as a chain 3 min after margin calc completes.
// Config: calling scheduleFitCheck() re-reads and reschedules immediately.
// ═══════════════════════════════════════════════════════════════════════════════

let fitCheckTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

async function runAndRescheduleFitCheck(storage: IStorage): Promise<void> {
  // Pre-run guard: prevent double-fire when both chain timer and scheduled timer fire on the same day
  const lastRun = await storage.getSetting("fit_check_last_run").catch(() => null);
  if (lastRun?.value === istDateStr()) {
    console.log(`[FIT-CHECK] Already ran today — skipping duplicate fire`);
    await scheduleFitCheck(storage);
    return;
  }
  try { await runDailyFitCheck(storage); } catch (err) { console.error(`[FIT-CHECK] Error: ${err}`); }
  // #262: notify browser tabs so strategy cards refresh without a page reload
  broadcast("fit_check_complete", { t: Date.now() });
  await storage.setSetting("fit_check_last_run", istDateStr()).catch(() => null);
  await scheduleFitCheck(storage);
}

export async function scheduleFitCheck(storage: IStorage): Promise<void> {
  if (fitCheckTimeoutHandle !== null) {
    clearTimeout(fitCheckTimeoutHandle);
    fitCheckTimeoutHandle = null;
  }

  const setting = await storage.getSetting("fit_check_time").catch(() => null);
  const timeStr = setting?.value || "09:15";
  const [hh, mm] = timeStr.split(":").map(Number);

  const targetIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  targetIST.setUTCHours(hh - 5, mm - 30, 0, 0);
  const msUntil = targetIST.getTime() - Date.now();

  if (msUntil <= 0) {
    // Past today's fit check time — schedule for tomorrow regardless
    // (fit check may still run today via the margin calc chain)
    const tomorrow = new Date(targetIST);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const msUntilTomorrow = tomorrow.getTime() - Date.now();
    const lastRun = await storage.getSetting("fit_check_last_run").catch(() => null);
    const alreadyRan = lastRun?.value === istDateStr();
    console.log(`[FIT-CHECK] Past ${timeStr} IST — ${alreadyRan ? "already ran today" : "not yet run today (margin chain will trigger)"} — scheduling tomorrow (in ${Math.round(msUntilTomorrow / 60000)} min)`);
    fitCheckTimeoutHandle = setTimeout(() => runAndRescheduleFitCheck(storage), msUntilTomorrow);
  } else {
    console.log(`[FIT-CHECK] Scheduled daily fit check at ${timeStr} IST (in ${Math.round(msUntil / 60000)} min)`);
    fitCheckTimeoutHandle = setTimeout(() => runAndRescheduleFitCheck(storage), msUntil);
  }
}

export async function runDailyFitCheck(storage: IStorage): Promise<void> {
  const FLOG = "[FIT-CHECK]";
  const { randomUUID } = await import("crypto");
  console.log(`${FLOG} Starting daily fit check`);

  try {
    const plans = await storage.getStrategyPlans();
    // Evaluate active/deployed plans (normal candidates) + autoResume=true paused plans (candidates for reactivation)
    const activePlans = plans.filter(p =>
      p.deploymentStatus === "active" ||
      p.deploymentStatus === "deployed" ||
      (p.deploymentStatus === "paused" && p.autoResume === true)
    );
    if (activePlans.length === 0) {
      console.log(`${FLOG} No active/deployed/autoResume-paused plans — nothing to check`);
      return;
    }

    // Group plans by UCC (multiple brokerConfigs can share the same UCC)
    const allConfigs = await storage.getBrokerConfigs();
    const configById = new Map(allConfigs.map(bc => [bc.id, bc]));

    const byUcc = new Map<string, typeof activePlans>();
    for (const plan of activePlans) {
      if (!plan.brokerConfigId) continue;
      const bc = configById.get(plan.brokerConfigId);
      if (!bc?.ucc) continue;
      if (!byUcc.has(bc.ucc)) byUcc.set(bc.ucc, []);
      byUcc.get(bc.ucc)!.push(plan);
    }

    const todayIST = istDateStr();
    const nowStr = new Date().toISOString();

    let totalFit = 0;
    let totalNotFit = 0;
    let activated = 0;
    let paused = 0;

    for (const [ucc, brokerPlans] of byUcc) {
      // Get available capital from snapshot for this UCC.
      // If no snapshot exists, treat as Infinity — plans are fit by default when capital data is unavailable,
      // preventing spurious auto-pauses due to missing snapshot (spec requirement).
      const snapshot = await storage.getCapitalSnapshot(ucc).catch(() => null);
      const snapshotValue = snapshot?.availableCapital !== null && snapshot?.availableCapital !== undefined
        ? Number(snapshot.availableCapital)
        : null;
      const availableCapital: number = snapshotValue !== null ? snapshotValue : Infinity;
      const capitalLabel = snapshotValue !== null ? `₹${availableCapital.toFixed(2)}` : "∞ (no snapshot)";

      // Sort by rank (ASC, nulls last)
      const sorted = [...brokerPlans].sort((a, b) => {
        if (a.rank === null && b.rank === null) return 0;
        if (a.rank === null) return 1;
        if (b.rank === null) return -1;
        return (a.rank ?? 0) - (b.rank ?? 0);
      });

      // Spec algorithm: iterate by rank, decrement remaining ONLY when plan fits.
      // This ensures an earlier unfit plan (margin > remaining) doesn't penalise later smaller plans.
      let remaining = availableCapital;

      for (const plan of sorted) {
        const effectiveMargin = plan.estimatedMargin !== null && plan.estimatedMargin !== undefined
          ? Number(plan.estimatedMargin)
          : null;

        let fit = false;
        let reason = "";

        if (effectiveMargin === null || effectiveMargin === 0) {
          reason = "Margin not calculated — run margin calc first";
          fit = false;
        } else if (remaining >= effectiveMargin) {
          fit = true;
          remaining -= effectiveMargin; // decrement only when fit
          reason = `Margin ₹${effectiveMargin.toFixed(2)} fits within remaining ${capitalLabel === "∞ (no snapshot)" ? "∞" : `₹${remaining.toFixed(2)} left of ${capitalLabel}`}`;
        } else {
          fit = false;
          reason = `Margin ₹${effectiveMargin.toFixed(2)} exceeds remaining ₹${remaining.toFixed(2)} of ${capitalLabel}`;
        }

        if (fit) totalFit++; else totalNotFit++;

        // Write audit row (upsert — idempotent on date+planId)
        await storage.upsertDailyStrategyFit({
          id: randomUUID(),
          date: todayIST,
          ucc,
          planId: plan.id,
          configId: plan.configId,
          rank: plan.rank ?? null,
          availableCapital: snapshotValue !== null ? String(snapshotValue) : null,
          effectiveMargin: effectiveMargin !== null ? String(effectiveMargin) : null,
          fit,
          deploymentStatus: plan.deploymentStatus,
          reason,
          calculatedAt: nowStr,
        }).catch(err => console.warn(`${FLOG} upsertDailyStrategyFit error for plan ${plan.id}: ${err}`));

        // Activate/pause only if autoResume=true
        if (!plan.autoResume) continue;

        if (fit && plan.deploymentStatus === "paused") {
          await storage.updateStrategyPlan(plan.id, {
            deploymentStatus: "active",
            autoPauseReason: null,
            autoPausedAt: null,
            updatedAt: nowStr,
          }).catch(err => console.warn(`${FLOG} Failed to activate plan ${plan.id}: ${err}`));
          console.log(`${FLOG} Activated plan "${plan.name}" (rank ${plan.rank ?? "-"}, ${reason})`);
          activated++;
        } else if (!fit && (plan.deploymentStatus === "active" || plan.deploymentStatus === "deployed")) {
          await storage.updateStrategyPlan(plan.id, {
            deploymentStatus: "paused",
            autoPauseReason: reason,
            autoPausedAt: nowStr,
            updatedAt: nowStr,
          }).catch(err => console.warn(`${FLOG} Failed to pause plan ${plan.id}: ${err}`));
          console.log(`${FLOG} Paused plan "${plan.name}" (rank ${plan.rank ?? "-"}, ${reason})`);
          paused++;
        }
      }

      console.log(`${FLOG} UCC ${ucc}: ${sorted.length} plans checked, capital=₹${availableCapital ?? "?"}`);
    }

    console.log(`${FLOG} Done — fit=${totalFit}, notFit=${totalNotFit}, activated=${activated}, paused=${paused}`);
  } catch (err: any) {
    console.error(`${FLOG} Outer error: ${err.message}`);
  }
}
