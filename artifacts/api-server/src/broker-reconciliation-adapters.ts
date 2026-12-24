import type { BrokerConfig } from "@workspace/db";
import EL from "./kotak-api-adapter";
import { normalizeKotakOrder, normalizeKotakPosition } from "./kotak-dashboard-normalization";

export type ReportAvailability = "available" | "unavailable";

export interface ReconciliationOrder {
  brokerOrderId: string;
  tradingSymbol: string;
  exchange: string;
  productType: string;
  side: string;
  quantity: number;
  averagePrice: number;
  status: string;
}

export interface ReconciliationPosition {
  tradingSymbol: string;
  exchange: string;
  productType: string;
  quantity: number;
  quantityExplicit: boolean;
  averagePrice: number | null;
}

export interface ReconciliationReport {
  availability: ReportAvailability;
  fetchedAt: Date;
  rows: ReconciliationOrder[] | ReconciliationPosition[];
  error?: string;
}

export interface BrokerReconciliationReports {
  provider: string;
  apiVersion: string;
  contractVersion: string;
  orderBook: ReconciliationReport;
  tradeBook: ReconciliationReport;
  positions: ReconciliationReport;
}

export interface BrokerReconciliationAdapter {
  provider: string;
  apiVersion: string;
  contractVersion: string;
  fetchReports(profile: BrokerConfig): Promise<BrokerReconciliationReports>;
}

function asRows(response: { success: boolean; data?: unknown[]; error?: string }): {
  availability: ReportAvailability;
  rows: Record<string, unknown>[];
  error?: string;
} {
  if (!response.success || !Array.isArray(response.data)) {
    return { availability: "unavailable", rows: [], error: response.error || "Broker report was not a valid array" };
  }
  if (response.data.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    return { availability: "unavailable", rows: [], error: "Broker report contained malformed rows" };
  }
  return { availability: "available", rows: response.data as Record<string, unknown>[] };
}

function upper(value: string | null | undefined): string {
  return String(value ?? "").trim().toUpperCase();
}

function canonicalExchange(value: string | null | undefined): string {
  const normalized = upper(value);
  return ({
    NSE_CM: "NSE",
    NSE_FO: "NFO",
    BSE_CM: "BSE",
    BSE_FO: "BFO",
    MCX_FO: "MCX",
    CDE_FO: "CDS",
  } as Record<string, string>)[normalized] ?? normalized;
}

export function normalizeOrderRows(rawRows: Record<string, unknown>[]): ReconciliationOrder[] {
  return rawRows.map((raw) => {
    const order = normalizeKotakOrder(raw);
    return {
      brokerOrderId: order.order_id,
      tradingSymbol: upper(order.trading_symbol),
      exchange: canonicalExchange(order.exchange),
      productType: upper(order.product),
      side: upper(raw.transactionType ?? raw.transaction_type ?? raw.trnsTp ?? raw.tt ?? order.transaction_type),
      quantity: order.quantity,
      averagePrice: order.price,
      status: upper(raw.ordSt ?? raw.ordSts ?? raw.status ?? raw.stat ?? raw.stText),
    };
  }).filter((row) => row.brokerOrderId !== "");
}

