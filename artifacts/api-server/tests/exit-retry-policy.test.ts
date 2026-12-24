import assert from "node:assert/strict";
import test from "node:test";
import { exitRetryCapReached, parseExitRetryIntervalMs, parseMaxCloseRetryCount } from "../src/exit-retry-policy";

test("exit retry cap accepts unlimited zero and stops bounded loops at the saved count", () => {
  assert.equal(parseMaxCloseRetryCount(undefined), 0);
  assert.equal(parseMaxCloseRetryCount("0"), 0);
  assert.equal(parseMaxCloseRetryCount("3"), 3);
  assert.equal(parseMaxCloseRetryCount("-1"), null);
  assert.equal(parseMaxCloseRetryCount("1.5"), null);
  assert.equal(parseMaxCloseRetryCount("not-a-number"), null);
  assert.equal(exitRetryCapReached(0, 200), false);
  assert.equal(exitRetryCapReached(2, 1), false);
  assert.equal(exitRetryCapReached(2, 2), true);
});

test("exit retry delay accepts zero and valid milliseconds, but rejects missing or malformed settings", () => {
  assert.equal(parseExitRetryIntervalMs("0"), 0);
  assert.equal(parseExitRetryIntervalMs("250"), 250);
  assert.equal(parseExitRetryIntervalMs(undefined), null);
  assert.equal(parseExitRetryIntervalMs(""), null);
  assert.equal(parseExitRetryIntervalMs("-1"), null);
  assert.equal(parseExitRetryIntervalMs("3.5"), null);
});
