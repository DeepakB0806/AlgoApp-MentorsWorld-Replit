import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  isKotakAuthFailure,
  parseKotakOrderHistoryResponse,
  persistUnknownKotakBasket,
  prepareKotakExitFromUnresolvedBasket,
  recheckKotakBasketWithReports,
  reconcileKotakOrderHistory,
  shouldBlockKotakEntry,
  unresolvedTradeWouldBeCleared,
  withKotakApiRequest,
} from "../src/kotak-order-reconciliation";
import type { StrategyTrade } from "@workspace/db";

const orderId = "KOTAK-ORDER-1";
const historyEvent = (patch: Record<string, unknown> = {}) => ({
  nOrdNo: orderId,
  flDtTm: "20-Jul-2025 20:21:42",
  ordSt: "complete",
  qty: 25,
  avgPrc: "101.25",
  rejRsn: "",
  ...patch,
});

test("accepts the documented order-history envelope and exact requested ID", () => {
  const result = parseKotakOrderHistoryResponse({
    stat: "Ok",
    stCode: 200,
    data: [historyEvent()],
  }, orderId);
  assert.equal(result.success, true);
  if (result.success) assert.equal(result.rows[0]?.nOrdNo, orderId);
});

test("rejects failed envelopes, missing arrays, and mismatched order IDs", () => {
  assert.equal(parseKotakOrderHistoryResponse({ stat: "Not_Ok", stCode: 400, emsg: "failure", data: [] }, orderId).success, false);
  assert.equal(parseKotakOrderHistoryResponse({ stat: "Ok", stCode: 500, data: [historyEvent()] }, orderId).success, false);
  assert.equal(parseKotakOrderHistoryResponse({ stat: "Ok", data: [historyEvent()] }, orderId).success, false);
  assert.equal(parseKotakOrderHistoryResponse({ stat: "Ok", data: {} }, orderId).success, false);
  assert.equal(parseKotakOrderHistoryResponse({ stat: "Ok", data: [{ ...historyEvent(), nOrdNo: "OTHER" }] }, orderId).success, false);
});

test("accepts the legacy array shape only when every row matches the order ID", () => {
  assert.equal(parseKotakOrderHistoryResponse([historyEvent()], orderId).success, true);
  assert.equal(parseKotakOrderHistoryResponse([historyEvent(), { ...historyEvent(), nOrdNo: "OTHER" }], orderId).success, false);
});

test("selects the latest lifecycle event by time, independent of array order", () => {
  const open = historyEvent({ ordSt: "open pending", flDtTm: "20-Jul-2025 20:20:00", avgPrc: "0.00" });
  const complete = historyEvent({ ordSt: "complete", flDtTm: "20-Jul-2025 20:21:42" });
  for (const rows of [[open, complete], [complete, open]]) {
    assert.deepEqual(reconcileKotakOrderHistory(rows, orderId, 25), {
      status: "COMPLETED", filledQuantity: 25, averagePrice: 101.25, reason: "",
    });
  }
});

test("keeps conflicting lifecycle statuses unresolved when timestamps tie", () => {
  const rows = [
    historyEvent({ ordSt: "rejected" }),
    historyEvent({ ordSt: "open pending" }),
  ];
  assert.equal(reconcileKotakOrderHistory(rows, orderId, 25).status, "UNKNOWN");
});

test("uses the latest timestamp even when lifecycle statuses match", () => {
  const earlier = historyEvent({ flDtTm: "20-Jul-2025 20:20:00", avgPrc: "100.00" });
  const later = historyEvent({ flDtTm: "20-Jul-2025 20:21:42", avgPrc: "101.25" });
  for (const rows of [[earlier, later], [later, earlier]]) {
    assert.equal(reconcileKotakOrderHistory(rows, orderId, 25).averagePrice, 101.25);
  }
  assert.equal(
    reconcileKotakOrderHistory(
      [historyEvent({ flDtTm: undefined }), historyEvent({ flDtTm: undefined })],
      orderId,
      25,
    ).status,
    "UNKNOWN",
  );
});

