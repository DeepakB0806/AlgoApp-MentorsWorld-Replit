import test from "node:test";
import assert from "node:assert/strict";
import {
  createEvent,
  getUnresolvedTimeoutWindow,
  getUnresolvedTradesForStrategyProfile,
  isTradeEligibleForReconciliation,
  notifyOwnerIfNeeded,
  recordManualTradeReviewUnlocked,
  reconcileBrokerProfile,
  resolveBrokerTradeReconciliationIntervalSeconds,
  resolveTradeEvidence,
  runReconciliationCycle,
  timeOutUnresolvedEpisodes,
} from "../src/trade-reconciliation";
import {
  parseBrokerReconciliationEvidenceMaxAgeSeconds,
  resolveBrokerReconciliationEvidenceMaxAgeSeconds,
  parseBrokerTradeUnresolvedAutoResolveTimeoutHours,
  resolveBrokerTradeUnresolvedAutoResolveTimeoutHours,
} from "../src/broker-reconciliation-settings";
import { storage as applicationStorage } from "../src/storage";

const profile = { id: "profile-1", brokerName: "kotak_neo", apiVersion: "v3_current" } as any;
profile.ownerUserId = "owner-1";
const plan = { id: "plan-1", name: "NIFTY test", brokerConfigId: profile.id, configId: "config-1" } as any;

test("user-confirmed closed trades are terminal and excluded from broker reconciliation", () => {
  assert.equal(isTradeEligibleForReconciliation("unresolved"), true);
  assert.equal(isTradeEligibleForReconciliation("open"), true);
  assert.equal(isTradeEligibleForReconciliation("closed"), false);
  assert.equal(isTradeEligibleForReconciliation("rolled_back"), false);
  assert.equal(isTradeEligibleForReconciliation("rejected_order"), false);
  assert.equal(isTradeEligibleForReconciliation("auto_resolved_timeout"), false);
});

test("unresolved auto-timeout accepts only configured SuperAdmin choices and defaults to 24 hours", () => {
  assert.deepEqual([24, 36, 48, 60, 72].map((hours) => parseBrokerTradeUnresolvedAutoResolveTimeoutHours(String(hours))), [24, 36, 48, 60, 72]);
  assert.equal(parseBrokerTradeUnresolvedAutoResolveTimeoutHours("12"), undefined);
  assert.equal(parseBrokerTradeUnresolvedAutoResolveTimeoutHours("24.5"), undefined);
  assert.equal(resolveBrokerTradeUnresolvedAutoResolveTimeoutHours(undefined), 24);
  assert.equal(resolveBrokerTradeUnresolvedAutoResolveTimeoutHours("60"), 60);
  assert.equal(resolveBrokerTradeUnresolvedAutoResolveTimeoutHours("invalid"), 24);
});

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
  fetchedAt = new Date(),
}: {
  orderStatus?: string;
  orderSide?: string;
  tradeRows?: Array<Record<string, unknown>>;
  positionRows?: Array<Record<string, unknown>>;
  fetchedAt?: Date;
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
    orderBook: { availability: "available", fetchedAt, rows: orderBookRows },
    tradeBook: { availability: "available", fetchedAt, rows: tradeRows },
    positions: { availability: "available", fetchedAt, rows: positionRows },
  } as any;
}

function makeStorage(settings: Record<string, string> = {}) {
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
    getSetting: async (key: string) => settings[key] === undefined ? undefined : { key, value: settings[key] },
  } as any;
  return { storage, patches };
}

test("effective unresolved deadline shares the episode-start fallback and active timeout", async () => {
  const episodeStart = new Date("2026-12-28T00:00:00.000Z");
  const trade = makeTrade({ unresolvedSince: null });
  let timestampWrites = 0;
  const storage = {
    getUnresolvedEpisodeStart: async () => episodeStart,
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => {
      timestampWrites++;
      Object.assign(trade, patch);
      return trade;
    },
  } as any;

  const firstWindow = await getUnresolvedTimeoutWindow(
    storage,
    trade,
    24,
  );
  assert.equal(firstWindow?.episodeStartedAt.getTime(), episodeStart.getTime());
  assert.equal(firstWindow?.deadlineAt.toISOString(), "2026-12-29T00:00:00.000Z");

  const updatedWindow = await getUnresolvedTimeoutWindow(
    storage,
    trade,
    36,
  );
  assert.equal(updatedWindow?.episodeStartedAt.getTime(), episodeStart.getTime());
  assert.equal(updatedWindow?.timeoutHours, 36);
  assert.equal(updatedWindow?.deadlineAt.toISOString(), "2026-12-29T12:00:00.000Z");
  assert.equal(timestampWrites, 0, "displaying the deadline does not start or persist a timer");
});

