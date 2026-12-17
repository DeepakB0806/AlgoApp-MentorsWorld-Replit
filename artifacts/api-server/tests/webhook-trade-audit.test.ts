import assert from "node:assert/strict";
import test from "node:test";
import {
  isActionableWebhookSignal,
  inferTradeFailureStage,
  isFailureTradeStatus,
  isUnresolvedTradeResult,
  persistFailureAuditEntries,
  sanitizeTradeFailureMessage,
  summarizeWebhookTradeOutcome,
} from "../src/webhook-trade-audit";

test("classifies complete success and intentional holds separately", () => {
  assert.equal(summarizeWebhookTradeOutcome([{ success: true, action: "open" }]), "success");
  assert.equal(summarizeWebhookTradeOutcome([{ success: true, action: "hold", message: "Auto Resume is OFF" }]), "skipped");
});

test("distinguishes full and partial known failures", () => {
  assert.equal(summarizeWebhookTradeOutcome([{ success: false, action: "error", message: "No exchange configured" }]), "failed");
  assert.equal(summarizeWebhookTradeOutcome([
    { success: true, action: "open" },
    { success: false, action: "error", message: "Kotak rejected order" },
  ]), "partial_failure");
});

test("keeps unknown broker outcomes unresolved instead of calling them zero-fill failures", () => {
  const unknown = { success: false, action: "error", message: "Order outcome remains unresolved" };
  assert.equal(isUnresolvedTradeResult(unknown), true);
  assert.equal(summarizeWebhookTradeOutcome([unknown]), "unresolved");
  assert.equal(summarizeWebhookTradeOutcome([{ success: true, action: "open" }, unknown]), "partial_unresolved");
  assert.equal(summarizeWebhookTradeOutcome([], { unresolvedTradeCount: 1 }), "unresolved");
});

test("marks missing strategy routing as a failure, while empty intentional signals remain skipped", () => {
  assert.equal(summarizeWebhookTradeOutcome([], { routingFailure: true }), "failed");
  assert.equal(summarizeWebhookTradeOutcome([]), "skipped");
  assert.equal(isActionableWebhookSignal("hold", undefined, "BUY_UT"), true);
  assert.equal(isActionableWebhookSignal("hold", undefined, "SELL DT"), true);
  assert.equal(isActionableWebhookSignal("hold", undefined, "market status update"), false);
});

test("classifies failure stages from persisted status and available order identity", () => {
  assert.equal(inferTradeFailureStage({ success: false, action: "error", message: "Unknown", planId: "p" }, "unresolved"), "order_confirmation");
  assert.equal(inferTradeFailureStage({ success: false, action: "close", message: "Exit failed", planId: "p" }, "close_failed"), "exit");
  assert.equal(inferTradeFailureStage({ success: false, action: "error", message: "No active plan", planId: "" }), "plan_resolution");
  assert.equal(isFailureTradeStatus("rejected_order"), true);
  assert.equal(isFailureTradeStatus("open"), false);
});

test("redacts credential-shaped values and bounds diagnostic text", () => {
  assert.equal(sanitizeTradeFailureMessage("Auth: abc123, Bearer eyJhbGciOiJIUzI1NiJ9"), "Auth=[REDACTED], Bearer [REDACTED]");
  assert.equal(sanitizeTradeFailureMessage("x".repeat(12), 8), "xxxxxxxx");
});

test("audit persistence continues after a write failure and reports it", async () => {
  const attempted: number[] = [];
  const errors: unknown[] = [];
  const failedWrites = await persistFailureAuditEntries(
    [1, 2, 3],
    async (entry) => {
      attempted.push(entry);
      if (entry === 2) throw new Error("database unavailable");
    },
    (error) => errors.push(error),
  );

  assert.deepEqual(attempted, [1, 2, 3]);
  assert.equal(failedWrites, 1);
  assert.equal(errors.length, 1);
});
