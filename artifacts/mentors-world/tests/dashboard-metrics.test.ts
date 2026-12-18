import assert from "node:assert/strict";
import test from "node:test";
import type { Holding, Position } from "@shared/schema";
import {
  aggregateDashboardMetric,
  calculatePositionMetrics,
  getFreshLivePrices,
  getHoldingMetrics,
  splitPositionsBySegment,
} from "../src/lib/dashboard-metrics";

function holding(overrides: Partial<Holding> = {}): Holding {
  return {
    trading_symbol: "ACME",
    quantity: 2,
    average_price: 100,
    current_price: 90,
    invested_value: 200,
    current_value: 180,
    pnl: -20,
    pnl_percent: -10,
    today_pnl: -20,
    today_pnl_percent: -10,
    prev_close: 100,
    ...overrides,
  };
}

function position(overrides: Partial<Position> = {}): Position {
  return {
    trading_symbol: "ACME",
    exchange: "nse_cm",
    quantity: 2,
    buy_avg: 100,
    sell_avg: 0,
    ltp: 90,
    pnl: -20,
    realised_pnl: 0,
    unrealised_pnl: -20,
    ...overrides,
  };
}

test("holding metrics retain negative P&L and update from live prices", () => {
  const metrics = getHoldingMetrics(holding(), new Map([["ACME", 95]]));
  assert.equal(metrics.currentPrice, 95);
  assert.equal(metrics.currentValue, 190);
  assert.equal(metrics.investedValue, 200);
  assert.equal(metrics.totalPnl, -10);
  assert.equal(metrics.totalPnlPercent, -5);
  assert.equal(metrics.todayPnl, -10);
  assert.equal(metrics.todayPnlPercent, -5);
});

test("missing previous close remains unavailable instead of becoming zero", () => {
  const metrics = getHoldingMetrics(holding({
    prev_close: null,
    today_pnl: null,
    today_pnl_percent: null,
  }), new Map());
  assert.equal(metrics.todayPnl, null);
  assert.equal(metrics.todayPnlPercent, null);
});

test("segment aggregates isolate equity from NFO and preserve partial coverage", () => {
  const equity = position({ trading_symbol: "EQUITY", pnl: -12, unrealised_pnl: -12 });
  const nfo = position({
    trading_symbol: "NIFTY26CE",
    exchange: "nse_fo",
    quantity: -2,
    buy_avg: 0,
    sell_avg: 100,
    ltp: 110,
    pnl: null,
    realised_pnl: null,
    unrealised_pnl: null,
  });
  const segments = splitPositionsBySegment([equity, nfo]);

  assert.deepEqual(segments.equityPositions, [equity]);
  assert.deepEqual(segments.nfoPositions, [nfo]);
  assert.equal(calculatePositionMetrics(segments.equityPositions, new Map()).totalPnl.value, -12);
  assert.equal(
    calculatePositionMetrics(segments.nfoPositions, new Map([["NIFTY26CE", 110]])).unrealisedPnl.value,
    -20,
  );
});

test("aggregates show a known partial sum without hiding missing-source coverage", () => {
  assert.deepEqual(aggregateDashboardMetric([0, null, -7]), {
    value: -7,
    known: 2,
    total: 3,
  });
  assert.deepEqual(aggregateDashboardMetric([null, null]), {
    value: null,
    known: 0,
    total: 2,
  });
});

test("stale or invalid SFeed ticks are excluded from current-price calculations", () => {
  const ticks = new Map([
    ["FRESH", { price: 105, receivedAt: 90_000 }],
    ["STALE", { price: 200, receivedAt: 89_999 }],
    ["FUTURE", { price: 300, receivedAt: 100_001 }],
    ["INVALID", { price: 0, receivedAt: 99_000 }],
  ]);

  assert.deepEqual([...getFreshLivePrices(ticks, 100_000)], [["FRESH", 105]]);
});