test("deadline display stays unavailable rather than starting a legacy episode timer", async () => {
  const trade = makeTrade({
    unresolvedSince: null,
    createdAt: null,
    executedAt: null,
  });
  let timestampWrites = 0;
  const storage = {
    getUnresolvedEpisodeStart: async () => undefined,
    updateUnresolvedStrategyTrade: async () => {
      timestampWrites++;
      return trade;
    },
  } as any;

  assert.equal(await getUnresolvedTimeoutWindow(storage, trade, 24), undefined);
  assert.equal(timestampWrites, 0);
});

test("auto-timeout starts at the saved episode time, preserves facts, and stops future checks", async () => {
  const episodeStart = new Date("2026-01-01T00:00:00.000Z");
  const trade = makeTrade({
    status: "unresolved",
    webhookDataId: "expired-webhook-payload",
    unresolvedSince: episodeStart,
    quantity: 37,
    price: 101.25,
    pnl: 14.75,
  });
  const ownerlessProfile = { ...profile, id: "profile-no-owner", ownerUserId: null };
  const events: any[] = [];
  const pflWrites: any[] = [];
  let planPatch: Record<string, unknown> | undefined;
  const storage = {
    getReconciliationEventsByPlan: async () => [],
    getUnresolvedEpisodeStart: async () => undefined,
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => Object.assign(trade, patch),
    timeoutUnresolvedStrategyTradeWithEvent: async (_id: string, deadline: Date, timedOutAt: Date, event: Record<string, unknown>) => {
      if (!["unresolved", "pending_basket"].includes(trade.status) || !trade.unresolvedSince || trade.unresolvedSince > deadline) return undefined;
      Object.assign(trade, { status: "auto_resolved_timeout", unresolvedSince: null, updatedAt: timedOutAt.toISOString() });
      const savedEvent = { id: `timeout-event-${events.length + 1}`, ...event, createdAt: timedOutAt };
      events.push(savedEvent);
      return { trade, event: savedEvent };
    },
    getStrategyTradesByPlan: async () => [trade],
    updateStrategyPlan: async (_id: string, patch: Record<string, unknown>) => { planPatch = patch; },
    updateTradeReconciliationEvent: async (id: string, patch: Record<string, unknown>) => {
      const event = events.find((item) => item.id === id);
      if (event) Object.assign(event, patch);
      return event;
    },
  } as any;

  const originalPflWriter = applicationStorage.addProcessFlowLogToDB;
  applicationStorage.addProcessFlowLogToDB = async (entry: any) => {
    pflWrites.push(entry);
    return {} as any;
  };
  try {
    const beforeDeadline = new Date(episodeStart.getTime() + 23 * 60 * 60 * 1000);
    const firstCheck = await timeOutUnresolvedEpisodes(storage, ownerlessProfile, [{ plan, trades: [trade] }], [], 24, beforeDeadline);
    assert.equal(firstCheck, 0);
    assert.equal(trade.unresolvedSince.getTime(), episodeStart.getTime());

    const exactDeadline = new Date(episodeStart.getTime() + 24 * 60 * 60 * 1000);
    const secondCheck = await timeOutUnresolvedEpisodes(storage, ownerlessProfile, [{ plan, trades: [trade] }], [], 24, exactDeadline);
    assert.equal(secondCheck, 1);
    assert.equal(trade.status, "auto_resolved_timeout");
    assert.equal(trade.unresolvedSince, null);
    assert.equal(trade.orderId, "order-1");
    assert.equal(trade.quantity, 37);
    assert.equal(trade.price, 101.25);
    assert.equal(trade.pnl, 14.75);
    assert.equal(events[0]?.resolution, "auto_resolved_timeout");
    assert.equal(events[0]?.notificationStatus, "failed");
    assert.match(String(events[0]?.note), /Broker reports were not used/);
    assert.equal(pflWrites[0]?.tradeId, trade.id);
    assert.equal(pflWrites[0]?.webhookDataId, undefined);
    assert.match(String(pflWrites[0]?.message), /broker exposure remains unverified/i);
    assert.deepEqual(planPatch, { tradedStatus: "not_traded", awaitingCleanEntry: true });
    assert.equal(isTradeEligibleForReconciliation(trade.status), false);
    const laterCheck = await timeOutUnresolvedEpisodes(storage, ownerlessProfile, [{ plan, trades: [trade] }], [], 24, new Date(exactDeadline.getTime() + 60_000));
    assert.equal(laterCheck, 0);
    assert.equal(events.length, 1);
  } finally {
    applicationStorage.addProcessFlowLogToDB = originalPflWriter;
  }
});

