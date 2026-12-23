import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import type { BrokerConfig, IndexMarginSetting, StrategyPlan } from "@workspace/db";
import type { IStorage } from "../src/storage";
import {
  calculatePlanMargins,
  cmBuildTokenAndPriceMap,
  cmGetExactScripMasterOptionPrice,
  runDailyFitCheck,
} from "../src/cm-kotak-neo-v3";
import {
  clearSFeedIndexSpots,
  setSFeedIndexSpotForTesting,
} from "../src/kotak-native-feed";
import {
  matchAllowedTicker,
  parseScripMasterCSV,
} from "../src/smc-kotak-neo-v3";

const KOTAK_1980_OFFSET_SEC = 315_532_800;

function toKotakExpiryEpoch(dateStr: string): string {
  const unixSec = Math.floor(new Date(`${dateStr}T10:00:00Z`).getTime() / 1000);
  return String(unixSec - KOTAK_1980_OFFSET_SEC);
}

function buildCsvRow(opts: {
  token: string;
  ticker: string;
  tradingSymbol: string;
  optType: "CE" | "PE";
  expiryDate: string;
  strike: number;
  basePrice: number | null;
  lotSize?: number;
  instType?: string;
}): string {
  const cols = new Array(59).fill("");
  cols[0] = opts.token;
  cols[3] = opts.instType ?? "OPTIDX";
  cols[4] = opts.ticker;
  cols[5] = opts.tradingSymbol;
  cols[6] = opts.optType;
  cols[16] = String(opts.lotSize ?? 65);
  cols[17] = toKotakExpiryEpoch(opts.expiryDate);
  cols[20] = String(opts.strike * 100);
  cols[57] = opts.basePrice === null ? "" : String((opts.basePrice * 100).toFixed(2));
  return cols.join(",");
}

function buildCsvHeader(): string {
  const cols = new Array(59).fill("unused");
  cols[0] = "pSymbol";
  cols[3] = "pInstType";
  cols[4] = "pSymbolName";
  cols[5] = "pTrdSymbol";
  cols[6] = "pOptionType";
  cols[16] = "lLotSize";
  cols[17] = "lExpiryDate";
  cols[20] = "dStrikePrice;";
  cols[57] = "pScripBasePrice";
  return cols.join(",");
}

function buildStrikeChainRows(opts: {
  ticker: string;
  expiryDate: string;
  atmStrike: number;
  interval: number;
  lotSize: number;
  tokenStart: number;
  ceAtmPrice?: number;
  peAtmPrice?: number;
}): string[] {
  const rows: string[] = [];
  let tok = opts.tokenStart;
  for (let step = -4; step <= 4; step++) {
    const strike = opts.atmStrike + step * opts.interval;
    const cePrice = Math.max(10, (opts.ceAtmPrice ?? 190) - step * 25);
    const pePrice = Math.max(10, (opts.peAtmPrice ?? 192) + step * 25);
    rows.push(
      buildCsvRow({
        token: String(tok++),
        ticker: opts.ticker,
        tradingSymbol: `${opts.ticker}26D22${strike}CE`,
        optType: "CE",
        expiryDate: opts.expiryDate,
        strike,
        basePrice: cePrice,
        lotSize: opts.lotSize,
      }),
      buildCsvRow({
        token: String(tok++),
        ticker: opts.ticker,
        tradingSymbol: `${opts.ticker}26D22${strike}PE`,
        optType: "PE",
        expiryDate: opts.expiryDate,
        strike,
        basePrice: pePrice,
        lotSize: opts.lotSize,
      }),
    );
  }
  return rows;
}

