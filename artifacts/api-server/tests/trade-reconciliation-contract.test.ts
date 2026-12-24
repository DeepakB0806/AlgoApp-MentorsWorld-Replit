import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateTradeBookFill,
  confirmsBrokerFlat,
  isFilledOrderStatus,
  isRecognizedOrderStatus,
  isRejectedOrderStatus,
  isWorkingOrderStatus,
  normalizeOrderRows,
  normalizePositionRows,
  normalizeTradeRows,
  resolveBrokerReconciliationAdapter,
} from "../src/broker-reconciliation-adapters";
import { getDefaultBrokerApiVersion, isSupportedBrokerApiVersion } from "../src/broker-api-version-registry";
import { getPersistedExitRetryCount, makePlatformOrderRef } from "../src/platform-order-references";

test("reconciliation adapter requires an exact active provider/API version", () => {
  assert.equal(resolveBrokerReconciliationAdapter({ brokerName: "kotak_neo", apiVersion: "v3_current" })?.contractVersion, "reconciliation-v1");
  assert.equal(resolveBrokerReconciliationAdapter({ brokerName: "kotak_neo", apiVersion: "v2_legacy" }), undefined);
  assert.equal(resolveBrokerReconciliationAdapter({ brokerName: "kotak_neo", apiVersion: "v4_latest" }), undefined);
  assert.equal(resolveBrokerReconciliationAdapter({ brokerName: "binance", apiVersion: "binance_spot_v1" }), undefined);
});

test("profile API registry supplies a provider-specific explicit default", () => {
  assert.equal(getDefaultBrokerApiVersion("kotak_neo"), "v3_current");
  assert.equal(getDefaultBrokerApiVersion("binance"), "binance_spot_v1");
  assert.equal(getDefaultBrokerApiVersion("unregistered_provider"), undefined);
  assert.equal(isSupportedBrokerApiVersion("kotak_neo", "v3_current"), true);
  assert.equal(isSupportedBrokerApiVersion("kotak_neo", "binance_spot_v1"), false);
});

test("only an explicit exact-contract zero position with no working order confirms flat", () => {
  const exactZero = normalizePositionRows([{
    trdSym: "NIFTY26D2225200PE",
    exSeg: "nse_fo",
    prod: "MIS",
    qty: 0,
  }])[0];
  const absentQuantity = normalizePositionRows([{
    trdSym: "NIFTY26D2225200PE",
    exSeg: "nse_fo",
    prod: "MIS",
  }])[0];
  assert.equal(confirmsBrokerFlat(exactZero, 0), true);
  assert.equal(confirmsBrokerFlat(exactZero, 1), false);
  assert.equal(confirmsBrokerFlat(absentQuantity, 0), false);
  assert.equal(confirmsBrokerFlat(undefined, 0), false);
});

test("order lifecycle status classification fails closed on new and blank statuses", () => {
  assert.equal(isWorkingOrderStatus("OPEN"), true);
  assert.equal(isWorkingOrderStatus("PARTIALLY FILLED"), true);
  assert.equal(isFilledOrderStatus("COMPLETE"), true);
  assert.equal(isRejectedOrderStatus("CANCELLED"), true);
  assert.equal(isRecognizedOrderStatus("PARTIALLY FILLED"), true);
  assert.equal(isRecognizedOrderStatus(""), false);
  assert.equal(isRecognizedOrderStatus("BROKER_ADDED_STATUS"), false);
});

