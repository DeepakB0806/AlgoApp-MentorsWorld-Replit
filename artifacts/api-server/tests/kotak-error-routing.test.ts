import assert from "node:assert/strict";
import test from "node:test";
import type { ErrorRouting, StrategyTrade } from "@workspace/db";
import type { IStorage } from "../src/storage";
import { classifyKotakFailure, matchKotakErrorRule, normalizeKotakFailure, safeErrorMessage, safeRoutingAction, type KotakFailure } from "../src/kotak-error-policy";
import { routeBrokerFailure } from "../src/kotak-error-routing";
import { recordHsiRejection } from "../src/kotak-error-events";
import { ExecutionLayer } from "../src/el-kotak-neo-v3";
import { storage as realStorage } from "../src/storage";
import TL from "../src/tl-kotak-neo-v3";

function rule(patch: Partial<ErrorRouting> = {}): ErrorRouting {
  return { id: 1, errorPattern: "", actionType: "stop_retry_unresolved", isActive: true,
    description: null, operationScope: "any", sourceScope: "either", kotakCode: null,
    priority: 100, ...patch };
}
const failure = (patch: Partial<KotakFailure> = {}): KotakFailure => ({
  operation: "place_order", source: "rest", httpStatus: 200, kotakStatus: "Not_Ok",
  kotakCode: "1004", errorMessage: "Insufficient balance.", ...patch,
});

test("official v3 fields preserve numeric/textual codes and response context, not response bodies", () => {
  assert.deepEqual(normalizeKotakFailure({
    stat: "Not_Ok", stCode: 1004, emsg: "Insufficient balance.", token: "never stored",
  }, "place_order", 400, "fallback"), failure({ httpStatus: 400 }));
  assert.equal(normalizeKotakFailure({ stat: "Not_Ok", stCode: "1006", emsg: "Order already executed." }, "modify_order", 200, "fallback").kotakCode, "1006");
  assert.equal(normalizeKotakFailure(null, "cancel_order", 502, "Unconfirmed").errorMessage, "Unconfirmed");
});

test("the same 1006 code matches only its declared operation and source", () => {
  const modify = rule({ id: 1, kotakCode: "1006", operationScope: "modify_order", sourceScope: "rest", actionType: "ignore" });
  const cancel = rule({ id: 2, kotakCode: "1006", operationScope: "cancel_order", sourceScope: "rest" });
  assert.equal(matchKotakErrorRule([modify, cancel], failure({ operation: "modify_order", kotakCode: "1006" }))?.id, 1);
  assert.equal(matchKotakErrorRule([modify, cancel], failure({ operation: "cancel_order", kotakCode: "1006" }))?.id, 2);
  assert.equal(matchKotakErrorRule([modify, cancel], failure({ kotakCode: "1006" })), undefined);
  assert.equal(matchKotakErrorRule([modify], failure({ source: "hsi", operation: "modify_order", kotakCode: "1006" })), undefined);
});

test("both supplied criteria must match; ordered priorities and ID ties are deterministic", () => {
  const combined = rule({ kotakCode: "1006", errorPattern: "already executed" });
  assert.equal(matchKotakErrorRule([combined], failure({ kotakCode: "1006", errorMessage: "Invalid exchange." })), undefined);
  assert.equal(matchKotakErrorRule([combined], failure({ kotakCode: "1006", errorMessage: "Order already executed." }))?.id, 1);
  const rules = [rule({ id: 2, priority: 5, kotakCode: "1004" }), rule({ id: 3, priority: 2, kotakCode: "1004" }),
    rule({ id: 1, priority: 2, kotakCode: "1004" }), rule({ id: 0, priority: 0, kotakCode: "1004", isActive: false })];
  assert.equal(matchKotakErrorRule(rules, failure())?.id, 1);
});