const INDEX_SETTINGS: Record<string, IndexMarginSetting> = {
  NIFTY: { id: 5, indexName: "NIFTY", exchange: "NFO", exposureRate: "2.0", spanRate: "10.0", expiryMultiplier: "1.25", lotSize: 65, expiryDay: "Tuesday", strikeInterval: 50, expiryCycle: "Weekly & Monthly", updatedAt: null, adminEditedAt: null },
  BANKNIFTY: { id: 2, indexName: "BANKNIFTY", exchange: "NFO", exposureRate: "2.0", spanRate: "12.0", expiryMultiplier: "1.14", lotSize: 30, expiryDay: "Last Tuesday", strikeInterval: 100, expiryCycle: "Monthly ONLY", updatedAt: null, adminEditedAt: null },
  FINNIFTY: { id: 3, indexName: "FINNIFTY", exchange: "NFO", exposureRate: "2.0", spanRate: "11.0", expiryMultiplier: "1.15", lotSize: 65, expiryDay: "Last Tuesday", strikeInterval: 50, expiryCycle: "Monthly ONLY", updatedAt: null, adminEditedAt: null },
  MIDCPNIFTY: { id: 4, indexName: "MIDCPNIFTY", exchange: "NFO", exposureRate: "2.0", spanRate: "13.0", expiryMultiplier: "1.13", lotSize: 120, expiryDay: "Last Tuesday", strikeInterval: 25, expiryCycle: "Monthly ONLY", updatedAt: null, adminEditedAt: null },
  SENSEX: { id: 6, indexName: "SENSEX", exchange: "BFO", exposureRate: "2.0", spanRate: "11.0", expiryMultiplier: "1.15", lotSize: 20, expiryDay: "Thursday", strikeInterval: 100, expiryCycle: "Weekly & Monthly", updatedAt: null, adminEditedAt: null },
  BANKEX: { id: 1, indexName: "BANKEX", exchange: "BFO", exposureRate: "2.0", spanRate: "12.0", expiryMultiplier: "1.14", lotSize: 30, expiryDay: "Last Thursday", strikeInterval: 100, expiryCycle: "Monthly ONLY", updatedAt: null, adminEditedAt: null },
};

function makeBrokerConfig(id = "bc-primary"): BrokerConfig {
  return {
    id,
    name: "Kotak Neo – Production",
    brokerName: "kotak_neo",
    apiVersion: "v3_current",
    isConnected: false,
    isPrimary: true,
    isArchived: false,
    ucc: "TESTUCC",
    accessToken: null,
  } as unknown as BrokerConfig;
}

function makePlan(overrides: Partial<StrategyPlan>): StrategyPlan {
  return {
    id: "plan-1",
    name: "Test Strategy",
    configId: "cfg-1",
    brokerConfigId: "bc-primary",
    ticker: "NIFTY",
    exchange: "NFO",
    status: "active",
    deploymentStatus: "active",
    lotMultiplier: 1,
    rank: 1,
    tradedStatus: "not_traded",
    estimatedMargin: "9999.00",
    marginCalculatedAt: "2026-12-15T03:42:00.000Z",
    isExpiryMargin: false,
    tradeParams: JSON.stringify({
      uptrendLegs: [{ type: "CE", action: "BUY", strike: "ATM", lots: 1 }],
      downtrendLegs: [{ type: "PE", action: "BUY", strike: "ATM", lots: 1 }],
      neutralLegs: [],
      timeLogic: { expiryType: "weekly", expiryWeekOffset: 0, weeklyEndDay: "Tuesday" },
    }),
    ...overrides,
  } as unknown as StrategyPlan;
}

function makeMockStorage(plans: StrategyPlan[]) {
  const updates = new Map<string, Partial<StrategyPlan>>();
  const fitRows: any[] = [];
  const storage = {
    getStrategyPlans: async () => plans,
    getIndexMarginSetting: async (indexName: string) => INDEX_SETTINGS[indexName],
    updateStrategyPlan: async (id: string, patch: Partial<StrategyPlan>) => {
      updates.set(id, patch);
      const target = plans.find((p) => p.id === id);
      if (target) Object.assign(target, patch);
      return target;
    },
    getBrokerConfigs: async () => [makeBrokerConfig()],
    getCapitalSnapshot: async (ucc: string) => ({ ucc, availableCapital: "500000" }),
    getAllCapitalSnapshots: async () => [{ ucc: "TESTUCC", availableCapital: "500000" }],
    upsertDailyStrategyFit: async (row: any) => {
      fitRows.push(row);
      return row;
    },
  } as unknown as IStorage;
  return { storage, updates, fitRows };
}