test("one-hour timeout reminder is emailed once per unresolved episode without releasing the hold", async () => {
  const episodeStart = new Date("2026-01-01T00:00:00.000Z");
  const trade = makeTrade({ unresolvedSince: episodeStart, updatedAt: new Date(episodeStart.getTime() + 22 * 60 * 60 * 1000) });
  const events: any[] = [];
  const emails: any[] = [];
  let timeoutWrites = 0;
  const storage = {
    getReconciliationEventByDedupKey: async (key: string) => events.find((event) => event.notificationDedupKey === key),
    createTradeReconciliationEvent: async (event: Record<string, unknown>) => {
      const existing = events.find((saved) => saved.notificationDedupKey === event.notificationDedupKey);
      if (existing) return existing;
      const saved = { id: `warning-${events.length + 1}`, ...event };
      events.push(saved);
      return saved;
    },
    updateTradeReconciliationEvent: async (eventId: string, patch: Record<string, unknown>) => {
      const event = events.find((saved) => saved.id === eventId);
      if (event) Object.assign(event, patch);
      return event;
    },
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => Object.assign(trade, patch),
    timeoutUnresolvedStrategyTradeWithEvent: async () => { timeoutWrites++; },
  } as any;
  const dependencies = {
    getOwner: async (ownerUserId: string) => ({ email: `${ownerUserId}@example.test`, firstName: "Profile", lastName: "Owner" }),
    send: async (message: any) => {
      emails.push(message);
      return true;
    },
  } as any;
  const pflWrites: any[] = [];
  const originalPflWriter = applicationStorage.addProcessFlowLogToDB;
  applicationStorage.addProcessFlowLogToDB = async (entry: any) => {
    pflWrites.push(entry);
    return {} as any;
  };

  try {
    const tooEarly = new Date(episodeStart.getTime() + 22 * 60 * 60 * 1000 + 59 * 60 * 1000);
    await timeOutUnresolvedEpisodes(storage, profile, [{ plan, trades: [trade] }], [], 24, tooEarly, dependencies);
    assert.equal(events.length, 0);
    assert.equal(emails.length, 0);

    const closedTrade = makeTrade({ id: "closed-trade", status: "closed", unresolvedSince: episodeStart });
    await timeOutUnresolvedEpisodes(storage, profile, [{ plan, trades: [closedTrade] }], [], 24, tooEarly, dependencies);
    assert.equal(events.length, 0);
    assert.equal(emails.length, 0);

    const insideWarningWindow = new Date(episodeStart.getTime() + 23 * 60 * 60 * 1000);
    await timeOutUnresolvedEpisodes(storage, profile, [{ plan, trades: [trade] }], [], 24, insideWarningWindow, dependencies);
    trade.updatedAt = new Date(insideWarningWindow.getTime() + 10 * 60 * 1000); // a retry/update does not reset the episode timer
    await timeOutUnresolvedEpisodes(storage, profile, [{ plan, trades: [trade] }], [], 24, new Date(insideWarningWindow.getTime() + 10 * 60 * 1000), dependencies);

    assert.equal(events.length, 1);
    assert.equal(events[0]?.triggerSource, "timeout_warning");
    assert.equal(events[0]?.resolution, "unresolved");
    assert.equal(events[0]?.notificationStatus, "sent");
    assert.match(String(events[0]?.notificationDedupKey), /trade-timeout-warning:profile-1:trade-1:/);
    assert.equal(events[0]?.orderReportStatus, "not_checked_for_timeout_warning");
    assert.equal(emails.length, 1);
    assert.equal(emails[0]?.to, "owner-1@example.test");
    assert.match(String(emails[0]?.subject), /timeout approaching/i);
    assert.match(String(emails[0]?.textContent), /deadline.*IST/i);
    assert.match(String(emails[0]?.textContent), /broker state will remain unverified/i);
    assert.match(String(emails[0]?.textContent), /does not send, cancel, or replay an order/i);
    assert.equal(trade.status, "unresolved");
    assert.equal(timeoutWrites, 0);
    assert.equal(pflWrites.length, 1);
    assert.match(String(pflWrites[0]?.message), /One-time owner timeout reminder email sent/i);
  } finally {
    applicationStorage.addProcessFlowLogToDB = originalPflWriter;
  }
});