function explicitNumber(...values: unknown[]): number {
  for (const value of values) {
    if (value === undefined || value === null || value === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function normalizeTradeRows(rawRows: Record<string, unknown>[]): ReconciliationOrder[] {
  return rawRows.map((raw) => {
    const order = normalizeKotakOrder(raw);
    return {
      brokerOrderId: order.order_id,
      tradingSymbol: upper(order.trading_symbol),
      exchange: canonicalExchange(order.exchange),
      productType: upper(order.product),
      side: upper(raw.transactionType ?? raw.transaction_type ?? raw.trnsTp ?? raw.tt ?? order.transaction_type),
      // Trade Book fill fields only. Order quantity/limit price are not fill evidence.
      quantity: explicitNumber(raw.fldQty, raw.filledQty),
      averagePrice: explicitNumber(raw.avgPrc, raw.avgPrice),
      status: upper(raw.ordSt ?? raw.ordSts ?? raw.status ?? raw.stText),
    };
  }).filter((row) => row.brokerOrderId !== "");
}

export function aggregateTradeBookFill(
  rows: ReconciliationOrder[],
  brokerOrderId: string,
): ReconciliationOrder | undefined {
  const matching = rows.filter((row) => row.brokerOrderId === brokerOrderId);
  if (
    matching.length === 0
    || matching.some((row) => row.quantity <= 0 || row.averagePrice <= 0)
    || matching.some((row) => !(
      row.tradingSymbol === matching[0].tradingSymbol
      && row.exchange === matching[0].exchange
      && row.productType === matching[0].productType
      && row.side === matching[0].side
    ))
  ) return undefined;
  const quantity = matching.reduce((sum, row) => sum + row.quantity, 0);
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return undefined;
  const value = matching.reduce((sum, row) => sum + row.quantity * row.averagePrice, 0);
  return {
    ...matching[0],
    quantity,
    averagePrice: value / quantity,
  };
}

function hasExplicitPositionQuantity(raw: Record<string, unknown>): boolean {
  const finite = (value: unknown) => value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));
  if (finite(raw.qty) || finite(raw.quantity)) return true;
  const buy = raw.flBuyQty ?? raw.buyQuantity ?? raw.buyQty;
  const sell = raw.flSellQty ?? raw.sellQuantity ?? raw.sellQty;
  return finite(buy) && finite(sell);
}

export function normalizePositionRows(rawRows: Record<string, unknown>[]): ReconciliationPosition[] {
  return rawRows.map((raw) => {
    const position = normalizeKotakPosition(raw);
    const rawAveragePrice = position.quantity > 0 ? position.buy_avg : position.quantity < 0 ? position.sell_avg : null;
    const averagePrice = rawAveragePrice != null && Number.isFinite(rawAveragePrice) ? rawAveragePrice : null;
    return {
      tradingSymbol: upper(position.trading_symbol),
      exchange: canonicalExchange(position.exchange),
      productType: upper(position.product_type),
      quantity: position.quantity,
      quantityExplicit: hasExplicitPositionQuantity(raw),
      averagePrice: averagePrice !== null && averagePrice > 0 ? averagePrice : null,
    };
  }).filter((row) => row.tradingSymbol !== "" && row.exchange !== "");
}

const kotakV3Adapter: BrokerReconciliationAdapter = {
  provider: "kotak_neo",
  apiVersion: "v3_current",
  contractVersion: "reconciliation-v1",
  async fetchReports(profile) {
    const [orderResponse, tradeResponse, positionResponse] = await Promise.all([
      EL.getOrderBook(profile),
      EL.getTradeBook(profile),
      EL.getPositions(profile),
    ]);
    const fetchedAt = new Date();
    const rawOrder = asRows(orderResponse);
    const rawTrade = asRows(tradeResponse);
    const rawPositions = asRows(positionResponse);
    const makeOrderReport = (raw: ReturnType<typeof asRows>): ReconciliationReport => ({
      availability: raw.availability,
      fetchedAt,
      rows: raw.availability === "available" ? normalizeOrderRows(raw.rows) : [],
      ...(raw.error ? { error: raw.error } : {}),
    });
    const makeTradeReport = (raw: ReturnType<typeof asRows>): ReconciliationReport => ({
      availability: raw.availability,
      fetchedAt,
      rows: raw.availability === "available" ? normalizeTradeRows(raw.rows) : [],
      ...(raw.error ? { error: raw.error } : {}),
    });
    return {
      provider: this.provider,
      apiVersion: this.apiVersion,
      contractVersion: this.contractVersion,
      orderBook: makeOrderReport(rawOrder),
      tradeBook: makeTradeReport(rawTrade),
      positions: {
        availability: rawPositions.availability,
        fetchedAt,
        rows: rawPositions.availability === "available" ? normalizePositionRows(rawPositions.rows) : [],
        ...(rawPositions.error ? { error: rawPositions.error } : {}),
      },
    };
  },
};

const adapters = new Map<string, BrokerReconciliationAdapter>([
  ["kotak_neo:v3_current", kotakV3Adapter],
]);

export function resolveBrokerReconciliationAdapter(
  profile: Pick<BrokerConfig, "brokerName" | "apiVersion">,
): BrokerReconciliationAdapter | undefined {
  if (!profile.brokerName || !profile.apiVersion) return undefined;
  return adapters.get(`${profile.brokerName}:${profile.apiVersion}`);
}

export function isWorkingOrderStatus(status: string): boolean {
  return [
    "OPEN",
    "PENDING",
    "TRIGGER_PENDING",
    "OPEN PENDING",
    "AMO REQ RECEIVED",
    "VALIDATION PENDING",
    "PUT ORDER REQ RECEIVED",
    "MODIFY PENDING",
    "PARTIALLY FILLED",
    "PARTIAL",
    "PARTIALLY EXECUTED",
    "OPEN PARTIALLY EXECUTED",
    "AFTER MARKET ORDER REQ RECEIVED",
  ].includes(upper(status));
}

export function isFilledOrderStatus(status: string): boolean {
  return ["COMPLETE", "COMPLETED", "FILLED"].includes(upper(status));
}

export function isRejectedOrderStatus(status: string): boolean {
  return ["REJECTED", "CANCELLED", "CANCELED"].includes(upper(status));
}

export function isRecognizedOrderStatus(status: string): boolean {
  return [
    "OPEN", "PENDING", "TRIGGER_PENDING", "OPEN PENDING", "AMO REQ RECEIVED",
    "VALIDATION PENDING", "PUT ORDER REQ RECEIVED", "MODIFY PENDING",
    "COMPLETE", "COMPLETED", "FILLED", "PARTIALLY FILLED", "PARTIAL",
    "PARTIALLY EXECUTED", "OPEN PARTIALLY EXECUTED", "AFTER MARKET ORDER REQ RECEIVED",
    "REJECTED", "CANCELLED", "CANCELED",
  ].includes(upper(status));
}

export function confirmsBrokerFlat(
  position: ReconciliationPosition | undefined,
  matchingWorkingOrderCount: number,
): boolean {
  return Boolean(position?.quantityExplicit && position.quantity === 0 && matchingWorkingOrderCount === 0);
}
