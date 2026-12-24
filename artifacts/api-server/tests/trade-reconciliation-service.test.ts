import test from "node:test";
import assert from "node:assert/strict";
import { recordManualTradeReviewUnlocked, resolveTradeEvidence } from "../src/trade-reconciliation";

const profile = { id: "profile-1", brokerName: "kotak_neo", apiVersion: "v3_current" } as any;
profile.ownerUserId = "owner-1";
const plan = { id: "plan-1", name: "NIFTY test", brokerConfigId: profile.id, configId: "config-1" } as any;

function makeTrade(overrides: Record<string, unknown> = {}) {
  return {
    id: "trade-1",
    planId: plan.id,
    status: "unresolved",
    orderId: "order-1",
    tradingSymbol: "NIFTY26D2225200PE",
    exchange: "NFO",
    productType: "MIS",
    quantity: 50,
    requestedQuantity: 50,
    price: 0,
    action: "BUY",
    exitAction: null,
    blockType: "uptrendLegs",
    updatedAt: new Date(),
    ...overrides,
  } as any;
}

function makeAttempt(overrides: Record<string, unknown> = {}) {
  return {
    tradeId: "trade-1",
    brokerOrderId: "order-1",
    purpose: "EN",
    side: "BUY",
    requestedQuantity: 50,
    ...overrides,
  } as any;
}

function makeReports({
  orderStatus = "COMPLETE",
  orderSide = "B",
  tradeRows = [{
    brokerOrderId: "order-1",
    tradingSymbol: "NIFTY26D2225200PE",
    exchange: "NFO",
    productType: "MIS",
    side: "BUY",
    quantity: 50,
    averagePrice: 102.5,
    status: "",
  }],
  positionRows = [{
    tradingSymbol: "NIFTY26D2225200PE",
    exchange: "NFO",
    productType: "MIS",
    quantity: 50,
    quantityExplicit: true,
    averagePrice: 102.5,
  }],
}: {
  orderStatus?: string;
  orderSide?: string;
  tradeRows?: Array<Record<string, unknown>>;
  positionRows?: Array<Record<string, unknown>>;
} = {}) {
  const orderBookRows = orderStatus
    ? [{
      brokerOrderId: "order-1",
      tradingSymbol: "NIFTY26D2225200PE",
      exchange: "NFO",
      productType: "MIS",
      side: orderSide,
      quantity: 50,
      averagePrice: 0,
      status: orderStatus,
    }]
    : [];
  return {
    provider: "kotak_neo",
    apiVersion: "v3_current",
    contractVersion: "reconciliation-v1",
    orderBook: { availability: "available", fetchedAt: new Date(), rows: orderBookRows },
    tradeBook: { availability: "available", fetchedAt: new Date(), rows: tradeRows },
    positions: { availability: "available", fetchedAt: new Date(), rows: positionRows },
  } as any;
}

function makeStorage() {
  const patches: Array<Record<string, unknown>> = [];
  const storage = {
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch);
      return { id: "trade-1", ...patch };
    },
    updateStrategyTrade: async (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch);
      return { id: "trade-1", ...patch };
    },
    getStrategyTradesByPlan: async () => [],
    updateStrategyPlan: async () => undefined,
  } as any;
  return { storage, patches };
}

function makeManualStorage(trade: any, attempts: any[] = [], additionalPlans: any[] = []) {
  const patches: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const storage = {
    getStrategyPlansByBrokerConfigId: async () => [plan, ...additionalPlans],
    getStrategyTradesByPlan: async (planId: string) => planId === trade.planId ? [trade] : [],
    getOrderAttemptsByPlan: async () => attempts,
    createTradeReconciliationEvent: async (event: Record<string, unknown>) => {
      const saved = { id: `event-${events.length + 1}`, ...event };
      events.push(saved);
      return saved;
    },
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch);
      return { ...trade, ...patch };
    },
    updateStrategyPlan: async () => undefined,
  } as any;
  return { storage, patches, events };
}

function makeManualInput(trade: any, attempt: any, overrides: Record<string, unknown> = {}) {
  return {
    profile,
    plan,
    trade,
    actorUserId: "owner-1",
    outcome: "confirmed_rejected",
    observedAt: new Date(),
    evidenceSource: "Kotak Order Book and Positions",
    evidenceSummary: "Matching order ID rejected; exact contract position remains open.",
    brokerOrderId: "order-1",
    tradingSymbol: trade.tradingSymbol,
    exchange: trade.exchange,
    productType: trade.productType,
    quantity: 50,
    averagePrice: null,
    brokerOrderStatus: "REJECTED",
    matchingWorkingOrderCount: 0,
    ...overrides,
  } as any;
}

test("exact Trade Book fill plus matching signed POS confirms only the filled quantity", async () => {
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports(),
    "scheduled",
  );
  assert.equal(result.resolution, "open");
  assert.equal(result.reasonCode, "entry_tradebook_fill_and_open_position");
  assert.equal(patches[0]?.status, "open");
  assert.equal(patches[0]?.quantity, 50);
});