test("a failed one-hour reminder is not resent on later cycles and does not block timeout", async () => {
  const episodeStart = new Date("2026-01-01T00:00:00.000Z");
  const trade = makeTrade({ unresolvedSince: episodeStart });
  const events: any[] = [];
  const sentSubjects: string[] = [];
  const storage = {
    getReconciliationEventByDedupKey: async (key: string) => events.find((event) => event.notificationDedupKey === key),
    createTradeReconciliationEvent: async (event: Record<string, unknown>) => {
      const saved = { id: `event-${events.length + 1}`, ...event };
      events.push(saved);
      return saved;
    },
    updateTradeReconciliationEvent: async (eventId: string, patch: Record<string, unknown>) => {
      const event = events.find((saved) => saved.id === eventId);
      if (event) Object.assign(event, patch);
      return event;
    },
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => Object.assign(trade, patch),
    timeoutUnresolvedStrategyTradeWithEvent: async (_id: string, deadlineAt: Date, timedOutAt: Date, input: Record<string, unknown>) => {
      if (trade.status !== "unresolved" || deadlineAt.getTime() > timedOutAt.getTime()) return undefined;
      Object.assign(trade, { status: "auto_resolved_timeout", unresolvedSince: null, updatedAt: timedOutAt.toISOString() });
      const event = { id: `event-${events.length + 1}`, ...input };
      events.push(event);
      return { trade, event };
    },
    getStrategyTradesByPlan: async () => [trade],
    updateStrategyPlan: async () => undefined,
  } as any;
  const dependencies = {
    getOwner: async () => ({ email: "owner@example.test", firstName: null, lastName: null }),
    send: async (message: any) => {
      sentSubjects.push(message.subject);
      return false;
    },
  } as any;
  const originalPflWriter = applicationStorage.addProcessFlowLogToDB;
  applicationStorage.addProcessFlowLogToDB = async () => ({} as any);

  try {
    const oneHourLeft = new Date(episodeStart.getTime() + 23 * 60 * 60 * 1000);
    await timeOutUnresolvedEpisodes(storage, profile, [{ plan, trades: [trade] }], [], 24, oneHourLeft, dependencies);
    await timeOutUnresolvedEpisodes(storage, profile, [{ plan, trades: [trade] }], [], 24, new Date(oneHourLeft.getTime() + 15 * 60 * 1000), dependencies);
    assert.equal(events.filter((event) => event.triggerSource === "timeout_warning").length, 1);
    assert.equal(events.find((event) => event.triggerSource === "timeout_warning")?.notificationStatus, "failed");
    assert.equal(sentSubjects.filter((subject) => /timeout approaching/i.test(subject)).length, 1);
    assert.equal(trade.status, "unresolved");

    const elapsed = await timeOutUnresolvedEpisodes(
      storage,
      profile,
      [{ plan, trades: [trade] }],
      [],
      24,
      new Date(episodeStart.getTime() + 24 * 60 * 60 * 1000),
      dependencies,
    );
    assert.equal(elapsed, 1);
    assert.equal(trade.status, "auto_resolved_timeout");
  } finally {
    applicationStorage.addProcessFlowLogToDB = originalPflWriter;
  }
});

