export const BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SETTING =
  "broker_trade_reconciliation_evidence_max_age_seconds";
export const BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING =
  "broker_trade_unresolved_auto_resolve_timeout_hours";
export const DEFAULT_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS = 60;
export const MIN_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS = 1;
export const MAX_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS = 3600;
export const BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_OPTIONS_HOURS = [24, 36, 48, 60, 72] as const;
export const DEFAULT_BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_HOURS = 24;

export function parseBrokerReconciliationEvidenceMaxAgeSeconds(value: string): number | undefined {
  const seconds = Number(value);
  return Number.isInteger(seconds)
    && seconds >= MIN_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS
    && seconds <= MAX_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS
    ? seconds
    : undefined;
}

export function resolveBrokerReconciliationEvidenceMaxAgeSeconds(value: string | undefined): number {
  if (value === undefined) return DEFAULT_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS;
  return parseBrokerReconciliationEvidenceMaxAgeSeconds(value)
    ?? DEFAULT_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS;
}

export function parseBrokerTradeUnresolvedAutoResolveTimeoutHours(value: string): number | undefined {
  const hours = Number(value);
  return BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_OPTIONS_HOURS.includes(
    hours as typeof BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_OPTIONS_HOURS[number],
  ) ? hours : undefined;
}

export function resolveBrokerTradeUnresolvedAutoResolveTimeoutHours(value: string | undefined): number {
  return value === undefined
    ? DEFAULT_BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_HOURS
    : parseBrokerTradeUnresolvedAutoResolveTimeoutHours(value)
      ?? DEFAULT_BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_HOURS;
}