test("Scrip Master ticker matching distinguishes NIFTY from NIFTYNXT50", () => {
  assert.equal(matchAllowedTicker("NIFTY", ["NIFTY"]), "NIFTY");
  assert.equal(matchAllowedTicker("NIFTYNXT50", ["NIFTY"]), "");
  assert.equal(matchAllowedTicker("NIFTYNXT50", ["NIFTY", "NIFTYNXT50"]), "NIFTYNXT50");
  assert.equal(matchAllowedTicker("NIFTY26D2226000CE", ["NIFTY"]), "NIFTY");
  assert.equal(matchAllowedTicker("NIFTYNXT5026DEC71000CE", ["NIFTY"]), "");

  const expiryDate = "2026-12-22";
  const csv = [
    buildCsvHeader(),
    buildCsvRow({ token: "1001", ticker: "NIFTY", tradingSymbol: "NIFTY26D2226000CE", optType: "CE", expiryDate, strike: 26000, basePrice: 188, lotSize: 65 }),
    buildCsvRow({ token: "1002", ticker: "NIFTY", tradingSymbol: "NIFTY26D2226000PE", optType: "PE", expiryDate, strike: 26000, basePrice: 191, lotSize: 65 }),
    buildCsvRow({ token: "9001", ticker: "NIFTYNXT50", tradingSymbol: "NIFTYNXT5026DEC71000CE", optType: "CE", expiryDate, strike: 71000, basePrice: 500, lotSize: 25 }),
    buildCsvRow({ token: "9002", ticker: "NIFTYNXT50", tradingSymbol: "NIFTYNXT5026DEC71000PE", optType: "PE", expiryDate, strike: 71000, basePrice: 505, lotSize: 25 }),
  ].join("\n");

  const parsed = parseScripMasterCSV(csv, "NFO", ["NIFTY"]);
  assert.equal(parsed.instruments.length, 1);
  assert.equal(parsed.instruments[0].ticker, "NIFTY");
  assert.equal(parsed.rawContracts.length, 2);
  assert.equal(parsed.rawContracts.every((c) => c.ticker === "NIFTY" && c.strike === 26000), true);

  const map = cmBuildTokenAndPriceMap("NIFTY", "NFO", expiryDate, 50, { csvText: csv });
  assert.ok(map);
  assert.equal(map.tokenMap.has("71000_CE"), false);
  assert.equal(map.tokenMap.get("26000_CE"), "1001");
  assert.equal(map.parityAtmStrike, 26000);
});

test("Scrip Master reference price requires an exact current option symbol, token, exchange, and expiry", () => {
  const header = buildCsvHeader().split(",");
  header[2] = "pExchSeg";
  const row = buildCsvRow({
    token: "59698",
    ticker: "NIFTY",
    tradingSymbol: "NIFTY29DEC22750PE",
    optType: "PE",
    expiryDate: "2026-12-29",
    strike: 22750,
    basePrice: 3.8,
  }).split(",");
  row[2] = "nse_fo";
  const csv = [header.join(","), row.join(",")].join("\n");

  const exact = cmGetExactScripMasterOptionPrice(
    "NIFTY29DEC22750PE",
    "59698",
    "NFO",
    { csvText: csv, todayIST: "2026-12-23" },
  );
  assert.equal(exact?.referencePrice, 3.8);
  assert.equal(exact?.ticker, "NIFTY");
  assert.equal(exact?.expiryDate, "2026-12-29");
  assert.equal(exact?.strike, 22750);
  assert.equal(exact?.optionType, "PE");
  assert.equal(
    cmGetExactScripMasterOptionPrice("NIFTY29DEC22750PE", null, "NFO", {
      csvText: csv,
      todayIST: "2026-12-23",
    })?.token,
    "59698",
  );

  assert.equal(
    cmGetExactScripMasterOptionPrice("NIFTY29DEC22750PE", "wrong-token", "NFO", {
      csvText: csv,
      todayIST: "2026-12-23",
    }),
    null,
  );
  assert.equal(
    cmGetExactScripMasterOptionPrice("NIFTY29DEC22750PE", "59698", "BFO", {
      csvText: csv,
      todayIST: "2026-12-23",
    }),
    null,
  );
  assert.equal(
    cmGetExactScripMasterOptionPrice("NIFTY29DEC22750PE", "59698", "NFO", {
      csvText: csv,
      todayIST: "2026-12-30",
    }),
    null,
  );
});