test("accepts only a verified positive complete fill", () => {
  assert.equal(reconcileKotakOrderHistory([historyEvent()], orderId, 25).status, "COMPLETED");
  assert.equal(reconcileKotakOrderHistory([historyEvent({ avgPrc: "0.00" })], orderId, 25).status, "UNKNOWN");
  assert.equal(reconcileKotakOrderHistory([historyEvent({ qty: 0 })], orderId, 25).status, "UNKNOWN");
});

test("confirmed zero-fill reject and cancel are terminal non-open outcomes", () => {
  assert.equal(reconcileKotakOrderHistory([historyEvent({ ordSt: "rejected", avgPrc: "0.00" })], orderId, 25).status, "REJECTED");
  assert.equal(reconcileKotakOrderHistory([historyEvent({ ordSt: "cancelled", avgPrc: "0.00" })], orderId, 25).status, "CANCELLED");
});

test("partial fills use matching Trade Book records and remain unresolved while live", () => {
  const book = [
    { nOrdNo: orderId, fldQty: 10, avgPrc: "100.00" },
    { nOrdNo: orderId, fldQty: 5, avgPrc: "103.00" },
    { nOrdNo: "OTHER", fldQty: 50, avgPrc: "1.00" },
  ];
  const terminal = reconcileKotakOrderHistory(
    [historyEvent({ ordSt: "cancelled", avgPrc: "0.00" })], orderId, 25, book,
  );
  assert.equal(terminal.status, "PARTIAL_TERMINAL");
  assert.equal(terminal.filledQuantity, 15);
  assert.equal(terminal.averagePrice, 101);

  const live = reconcileKotakOrderHistory(
    [historyEvent({ ordSt: "open pending", avgPrc: "0.00" })], orderId, 25, book,
  );
  assert.equal(live.status, "OPEN_PARTIAL");
  assert.equal(live.filledQuantity, 15);
});

test("an unrecognized lifecycle status resolves only from exact, consistent full Trade Book evidence", () => {
  const unknown = historyEvent({ ordSt: "broker-new-state", avgPrc: "0.00" });
  const fullFill = reconcileKotakOrderHistory(
    [unknown],
    orderId,
    25,
    [{ nOrdNo: orderId, fldQty: 25, avgPrc: "102.50" }],
  );
  assert.deepEqual(fullFill, {
    status: "COMPLETED",
    filledQuantity: 25,
    averagePrice: 102.5,
    reason: "",
  });

  const missingRequest = reconcileKotakOrderHistory(
    [unknown],
    orderId,
    null,
    [{ nOrdNo: orderId, fldQty: 25, avgPrc: "102.50" }],
  );
  assert.equal(missingRequest.status, "UNKNOWN");
  assert.match(missingRequest.reason, /broker-new-state/);
  assert.match(missingRequest.reason, /requested quantity could not be verified/);

  const conflictingHistoryQuantity = reconcileKotakOrderHistory(
    [historyEvent({ ordSt: "broker-new-state", qty: 50 })],
    orderId,
    25,
    [{ nOrdNo: orderId, fldQty: 25, avgPrc: "102.50" }],
  );
  assert.equal(conflictingHistoryQuantity.status, "UNKNOWN");

  const sanitizedStatus = reconcileKotakOrderHistory(
    [historyEvent({ ordSt: `unknown\u0000${"x".repeat(100)}` })],
    orderId,
    25,
  );
  assert.equal(sanitizedStatus.status, "UNKNOWN");
  assert.doesNotMatch(sanitizedStatus.reason, /[\u0000-\u001f\u007f]/);
  assert.doesNotMatch(sanitizedStatus.reason, /x{74}/);
});