test("known open or close-failed exposure is never auto-timed-out", async () => {
  const overdue = new Date("2026-01-01T00:00:00.000Z");
  const knownExposure = ["open", "partially_closed", "close_failed"].map((status, index) =>
    makeTrade({ id: `known-${index}`, status, unresolvedSince: overdue }));
  let timeoutWrites = 0;
  const storage = {
    timeoutUnresolvedStrategyTradeWithEvent: async () => { timeoutWrites++; },
  } as any;
  const count = await timeOutUnresolvedEpisodes(
    storage,
    { ...profile, ownerUserId: null },
    [{ plan, trades: knownExposure }],
    [],
    24,
    new Date(overdue.getTime() + 48 * 60 * 60 * 1000),
  );
  assert.equal(count, 0);
  assert.equal(timeoutWrites, 0);
  assert.deepEqual(knownExposure.map((trade) => trade.status), ["open", "partially_closed", "close_failed"]);
});

test("legacy unresolved rows backfill the current episode event, or start the clock when no event exists", async () => {
  const currentEpisode = new Date("2026-01-01T00:00:00.000Z");
  const now = new Date("2026-01-02T01:00:00.000Z");
  const oldRow = makeTrade({ unresolvedSince: null });
  let savedTimeoutEvent: any;
  const legacyStorage = {
    getUnresolvedEpisodeStart: async () => currentEpisode,
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => Object.assign(oldRow, patch),
    timeoutUnresolvedStrategyTradeWithEvent: async (_id: string, deadline: Date, timedOutAt: Date, event: Record<string, unknown>) => {
      assert.equal(deadline.getTime(), currentEpisode.getTime() + 24 * 60 * 60 * 1000);
      Object.assign(oldRow, { status: "auto_resolved_timeout", unresolvedSince: null, updatedAt: timedOutAt.toISOString() });
      savedTimeoutEvent = { id: "legacy-timeout", ...event, createdAt: timedOutAt };
      return { trade: oldRow, event: savedTimeoutEvent };
    },
    getStrategyTradesByPlan: async () => [oldRow],
    updateStrategyPlan: async () => undefined,
  } as any;
  const fallbackActivation = new Date("2026-01-01T00:00:00.000Z");
  const noEventRow = makeTrade({
    id: "legacy-no-event",
    unresolvedSince: null,
    createdAt: fallbackActivation.toISOString(),
  });
  let fallbackDeadline: Date | undefined;
  const noEventStorage = {
    getUnresolvedEpisodeStart: async () => undefined,
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => Object.assign(noEventRow, patch),
    timeoutUnresolvedStrategyTradeWithEvent: async (_id: string, deadline: Date) => {
      fallbackDeadline = deadline;
      return undefined;
    },
  } as any;

  const originalPflWriter = applicationStorage.addProcessFlowLogToDB;
  applicationStorage.addProcessFlowLogToDB = async () => undefined as any;
  try {
    const ownerlessProfile = { ...profile, ownerUserId: null };
    const timedOut = await timeOutUnresolvedEpisodes(legacyStorage, ownerlessProfile, [{ plan, trades: [oldRow] }], [], 24, now);
    assert.equal(timedOut, 1);
    assert.equal(oldRow.status, "auto_resolved_timeout");
    assert.match(String(savedTimeoutEvent.note), /episode began 2026-01-01T00:00:00.000Z/);

    const fallbackNow = new Date(fallbackActivation.getTime() + 24 * 60 * 60 * 1000);
    const noEventTimedOut = await timeOutUnresolvedEpisodes(noEventStorage, ownerlessProfile, [{ plan, trades: [noEventRow] }], [], 24, fallbackNow);
    assert.equal(noEventTimedOut, 0);
    assert.equal(noEventRow.unresolvedSince.getTime(), fallbackActivation.getTime());
    assert.equal(fallbackDeadline?.getTime(), fallbackActivation.getTime() + 24 * 60 * 60 * 1000);
  } finally {
    applicationStorage.addProcessFlowLogToDB = originalPflWriter;
  }
});

function makeManualStorage(trade: any, attempts: any[] = [], additionalPlans: any[] = [], settings: Record<string, string> = {}) {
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
    getReconciliationEventsByPlan: async (planId: string) => events.filter((event) => event.planId === planId),
    updateTradeReconciliationEvent: async (eventId: string, patch: Record<string, unknown>) => {
      const event = events.find((item) => item.id === eventId);
      if (event) Object.assign(event, patch);
      return event;
    },
    updateUnresolvedStrategyTrade: async (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch);
      return { ...trade, ...patch };
    },
    updateStrategyPlan: async () => undefined,
    getSetting: async (key: string) => settings[key] === undefined ? undefined : { key, value: settings[key] },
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