test("fresh SFeed index spot drives ATM for all 6 configured indices while Scrip Master resolves contracts", async () => {
  clearSFeedIndexSpots();
  const now = new Date("2026-12-16T04:30:00.000Z").getTime();
  const expiryDate = "2026-12-22";

  const cases: Array<{ ticker: keyof typeof INDEX_SETTINGS; sfeedSpot: number; expectedAtm: number; csvParityAtm: number }> = [
    { ticker: "NIFTY", sfeedSpot: 26105, expectedAtm: 26100, csvParityAtm: 26000 },
    { ticker: "BANKNIFTY", sfeedSpot: 53520, expectedAtm: 53500, csvParityAtm: 53400 },
    { ticker: "FINNIFTY", sfeedSpot: 24560, expectedAtm: 24550, csvParityAtm: 24500 },
    { ticker: "MIDCPNIFTY", sfeedSpot: 12838, expectedAtm: 12850, csvParityAtm: 12800 },
    { ticker: "SENSEX", sfeedSpot: 81560, expectedAtm: 81600, csvParityAtm: 81500 },
    { ticker: "BANKEX", sfeedSpot: 61340, expectedAtm: 61300, csvParityAtm: 61200 },
  ];

  const nfoRows = [buildCsvHeader()];
  const bfoRows = [buildCsvHeader()];
  const plans: StrategyPlan[] = [];
  let tokenCursor = 10_000;

  for (const c of cases) {
    const setting = INDEX_SETTINGS[c.ticker];
    const rows = buildStrikeChainRows({
      ticker: c.ticker,
      expiryDate,
      atmStrike: c.csvParityAtm,
      interval: setting.strikeInterval!,
      lotSize: setting.lotSize!,
      tokenStart: tokenCursor,
      ceAtmPrice: 200,
      peAtmPrice: 200,
    });
    tokenCursor += 100;
    if (setting.exchange === "NFO") nfoRows.push(...rows);
    else bfoRows.push(...rows);

    setSFeedIndexSpotForTesting(c.ticker, c.sfeedSpot, { brokerConfigId: "bc-primary", receivedAt: now - 2_000 });
    plans.push(makePlan({
      id: `plan-${c.ticker}`,
      name: `${c.ticker} ATM BUY`,
      ticker: c.ticker,
      exchange: setting.exchange,
    }));
  }

  const { storage, updates } = makeMockStorage(plans);
  await calculatePlanMargins(storage, makeBrokerConfig("bc-primary"), {
    skipPrimaryGuard: true,
    now,
    targetExpiryOverride: expiryDate,
    csvTextByExchange: { NFO: nfoRows.join("\n"), BFO: bfoRows.join("\n") },
  });

  for (const c of cases) {
    const setting = INDEX_SETTINGS[c.ticker];
    const patch = updates.get(`plan-${c.ticker}`);
    assert.ok(patch, `expected DB update for ${c.ticker}`);
    // SFeed shifted ATM above csvParityAtm, so PE at expectedAtm is higher than CE at expectedAtm.
    const stepsAboveParity = (c.expectedAtm - c.csvParityAtm) / setting.strikeInterval!;
    const expectedPePremium = 200 + stepsAboveParity * 25;
    const expectedMargin = (expectedPePremium * setting.lotSize!).toFixed(2);
    assert.equal(patch.estimatedMargin, expectedMargin, `SFeed ATM mismatch for ${c.ticker}`);
    assert.equal(patch.marginCalculatedAt, new Date(now).toISOString());
    assert.equal(patch.isExpiryMargin, false);
  }
  clearSFeedIndexSpots();
});

