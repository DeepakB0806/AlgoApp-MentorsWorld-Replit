import assert from "node:assert/strict";
import test from "node:test";
import {
  getUnresolvedTimeoutDisplayState,
  type UnresolvedTimeoutInfo,
} from "../src/components/unresolved-timeout-display";

const timeout: UnresolvedTimeoutInfo = {
  episodeStartedAt: "2026-12-28T00:00:00.000Z",
  timeoutHours: 24,
  deadlineAt: "2026-12-29T00:00:00.000Z",
  serverNow: "2026-12-28T12:00:00.000Z",
};

test("timeout presentation uses server time and counts down without changing trade state", () => {
  const state = getUnresolvedTimeoutDisplayState(timeout);
  assert.equal(state.kind, "remaining");
  if (state.kind !== "remaining") return;
  assert.equal(state.remainingMs, 12 * 60 * 60 * 1000);
  const updated = getUnresolvedTimeoutDisplayState(timeout, 30 * 60 * 1000);
  assert.equal(updated.kind, "remaining");
  if (updated.kind === "remaining") {
    assert.equal(updated.remainingMs, 11.5 * 60 * 60 * 1000);
  }
});

test("past deadline stays unresolved until the server changes persisted status", () => {
  const overdue = {
    ...timeout,
    serverNow: "2026-12-29T00:00:01.000Z",
  };
  assert.equal(getUnresolvedTimeoutDisplayState(overdue).kind, "pending");
});

test("missing or invalid server deadline does not become a client-side estimate", () => {
  assert.equal(getUnresolvedTimeoutDisplayState(undefined).kind, "unavailable");
  assert.equal(getUnresolvedTimeoutDisplayState({
    ...timeout,
    deadlineAt: "invalid",
  }).kind, "unavailable");
});
