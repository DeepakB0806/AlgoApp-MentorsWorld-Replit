export const HSI_RECONNECT_INITIAL_DELAY_MS = 1_000;
export const HSI_RECONNECT_MAX_DELAY_MS = 30_000;
export const HSI_PROBE_COOLDOWN_MS = 60_000;

export interface HsiDiagnosticProbeState {
  consecutiveFailures: number;
  probeThreshold: number;
  lastProbeAtMs: number | null;
  nowMs: number;
  probeInFlight: boolean;
}

export function nextHsiReconnectDelay(delayMs: number): number {
  return Math.min(
    Math.max(delayMs, HSI_RECONNECT_INITIAL_DELAY_MS) * 2,
    HSI_RECONNECT_MAX_DELAY_MS,
  );
}

export function shouldRunHsiDiagnosticProbe(state: HsiDiagnosticProbeState): boolean {
  if (state.consecutiveFailures < state.probeThreshold || state.probeInFlight) return false;
  return state.lastProbeAtMs === null || state.nowMs - state.lastProbeAtMs >= HSI_PROBE_COOLDOWN_MS;
}