test("partial or inconsistent Trade Book evidence stays unresolved with its verified quantity", () => {
  const partial = reconcileKotakOrderHistory(
    [historyEvent({ ordSt: "broker-new-state", avgPrc: "0.00" })],
    orderId,
    25,
    [{ nOrdNo: orderId, fldQty: 15, avgPrc: "101.00" }],
  );
  assert.equal(partial.status, "OPEN_PARTIAL");
  assert.equal(partial.filledQuantity, 15);
  assert.equal(partial.averagePrice, 101);
  assert.match(partial.reason, /broker-new-state/);
  assert.match(partial.reason, /remainder unresolved/);

  assert.equal(
    reconcileKotakOrderHistory(
      [historyEvent({ ordSt: "broker-new-state" })],
      orderId,
      25,
      [{ nOrdNo: "OTHER", fldQty: 25, avgPrc: "101.00" }],
    ).status,
    "UNKNOWN",
  );
  assert.equal(
    reconcileKotakOrderHistory(
      [historyEvent({ ordSt: "broker-new-state" })],
      orderId,
      25,
      [
        { nOrdNo: orderId, fldQty: 25, avgPrc: "101.00" },
        { nOrdNo: orderId, fldQty: "invalid", avgPrc: "101.00" },
      ],
    ).status,
    "UNKNOWN",
  );
  assert.equal(
    reconcileKotakOrderHistory(
      [historyEvent({ ordSt: "broker-new-state" })],
      orderId,
      25,
      [{ nOrdNo: orderId, fldQty: 30, avgPrc: "101.00" }],
    ).status,
    "UNKNOWN",
  );
  assert.equal(
    reconcileKotakOrderHistory(
      [historyEvent({ ordSt: "broker-new-state" })],
      orderId,
      25,
      [{ nOrdNo: orderId, fldQty: 25, avgPrc: "0.00" }],
    ).status,
    "UNKNOWN",
  );
});

test("a Trade Book miss alone does not establish zero fill", () => {
  const noFillClaim: Record<string, unknown> = historyEvent({ ordSt: "cancelled" });
  delete noFillClaim.avgPrc;
  assert.equal(reconcileKotakOrderHistory([noFillClaim], orderId, 25, []).status, "UNKNOWN");
});

test("missing or mismatched order IDs and impossible quantities remain unresolved", () => {
  assert.equal(reconcileKotakOrderHistory([historyEvent({ nOrdNo: "OTHER" })], orderId, 25).status, "UNKNOWN");
  assert.equal(reconcileKotakOrderHistory([historyEvent({ qty: 50 })], orderId, 25).status, "UNKNOWN");
  assert.equal(reconcileKotakOrderHistory([historyEvent()], "", 25).status, "UNKNOWN");
});

test("an open order quantity is not mistaken for a filled quantity", () => {
  assert.equal(
    reconcileKotakOrderHistory([historyEvent({ ordSt: "open pending", avgPrc: "0.00" })], orderId, 25).status,
    "UNKNOWN",
  );
});

test("Kotak API dispatch is serialized and spaced below ten requests per second", async () => {
  let active = 0;
  let maxActive = 0;
  const starts: number[] = [];
  await Promise.all(Array.from({ length: 3 }, () => withKotakApiRequest(async () => {
    starts.push(Date.now());
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
  })));
  assert.equal(maxActive, 1);
  assert.ok(starts[2] - starts[0] >= 240, "expected at least two 125ms dispatch gaps");
});

test("auth failures stop retries while ordinary order misses do not look like auth failures", () => {
  assert.equal(isKotakAuthFailure({ httpStatus: 401 }, "request failed"), true);
  assert.equal(isKotakAuthFailure({ kotakCode: "403" }, "request failed"), true);
  assert.equal(isKotakAuthFailure(undefined, "session expired"), true);
  assert.equal(isKotakAuthFailure(undefined, "order not found"), false);
});

test("unresolved Kotak entries block entries but never block exits", () => {
  assert.equal(shouldBlockKotakEntry("kotak_neo", "ENTRY", 1), true);
  assert.equal(shouldBlockKotakEntry("kotak_neo", "EXIT", 1), false);
  assert.equal(shouldBlockKotakEntry("kotak_neo", "ENTRY", 0), false);
  assert.equal(shouldBlockKotakEntry("binance", "ENTRY", 1), false);
});

test("trade clear preflight retains unresolved rows in all-clear and old-row ranges", () => {
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  assert.equal(unresolvedTradeWouldBeCleared({ createdAt: "2026-01-01T00:00:00.000Z" }, "all", now), true);
  assert.equal(unresolvedTradeWouldBeCleared({ createdAt: "2026-01-01T00:00:00.000Z" }, 30, now), true);
  assert.equal(unresolvedTradeWouldBeCleared({ createdAt: "2026-12-02T12:00:00.000Z" }, 30, now), false);
  assert.equal(unresolvedTradeWouldBeCleared({ createdAt: null }, 30, now), false);
});