test("legacy numeric rules never match unrelated identifiers in message text", () => {
  const numeric = rule({ errorPattern: "1006" });
  assert.equal(matchKotakErrorRule([numeric], failure({ errorMessage: "Order 100612345 failed" })), undefined);
  assert.equal(matchKotakErrorRule([numeric], failure({ kotakCode: "1006" }))?.id, 1);
  assert.equal(matchKotakErrorRule([rule({ errorPattern: "401" })], failure({ httpStatus: 401 }))?.id, 1);
  assert.equal(matchKotakErrorRule([rule({ errorPattern: "INSUFFICIENT BALANCE" })], failure())?.id, 1);
});

test("authentication, explicitly rejected transient, invalid and ambiguous failures have distinct safe actions", () => {
  assert.equal(classifyKotakFailure(failure({ httpStatus: 401 })), "authentication");
  assert.equal(safeRoutingAction(undefined, failure({ httpStatus: 401 })), "system_halt");
  assert.equal(safeRoutingAction(undefined, failure({ httpStatus: 429 })), "retry_later");
  assert.equal(safeRoutingAction(undefined, failure({ kotakCode: "1005" })), "retry_later");
  assert.equal(safeRoutingAction(undefined, failure({ httpStatus: 503, kotakStatus: null })), "stop_retry_unresolved");
  assert.equal(safeRoutingAction(undefined, failure()), "stop_retry_unresolved");
  assert.equal(safeRoutingAction(rule({ actionType: "terminal_close" }), failure()), "stop_retry_unresolved");
});

test("error normalization redacts known credentials, six-digit TOTP and named secret fields", () => {
  const message = safeErrorMessage("accessToken=secret-value sid=abc TOTP: 123456 MPIN=9876 Bearer xyz known-token", ["known-token"]);
  for (const secret of ["secret-value", "abc", "123456", "9876", "xyz", "known-token"]) assert.ok(!message.includes(secret));
  assert.equal(safeErrorMessage({ raw: "do not stringify" }), "Broker request failed");
});

function mockStorage() {
  const updates: unknown[] = [], events: any[] = [], settings: unknown[] = [], plans: unknown[] = [];
  const storage = {
    getActiveErrorRoutes: async () => [rule({ errorPattern: "insufficient balance", actionType: "terminal_close" })],
    markTradeExitUnresolved: async (_id: string, patch: unknown) => { updates.push(patch); },
    createBrokerErrorEvent: async (event: unknown) => { events.push(event); return { id: "event" }; },
    updateBrokerErrorEvent: async (_id: string, patch: unknown) => { events.push(patch); },
    setSetting: async (...args: unknown[]) => { settings.push(args); },
    updateStrategyPlan: async (...args: unknown[]) => { plans.push(args); },
  } as unknown as IStorage;
  return { storage, updates, events, settings, plans };
}
const trade = { id: "trade", planId: "plan", status: "open", price: 100, pnl: 0 } as StrategyTrade;

test("an old terminal_close rule leaves the failed exit unresolved, preserves P&L and stops resubmission", async () => {
  const mock = mockStorage();
  assert.equal(await routeBrokerFailure(mock.storage, "Insufficient balance.", {
    trade, planId: "plan", brokerConfigId: "broker", now: "2026-12-03T10:00:00Z", failure: failure({ eventId: "existing" }),
  }), "stop_retry_unresolved");
  assert.equal((mock.updates[0] as any).status, "close_failed");
  assert.match((mock.updates[0] as any).rejectedReason, /^\[error_routing:manual_review\]/);
  for (const field of ["pnl", "exitPrice", "exitedAt"]) assert.ok(!(field in (mock.updates[0] as any)));
  assert.equal(mock.events[0].reconciliationStatus, "unresolved");
  assert.equal(mock.events[0].matchedRuleId, 1);
});

test("auth halt and plan pause cannot close the failed exit", async () => {
  for (const action of ["system_halt", "cancel_plan"]) {
    const mock = mockStorage();
    mock.storage.getActiveErrorRoutes = async () => [rule({ kotakCode: "1004", actionType: action })];
    assert.equal(await routeBrokerFailure(mock.storage, "failure", { trade, planId: "plan", now: "now", failure: failure() }), action);
    assert.equal((mock.updates[0] as any).status, "close_failed");
    assert.equal(mock.settings.length, action === "system_halt" ? 1 : 0);
    assert.equal(mock.plans.length, action === "cancel_plan" ? 1 : 0);
  }
});