test("supports ATM/OTM/ITM CE & PE legs, neutral hedges, spreads, and expiry-day uplift", async () => {
  clearSFeedIndexSpots();
  // Set `now` on expiry date (2026-12-22 IST) so isExpiryMargin triggers.
  const now = new Date("2026-12-22T04:00:00.000Z").getTime();
  const expiryDate = "2026-12-22";
  const csv = [
    buildCsvHeader(),
    ...buildStrikeChainRows({
      ticker: "NIFTY",
      expiryDate,
      atmStrike: 26000,
      interval: 50,
      lotSize: 65,
      tokenStart: 20_000,
      ceAtmPrice: 180,
      peAtmPrice: 185,
    }),
  ].join("\n");

  setSFeedIndexSpotForTesting("NIFTY", 26010, { brokerConfigId: "bc-primary", receivedAt: now - 1_000 });

  // UT: SELL ITM1 CE (25950) + BUY OTM2 CE (26100) [neutral hedge] -> hedged spread of 150 pts
  // DT: SELL ATM PE (26000) + BUY OTM2 CE (26100) [neutral hedge] -> naked PE sell + long CE premium
  const plan = makePlan({
    id: "plan-spread",
    name: "NIFTY Spread + Neutral",
    tradeParams: JSON.stringify({
      uptrendLegs: [{ type: "CE", action: "SELL", strike: "ITM1", lots: 1 }],
      downtrendLegs: [{ type: "PE", action: "SELL", strike: "ATM", lots: 1 }],
      neutralLegs: [{ type: "CE", action: "BUY", strike: "OTM2", lots: 1 }],
      timeLogic: { expiryType: "weekly", expiryWeekOffset: 0, weeklyEndDay: "Tuesday" },
    }),
  });

  const { storage, updates } = makeMockStorage([plan]);
  await calculatePlanMargins(storage, makeBrokerConfig("bc-primary"), {
    skipPrimaryGuard: true,
    now,
    targetExpiryOverride: expiryDate,
    csvTextByExchange: { NFO: csv },
  });

  const patch = updates.get("plan-spread");
  assert.ok(patch);
  assert.equal(patch.isExpiryMargin, true);
  // Expiry effectiveSpanRate = 0.10 * 1.25 = 0.125; exposureRate = 0.02; lotSize = 65; ATM = 26000.
  // DT has naked PE sell: 26000 * 65 * (0.125 + 0.02) = 245,050 + long OTM2 CE (26100, prem = 180 - 2*25 = 130) * 65 = 8,450 -> 253,500.00
  // UT has hedged CE spread: (|25950 - 26100| * 65 + 26000 * 65 * 0.02) + 8,450 = 9,750 + 33,800 + 8,450 = 52,000.00
  assert.equal(patch.estimatedMargin, "253500.00");
  clearSFeedIndexSpots();
});

test("stale or absent SFeed tick falls back explicitly to Scrip Master parity ATM", async () => {
  clearSFeedIndexSpots();
  const now = new Date("2026-12-16T04:30:00.000Z").getTime();
  const expiryDate = "2026-12-22";
  const csv = [
    buildCsvHeader(),
    ...buildStrikeChainRows({
      ticker: "NIFTY",
      expiryDate,
      atmStrike: 26000,
      interval: 50,
      lotSize: 65,
      tokenStart: 30_000,
      ceAtmPrice: 187.95,
      peAtmPrice: 191.0,
    }),
  ].join("\n");

  // Put a stale SFeed tick (5 minutes old) at a very different strike (26200) — must be ignored!
  setSFeedIndexSpotForTesting("NIFTY", 26200, { brokerConfigId: "bc-primary", receivedAt: now - 300_000 });

  const plan = makePlan({ id: "plan-fallback", name: "NIFTY Parity Fallback" });
  const { storage, updates } = makeMockStorage([plan]);
  await calculatePlanMargins(storage, makeBrokerConfig("bc-primary"), {
    skipPrimaryGuard: true,
    now,
    targetExpiryOverride: expiryDate,
    csvTextByExchange: { NFO: csv },
  });

  const patch = updates.get("plan-fallback");
  assert.ok(patch);
  // Parity ATM is 26000 -> PE = 191.00 * 65 = 12415.00
  assert.equal(patch.estimatedMargin, "12415.00");
  clearSFeedIndexSpots();
});

