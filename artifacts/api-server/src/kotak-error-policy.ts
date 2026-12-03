import type { ErrorRouting } from "@workspace/db";

export type KotakOperation = "place_order" | "modify_order" | "cancel_order" | "order_history" | "authenticate" | "unknown";
export type KotakErrorSource = "rest" | "hsi" | "unknown";
export interface KotakFailure {
  operation: KotakOperation;
  source: KotakErrorSource;
  httpStatus: number | null;
  kotakStatus: string | null;
  kotakCode: string | null;
  errorMessage: string;
  eventId?: string;
}

// Error messages are untrusted broker input, not a place to retain a raw response.
export function safeErrorMessage(value: unknown, secrets: Array<string | null | undefined> = []): string {
  let message = typeof value === "string" ? value : "Broker request failed";
  for (const secret of secrets.filter((s): s is string => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length)) {
    message = message.split(secret).join("[redacted]");
  }
  return message
    .replace(/((?:access[_ -]?token|session[_ -]?(?:id|token)|sid|authorization|consumer[_ -]?key|totp|mpin|password|secret)\s*["']?\s*[:=]\s*["']?)[^,\s"' }]+/gi, "$1[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(/\b\d{6}\b/g, "[redacted]")
    .slice(0, 1000);
}

function scalar(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number" ? String(value).trim().slice(0, 100) || null : null;
}

export function normalizeKotakFailure(
  body: unknown, operation: KotakOperation, httpStatus: number | null,
  fallback: string, secrets: Array<string | null | undefined> = [],
): KotakFailure {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  return {
    operation, source: "rest", httpStatus,
    kotakStatus: safeErrorMessage(scalar(data.stat) ?? "", secrets) || null,
    kotakCode: safeErrorMessage(scalar(data.stCode) ?? "", secrets) || null,
    errorMessage: safeErrorMessage(data.emsg ?? data.message ?? data.errMsg ?? fallback, secrets),
  };
}

export function matchKotakErrorRule(rules: ErrorRouting[], failure: KotakFailure): ErrorRouting | undefined {
  return [...rules].sort((a, b) => a.priority - b.priority || a.id - b.id).find(rule => {
    if (!rule.isActive || (rule.operationScope !== "any" && rule.operationScope !== failure.operation)
      || (rule.sourceScope !== "either" && rule.sourceScope !== failure.source)) return false;
    const code = rule.kotakCode?.trim();
    const pattern = rule.errorPattern.trim().toLowerCase();
    if (code && code !== failure.kotakCode) return false;
    // Historic numeric patterns are codes, never substrings of an order ID/message.
    const patternMatches = !pattern || (/^\d+$/.test(pattern)
      ? pattern === failure.kotakCode || pattern === String(failure.httpStatus ?? "")
      : failure.errorMessage.toLowerCase().includes(pattern));
    return Boolean((code || pattern) && patternMatches);
  });
}

export function classifyKotakFailure(failure: KotakFailure): "authentication" | "transient" | "invalid_request" | "unknown" {
  if ([401, 403].includes(failure.httpStatus ?? 0)
    || ["401", "403"].includes(failure.kotakCode ?? "")
    || /expired session|session expired|invalid session|unauthorized|unauthenticated/i.test(failure.errorMessage)) return "authentication";
  if (failure.httpStatus === 429 || (failure.httpStatus ?? 0) >= 500 || failure.kotakCode === "1005"
    || failure.httpStatus === 424 || failure.kotakCode === "424") return "transient";
  if (["1004", "1006", "1007", "1009"].includes(failure.kotakCode ?? "")
    || [400, 404, 422].includes(failure.httpStatus ?? 0)) return "invalid_request";
  return "unknown";
}

export function safeRoutingAction(rule: ErrorRouting | undefined, failure: KotakFailure): string {
  // Legacy terminal_close is retained in stored rules, but never means a confirmed close.
  if (rule) {
    if (rule.actionType === "terminal_close") return "stop_retry_unresolved";
    if (["stop_retry_unresolved", "system_halt", "cancel_plan", "ignore"].includes(rule.actionType)) return rule.actionType;
  }
  const category = classifyKotakFailure(failure);
  return category === "authentication" ? "system_halt"
    : category === "transient" && failure.kotakStatus?.toLowerCase() === "not_ok"
      ? "retry_later" : "stop_retry_unresolved";
}
