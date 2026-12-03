import assert from "node:assert/strict";
import test from "node:test";
import {
  parseKotakOrderHistoryResponse,
  reconcileKotakOrderHistory,
} from "../src/kotak-order-reconciliation";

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
