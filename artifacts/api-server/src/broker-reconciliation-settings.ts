export const BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SETTING =
  "broker_trade_reconciliation_evidence_max_age_seconds";
export const DEFAULT_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS = 60;
export const MIN_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS = 1;
export const MAX_BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SECONDS = 3600;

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