test("unknown later basket leg durably holds earlier confirmed fills without rollback", async () => {
  const earlier = { ...makeUnresolvedTrade("leg-1", "ORDER-1", "pending_basket"), quantity: 10, price: 101.25 };
  let current: StrategyTrade | undefined;
  const storage = {
    createOrGetUnresolvedStrategyTrade: async (trade: Partial<StrategyTrade>) => {
      current = { ...makeUnresolvedTrade("leg-2", trade.orderId || "", "unresolved"), ...trade } as StrategyTrade;
      return current;
    },
    updateStrategyTrade: async (id: string, patch: Partial<StrategyTrade>) => {
      if (id !== earlier.id) return undefined;
      Object.assign(earlier, patch);
      return earlier;
    },
  };
  const held = await persistUnknownKotakBasket(
    storage as Parameters<typeof persistUnknownKotakBasket>[0],
    {
      planId: "plan-357",
      orderId: null,
      tradingSymbol: "NIFTY-CURRENT",
      exchange: "NFO",
      action: "BUY",
      requestedQuantity: 10,
      quantity: 0,
      price: 0,
      status: "unresolved",
      webhookDataId: "signal-357",
    } as Parameters<typeof persistUnknownKotakBasket>[1],
    [earlier],
    "2026-12-03T12:00:00.000Z",
  );
  assert.equal(held.length, 2);
  assert.equal(earlier.status, "unresolved");
  assert.equal(earlier.quantity, 10);
  assert.equal(earlier.price, 101.25);
  assert.equal(current?.status, "unresolved");
  assert.equal(current?.orderId, null);
  assert.equal(current?.requestedQuantity, 10);
  assert.equal(current?.quantity, 0);
  assert.equal(current?.price, 0);
});

function makeUnresolvedTrade(
  id: string,
  orderId: string,
  status: string = "unresolved",
): StrategyTrade {
  return {
    id,
    planId: "plan-357",
    orderId,
    tradingSymbol: `NIFTY-${id}`,
    exchange: "NFO",
    action: "BUY",
    blockType: "uptrendLegs",
    legIndex: id === "leg-1" ? 0 : 1,
    orderType: "MKT",
    productType: "MIS",
    requestedQuantity: 10,
    quantity: 0,
    price: 0,
    status,
    pnl: 0,
    ltp: 0,
    webhookDataId: "signal-357",
    rejectedReason: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    executedAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:00:00.000Z",
  } as StrategyTrade;
}

function makeRecheckStorage(initialRows: StrategyTrade[]) {
  const rows = new Map(initialRows.map((row) => [row.id, { ...row }]));
  let finalizeCalls = 0;
  let eventUpdateCalls = 0;
  const storage = {
    getStrategyTrade: async (id: string) => rows.get(id),
    getStrategyTradesByPlan: async (planId: string) => [...rows.values()].filter((row) => row.planId === planId),
    getOpenTradesByPlan: async (planId: string) => [...rows.values()].filter((row) => row.planId === planId && row.status === "open"),
    updateUnresolvedStrategyTrade: async (id: string, patch: Partial<StrategyTrade>) => {
      const row = rows.get(id);
      if (!row || !["unresolved", "pending_basket"].includes(row.status)) return undefined;
      Object.assign(row, patch);
      return row;
    },
    updateBrokerErrorEventsByTradeId: async () => { eventUpdateCalls++; },
    finalizeUnresolvedKotakBasket: async (items: Array<{
      tradeId: string;
      tradePatch: Partial<StrategyTrade>;
      actionTaken: string;
    }>) => {
      if (items.some((item) => !["unresolved", "pending_basket"].includes(rows.get(item.tradeId)?.status ?? ""))) {
        throw new Error("atomic finalization precondition failed");
      }
      finalizeCalls++;
      return items.map((item) => {
        const row = rows.get(item.tradeId)!;
        Object.assign(row, item.tradePatch);
        return row;
      });
    },
  };
  return {
    storage: storage as Parameters<typeof recheckKotakBasketWithReports>[0],
    rows,
    get finalizeCalls() { return finalizeCalls; },
    get eventUpdateCalls() { return eventUpdateCalls; },
  };
}

