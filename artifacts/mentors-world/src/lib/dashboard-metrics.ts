import type { Holding, Position } from "@shared/schema";

export interface MetricAggregate {
  value: number | null;
  known: number;
  total: number;
}

export interface HoldingMetrics {
  currentPrice: number | null;
  currentValue: number | null;
  investedValue: number | null;
  totalPnl: number | null;
  todayPnl: number | null;
  totalPnlPercent: number | null;
  todayPnlPercent: number | null;
}

export interface PositionMetrics {
  totalPnl: MetricAggregate;
  unrealisedPnl: MetricAggregate;
  realisedPnl: MetricAggregate;
  marketExposure: MetricAggregate;
}

export interface TimestampedLivePrice {
  price: number;
  receivedAt: number;
}

// Matches the existing SFeed health rule: a last tick older than 10 seconds is stale.
export const LIVE_PRICE_FRESHNESS_MS = 10_000;

export function getFreshLivePrices(
  ticks: ReadonlyMap<string, TimestampedLivePrice>,
  now: number,
  maxAgeMs = LIVE_PRICE_FRESHNESS_MS,
): Map<string, number> {
  return new Map(
    [...ticks.entries()]
      .filter(([, tick]) =>
        Number.isFinite(tick.price) &&
        tick.price > 0 &&
        Number.isFinite(tick.receivedAt) &&
        tick.receivedAt <= now &&
        now - tick.receivedAt <= maxAgeMs,
      )
      .map(([symbol, tick]) => [symbol, tick.price]),
  );
}

export function splitPositionsBySegment(positions: Position[]): {
  equityPositions: Position[];
  nfoPositions: Position[];
} {
  const nfoPositions = positions.filter((position) => {
    const exchange = (position.exchange || "").toLowerCase();
    return exchange.includes("nse_fo") || exchange.includes("bse_fo") || exchange === "nfo" || exchange === "bfo";
  });
  const nfoIds = new Set(nfoPositions);
  return {
    equityPositions: positions.filter((position) => !nfoIds.has(position)),
    nfoPositions,
  };
}

function finite(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function aggregateDashboardMetric(values: Array<number | null | undefined>): MetricAggregate {
  const knownValues = values.filter((value): value is number => value !== null && value !== undefined);
  return {
    value: knownValues.length > 0 ? knownValues.reduce((sum, value) => sum + value, 0) : null,
    known: knownValues.length,
    total: values.length,
  };
}

export function getHoldingMetrics(
  holding: Holding,
  livePrices: Map<string, number>,
): HoldingMetrics {
  const quantity = finite(holding.quantity) ?? 0;
  const livePrice = livePrices.get(holding.trading_symbol);
  const currentPrice = finite(livePrice) ?? finite(holding.current_price) ?? null;
  const investedValue = finite(holding.invested_value)
    ?? (finite(holding.average_price) !== undefined ? (finite(holding.average_price) ?? 0) * quantity : undefined)
    ?? null;
  const currentValue = currentPrice !== null
    ? currentPrice * quantity
    : finite(holding.current_value) ?? null;
  const brokerReportedPnl = finite(holding.pnl);
  const snapshotPrice = finite(holding.current_price);
  const totalPnl = brokerReportedPnl !== undefined
    ? livePrice !== undefined && snapshotPrice !== undefined
      ? brokerReportedPnl + (livePrice - snapshotPrice) * quantity
      : brokerReportedPnl
    : currentValue !== null && investedValue !== null
      ? currentValue - investedValue
      : null;
  const prevClose = finite(holding.prev_close);
  const todayPnl = prevClose !== undefined && prevClose > 0 && currentPrice !== null
    ? (currentPrice - prevClose) * quantity
    : finite(holding.today_pnl) ?? null;
  const todayPnlPercent = prevClose !== undefined && prevClose > 0 && currentPrice !== null
    ? ((currentPrice - prevClose) / prevClose) * 100
    : finite(holding.today_pnl_percent) ?? null;

  return {
    currentPrice,
    currentValue,
    investedValue,
    totalPnl,
    todayPnl,
    totalPnlPercent: investedValue !== null && investedValue > 0 && totalPnl !== null
      ? (totalPnl / investedValue) * 100
      : finite(holding.pnl_percent) ?? null,
    todayPnlPercent,
  };
}

function getPositionUnrealisedPnl(position: Position, livePrices: Map<string, number>): number | null {
  const reported = finite(position.unrealised_pnl);
  if (reported !== undefined) return reported;
  const quantity = finite(position.quantity) ?? 0;
  if (quantity === 0) return 0;
  const ltp = finite(livePrices.get(position.trading_symbol)) ?? finite(position.ltp);
  const averagePrice = quantity < 0 ? finite(position.sell_avg) : finite(position.buy_avg);
  if (ltp === undefined || ltp <= 0 || averagePrice === undefined || averagePrice <= 0) return null;
  return (ltp - averagePrice) * quantity;
}

export function calculatePositionMetrics(
  positions: Position[],
  livePrices: Map<string, number>,
): PositionMetrics {
  const unrealisedValues = positions.map((position) => getPositionUnrealisedPnl(position, livePrices));
  const realisedValues = positions.map((position) => finite(position.realised_pnl) ?? null);
  const totalValues = positions.map((position, index) => {
    const reportedTotal = finite(position.pnl);
    if (reportedTotal !== undefined) return reportedTotal;
    const realised = realisedValues[index];
    const unrealised = unrealisedValues[index];
    return realised !== null && unrealised !== null ? realised + unrealised : null;
  });
  const exposureValues = positions.map((position) => {
    const quantity = finite(position.quantity) ?? 0;
    if (quantity === 0) return 0;
    const ltp = finite(livePrices.get(position.trading_symbol)) ?? finite(position.ltp);
    return ltp !== undefined && ltp >= 0 ? ltp * Math.abs(quantity) : null;
  });

  return {
    totalPnl: aggregateDashboardMetric(totalValues),
    unrealisedPnl: aggregateDashboardMetric(unrealisedValues),
    realisedPnl: aggregateDashboardMetric(realisedValues),
    marketExposure: aggregateDashboardMetric(exposureValues),
  };
}
