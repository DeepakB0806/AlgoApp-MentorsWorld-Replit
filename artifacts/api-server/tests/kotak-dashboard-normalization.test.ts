import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeKotakHolding,
  normalizeKotakOrder,
  normalizeKotakPosition,
} from "../src/kotak-dashboard-normalization";

test("holdings daily P&L uses documented prior close, not an unsupported todayPnl field", () => {
  const holding = normalizeKotakHolding({
    symbol: "ACME",
    quantity: 2,
    averagePrice: 100,
    closingPrice: 115,
    holdingCost: 200,
    mktValue: 230,
    unrealisedGainLoss: 30,
    prevDayLtp: 100,
    todayPnl: 99999,
  });

  assert.equal(holding.pnl, 30);
  assert.equal(holding.today_pnl, 30);
  assert.equal(holding.today_pnl_percent, 15);
  assert.equal(holding.prev_close, 100);
});

test("holdings preserve zero values and mark daily P&L unavailable without a prior close", () => {
  const noPriorClose = normalizeKotakHolding({
    symbol: "ACME",
    quantity: 1,
    averagePrice: 0,
    closingPrice: 100,
    holdingCost: 0,
    mktValue: 100,
    todayPnl: 500,
  });
  const zeroValue = normalizeKotakHolding({
    symbol: "ZERO",
    quantity: 0,
    averagePrice: 0,
    closingPrice: 0,
    holdingCost: 0,
    mktValue: 0,
    unrealisedGainLoss: 0,
    prevDayLtp: 0,
  });

  assert.equal(noPriorClose.today_pnl, null);
  assert.equal(noPriorClose.prev_close, null);
  assert.equal(zeroValue.current_price, 0);
  assert.equal(zeroValue.current_value, 0);
  assert.equal(zeroValue.pnl, 0);
  assert.equal(zeroValue.today_pnl, null);
});

test("positions do not trust undocumented P&L or LTP fields", () => {
  const short = normalizeKotakPosition({
    trdSym: "ACME",
    exSeg: "nse_fo",
    prod: "NRML",
    qty: -2,
    flBuyQty: 0,
    flSellQty: 2,
    sellAmt: 200,
    ltp: 90,
    // Undocumented P&L fields must not become authoritative.
    rpnl: 700,
    urmtom: 800,
    mtm: 900,
  });
  const missingPrice = normalizeKotakPosition({
    trdSym: "NO_PRICE",
    exSeg: "nse_cm",
    qty: 2,
    flBuyQty: 2,
    flSellQty: 0,
    buyAmt: 200,
  });

  assert.equal(short.quantity, -2);
  assert.equal(short.sell_avg, 100);
  assert.equal(short.unrealised_pnl, null);
  assert.equal(short.realised_pnl, null);
  assert.equal(short.pnl, null);
  assert.equal(missingPrice.ltp, null);
  assert.equal(missingPrice.unrealised_pnl, null);
  assert.equal(missingPrice.pnl, null);
});

test("positions use documented net quantity and include carry-forward cost basis", () => {
  const carried = normalizeKotakPosition({
    trdSym: "CARRY",
    exSeg: "nse_cm",
    qty: "5",
    flBuyQty: "3",
    flSellQty: "1",
    buyAmt: "300",
    cfBuyQty: "3",
    cfBuyAmt: "200",
  });

  assert.equal(carried.quantity, 5);
  assert.equal(carried.buy_avg, 500 / 6);
  assert.equal(carried.ltp, null);
  assert.equal(carried.unrealised_pnl, null);
});

test("orders normalize statuses and preserve rejection reasons", () => {
  const order = normalizeKotakOrder({
    orderNo: "12345",
    trdSym: "ACME",
    exSeg: "nse_cm",
    transactionType: "S",
    qt: 2,
    pr: 101,
    stat: "rejected",
    rejRsn: "Insufficient margin",
  });

  assert.equal(order.order_id, "12345");
  assert.equal(order.status, "REJECTED");
  assert.equal(order.rejection_reason, "Insufficient margin");
  assert.equal(order.price, 101);
});
