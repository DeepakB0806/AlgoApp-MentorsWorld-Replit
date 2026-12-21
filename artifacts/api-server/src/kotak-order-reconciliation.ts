import { safeErrorMessage } from "./kotak-error-policy";
import type { InsertStrategyTrade, StrategyTrade } from "@workspace/db";
import type { IStorage } from "./storage";

export type KotakOrderReconciliationStatus =
  | "COMPLETED"
  | "PARTIAL_TERMINAL"
  | "OPEN_PARTIAL"
  | "REJECTED"
  | "CANCELLED"
  | "UNKNOWN";

export interface KotakOrderReconciliation {
  status: KotakOrderReconciliationStatus;
  filledQuantity: number;
  averagePrice: number;
  reason: string;
}

export interface KotakOrderReportReader {
  getOrderHistory(orderId: string): Promise<{
    success: boolean;
    data?: unknown[];
    error?: string;
    failure?: { httpStatus?: number | null; kotakCode?: string | null; errorMessage?: string };
  }>;
  getTradeBook(): Promise<{
    success: boolean;
    data?: unknown[];
    error?: string;
    failure?: { httpStatus?: number | null; kotakCode?: string | null; errorMessage?: string };
  }>;
}

type KotakBasketStorage = Pick<
  IStorage,
  | "getStrategyTrade"
  | "getStrategyTradesByPlan"
  | "createOrGetUnresolvedStrategyTrade"
  | "updateStrategyTrade"
  | "updateUnresolvedStrategyTrade"
  | "updateBrokerErrorEventsByTradeId"
  | "finalizeUnresolvedKotakBasket"
>;

export interface KotakBasketRecheckResult {
  status: "resolved" | "unresolved";
  checkedCount: number;
  trades: StrategyTrade[];
  message: string;
}

const activeRechecks = new Map<string, Promise<KotakBasketRecheckResult>>();

export async function persistUnknownKotakBasket(
  storage: Pick<IStorage, "createOrGetUnresolvedStrategyTrade" | "updateStrategyTrade">,
  currentTrade: InsertStrategyTrade,
  previouslyConfirmedLegs: StrategyTrade[],
  now: string,
): Promise<StrategyTrade[]> {
  const savedCurrent = await storage.createOrGetUnresolvedStrategyTrade({
    ...currentTrade,
    status: "unresolved",
  });
  const heldPrevious: StrategyTrade[] = [];
  for (const trade of previouslyConfirmedLegs) {
    const updated = await storage.updateStrategyTrade(trade.id, {
      status: "unresolved",
      updatedAt: now,
    });
    heldPrevious.push(updated || { ...trade, status: "unresolved", updatedAt: now });
  }
  return [...heldPrevious, savedCurrent];
}

export function shouldBlockKotakEntry(brokerName: string, resolvedAction: string | undefined, unresolvedCount: number): boolean {
  return brokerName === "kotak_neo" && resolvedAction !== "EXIT" && unresolvedCount > 0;
}

export function unresolvedTradeWouldBeCleared(
  trade: Pick<StrategyTrade, "createdAt">,
  days: number | "all",
  nowMs = Date.now(),
): boolean {
  if (days === "all") return true;
  if (!trade.createdAt) return false;
  const createdAt = Date.parse(trade.createdAt);
  return Number.isFinite(createdAt) && createdAt < nowMs - days * 86_400_000;
}

export function isKotakAuthFailure(
  failure: { httpStatus?: number | null; kotakCode?: string | null } | null | undefined,
  message: string,
): boolean {
  const lower = message.toLowerCase();
  return [401, 403].includes(failure?.httpStatus ?? 0)
    || ["401", "403"].includes(failure?.kotakCode ?? "")
    || lower.includes("session")
    || lower.includes("token")
    || lower.includes("unauthorized")
    || lower.includes("unauthenticated")
    || lower.includes("authentication");
}