test("missing premiums, missing contracts, and unsupported leg types fail explicitly without ₹150 fallback or DB overwrite", async () => {
  clearSFeedIndexSpots();
  const now = new Date("2026-12-16T04:30:00.000Z").getTime();
  const expiryDate = "2026-12-22";
  const csvMissingPremium = [
    buildCsvHeader(),
    buildCsvRow({ token: "40001", ticker: "NIFTY", tradingSymbol: "NIFTY26D2226000CE", optType: "CE", expiryDate, strike: 26000, basePrice: null, lotSize: 65 }),
    buildCsvRow({ token: "40002", ticker: "NIFTY", tradingSymbol: "NIFTY26D2226000PE", optType: "PE", expiryDate, strike: 26000, basePrice: 191, lotSize: 65 }),
  ].join("\n");

  setSFeedIndexSpotForTesting("NIFTY", 26000, { brokerConfigId: "bc-primary", receivedAt: now - 1_000 });

  const missingPremPlan = makePlan({ id: "plan-no-prem", name: "Missing Premium" });
  const futPlan = makePlan({
    id: "plan-fut",
    name: "Unsupported FUT Leg",
    tradeParams: JSON.stringify({
      uptrendLegs: [{ type: "FUT", action: "BUY", strike: "ATM", lots: 1 }],
      downtrendLegs: [{ type: "PE", action: "BUY", strike: "ATM", lots: 1 }],
      neutralLegs: [],
      timeLogic: { expiryType: "weekly", expiryWeekOffset: 0, weeklyEndDay: "Tuesday" },
    }),
  });
  const missingContractPlan = makePlan({
    id: "plan-missing-strike",
    name: "Missing Strike Contract",
    tradeParams: JSON.stringify({
      uptrendLegs: [{ type: "CE", action: "BUY", strike: "OTM10", lots: 1 }],
      downtrendLegs: [],
      neutralLegs: [],
      timeLogic: { expiryType: "weekly", expiryWeekOffset: 0, weeklyEndDay: "Tuesday" },
    }),
  });

  const { storage, updates } = makeMockStorage([missingPremPlan, futPlan, missingContractPlan]);
  await calculatePlanMargins(storage, makeBrokerConfig("bc-primary"), {
    skipPrimaryGuard: true,
    now,
    targetExpiryOverride: expiryDate,
    csvTextByExchange: { NFO: csvMissingPremium },
  });

  assert.equal(updates.size, 0, "invalid calculations must not overwrite existing DB margin fields");
  assert.equal(missingPremPlan.estimatedMargin, "9999.00");
  assert.equal(futPlan.estimatedMargin, "9999.00");
  assert.equal(missingContractPlan.estimatedMargin, "9999.00");
  clearSFeedIndexSpots();
});

test("documents and verifies existing behavior when a plan has no margin estimate", async () => {
  const uncalculatedPlan = makePlan({
    id: "plan-uncalc",
    name: "No Margin Estimate Plan",
    estimatedMargin: null,
    marginCalculatedAt: null,
  });
  const { storage, fitRows } = makeMockStorage([uncalculatedPlan]);
  await runDailyFitCheck(storage, "09:15");
  assert.equal(fitRows.length, 1);
  assert.equal(fitRows[0].fit, false);
  assert.match(fitRows[0].reason, /Margin not calculated/i);

  // Verify TE capital gate's documented ungated behavior remains unchanged (out of scope for #391).
  const teSource = fs.readFileSync(path.resolve(process.cwd(), "src/te-kotak-neo-v3.ts"), "utf8");
  assert.match(teSource, /if \(estimatedMargin === null \|\| estimatedMargin <= 0\)/);
  assert.match(teSource, /no margin estimate, firing ungated/);
});