test("pre-EXIT recheck refreshes open exposure only after the whole basket resolves", async () => {
  const state = makeRecheckStorage([makeUnresolvedTrade("leg-1", "ORDER-1")]);
  const calls: string[] = [];
  const reports = {
    getOrderHistory: async (id: string) => {
      calls.push(`history:${id}`);
      return { success: true, data: [historyEvent({ nOrdNo: id, ordSt: "broker-new-state", qty: 10, avgPrc: "0.00" })] };
    },
    getTradeBook: async () => {
      calls.push("trade-book");
      return { success: true, data: [{ nOrdNo: "ORDER-1", fldQty: 10, avgPrc: "101.25" }] };
    },
  };
  const result = await prepareKotakExitFromUnresolvedBasket(
    state.storage,
    "plan-357",
    (tradeId) => recheckKotakBasketWithReports(state.storage, "plan-357", tradeId, reports),
  );
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") {
    assert.equal(result.openTrades.length, 1);
    assert.equal(result.openTrades[0]?.status, "open");
    assert.equal(result.openTrades[0]?.quantity, 10);
    assert.equal(result.openTrades[0]?.price, 101.25);
  }
  assert.deepEqual(calls, ["history:ORDER-1", "trade-book"]);
  assert.deepEqual(Object.keys(reports).sort(), ["getOrderHistory", "getTradeBook"]);
});

test("pre-EXIT recheck holds partial unknown fills and reports the order and sanitized status", async () => {
  const state = makeRecheckStorage([makeUnresolvedTrade("leg-1", "ORDER-1")]);
  const reports = {
    getOrderHistory: async (id: string) => ({
      success: true,
      data: [historyEvent({ nOrdNo: id, ordSt: "broker-new-state", qty: 10, avgPrc: "0.00" })],
    }),
    getTradeBook: async () => ({
      success: true,
      data: [{ nOrdNo: "ORDER-1", fldQty: 4, avgPrc: "100.00" }],
    }),
  };
  const result = await prepareKotakExitFromUnresolvedBasket(
    state.storage,
    "plan-357",
    (tradeId) => recheckKotakBasketWithReports(state.storage, "plan-357", tradeId, reports),
  );
  assert.equal(result.status, "held");
  assert.match(result.message, /ORDER-1/);
  assert.match(result.message, /broker-new-state/);
  assert.match(result.message, /No EXIT order was sent/);
  assert.equal(state.rows.get("leg-1")?.status, "unresolved");
  assert.equal(state.rows.get("leg-1")?.quantity, 4);
  assert.equal(state.rows.get("leg-1")?.price, 100);
});

test("pre-EXIT automation stops without report calls when multiple unresolved baskets exist", async () => {
  const first = makeUnresolvedTrade("leg-1", "ORDER-1");
  const second = { ...makeUnresolvedTrade("leg-2", "ORDER-2"), webhookDataId: "another-signal" };
  const state = makeRecheckStorage([first, second]);
  let calls = 0;
  const result = await prepareKotakExitFromUnresolvedBasket(state.storage, "plan-357", async () => {
    calls++;
    throw new Error("must not recheck multiple baskets");
  });
  assert.equal(result.status, "held");
  assert.match(result.message, /Multiple unresolved Kotak baskets/);
  assert.equal(calls, 0);
});

test("Current v3 awaiting-clean-entry EXIT gate rechecks before normal sell execution", () => {
  const source = readFileSync(new URL("../src/te-kotak-neo-v3.ts", import.meta.url), "utf8");
  const gateStart = source.indexOf(
    'if (plan.awaitingCleanEntry && resolvedAction2 === "EXIT" && openTrades.length === 0) {',
  );
  const sellPath = source.indexOf("return executeSellSignal(storage, plan, brokerConfig, ctx);", gateStart);
  assert.ok(gateStart >= 0);
  assert.ok(sellPath > gateStart);
  const gate = source.slice(gateStart, sellPath);
  assert.match(gate, /normalizeKotakApiVersion\(brokerConfig\.apiVersion\)/);
  assert.match(gate, /prepareKotakExitFromUnresolvedBasket/);
  assert.match(gate, /ctx\.openTrades = openTrades/);
  assert.match(gate, /prepared\.status === "held"/);
});

