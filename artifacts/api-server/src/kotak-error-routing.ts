import type { StrategyTrade } from "@workspace/db";
import type { IStorage } from "./storage";
import { matchKotakErrorRule, safeRoutingAction, safeErrorMessage, type KotakFailure } from "./kotak-error-policy";
import { logger } from "./lib/logger";

export interface ErrorRouteContext {
  trade?: StrategyTrade;
  planId?: string;
  brokerConfigId?: string;
  orderId?: string;
  entryTradeId?: string;
  now: string;
  exitAction?: string;
  failure?: KotakFailure;
}

// No branch in this module marks a broker position closed. A rejection is not
// evidence that the position disappeared, even for an old terminal_close rule.
export async function routeBrokerFailure(storage: IStorage, message: string, context: ErrorRouteContext): Promise<string | null> {
  const failure: KotakFailure = context.failure ?? {
    operation: "unknown", source: "unknown", httpStatus: null,
    kotakCode: null, kotakStatus: null, errorMessage: safeErrorMessage(message),
  };
  let eventId = failure.eventId;
  let action = "stop_retry_unresolved";
  let matchedRuleId: number | null = null;
  try {
    // Unknown/HSI intent is informational only: never route it as a REST failure.
    const rule = failure.source === "rest"
      ? matchKotakErrorRule(await storage.getActiveErrorRoutes(), failure) : undefined;
    matchedRuleId = rule?.id ?? null;
    action = failure.source !== "rest" ? "informational_only" : safeRoutingAction(rule, failure);
    if (action === "system_halt") await storage.setSetting("trading_halted", "true");
    if (action === "cancel_plan" && context.planId) {
      await storage.updateStrategyPlan(context.planId, { deploymentStatus: "paused", status: "failed" });
    }
  } catch {
    // Routing/DB failures must not convert a rejected exit to a completed one.
    action = "stop_retry_unresolved";
    logger.error("Kotak error routing failed; trade remains unresolved");
  }
  if (context.trade) {
    await storage.markTradeExitUnresolved(context.trade.id, {
      status: "close_failed", updatedAt: context.now,
      rejectedReason: ["retry_later", "ignore"].includes(action)
        ? failure.errorMessage : `[error_routing:manual_review] ${failure.errorMessage}`,
    });
  }
  const audit = {
    brokerConfigId: context.brokerConfigId ?? null, planId: context.planId ?? null,
    tradeId: context.trade?.id ?? context.entryTradeId ?? null,
    orderId: context.orderId ?? null,
    matchedRuleId,
    actionTaken: !context.trade && !context.entryTradeId && action === "stop_retry_unresolved" ? "entry_rejected_existing_policy" : action,
    reconciliationStatus: context.trade || context.entryTradeId ? "unresolved" : "not_applicable",
  };
  try {
    if (eventId) await storage.updateBrokerErrorEvent(eventId, audit);
    else {
      const { eventId: _eventId, ...fields } = failure;
      eventId = (await storage.createBrokerErrorEvent({ ...fields, ...audit })).id;
    }
  } catch {
    logger.error("Could not persist Kotak routing outcome; no raw response logged");
  }
  // This does not submit an order or implement a new retry policy. The caller's
  // existing bounded retries remain responsible for transient failures.
  return ["retry_later", "ignore", "informational_only"].includes(action) ? null : action;
}