test("rule lookup failures fail safe and HSI rejections never execute trading actions", async () => {
  const mock = mockStorage();
  mock.storage.getActiveErrorRoutes = async () => { throw new Error("unavailable"); };
  assert.equal(await routeBrokerFailure(mock.storage, "failure", { trade, now: "now", failure: failure() }), "stop_retry_unresolved");
  assert.equal((mock.updates[0] as any).status, "close_failed");
  const informational = mockStorage();
  await recordHsiRejection(informational.storage, { id: "broker" } as any, "order", "RMS rejected", "rejected");
  assert.equal(informational.events[0].source, "hsi");
  assert.equal(informational.events[0].operation, "unknown");
  assert.equal(informational.events[0].actionTaken, "informational_only");
  assert.equal(informational.updates.length + informational.settings.length + informational.plans.length, 0);
});

test("an uncorrelated exit event cannot trigger auth routing but still prevents resubmission", async () => {
  const mock = mockStorage();
  assert.equal(await routeBrokerFailure(mock.storage, "session expired", { trade, now: "now" }), null);
  assert.equal(mock.settings.length, 0);
  assert.equal(mock.events[0].actionTaken, "informational_only");
  assert.equal(mock.events[0].source, "unknown");
  assert.match((mock.updates[0] as any).rejectedReason, /^\[error_routing:manual_review\]/);
});

test("real order methods preserve HTTP/Kotak errors through the single request dispatch without broker calls", async () => {
  const originalCreate = realStorage.createBrokerErrorEvent;
  const originalReady = TL.isReady;
  const originalPayload = TL.buildRequestPayload;
  const captured: any[] = [];
  const categories: string[] = [];
  try {
    realStorage.createBrokerErrorEvent = async (event) => { captured.push(event); return { ...event, id: "event" } as any; };
    TL.isReady = () => true;
    TL.buildRequestPayload = ((category: string, input: any) => {
      categories.push(category); return { payload: input, unmapped: [] };
    }) as typeof TL.buildRequestPayload;
    for (const operation of ["place_order", "modify_order", "cancel_order"] as const) {
      const el = new ExecutionLayer() as any;
      el.ready = true;
      el.getEndpoint = () => ({ endpointPath: "/test", httpMethod: "POST", bodyFormat: "json" });
      el.buildHeadersForEndpoint = () => ({});
      el.resolveUrl = () => "https://not-contacted.invalid/order";
      let dispatchCount = 0;
      el.executeRelayFetch = async () => {
        dispatchCount++;
        return new Response(JSON.stringify({ stat: "Not_Ok", stCode: 1006, emsg: "Operation rejected.", token: "never persist" }), { status: 422 });
      };
      const result = operation === "place_order" ? await el.placeOrder({ id: "broker" }, {})
        : operation === "modify_order" ? await el.modifyOrder({ id: "broker" }, { orderNo: "order" })
        : await el.cancelOrder({ id: "broker" }, "order");
      assert.equal(result.success, false);
      assert.equal(result.failure.operation, operation);
      assert.equal(result.failure.httpStatus, 422);
      assert.equal(result.failure.kotakCode, "1006");
      assert.equal(result.failure.kotakStatus, "Not_Ok");
      assert.equal(result.failure.eventId, "event");
      assert.equal(dispatchCount, 1);
      assert.ok(!JSON.stringify(captured.at(-1)).includes("never persist"));
    }
    assert.deepEqual(categories, ["order_place", "order_modify", "order_cancel"]);
  } finally {
    realStorage.createBrokerErrorEvent = originalCreate;
    TL.isReady = originalReady;
    TL.buildRequestPayload = originalPayload;
  }
});
