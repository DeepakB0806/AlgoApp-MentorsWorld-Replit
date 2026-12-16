import test from "node:test";
import assert from "node:assert/strict";
import {
  HSI_PROBE_COOLDOWN_MS,
  HSI_RECONNECT_INITIAL_DELAY_MS,
  HSI_RECONNECT_MAX_DELAY_MS,
  nextHsiReconnectDelay,
  shouldRunHsiDiagnosticProbe,
} from "../src/hsi-reconnect-policy";

test("Current v3 HSI reconnect delay grows to the cap and stays there", () => {
  let delay = HSI_RECONNECT_INITIAL_DELAY_MS;
  const scheduledDelays: number[] = [];

  for (let attempt = 0; attempt < 7; attempt++) {
    scheduledDelays.push(delay);
    delay = nextHsiReconnectDelay(delay);
  }

  assert.deepEqual(scheduledDelays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  assert.equal(HSI_RECONNECT_MAX_DELAY_MS, 30_000);
});

test("HSI diagnostic probe waits for the failure threshold", () => {
  assert.equal(shouldRunHsiDiagnosticProbe({
    consecutiveFailures: 4,
    probeThreshold: 5,
    lastProbeAtMs: null,
    nowMs: 100_000,
    probeInFlight: false,
  }), false);
});

test("HSI diagnostic probe runs once at threshold when none is in flight", () => {
  assert.equal(shouldRunHsiDiagnosticProbe({
    consecutiveFailures: 5,
    probeThreshold: 5,
    lastProbeAtMs: null,
    nowMs: 100_000,
    probeInFlight: false,
  }), true);
  assert.equal(shouldRunHsiDiagnosticProbe({
    consecutiveFailures: 6,
    probeThreshold: 5,
    lastProbeAtMs: null,
    nowMs: 100_000,
    probeInFlight: true,
  }), false);
});

test("HSI diagnostic probe is throttled until its cooldown elapses", () => {
  const state = {
    consecutiveFailures: 8,
    probeThreshold: 5,
    lastProbeAtMs: 100_000,
    probeInFlight: false,
  };

  assert.equal(shouldRunHsiDiagnosticProbe({ ...state, nowMs: 100_000 + HSI_PROBE_COOLDOWN_MS - 1 }), false);
  assert.equal(shouldRunHsiDiagnosticProbe({ ...state, nowMs: 100_000 + HSI_PROBE_COOLDOWN_MS }), true);
});