test("later unknown basket leg preserves earlier fill, converts pending leg, and coalesces repeated checks", async () => {
  const state = makeRecheckStorage([
    makeUnresolvedTrade("leg-1", "ORDER-1", "pending_basket"),
    makeUnresolvedTrade("leg-2", "ORDER-2"),
  ]);
  const reportCalls: string[] = [];
  const reports = {
    getOrderHistory: async (id: string) => {
      reportCalls.push(`history:${id}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        success: true,
        data: [{
          nOrdNo: id,
          flDtTm: "20-Jul-2025 20:21:42",
          ordSt: id === "ORDER-1" ? "complete" : "open pending",
          qty: 10,
          avgPrc: id === "ORDER-1" ? "101.25" : "0",
        }],
      };
    },
    getTradeBook: async () => {
      reportCalls.push("trade-book");
      return { success: true, data: [] };
    },
  };
  // The injected reader exposes only GET/report operations, so reconciliation
  // cannot reach an order placement, modification, cancellation, or reversal.
  assert.deepEqual(Object.keys(reports).sort(), ["getOrderHistory", "getTradeBook"]);
  const [first, second] = await Promise.all([
    recheckKotakBasketWithReports(state.storage, "plan-357", "leg-1", reports),
    recheckKotakBasketWithReports(state.storage, "plan-357", "leg-2", reports),
  ]);
  assert.equal(first.status, "unresolved");
  assert.equal(second.status, "unresolved");
  assert.equal(reportCalls.filter((call) => call.startsWith("history:")).length, 2);
  assert.equal(state.finalizeCalls, 0);
  assert.equal(state.eventUpdateCalls, 2);
  assert.equal(state.rows.get("leg-1")?.status, "unresolved");
  assert.equal(state.rows.get("leg-1")?.quantity, 10);
  assert.equal(state.rows.get("leg-1")?.price, 101.25);
  assert.equal(state.rows.get("leg-2")?.status, "unresolved");
  assert.equal(state.rows.get("leg-2")?.quantity, 0);
});

test("basket finalization is atomic and repeated reconciliation cannot downgrade terminal rows", async () => {
  const state = makeRecheckStorage([
    makeUnresolvedTrade("leg-1", "ORDER-1"),
    makeUnresolvedTrade("leg-2", "ORDER-2"),
  ]);
  const reports = {
    getOrderHistory: async (id: string) => ({
      success: true,
      data: [{
        nOrdNo: id,
        flDtTm: "20-Jul-2025 20:21:42",
        ordSt: id === "ORDER-1" ? "complete" : "cancelled",
        qty: 10,
        avgPrc: id === "ORDER-1" ? "101.25" : "0",
      }],
    }),
    getTradeBook: async () => ({ success: true, data: [] }),
  };
  const result = await recheckKotakBasketWithReports(state.storage, "plan-357", "leg-1", reports);
  assert.equal(result.status, "resolved");
  assert.equal(state.finalizeCalls, 1);
  assert.equal(state.rows.get("leg-1")?.status, "open");
  assert.equal(state.rows.get("leg-1")?.quantity, 10);
  assert.equal(state.rows.get("leg-2")?.status, "cancelled");
  await assert.rejects(
    recheckKotakBasketWithReports(state.storage, "plan-357", "leg-1", reports),
    /no longer an unresolved/,
  );
  assert.equal(state.finalizeCalls, 1);
});

test("recheck stops immediately on session/auth failure and leaves every basket leg unresolved", async () => {
  const state = makeRecheckStorage([
    makeUnresolvedTrade("leg-1", "ORDER-1", "pending_basket"),
    makeUnresolvedTrade("leg-2", "ORDER-2"),
  ]);
  const calls: string[] = [];
  const reports = {
    getOrderHistory: async (id: string) => {
      calls.push(`history:${id}`);
      return { success: false, error: "session expired", failure: { httpStatus: 401 } };
    },
    getTradeBook: async () => {
      calls.push("trade-book");
      return { success: true, data: [] };
    },
  };
  const result = await recheckKotakBasketWithReports(state.storage, "plan-357", "leg-1", reports);
  assert.equal(result.status, "unresolved");
  assert.deepEqual(calls, ["history:ORDER-1"]);
  assert.equal(state.rows.get("leg-1")?.status, "unresolved");
  assert.equal(state.rows.get("leg-2")?.status, "unresolved");
  assert.match(state.rows.get("leg-1")?.rejectedReason || "", /authenticate/i);
});
