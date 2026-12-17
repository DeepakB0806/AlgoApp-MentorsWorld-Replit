export type WebhookTradeOutcomeStatus =
  | "success"
  | "partial_failure"
  | "failed"
  | "unresolved"
  | "partial_unresolved"
  | "skipped";

export interface WebhookTradeResultLike {
  success: boolean;
  action: string;
  message?: string | null;
  planId?: string | null;
  orderId?: string | null;
  broker?: string | null;
  executionTimeMs?: number;
  trade?: { id?: string; status?: string | null; orderId?: string | null } | null;
}

export function isUnresolvedTradeResult(result: WebhookTradeResultLike): boolean {
  if (isUnresolvedTradeStatus(result.trade?.status)) return true;
  return /\b(unresolved|unconfirmed|unknown order outcome|order outcome remains unknown)\b/i.test(result.message || "");
}

export function isUnresolvedTradeStatus(status: string | null | undefined): boolean {
  return ["unresolved", "pending_basket", "rolling_back"].includes((status || "").toLowerCase());
}

export function isActionableWebhookSignal(
  signalType: string | null | undefined,
  actionBinary: number | null | undefined,
  alert: string | null | undefined,
): boolean {
  return signalType === "buy" ||
    signalType === "sell" ||
    actionBinary === 1 ||
    actionBinary === 0 ||
    /\b(?:BUY|SELL)(?:[_\s-](?:UT|DT))?\b/i.test(alert || "");
}

export function summarizeWebhookTradeOutcome(
  results: WebhookTradeResultLike[],
  options: { routingFailure?: boolean; unresolvedTradeCount?: number } = {},
): WebhookTradeOutcomeStatus {
  const attempted = results.filter((result) => !(result.success && result.action === "hold"));
  const successful = attempted.filter((result) => result.success && result.action !== "error");
  const failures = attempted.filter((result) => !result.success || result.action === "error");
  const hasUnresolved =
    options.unresolvedTradeCount !== undefined && options.unresolvedTradeCount > 0 ||
    failures.some(isUnresolvedTradeResult);

  if (hasUnresolved) return successful.length > 0 ? "partial_unresolved" : "unresolved";

  const hasFailure = failures.length > 0 || options.routingFailure === true;
  if (hasFailure) return successful.length > 0 ? "partial_failure" : "failed";
  if (successful.length > 0) return "success";
  return "skipped";
}

export function isFailureTradeStatus(status: string | null | undefined): boolean {
  return ["unresolved", "pending_basket", "rolling_back", "rejected_order", "cancelled", "close_failed", "rollback_failed", "rolled_back"].includes(
    (status || "").toLowerCase(),
  );
}

export function inferTradeFailureStage(
  result: WebhookTradeResultLike,
  tradeStatus?: string | null,
): string {
  const status = (tradeStatus || result.trade?.status || "").toLowerCase();
  const message = result.message || "";
  if (status.startsWith("rollback") || status === "rolled_back" || /\brollback\b/i.test(message)) return "rollback";
  if (isUnresolvedTradeStatus(status) || isUnresolvedTradeResult(result)) return "order_confirmation";
  if (status === "close_failed" || result.action === "close") return "exit";
  if (result.orderId || result.trade?.orderId || status === "rejected_order" || status === "cancelled") return "broker_order";
  if (!result.planId || /no active plan|plan .*not found|strategy configuration/i.test(message)) return "plan_resolution";
  if (/exchange|margin|capital|risk|feed|disabled|halt/i.test(message)) return "preflight";
  return "execution";
}

export function sanitizeTradeFailureMessage(value: string, maxLength = 1000): string {
  return value
    .replace(/(authorization|auth|sid|access[_ -]?token|refresh[_ -]?token|consumer[_ -]?secret|mpin|password|secret[_ -]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .slice(0, maxLength);
}

export async function persistFailureAuditEntries<T>(
  entries: T[],
  writeEntry: (entry: T) => Promise<unknown>,
  onError?: (error: unknown, entry: T) => void,
): Promise<number> {
  let failedWrites = 0;
  for (const entry of entries) {
    try {
      await writeEntry(entry);
    } catch (error) {
      failedWrites += 1;
      onError?.(error, entry);
    }
  }
  return failedWrites;
}