test("matching symbol with a different product does not satisfy exact-trade evidence", async () => {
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
      tradingSymbol: "NIFTY26D2225200PE",
      exchange: "NFO",
      productType: "NRML",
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

test("a stale broker Positions snapshot cannot resolve the order or release exposure holds", async () => {
  const { storage, patches } = makeStorage();
  const result = await resolveTradeEvidence(
    storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    makeReports({ fetchedAt: new Date(Date.now() - 60_001) }),
    "scheduled",
  );
  assert.equal(result.resolution, "unresolved");
  assert.equal(result.reasonCode, "stale_or_untimed_report");
  assert.equal(patches.length, 0);
});

test("configured evidence freshness applies to all broker reports without changing the default", async () => {
  const observedAt = new Date(Date.now() - 90_000);
  const reports = makeReports({ fetchedAt: observedAt });
  const defaultStore = makeStorage();
  const defaultResult = await resolveTradeEvidence(
    defaultStore.storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    reports,
    "scheduled",
  );
  assert.equal(defaultResult.reasonCode, "stale_or_untimed_report");

  const configuredStore = makeStorage({ broker_trade_reconciliation_evidence_max_age_seconds: "120" });
  const configuredResult = await resolveTradeEvidence(
    configuredStore.storage,
    profile,
    plan,
    makeTrade(),
    [makeTrade()],
    [makeAttempt()],
    reports,
    "scheduled",
  );
  assert.equal(configuredResult.resolution, "open");
});

test("manual rejected exit records evidence and resumes as known-open close_failed", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const { storage, patches, events } = makeManualStorage(trade, [attempt]);
  await recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt), () => undefined);
  assert.equal(events[0]?.resolution, "open");
  assert.equal(events[0]?.triggerSource, "manual_review");
  assert.equal(events[0]?.manualEvidenceSource, "Kotak Order Book and Positions");
  assert.equal(events[0]?.actorUserId, "owner-1");
  assert.equal(new Date(events[0]?.manualEvidenceObservedAt as any).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10));
  assert.equal(patches[0]?.status, "close_failed");
  assert.equal(patches[0]?.quantity, 50);
});

test("manual confirmed-open and broker-flat outcomes use only evidence-supported lifecycle states", async () => {
  const openTrade = makeTrade();
  const openAttempt = makeAttempt();
  const openStore = makeManualStorage(openTrade, [openAttempt]);
  await recordManualTradeReviewUnlocked(openStore.storage, makeManualInput(openTrade, openAttempt, {
    outcome: "confirmed_open",
    averagePrice: 102.5,
  }), () => undefined);
  assert.equal(openStore.events[0]?.resolution, "open");
  assert.equal(openStore.patches[0]?.status, "open");

  const flatTrade = makeTrade();
  const flatAttempt = makeAttempt();
  const flatStore = makeManualStorage(flatTrade, [flatAttempt]);
  await recordManualTradeReviewUnlocked(flatStore.storage, makeManualInput(flatTrade, flatAttempt, {
    outcome: "broker_flat",
    quantity: 0,
    brokerOrderStatus: null,
  }), () => undefined);
  assert.equal(flatStore.events[0]?.resolution, "broker_flat");
  assert.equal(flatStore.patches[0]?.status, "broker_flat");
});

test("manual evidence older than the sixty-second freshness window cannot resolve an order", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const { storage, events, patches } = makeManualStorage(trade, [attempt]);
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, {
      observedAt: new Date(Date.now() - 60_001),
    }), () => undefined),
    /within the configured 60-second freshness window/,
  );
  assert.equal(events.length, 0);
  assert.equal(patches.length, 0);
});

test("manual review uses the saved evidence freshness window", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const { storage, events } = makeManualStorage(trade, [attempt], [], {
    broker_trade_reconciliation_evidence_max_age_seconds: "120",
  });
  await recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, {
    observedAt: new Date(Date.now() - 90_000),
  }), () => undefined);
  assert.equal(events[0]?.resolution, "open");
});