test("a terminal reject resolves its order without claiming the absent POS row is flat", async () => {
  const { storage } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports({ orderStatus: "REJECTED", tradeRows: [], positionRows: [] }),
    "scheduled",
  );
  assert.equal(result.resolution, "rejected_order");
});

test("a rejected entry conflicting with explicit non-zero POS stays unresolved", async () => {
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports({ orderStatus: "REJECTED", tradeRows: [], positionRows: [{
      tradingSymbol: "NIFTY26D2225200PE",
      exchange: "NFO",
      productType: "MIS",
      quantity: 50,
      quantityExplicit: true,
      averagePrice: 102.5,
    }] }),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "entry_rejected_but_position_present");
  assert.equal(patches.length, 0);
});

test("Trade Book fill without explicit POS quantity remains unresolved", async () => {
  const { storage } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports({ positionRows: [] }),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "insufficient_exact_evidence");
});

test("Trade Book and Order Book terminal conflicts remain unresolved", async () => {
  const { storage } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports({ orderStatus: "CANCELLED" }),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "orderbook_tradebook_conflict");
});

test("a confirmed rejected exit with the original signed POS becomes close_failed, not flat", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL" });
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    trade,
    [trade],
    [attempt],
    makeReports({ orderStatus: "REJECTED", orderSide: "S", tradeRows: [] }),
    "scheduled",
  );
  assert.equal(result.resolution, "open");
  assert.equal(result.reasonCode, "exit_rejected_position_confirmed");
  assert.equal(patches[0]?.status, "close_failed");
  assert.equal(patches[0]?.quantity, 50);
});

test("a confirmed exit fill with explicit flat POS closes without relying on an absent row", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL" });
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    trade,
    [trade],
    [attempt],
    makeReports({
      orderStatus: "COMPLETE",
      orderSide: "S",
      tradeRows: [{
        brokerOrderId: "order-1",
        tradingSymbol: "NIFTY26D2225200PE",
        exchange: "NFO",
        productType: "MIS",
        side: "S",
        quantity: 50,
        averagePrice: 104,
        status: "",
      }],
      positionRows: [{
        tradingSymbol: "NIFTY26D2225200PE",
        exchange: "NFO",
        productType: "MIS",
        quantity: 0,
        quantityExplicit: true,
        averagePrice: null,
      }],
    }),
    "scheduled",
  );
  assert.equal(result.resolution, "closed");
  assert.equal(result.reasonCode, "exit_tradebook_fill_and_flat_position");
  assert.equal(patches[0]?.status, "closed");
  assert.equal(patches[0]?.exitPrice, 104);
});

test("an open working order stays unresolved and cannot trigger a duplicate retry", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL" });
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    trade,
    [trade],
    [attempt],
    makeReports({ orderStatus: "OPEN", orderSide: "S", tradeRows: [] }),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "matching_working_order");
  assert.equal(patches.length, 0);
});

test("same-contract active strategy rows remain ambiguous even with a matching fill", async () => {
  const trade = makeTrade();
  const otherTrade = makeTrade({ id: "trade-2", planId: "plan-2", status: "open" });
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    trade,
    [trade, otherTrade],
    [makeAttempt()],
    makeReports(),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "ambiguous_contract_attribution");
  assert.equal(patches.length, 0);
});

test("exact Order ID evidence with a different contract remains unresolved", async () => {
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports({ tradeRows: [{
      brokerOrderId: "order-1",
      tradingSymbol: "BANKNIFTY26D2225200PE",
      exchange: "NFO",
      productType: "MIS",
      side: "BUY",
      quantity: 50,
      averagePrice: 102.5,
      status: "",
    }] }),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "tradebook_contract_or_side_mismatch");
  assert.equal(patches.length, 0);
});

test("manual rejected exit records evidence and resumes as known-open close_failed", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const { storage, patches, events } = makeManualStorage(trade, [attempt]);
  await recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt));
  assert.equal(events[0]?.resolution, "open");
  assert.equal(events[0]?.triggerSource, "manual_review");
  assert.equal(events[0]?.manualEvidenceSource, "Kotak Order Book and Positions");
  assert.equal(patches[0]?.status, "close_failed");
  assert.equal(patches[0]?.quantity, 50);
});

test("manual recovery rejects an exit with a working order or unsafe signed position", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const { storage, events, patches } = makeManualStorage(trade, [attempt]);
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, { matchingWorkingOrderCount: 1 })),
    /no matching working order/,
  );
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, { quantity: -50 })),
    /signed Positions quantity/,
  );
  assert.equal(events.length, 0);
  assert.equal(patches.length, 0);
});

test("manual recovery cannot assign a shared contract to another active strategy", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const otherPlan = { id: "plan-2", brokerConfigId: profile.id, configId: "config-2" };
  const { storage, events } = makeManualStorage(trade, [attempt], [otherPlan]);
  storage.getStrategyTradesByPlan = async (planId: string) => planId === plan.id
    ? [trade]
    : [makeTrade({ id: "other-trade", planId: otherPlan.id, status: "open" })];
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt)),
    /Other live strategy records share this exact contract/,
  );
  assert.equal(events.length, 0);
});