export async function recheckKotakBasketWithReports(
  storage: KotakBasketStorage,
  planId: string,
  triggerTradeId: string,
  reports: KotakOrderReportReader,
): Promise<KotakBasketRecheckResult> {
  const trigger = await storage.getStrategyTrade(triggerTradeId);
  if (!trigger || trigger.planId !== planId || !["unresolved", "pending_basket"].includes(trigger.status)) {
    throw new Error("This trade is no longer an unresolved Kotak entry");
  }
  const basketKey = trigger.webhookDataId
    ? `${planId}:${trigger.webhookDataId}`
    : `${planId}:${trigger.id}`;
  const existing = activeRechecks.get(basketKey);
  if (existing) return existing;

  const work = performKotakBasketRecheck(storage, planId, trigger, reports);
  activeRechecks.set(basketKey, work);
  try {
    return await work;
  } finally {
    if (activeRechecks.get(basketKey) === work) activeRechecks.delete(basketKey);
  }
}

type KotakExitRecheckStorage = Pick<IStorage, "getStrategyTradesByPlan" | "getOpenTradesByPlan">;

export type KotakExitPreparation =
  | { status: "resolved"; openTrades: StrategyTrade[] }
  | { status: "held"; message: string; orderId?: string };

function safeKotakExitDetail(value: unknown, maxLength = 180): string {
  return safeErrorMessage(value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function describeUnresolvedKotakTrades(
  trades: StrategyTrade[],
  fallback: string,
): Extract<KotakExitPreparation, { status: "held" }> {
  const details = trades.slice(0, 4).map((trade) => {
    const orderId = safeKotakExitDetail(trade.orderId || "order ID unavailable", 100);
    const reason = safeKotakExitDetail(trade.rejectedReason || fallback);
    return `order ${orderId}: ${reason || fallback}`;
  });
  const omitted = trades.length > details.length ? `; and ${trades.length - details.length} more unresolved order(s)` : "";
  const summary = safeKotakExitDetail(fallback);
  return {
    status: "held",
    message: `Kotak EXIT held before sending an order. ${summary ? `${summary}. ` : ""}${details.join("; ") || "No unresolved order details are available"}${omitted}. No EXIT order was sent.`,
    orderId: safeKotakExitDetail(trades.find((trade) => trade.orderId)?.orderId || "", 100) || undefined,
  };
}

/**
 * Recheck one unresolved Current v3 entry basket before an EXIT that otherwise
 * sees no open trades. Multiple baskets or any inconclusive remainder fail closed.
 */
export async function prepareKotakExitFromUnresolvedBasket(
  storage: KotakExitRecheckStorage,
  planId: string,
  recheckBasket: (triggerTradeId: string) => Promise<KotakBasketRecheckResult>,
): Promise<KotakExitPreparation> {
  const freshOpenTrades = await storage.getOpenTradesByPlan(planId);
  const planTrades = await storage.getStrategyTradesByPlan(planId);
  const unresolved = planTrades.filter((trade) => ["unresolved", "pending_basket"].includes(trade.status));
  if (unresolved.length === 0) {
    if (freshOpenTrades.length > 0) return { status: "resolved", openTrades: freshOpenTrades };
    return {
      status: "held",
      message: "Kotak EXIT held before sending an order. No open position or unresolved entry basket was found.",
    };
  }

  const basketKeys = new Set(unresolved.map((trade) =>
    trade.webhookDataId ? `signal:${trade.webhookDataId}` : `trade:${trade.id}`,
  ));
  if (basketKeys.size !== 1) {
    return describeUnresolvedKotakTrades(
      unresolved,
      "Multiple unresolved Kotak baskets exist; automatic EXIT recheck stopped without requesting reports",
    );
  }

  const trigger = unresolved[0];
  if (!trigger) {
    return {
      status: "held",
      message: "Kotak EXIT held before sending an order. No unresolved basket could be selected.",
    };
  }

  let result: KotakBasketRecheckResult;
  try {
    result = await recheckBasket(trigger.id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Kotak recheck failed";
    return describeUnresolvedKotakTrades(unresolved, `Kotak recheck failed: ${safeKotakExitDetail(reason)}`);
  }

  const refreshedTrades = await storage.getStrategyTradesByPlan(planId);
  const remainingUnresolved = refreshedTrades.filter((trade) =>
    ["unresolved", "pending_basket"].includes(trade.status),
  );
  if (result.status !== "resolved" || remainingUnresolved.length > 0) {
    return describeUnresolvedKotakTrades(
      remainingUnresolved.length > 0 ? remainingUnresolved : result.trades,
      result.message || "Kotak has not confirmed every order outcome",
    );
  }

  const openTrades = await storage.getOpenTradesByPlan(planId);
  if (openTrades.length === 0) {
    return {
      status: "held",
      message: "Kotak recheck resolved the entry basket, but no open exposure remains; the current EXIT was not sent.",
    };
  }
  return { status: "resolved", openTrades };
}

async function performKotakBasketRecheck(
  storage: KotakBasketStorage,
  planId: string,
  trigger: StrategyTrade,
  reports: KotakOrderReportReader,
): Promise<KotakBasketRecheckResult> {
  const allTrades = await storage.getStrategyTradesByPlan(planId);
  const basket = allTrades.filter((trade) =>
    ["unresolved", "pending_basket"].includes(trade.status)
    && (trigger.webhookDataId
      ? trade.webhookDataId === trigger.webhookDataId
      : trade.id === trigger.id),
  );
  if (basket.length === 0) throw new Error("No unresolved entries remain for this signal");

  const outcomes = new Map<string, KotakOrderReconciliation>();
  const historyByTradeId = new Map<string, unknown[]>();
  let authFailureDetected = false;
  for (const trade of basket) {
    if (!trade.orderId || !trade.requestedQuantity || trade.requestedQuantity <= 0) {
      outcomes.set(trade.id, reconcileKotakOrderHistory([], trade.orderId || "", trade.requestedQuantity));
      continue;
    }
    const report = await reports.getOrderHistory(trade.orderId);
    if (!report.success || !Array.isArray(report.data)) {
      const errorMessage = safeErrorMessage(report.error || report.failure?.errorMessage || "");
      if (isKotakAuthFailure(report.failure, errorMessage)) {
        outcomes.set(trade.id, {
          status: "UNKNOWN",
          filledQuantity: 0,
          averagePrice: 0,
          reason: "Kotak session authentication failed; authenticate before rechecking again",
        });
        authFailureDetected = true;
        break;
      }
      outcomes.set(trade.id, reconcileKotakOrderHistory([], trade.orderId, trade.requestedQuantity));
      continue;
    }
    historyByTradeId.set(trade.id, report.data);
    outcomes.set(trade.id, reconcileKotakOrderHistory(report.data, trade.orderId, trade.requestedQuantity));
  }

  for (const trade of basket) {
    if (!outcomes.has(trade.id)) {
      outcomes.set(trade.id, {
        status: "UNKNOWN",
        filledQuantity: 0,
        averagePrice: 0,
        reason: authFailureDetected
          ? "Recheck stopped after Kotak session authentication failed"
          : "Order outcome remains inconclusive",
      });
    }
  }

  const needsTradeBook = !authFailureDetected && [...historyByTradeId.keys()].some((tradeId) =>
    ["UNKNOWN", "OPEN_PARTIAL", "PARTIAL_TERMINAL"].includes(outcomes.get(tradeId)?.status ?? "UNKNOWN"),
  );
  let tradeBookRows: unknown[] = [];
  if (needsTradeBook) {
    const tradeBook = await reports.getTradeBook();
    if (tradeBook.success && Array.isArray(tradeBook.data)) tradeBookRows = tradeBook.data;
  }
  if (tradeBookRows.length > 0) {
    for (const trade of basket) {
      const history = historyByTradeId.get(trade.id);
      if (!history || !trade.orderId || !trade.requestedQuantity) continue;
      outcomes.set(
        trade.id,
        reconcileKotakOrderHistory(history, trade.orderId, trade.requestedQuantity, tradeBookRows),
      );
    }
  }

  for (const trade of basket) {
    const outcome = outcomes.get(trade.id);
    if (
      outcome
      && ["REJECTED", "CANCELLED"].includes(outcome.status)
      && trade.status === "unresolved"
      && trade.quantity > 0
      && Number(trade.price || 0) > 0
    ) {
      outcomes.set(trade.id, {
        status: "PARTIAL_TERMINAL",
        filledQuantity: trade.quantity,
        averagePrice: Number(trade.price),
        reason: outcome.reason,
      });
    }
  }

  const terminalStatuses = new Set(["COMPLETED", "REJECTED", "CANCELLED", "PARTIAL_TERMINAL"]);
  const allTerminal = basket.every((trade) => terminalStatuses.has(outcomes.get(trade.id)?.status ?? "UNKNOWN"));
  const now = new Date().toISOString();
  const checkedCount = basket.filter((trade) => !!trade.orderId && !!trade.requestedQuantity && trade.requestedQuantity > 0).length;
  if (!allTerminal) {
    for (const trade of basket) {
      const outcome = outcomes.get(trade.id);
      if (!outcome) continue;
      const preservedFill = trade.status === "unresolved" && trade.quantity > 0 && Number(trade.price || 0) > 0;
      await storage.updateUnresolvedStrategyTrade(trade.id, {
        status: "unresolved",
        quantity: outcome.filledQuantity > 0 ? outcome.filledQuantity : preservedFill ? trade.quantity : 0,
        price: outcome.averagePrice > 0 ? outcome.averagePrice : preservedFill ? Number(trade.price) : 0,
        ltp: outcome.averagePrice > 0 ? outcome.averagePrice : preservedFill ? Number(trade.price) : 0,
        rejectedReason: outcome.reason || "Order remains unresolved after read-only Kotak recheck",
        updatedAt: now,
      });
      await storage.updateBrokerErrorEventsByTradeId(trade.id, {
        reconciliationStatus: "unresolved",
        actionTaken: "manual_recheck_inconclusive",
      });
    }
    const refreshed = await Promise.all(basket.map((trade) => storage.getStrategyTrade(trade.id)));
    return {
      status: "unresolved",
      checkedCount,
      trades: refreshed.filter((trade): trade is StrategyTrade => !!trade),
      message: "Kotak has not confirmed every order outcome. No order was changed or resubmitted; the basket remains blocked.",
    };
  }

  const finalizations = basket.map((trade) => {
    const outcome = outcomes.get(trade.id)!;
    const hasFill = outcome.filledQuantity > 0 && outcome.averagePrice > 0;
    const nextStatus = hasFill ? "open" : outcome.status === "CANCELLED" ? "cancelled" : "rejected_order";
    return {
      tradeId: trade.id,
      tradePatch: {
        status: nextStatus,
        requestedQuantity: trade.requestedQuantity,
        quantity: hasFill ? outcome.filledQuantity : 0,
        price: hasFill ? outcome.averagePrice : 0,
        ltp: hasFill ? outcome.averagePrice : 0,
        rejectedReason: outcome.reason || null,
        updatedAt: now,
      },
      actionTaken: hasFill ? "read_only_recheck_confirmed_fill" : `read_only_recheck_confirmed_${nextStatus}`,
    };
  });
  await storage.finalizeUnresolvedKotakBasket(finalizations);

  const refreshed = await Promise.all(basket.map((trade) => storage.getStrategyTrade(trade.id)));
  return {
    status: "resolved",
    checkedCount,
    trades: refreshed.filter((trade): trade is StrategyTrade => !!trade),
    message: "Kotak reports now establish the outcome of every submitted basket order.",
  };
}

let reportQueue: Promise<void> = Promise.resolve();
let nextReportRequestAt = 0;

// Every Current v3 API request uses one serialized process-level queue. A
// 125ms post-request gap keeps this process below Kotak's documented 10 req/s.
export function withKotakApiRequest<T>(request: () => Promise<T>): Promise<T> {
  const result = reportQueue.then(async () => {
    const waitMs = Math.max(0, nextReportRequestAt - Date.now());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      return await request();
    } finally {
      nextReportRequestAt = Date.now() + 125;
    }
  });
  reportQueue = result.then(() => undefined, () => undefined);
  return result;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function textValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function numberValue(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function parseKotakOrderHistoryResponse(
  payload: unknown,
  expectedOrderId: string,
): { success: true; rows: JsonObject[] } | { success: false; error: string } {
  if (!expectedOrderId.trim()) return { success: false, error: "Missing requested order ID" };

  let rows: unknown[];
  if (Array.isArray(payload)) {
    // Keep compatibility with the adapter's former array response shape.
    rows = payload;
  } else {
    const envelope = asObject(payload);
    if (!envelope) return { success: false, error: "Order history response was not an object" };
    if (textValue(envelope.stat).toLowerCase() !== "ok") {
      return { success: false, error: "Kotak did not confirm order history success" };
    }
    if (Number(envelope.stCode) !== 200) {
      return { success: false, error: "Kotak order history returned a non-success status code" };
    }
    if (!Array.isArray(envelope.data)) {
      return { success: false, error: "Order history response did not contain a data array" };
    }
    rows = envelope.data;
  }

  if (rows.length === 0) return { success: false, error: "Kotak returned no order history rows" };
  const objects = rows.map(asObject);
  if (objects.some((row) => !row)) return { success: false, error: "Order history contained an invalid row" };
  const expected = expectedOrderId.trim();
  if (objects.some((row) => textValue(row?.nOrdNo) !== expected)) {
    return { success: false, error: "Order history contained a missing or mismatched order ID" };
  }

  return { success: true, rows: objects as JsonObject[] };
}

function normalizeStatus(value: unknown): "complete" | "open" | "rejected" | "cancelled" | "unknown" {
  const status = textValue(value).toLowerCase().replace(/[_-]+/g, " ");
  if (["complete", "completed", "traded", "fully executed"].includes(status)) return "complete";
  if (status === "rejected" || status === "reject") return "rejected";
  if (status === "cancelled" || status === "canceled" || status === "cancel") return "cancelled";
  if (
    status === "open"
    || status === "pending"
    || status === "open pending"
    || status === "partially executed"
    || status === "partial"
    || status === "open partially executed"
    || status === "after market order req received"
  ) return "open";
  return "unknown";
}

function eventTime(event: JsonObject): number | null {
  const raw = event.flDtTm ?? event.ordDtTm ?? event.exTm ?? event.flDt;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function readFill(event: JsonObject): { quantity: number | null; price: number | null } {
  return {
    quantity: numberValue(event.fldQty ?? event.filledQty ?? event.filledShares ?? event.fil_qty),
    price: numberValue(event.avgPrc ?? event.avgPrice ?? event.avg_prc ?? event.fillPrice ?? event.fill_price),
  };
}

function tradeBookFill(
  rows: unknown[] | undefined,
  expectedOrderId: string,
  requireConsistentRows = false,
): { quantity: number; averagePrice: number } | null {
  if (!rows) return null;
  let totalQuantity = 0;
  let totalValue = 0;
  let matchingRows = 0;
  for (const value of rows) {
    const row = asObject(value);
    if (!row || textValue(row.nOrdNo) !== expectedOrderId) continue;
    matchingRows++;
    const quantity = numberValue(row.fldQty ?? row.filledQty);
    const price = numberValue(row.avgPrc ?? row.avgPrice);
    if (
      quantity == null
      || (requireConsistentRows && !Number.isInteger(quantity))
      || quantity <= 0
      || price == null
      || price <= 0
    ) {
      if (requireConsistentRows) return null;
      continue;
    }
    totalQuantity += quantity;
    totalValue += quantity * price;
  }
  if (!requireConsistentRows) {
    return totalQuantity > 0 ? { quantity: totalQuantity, averagePrice: totalValue / totalQuantity } : null;
  }
  const averagePrice = totalValue / totalQuantity;
  return matchingRows > 0 && totalQuantity > 0 && Number.isFinite(averagePrice) && averagePrice > 0
    ? { quantity: totalQuantity, averagePrice }
    : null;
}

function safeLifecycleStatus(event: JsonObject): string | null {
  const value = event.ordSt ?? event.ordSts ?? event.status ?? event.stText;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const cleaned = safeErrorMessage(String(value))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || null;
}

export function reconcileKotakOrderHistory(
  rows: unknown[],
  expectedOrderId: string,
  requestedQuantity: number | null | undefined,
  tradeBookRows?: unknown[],
): KotakOrderReconciliation {
  const safeUnknown = (reason = "Kotak order outcome is inconclusive"): KotakOrderReconciliation => ({
    status: "UNKNOWN", filledQuantity: 0, averagePrice: 0, reason,
  });
  if (!expectedOrderId.trim() || rows.length === 0) {
    return safeUnknown("Missing order history or requested order ID");
  }

  const events = rows.map(asObject);
  if (events.some((event) => !event || textValue(event.nOrdNo) !== expectedOrderId)) {
    return safeUnknown("Order history contained a missing or mismatched order ID");
  }
  const normalized = (events as JsonObject[]).map((event) => ({
    event,
    status: normalizeStatus(event.ordSt ?? event.ordSts ?? event.status ?? event.stText),
    time: eventTime(event),
  }));
  const unknownStatuses = normalized.filter((entry) => entry.status === "unknown");
  if (unknownStatuses.length > 0) {
    const unknownValues = [...new Set(unknownStatuses
      .map(({ event }) => safeLifecycleStatus(event))
      .filter((value): value is string => value !== null))];
    const statusDetail = unknownValues.length > 0
      ? `Order history contained an unrecognized lifecycle status (${unknownValues.slice(0, 3).map((value) => JSON.stringify(value)).join(", ")})`
      : "Order history contained an unrecognized lifecycle status";
    const verifiedRequestedQuantity = Number.isInteger(requestedQuantity) && (requestedQuantity as number) > 0
      ? requestedQuantity as number
      : null;
    if (verifiedRequestedQuantity == null) {
      return safeUnknown(`${statusDetail}; requested quantity could not be verified`);
    }

    const historyQuantities = normalized
      .map(({ event }) => numberValue(event.qty))
      .filter((quantity): quantity is number => quantity !== null);
    if (historyQuantities.some((quantity) => quantity !== verifiedRequestedQuantity)) {
      return safeUnknown(`${statusDetail}; order-history quantity conflicted with the verified requested quantity`);
    }
    if (normalized.some((entry) => entry.status === "rejected" || entry.status === "cancelled")) {
      return safeUnknown(`${statusDetail}; conflicting terminal status prevents fill confirmation`);
    }

    const bookFill = tradeBookFill(tradeBookRows, expectedOrderId, true);
    if (!bookFill || bookFill.quantity > verifiedRequestedQuantity) {
      return safeUnknown(`${statusDetail}; exact-order Trade Book fill evidence was missing or inconsistent`);
    }
    if (bookFill.quantity === verifiedRequestedQuantity) {
      return {
        status: "COMPLETED",
        filledQuantity: bookFill.quantity,
        averagePrice: bookFill.averagePrice,
        reason: "",
      };
    }
    return {
      status: "OPEN_PARTIAL",
      filledQuantity: bookFill.quantity,
      averagePrice: bookFill.averagePrice,
      reason: `${statusDetail}; partial fill confirmed (${bookFill.quantity}/${verifiedRequestedQuantity}), remainder unresolved`,
    };
  }

  let latest = normalized[normalized.length - 1];
  if (normalized.length > 1) {
    if (normalized.some((entry) => entry.time == null)) {
      return safeUnknown("Order history lifecycle timestamps are incomplete");
    }
    const sorted = [...normalized].sort((a, b) => (a.time as number) - (b.time as number));
    for (let index = 1; index < sorted.length; index++) {
      const prior = sorted[index - 1];
      const current = sorted[index];
      if (prior.time === current.time) {
        const priorFill = readFill(prior.event);
        const currentFill = readFill(current.event);
        const priorReason = textValue(prior.event.rejRsn ?? prior.event.rejReason ?? prior.event.reason);
        const currentReason = textValue(current.event.rejRsn ?? current.event.rejReason ?? current.event.reason);
        if (
          prior.status !== current.status
          || priorFill.quantity !== currentFill.quantity
          || priorFill.price !== currentFill.price
          || priorReason !== currentReason
        ) {
          return safeUnknown("Order history contains conflicting events at the same time");
        }
      }
    }
    latest = sorted[sorted.length - 1];
  }

  const historyQuantities = new Set(normalized
    .map(({ event }) => numberValue(event.qty))
    .filter((quantity): quantity is number => quantity != null && quantity > 0));
  const requestedQty = Number.isInteger(requestedQuantity) && (requestedQuantity as number) > 0
    ? requestedQuantity as number
    : historyQuantities.size === 1 ? [...historyQuantities][0] : null;
  if (requestedQty == null) return safeUnknown("Requested quantity could not be verified");

  const fill = readFill(latest.event);
  const bookFill = tradeBookFill(tradeBookRows, expectedOrderId);
  const confirmedQuantity = bookFill?.quantity ?? fill.quantity;
  const confirmedPrice = bookFill?.averagePrice ?? fill.price;
  const reason = safeErrorMessage(textValue(latest.event.rejRsn ?? latest.event.rejReason ?? latest.event.reason));

  if (confirmedQuantity != null && confirmedQuantity > requestedQty) {
    return safeUnknown("Kotak reported a fill quantity above the requested quantity");
  }

  if (latest.status === "complete") {
    const completeQuantity = confirmedQuantity ?? numberValue(latest.event.qty);
    if (completeQuantity != null && completeQuantity > requestedQty) {
      return safeUnknown("Kotak reported an order quantity above the requested quantity");
    }
    if (completeQuantity === requestedQty && confirmedPrice != null && confirmedPrice > 0) {
      return { status: "COMPLETED", filledQuantity: completeQuantity, averagePrice: confirmedPrice, reason };
    }
    if (completeQuantity != null && completeQuantity > 0 && confirmedPrice != null && confirmedPrice > 0) {
      return { status: "PARTIAL_TERMINAL", filledQuantity: completeQuantity, averagePrice: confirmedPrice, reason };
    }
    return safeUnknown("Completed order did not have a verified positive fill quantity and price");
  }

  if (latest.status === "rejected" || latest.status === "cancelled") {
    if (confirmedQuantity != null && confirmedQuantity > 0 && confirmedPrice != null && confirmedPrice > 0) {
      return { status: "PARTIAL_TERMINAL", filledQuantity: confirmedQuantity, averagePrice: confirmedPrice, reason };
    }
    if (fill.price === 0 && !bookFill) {
      return {
        status: latest.status === "rejected" ? "REJECTED" : "CANCELLED",
        filledQuantity: 0,
        averagePrice: 0,
        reason,
      };
    }
    return safeUnknown("Terminal order has no conclusive zero-fill or partial-fill evidence");
  }

  if (latest.status === "open" && confirmedQuantity != null && confirmedQuantity > 0 && confirmedPrice != null && confirmedPrice > 0) {
    return { status: "OPEN_PARTIAL", filledQuantity: confirmedQuantity, averagePrice: confirmedPrice, reason };
  }
  return safeUnknown("Order remains open or its fill status is inconclusive");
}
