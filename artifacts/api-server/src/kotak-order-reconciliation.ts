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

let reportQueue: Promise<void> = Promise.resolve();
let nextReportRequestAt = 0;

// The order-history and Trade Book reads share one serialized process-level
// queue. A 125ms post-request gap stays below Kotak's documented 10 req/s cap.
export function withKotakReportRequest<T>(request: () => Promise<T>): Promise<T> {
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
    if (envelope.stCode != null && Number(envelope.stCode) !== 200) {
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
): { quantity: number; averagePrice: number } | null {
  if (!rows) return null;
  let totalQuantity = 0;
  let totalValue = 0;
  for (const value of rows) {
    const row = asObject(value);
    if (!row || textValue(row.nOrdNo) !== expectedOrderId) continue;
    const quantity = numberValue(row.fldQty ?? row.filledQty);
    const price = numberValue(row.avgPrc ?? row.avgPrice);
    if (quantity == null || price == null || quantity <= 0 || price <= 0) continue;
    totalQuantity += quantity;
    totalValue += quantity * price;
  }
  return totalQuantity > 0 ? { quantity: totalQuantity, averagePrice: totalValue / totalQuantity } : null;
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
  if (normalized.some((entry) => entry.status === "unknown")) {
    return safeUnknown("Order history contained an unrecognized lifecycle status");
  }

  const distinctStatuses = new Set(normalized.map((entry) => entry.status));
  let latest = normalized[normalized.length - 1];
  if (distinctStatuses.size > 1) {
    if (normalized.some((entry) => entry.time == null)) {
      return safeUnknown("Order history lifecycle timestamps are incomplete");
    }
    const sorted = [...normalized].sort((a, b) => (a.time as number) - (b.time as number));
    for (let index = 1; index < sorted.length; index++) {
      if (sorted[index - 1].time === sorted[index].time && sorted[index - 1].status !== sorted[index].status) {
        return safeUnknown("Order history contains conflicting statuses at the same time");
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
  const reason = textValue(latest.event.rejRsn ?? latest.event.rejReason ?? latest.event.reason);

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