test("manual recovery rejects an exit with a working order or unsafe signed position", async () => {
  const trade = makeTrade({ exitAction: "SELL" });
  const attempt = makeAttempt({ purpose: "SE", side: "SELL", createdAt: new Date() });
  const { storage, events, patches } = makeManualStorage(trade, [attempt]);
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, { matchingWorkingOrderCount: 1 }), () => undefined),
    /no matching working order/,
  );
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, { quantity: -50 }), () => undefined),
    /signed Positions quantity/,
  );
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt, { actorUserId: "another-owner" }), () => undefined),
    /Only this broker profile's exact owner/,
  );
  assert.equal(events.length, 0);
  assert.equal(patches.length, 0);
});

test("manual rejected entry remains unresolved if exact-contract exposure is still present", async () => {
  const trade = makeTrade();
  const attempt = makeAttempt();
  const { storage, events, patches } = makeManualStorage(trade, [attempt]);
  await assert.rejects(
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt), () => undefined),
    /requires zero exact-contract Positions exposure/,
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
    recordManualTradeReviewUnlocked(storage, makeManualInput(trade, attempt), () => undefined),
    /Other live strategy records share this exact contract/,
  );
  assert.equal(events.length, 0);
});

test("unresolved email goes only to the exact profile owner and is sent once", async () => {
  const trade = makeTrade();
  const profileOne = { ...profile, id: "profile-1", ownerUserId: "owner-1" };
  const profileTwo = { ...profile, id: "profile-2", ownerUserId: "owner-2" };
  const { storage, events } = makeManualStorage(trade);
  const sentTo: string[] = [];
  const dependencies = {
    getOwner: async (ownerUserId: string) => ({ email: `${ownerUserId}@example.test`, firstName: ownerUserId, lastName: null }),
    send: async (message: { to: string }) => {
      sentTo.push(message.to);
      return true;
    },
  } as any;

  for (const targetProfile of [profileOne, profileTwo]) {
    const event = await createEvent(storage, targetProfile, plan, trade, makeReports(), "scheduled", "unresolved", "insufficient_exact_evidence");
    await notifyOwnerIfNeeded(storage, event, trade, plan, targetProfile, "No definitive broker evidence.", dependencies);
  }
  assert.deepEqual(sentTo, ["owner-1@example.test", "owner-2@example.test"]);
  assert.equal(events.every((event) => event.notificationStatus === "sent"), true);
});

test("failed unresolved alert delivery stays visible and does not resend on every poll", async () => {
  const trade = makeTrade();
  const { storage, events } = makeManualStorage(trade);
  const sentTo: string[] = [];
  const dependencies = {
    getOwner: async (ownerUserId: string) => ({ email: `${ownerUserId}@example.test`, firstName: null, lastName: null }),
    send: async (message: { to: string }) => {
      sentTo.push(message.to);
      return false;
    },
  } as any;
  const firstEvent = await createEvent(storage, profile, plan, trade, makeReports(), "scheduled", "unresolved", "insufficient_exact_evidence");
  await notifyOwnerIfNeeded(storage, firstEvent, trade, plan, profile, "No definitive broker evidence.", dependencies);
  assert.equal(events[0]?.notificationStatus, "failed");

  const laterEvent = await createEvent(storage, profile, plan, trade, makeReports(), "scheduled", "unresolved", "insufficient_exact_evidence");
  assert.equal(laterEvent.notificationStatus, "failed");
  assert.equal(laterEvent.notificationError, "Email delivery failed; check configured mail service");
  assert.equal(laterEvent.notificationDedupKey, null);
  await notifyOwnerIfNeeded(storage, laterEvent, trade, plan, profile, "No definitive broker evidence.", dependencies);
  assert.deepEqual(sentTo, ["owner-1@example.test"]);
});