test("Order Ref preserves hierarchy, block, contract, side, purpose, and sequence", () => {
  const reference = makePlatformOrderRef({
    basketRef: "P-ZXFD2J-MC-FX6NPM-TPS-F2J359-BK-B7Q4MK",
    tradeChainRef: "TR-G8Q4MK",
    blockCode: "UT",
    optionType: "PE",
    strikeKey: "OTM1",
    side: "SELL",
    purpose: "SE",
    sequence: 2,
  });
  assert.match(reference, /^P-ZXFD2J-MC-FX6NPM-TPS-F2J359-BK-B7Q4MK-TR-G8Q4MK-UT-PE-OTM1-S-SE-002$/);
  assert.notEqual(reference, makePlatformOrderRef({
    basketRef: "P-ZXFD2J-MC-FX6NPM-TPS-F2J359-BK-B7Q4MK",
    tradeChainRef: "TR-G8Q4MK",
    blockCode: "UT",
    optionType: "PE",
    strikeKey: "OTM1",
    side: "SELL",
    purpose: "SE",
    sequence: 3,
  }));
});

test("persistent exit caps resume from saved Order Ref sequences after a process restart", async () => {
  const attempts = [
    { tradeId: "trade-1", purpose: "SE", blockCode: "UT", attemptSequence: 1 },
    { tradeId: "trade-1", purpose: "SE", blockCode: "UT", attemptSequence: 3 },
    { tradeId: "trade-2", purpose: "SE", blockCode: "DT", attemptSequence: 6 },
    { tradeId: "trade-1", purpose: "SO", blockCode: "UT", attemptSequence: 2 },
  ];
  const storage = { getOrderAttemptsByPlan: async () => attempts } as any;
  assert.equal(await getPersistedExitRetryCount(storage, "plan-1", [{ tradeId: "trade-1" }], "SE", "uptrendLegs"), 2);
  assert.equal(await getPersistedExitRetryCount(storage, "plan-1", [{ tradeId: "trade-1" }], "SO"), 2);
  assert.equal(await getPersistedExitRetryCount(storage, "plan-1", [{ tradeId: "trade-2" }], "SE", "uptrendLegs"), 0);
});

test("Current v3 order reports preserve returned provider IDs and normalized contract", () => {
  const [order] = normalizeOrderRows([{
    orderNo: "2600012345",
    tradingSymbol: "NIFTY26D2225200PE",
    exchange: "nse_fo",
    transactionType: "S",
    product: "MIS",
    quantity: 50,
    avgPrc: 123.45,
    status: "complete",
  }]);
  assert.deepEqual(order, {
    brokerOrderId: "2600012345",
    tradingSymbol: "NIFTY26D2225200PE",
    exchange: "NFO",
    productType: "MIS",
    side: "S",
    quantity: 50,
    averagePrice: 123.45,
    status: "COMPLETE",
  });
});

test("Trade Book fill evidence uses explicit fill fields and aggregates exact-order executions", () => {
  const rows = normalizeTradeRows([
    {
      nOrdNo: "2600012345",
      trdSym: "NIFTY26D2225200PE",
      exSeg: "nse_fo",
      trnsTp: "S",
      prd: "MIS",
      quantity: 50,
      prc: 123.45,
      fldQty: 20,
      avgPrc: "122.50",
    },
    {
      nOrdNo: "2600012345",
      trdSym: "NIFTY26D2225200PE",
      exSeg: "NFO",
      trnsTp: "S",
      prd: "MIS",
      fldQty: 30,
      avgPrc: "124.00",
    },
  ]);
  const fill = aggregateTradeBookFill(rows, "2600012345");
  assert.equal(fill?.exchange, "NFO");
  assert.equal(fill?.quantity, 50);
  assert.equal(fill?.averagePrice, 123.4);
  assert.equal(aggregateTradeBookFill(rows, "missing"), undefined);
});

test("Trade Book rows without explicit positive fill quantity and average price are not fill evidence", () => {
  const rows = normalizeTradeRows([{
    nOrdNo: "2600012345",
    trdSym: "NIFTY26D2225200PE",
    exSeg: "nse_fo",
    prd: "MIS",
    quantity: 50,
    prc: 123.45,
  }]);
  assert.equal(rows[0]?.quantity, 0);
  assert.equal(rows[0]?.averagePrice, 0);
  assert.equal(aggregateTradeBookFill(rows, "2600012345"), undefined);
});