test("scheduled cycles check each eligible UCC once and continue after one profile fails", async () => {
  const profiles = [
    { id: "profile-a", isArchived: false },
    { id: "profile-b", isArchived: false },
    { id: "profile-empty", isArchived: false },
    { id: "profile-archived", isArchived: true },
  ] as any[];
  const plansByProfile: Record<string, any[]> = {
    "profile-a": [{ id: "plan-a", brokerConfigId: "profile-a" }],
    "profile-b": [{ id: "plan-b", brokerConfigId: "profile-b" }],
    "profile-empty": [{ id: "plan-empty", brokerConfigId: "profile-empty" }],
    "profile-archived": [{ id: "plan-archived", brokerConfigId: "profile-archived" }],
  };
  const tradesByPlan: Record<string, any[]> = {
    "plan-a": [makeTrade({ id: "trade-a", planId: "plan-a", status: "unresolved" })],
    "plan-b": [makeTrade({ id: "trade-b", planId: "plan-b", status: "close_failed" })],
    "plan-empty": [],
    "plan-archived": [makeTrade({ id: "trade-archived", planId: "plan-archived" })],
  };
  const tradesById = Object.fromEntries(Object.values(tradesByPlan).flat().map((trade) => [trade.id, trade]));
  const storage = {
    getStrategyPlansByBrokerConfigId: async (profileId: string) => plansByProfile[profileId] ?? [],
    getStrategyTradesByPlan: async (planId: string) => tradesByPlan[planId] ?? [],
    getStrategyTrade: async (tradeId: string) => tradesById[tradeId],
  } as any;
  const checked: string[] = [];
  const resumed: string[] = [];
  const originalConsoleError = console.error;
  console.error = () => undefined;
  try {
    const checkedProfiles = await runReconciliationCycle(
      storage,
      profiles,
      async (_storage, targetProfile) => {
        checked.push(targetProfile.id);
        if (targetProfile.id === "profile-a") throw new Error("report fetch failed");
        return { checked: 1, resolved: 0, unresolved: 0, retryEligibleTradeIds: ["trade-b"] };
      },
      async (_storage, planId, blockType, targetProfile) => {
        resumed.push(`${targetProfile.id}:${planId}:${blockType}`);
      },
    );
    assert.equal(checkedProfiles, 2);
  } finally {
    console.error = originalConsoleError;
  }
  assert.deepEqual(checked, ["profile-a", "profile-b"]);
  assert.deepEqual(resumed, ["profile-b:plan-b:uptrendLegs"]);
});

test("broker reconciliation interval defaults to sixty seconds and validates the saved range", () => {
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds(undefined), 60);
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds("60"), 60);
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds("5"), 5);
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds("3600"), 3600);
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds("4"), 60);
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds("3601"), 60);
  assert.equal(resolveBrokerTradeReconciliationIntervalSeconds("5.5"), 60);
});

test("broker evidence freshness defaults to sixty seconds and validates the saved range", () => {
  assert.equal(resolveBrokerReconciliationEvidenceMaxAgeSeconds(undefined), 60);
  assert.equal(parseBrokerReconciliationEvidenceMaxAgeSeconds("60"), 60);
  assert.equal(parseBrokerReconciliationEvidenceMaxAgeSeconds("1"), 1);
  assert.equal(parseBrokerReconciliationEvidenceMaxAgeSeconds("3600"), 3600);
  assert.equal(parseBrokerReconciliationEvidenceMaxAgeSeconds("0"), undefined);
  assert.equal(parseBrokerReconciliationEvidenceMaxAgeSeconds("3601"), undefined);
  assert.equal(parseBrokerReconciliationEvidenceMaxAgeSeconds("1.5"), undefined);
  assert.equal(resolveBrokerReconciliationEvidenceMaxAgeSeconds("invalid"), 60);
});

test("the entry hold spans sibling plans for the same strategy/profile but not other profiles", async () => {
  const currentPlan = { id: "plan-current", configId: "config-1", brokerConfigId: "profile-1" } as any;
  const plans = [
    currentPlan,
    { id: "plan-sibling", configId: "config-1", brokerConfigId: "profile-1" },
    { id: "plan-other-profile", configId: "config-1", brokerConfigId: "profile-2" },
    { id: "plan-other-strategy", configId: "config-2", brokerConfigId: "profile-1" },
  ];
  let unresolvedSibling = [makeTrade({ id: "trade-sibling", planId: "plan-sibling", status: "unresolved" })];
  const storage = {
    getStrategyPlansByConfig: async (configId: string) => plans.filter((plan) => plan.configId === configId),
    getUnresolvedTradesByPlan: async (planId: string) => planId === "plan-sibling" ? unresolvedSibling : [],
  } as any;
  assert.deepEqual(
    (await getUnresolvedTradesForStrategyProfile(storage, currentPlan)).map((trade) => trade.id),
    ["trade-sibling"],
  );
  unresolvedSibling = [];
  assert.deepEqual(await getUnresolvedTradesForStrategyProfile(storage, currentPlan), []);
});
