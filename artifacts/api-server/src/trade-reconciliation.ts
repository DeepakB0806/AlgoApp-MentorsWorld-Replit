import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import type {
  BrokerConfig,
  StrategyPlan,
  StrategyTrade,
  StrategyOrderAttempt,
  InsertStrategyTradeReconciliationEvent,
} from "@workspace/db";
import { db } from "./db";
import { pool } from "./db";
import { users } from "./models/auth";
import type { IStorage } from "./storage";
import { addProcessFlowLog } from "./process-flow-log";
import { sendEmail } from "./services/email";
import { broadcastToBrokerConfig } from "./sse-hub";
import {
  isFilledOrderStatus,
  isRejectedOrderStatus,
  isRecognizedOrderStatus,
  isWorkingOrderStatus,
  aggregateTradeBookFill,
  confirmsBrokerFlat,
  resolveBrokerReconciliationAdapter,
  type BrokerReconciliationReports,
  type ReconciliationOrder,
  type ReconciliationPosition,
} from "./broker-reconciliation-adapters";
import {
  BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SETTING,
  BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING,
  resolveBrokerReconciliationEvidenceMaxAgeSeconds,
  resolveBrokerTradeUnresolvedAutoResolveTimeoutHours,
} from "./broker-reconciliation-settings";

const ACTIVE_OR_UNRESOLVED_STATUSES = [
  "open",
  "partially_closed",
  "close_failed",
  "unresolved",
  "pending_basket",
  "rolling_back",
  "rollback_failed",
];
const inFlightProfiles = new Set<string>();
let monitorTimer: ReturnType<typeof setTimeout> | undefined;
let monitorStarted = false;

type ReconcileTrigger = "scheduled" | "uncertain_order" | "signal_exit" | "square_off" | "manual_recheck" | "manual_review" | "timeout";

export function isTradeEligibleForReconciliation(status: string): boolean {
  return ACTIVE_OR_UNRESOLVED_STATUSES.includes(status);
}

export async function finalizeStrategyPlanAfterManualSquareOff(
  storage: IStorage,
  planId: string,
  expectedDeploymentStatus: string,
  actorUserId: string,
): Promise<{ plan: StrategyPlan; closedTrades: StrategyTrade[] } | undefined> {
  const plan = await storage.getStrategyPlan(planId);
  if (!plan) return undefined;

  let lockClient: PoolClient | undefined;
  let profileLockAcquired = false;
  const lockKey = plan.brokerConfigId ? `trade-reconciliation:${plan.brokerConfigId}` : undefined;
  try {
    if (lockKey) {
      lockClient = await pool.connect();
      await lockClient.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
      profileLockAcquired = true;
    }
    return await storage.closeStrategyPlanAfterManualSquareOff(
      planId,
      expectedDeploymentStatus,
      actorUserId,
      new Date(),
    );
  } finally {
    if (lockClient) {
      if (profileLockAcquired && lockKey) {
        await lockClient.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]).catch(() => undefined);
      }
      lockClient.release();
    }
  }
}

function upper(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function sameContract(
  left: { tradingSymbol: string; exchange: string; productType: string },
  right: { tradingSymbol: string; exchange: string; productType: string },
): boolean {
  return upper(left.tradingSymbol) === upper(right.tradingSymbol)
    && upper(left.exchange) === upper(right.exchange)
    && upper(left.productType) === upper(right.productType);
}

function positionDirectionMatchesTrade(trade: StrategyTrade, quantity: number): boolean {
  const action = upper(trade.action);
  return action === "BUY" ? quantity > 0 : action === "SELL" ? quantity < 0 : false;
}

function canonicalSide(value: string | null | undefined): string {
  const side = upper(value);
  return side === "BUY" || side === "B" ? "B" : side === "SELL" || side === "S" ? "S" : side;
}

function reportRows<T>(reports: BrokerReconciliationReports, key: "orderBook" | "tradeBook" | "positions"): T[] {
  const report = reports[key];
  return report.availability === "available" ? report.rows as T[] : [];
}

function messageForAlert(
  event: Awaited<ReturnType<IStorage["createTradeReconciliationEvent"]>>,
  trade: StrategyTrade,
  plan: StrategyPlan,
  profile: BrokerConfig,
  reason: string,
): string {
  if (event.triggerSource === "timeout_warning") {
    return [
      `AlgoApp still cannot confirm the final status of the trade for ${trade.tradingSymbol} under ${plan.name} on your ${profile.name || profile.brokerName} profile.`,
      reason,
      "If the trade remains unresolved at that deadline, AlgoApp will release this episode's new-entry hold and stop its checks. Broker state will remain unverified, so this does not mean the broker is flat and exposure may still be open.",
      "Until then, do not resubmit the old entry. Check Dashboard Live Trades, Dashboard POS for this profile, and the broker Order Book and Trade Book; use Recheck or record a manual review if you have fresh evidence.",
      "This reminder does not send, cancel, or replay an order.",
    ].join(" ");
  }
  if (event.resolution === "auto_resolved_timeout") {
    return [
      `AlgoApp auto-resolved the unresolved timeout for ${trade.tradingSymbol} under ${plan.name} on your ${profile.name || profile.brokerName} profile.`,
      "The configured timer expired, so new entries for this strategy and profile are now allowed if the plan remains active.",
      "Broker state is still unverified; this status does not mean the position is flat, and real broker exposure may remain.",
      "No broker order was sent, changed, cancelled, or replayed. Check Dashboard Live Trades, Dashboard POS, and the broker's order and trade reports before taking manual action.",
    ].join(" ");
  }
  const brokerOrderId = event.brokerOrderId || trade.orderId;
  return [
    `AlgoApp could not confirm the final status of the order for ${trade.tradingSymbol} under ${plan.name} on ${profile.name || profile.brokerName}.`,
    brokerOrderId
      ? `Broker order ID ${brokerOrderId} confirms registration, not a completed fill.`
      : "No broker order ID is recorded, so the outcome remains unknown.",
    "New entries for this strategy and broker profile are held to prevent duplicate exposure.",
    "Cross-check Dashboard Live Trades, Dashboard POS for this profile, and the broker Order Book and Trade Book. Do not resubmit the entry.",
    "If an open position is confirmed, use the platform's normal exit or Square Off flow. Otherwise select Recheck or record a manual review in Live Trades.",
    `Current reconciliation reason: ${reason}`,
  ].join(" ");
}

export async function notifyOwnerIfNeeded(
  storage: IStorage,
  event: Awaited<ReturnType<IStorage["createTradeReconciliationEvent"]>>,
  trade: StrategyTrade,
  plan: StrategyPlan,
  profile: BrokerConfig,
  reason: string,
  dependencies: OwnerNotificationDependencies = {
    getOwner: async (ownerUserId) => {
      const [owner] = await db.select({ email: users.email, firstName: users.firstName, lastName: users.lastName })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1);
      return owner;
    },
    send: sendEmail,
  },
): Promise<void> {
  if (!profile.ownerUserId || !event.notificationDedupKey || event.notificationStatus === "not_required" || event.notificationStatus === "sent") return;
  const owner = await dependencies.getOwner(profile.ownerUserId);
  if (!owner?.email) {
    await storage.updateTradeReconciliationEvent(event.id, {
      notificationStatus: "failed",
      notificationError: "Profile owner has no email address configured",
    });
    return;
  }
  if (event.notificationStatus === "sending") return;
  await storage.updateTradeReconciliationEvent(event.id, {
    notificationStatus: "sending",
    notificationError: null,
  });
  const body = messageForAlert(event, trade, plan, profile, reason);
  let sent = false;
  try {
    sent = await dependencies.send({
      to: owner.email,
      toName: [owner.firstName, owner.lastName].filter(Boolean).join(" ") || owner.email,
      subject: event.triggerSource === "timeout_warning"
        ? `Unresolved trade timeout approaching: ${plan.name}`
        : event.resolution === "auto_resolved_timeout"
          ? `Trade timeout — broker state unverified: ${plan.name}`
          : `Trade status needs review: ${plan.name}`,
      textContent: body,
      htmlContent: `<p>${body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>`,
    });
  } catch {
    sent = false;
  }
  await storage.updateTradeReconciliationEvent(event.id, {
    notificationStatus: sent ? "sent" : "failed",
    notificationError: sent ? null : "Email delivery failed; check configured mail service",
  });
}

export type OwnerNotificationDependencies = {
  getOwner: (ownerUserId: string) => Promise<{ email: string | null; firstName: string | null; lastName: string | null } | undefined>;
  send: typeof sendEmail;
};

function addPfl(
  plan: StrategyPlan,
  profile: BrokerConfig,
  trade: StrategyTrade,
  actionTaken: string,
  message: string,
): void {
  addProcessFlowLog({
    planId: plan.id,
    planName: plan.name,
    signalType: "SYSTEM",
    alert: "TRADE_RECONCILIATION",
    resolvedAction: "RECONCILE",
    blockType: trade.blockType || "unknown",
    actionTaken,
    message,
    broker: profile.brokerName,
    ticker: trade.tradingSymbol,
    exchange: trade.exchange,
    orderId: trade.orderId || undefined,
    // Trade history may outlive webhook payload retention; the trade ID is the durable link.
    tradeId: trade.id,
    failureStage: actionTaken === "error" ? "trade_reconciliation" : undefined,
  });
}

function pickAttempt(trade: StrategyTrade, attempts: StrategyOrderAttempt[]): StrategyOrderAttempt | undefined {
  const linked = attempts.filter((attempt) => attempt.tradeId === trade.id);
  if (linked.length > 0) return linked.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (trade.orderId) return attempts.find((attempt) => attempt.brokerOrderId === trade.orderId);
  return undefined;
}

function validDate(value: unknown): Date | undefined {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : undefined;
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}

async function getExistingUnresolvedEpisodeStart(
  storage: IStorage,
  trade: StrategyTrade,
): Promise<Date | undefined> {
  return validDate(trade.unresolvedSince)
    || validDate(await storage.getUnresolvedEpisodeStart(trade.id))
    || validDate(trade.createdAt)
    || validDate(trade.executedAt);
}

async function ensureUnresolvedEpisodeStart(
  storage: IStorage,
  trade: StrategyTrade,
  now: Date,
): Promise<Date | undefined> {
  const existing = validDate(trade.unresolvedSince);
  if (existing) return existing;

  // For legacy rows without episode events, use the trade record's activation
  // time—not its mutable retry/update timestamp. Use "now" only when no
  // trustworthy trade timestamp exists at all.
  const episodeStart = await getExistingUnresolvedEpisodeStart(storage, trade) || now;
  const updated = await storage.updateUnresolvedStrategyTrade(trade.id, { unresolvedSince: episodeStart });
  if (!updated) return undefined;
  trade.unresolvedSince = updated.unresolvedSince;
  return validDate(updated.unresolvedSince);
}

export interface UnresolvedTimeoutWindow {
  episodeStartedAt: Date;
  timeoutHours: number;
  deadlineAt: Date;
}

function getUnresolvedTimeoutWindowFromStart(
  episodeStartedAt: Date,
  timeoutHours: number,
): UnresolvedTimeoutWindow {
  return {
    episodeStartedAt,
    timeoutHours,
    deadlineAt: new Date(episodeStartedAt.getTime() + timeoutHours * 60 * 60 * 1000),
  };
}

export async function getUnresolvedTimeoutWindow(
  storage: IStorage,
  trade: StrategyTrade,
  timeoutHours: number,
): Promise<UnresolvedTimeoutWindow | undefined> {
  // Read-only for display endpoints: let the scheduled reconciler persist a
  // first-observation timestamp if this legacy row has no usable timestamp.
  const episodeStartedAt = await getExistingUnresolvedEpisodeStart(storage, trade);
  if (!episodeStartedAt) return undefined;
  return getUnresolvedTimeoutWindowFromStart(episodeStartedAt, timeoutHours);
}

function formatIstDeadline(deadlineAt: Date): string {
  const formatted = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(deadlineAt);
  return `${formatted} IST`;
}

async function maybeNotifyOwnerBeforeUnresolvedTimeout(
  storage: IStorage,
  profile: BrokerConfig,
  plan: StrategyPlan,
  trade: StrategyTrade,
  attempts: StrategyOrderAttempt[],
  episodeStartedAt: Date,
  deadlineAt: Date,
  timeoutHours: number,
  now: Date,
  dependencies?: OwnerNotificationDependencies,
): Promise<void> {
  const remainingMs = deadlineAt.getTime() - now.getTime();
  const warningWindowMs = 60 * 60 * 1000;
  if (!profile.ownerUserId || remainingMs <= 0 || remainingMs > warningWindowMs) return;

  const dedupKey = `trade-timeout-warning:${profile.id}:${trade.id}:${episodeStartedAt.toISOString()}`;
  let event = await storage.getReconciliationEventByDedupKey(dedupKey);
  if (!event) {
    const attempt = pickAttempt(trade, attempts);
    event = await storage.createTradeReconciliationEvent({
      tradeId: trade.id,
      planId: plan.id,
      strategyConfigId: plan.configId,
      brokerConfigId: profile.id,
      brokerName: profile.brokerName,
      brokerApiVersion: profile.apiVersion || "unsupported",
      reconciliationContractVersion: "timeout-warning-no-broker-verification",
      executionBasketId: attempt?.basketId ?? null,
      ownerUserId: profile.ownerUserId,
      actorUserId: null,
      triggerSource: "timeout_warning",
      platformOrderRef: attempt?.platformOrderRef ?? null,
      brokerOrderId: attempt?.brokerOrderId || trade.orderId || null,
      resolution: "unresolved",
      reasonCode: "unresolved_timeout_approaching",
      tradingSymbol: trade.tradingSymbol,
      exchange: trade.exchange,
      productType: trade.productType,
      netPositionQuantity: null,
      matchingWorkingOrderCount: null,
      orderReportStatus: "not_checked_for_timeout_warning",
      positionReportStatus: "not_checked_for_timeout_warning",
      manualEvidenceSource: null,
      manualEvidenceObservedAt: null,
      manualEvidenceSummary: null,
      retryAttempt: 0,
      notificationStatus: "pending",
      notificationDedupKey: dedupKey,
      notificationError: null,
      verifiedAt: now,
      note: `One-time owner reminder for the ${timeoutHours}-hour unresolved timeout. Episode began ${episodeStartedAt.toISOString()} and is scheduled to expire at ${deadlineAt.toISOString()}. This reminder did not fetch broker reports or change trade state.`,
    });
  }

  // A pending event can be resumed if the process stopped after recording it.
  // "sending", "sent", and "failed" are terminal for this one-time warning.
  if (event.notificationStatus !== "pending") return;
  try {
    await notifyOwnerIfNeeded(
      storage,
      event,
      trade,
      plan,
      profile,
      `The configured ${timeoutHours}-hour auto-resolve deadline for this episode is ${formatIstDeadline(deadlineAt)}.`,
      dependencies,
    );
  } catch (error) {
    console.error(`[TRADE-RECONCILIATION] Could not send one-time timeout warning for trade ${trade.id}:`, error);
    await storage.updateTradeReconciliationEvent(event.id, {
      notificationStatus: "failed",
      notificationError: "Timeout reminder processing failed; check application logs",
    }).catch(() => undefined);
  }
  const deliveredEvent = await storage.getReconciliationEventByDedupKey(dedupKey).catch(() => undefined);
  if (!deliveredEvent || !["sent", "failed"].includes(deliveredEvent.notificationStatus)) return;
  const delivered = deliveredEvent.notificationStatus === "sent";
  addPfl(
    plan,
    profile,
    trade,
    delivered ? "warning" : "error",
    `[RECONCILIATION] One-time owner timeout reminder email ${delivered ? "sent" : "failed"}; the configured deadline is ${formatIstDeadline(deadlineAt)}. This reminder did not change the entry hold or send a broker order.`,
  );
}

export async function timeOutUnresolvedEpisodes(
  storage: IStorage,
  profile: BrokerConfig,
  planTrades: Array<{ plan: StrategyPlan; trades: StrategyTrade[] }>,
  attempts: StrategyOrderAttempt[],
  timeoutHours: number,
  now: Date,
  notificationDependencies?: OwnerNotificationDependencies,
): Promise<number> {
  let timedOut = 0;
  for (const { plan, trades } of planTrades) {
    for (const trade of trades) {
      if (!["unresolved", "pending_basket"].includes(trade.status)) continue;
      const episodeStartedAt = await ensureUnresolvedEpisodeStart(storage, trade, now);
      if (!episodeStartedAt) continue;
      const timeoutWindow = getUnresolvedTimeoutWindowFromStart(episodeStartedAt, timeoutHours);
      const { deadlineAt } = timeoutWindow;
      await maybeNotifyOwnerBeforeUnresolvedTimeout(
        storage,
        profile,
        plan,
        trade,
        attempts,
        episodeStartedAt,
        deadlineAt,
        timeoutHours,
        now,
        notificationDependencies,
      );
      if (now.getTime() < deadlineAt.getTime()) continue;

      const attempt = pickAttempt(trade, attempts);
      const ownerAssigned = Boolean(profile.ownerUserId);
      const eventInput: InsertStrategyTradeReconciliationEvent = {
        tradeId: trade.id,
        planId: plan.id,
        strategyConfigId: plan.configId,
        brokerConfigId: profile.id,
        brokerName: profile.brokerName,
        brokerApiVersion: profile.apiVersion || "unsupported",
        reconciliationContractVersion: "timeout-no-broker-verification",
        executionBasketId: attempt?.basketId ?? null,
        ownerUserId: profile.ownerUserId ?? null,
        actorUserId: null,
        triggerSource: "timeout",
        platformOrderRef: attempt?.platformOrderRef ?? null,
        brokerOrderId: attempt?.brokerOrderId || trade.orderId || null,
        resolution: "auto_resolved_timeout",
        reasonCode: "unresolved_episode_timeout_elapsed",
        tradingSymbol: trade.tradingSymbol,
        exchange: trade.exchange,
        productType: trade.productType,
        netPositionQuantity: null,
        matchingWorkingOrderCount: null,
        orderReportStatus: "not_checked_timeout",
        positionReportStatus: "not_checked_timeout",
        manualEvidenceSource: null,
        manualEvidenceObservedAt: null,
        manualEvidenceSummary: null,
        retryAttempt: 0,
        notificationStatus: ownerAssigned ? "pending" : "failed",
        notificationDedupKey: `trade-timeout:${profile.id}:${trade.id}:${episodeStartedAt.toISOString()}`,
        notificationError: ownerAssigned ? null : "No owner is assigned to this broker profile",
        verifiedAt: now,
        note: `Configured ${timeoutHours}-hour unresolved timeout elapsed; episode began ${episodeStartedAt.toISOString()}. Broker reports were not used to establish flat status.`,
      };
      const saved = await storage.timeoutUnresolvedStrategyTradeWithEvent(
        trade.id,
        deadlineAt,
        now,
        eventInput,
      );
      if (!saved) continue;

      Object.assign(trade, saved.trade);
      timedOut++;
      await synchronizePlanTradeState(storage, plan, "flat");
      addPfl(
        plan,
        profile,
        trade,
        "warning",
        `[RECONCILIATION] Unresolved episode timed out after ${timeoutHours} hours. The entry hold for this episode was released; broker exposure remains unverified and may still be open. No broker order was sent.`,
      );
      await notifyOwnerIfNeeded(
        storage,
        saved.event,
        trade,
        plan,
        profile,
        "The configured unresolved timeout elapsed without broker confirmation.",
        notificationDependencies,
      );
    }
  }
  return timedOut;
}

function singleStrategyAttribution(
  trade: StrategyTrade,
  allTrades: StrategyTrade[],
): boolean {
  return allTrades.filter((candidate) =>
    ACTIVE_OR_UNRESOLVED_STATUSES.includes(candidate.status)
    && sameContract(
      { tradingSymbol: candidate.tradingSymbol, exchange: candidate.exchange, productType: candidate.productType || "" },
      { tradingSymbol: trade.tradingSymbol, exchange: trade.exchange, productType: trade.productType || "" },
    )).length === 1;
}

async function synchronizePlanTradeState(
  storage: IStorage,
  plan: StrategyPlan,
  desiredState: "open" | "flat",
): Promise<void> {
  const planTrades = await storage.getStrategyTradesByPlan(plan.id);
  if (desiredState === "open") {
    await storage.updateStrategyPlan(plan.id, { tradedStatus: "traded", awaitingCleanEntry: false });
    return;
  }
  if (planTrades.some((row) => ACTIVE_OR_UNRESOLVED_STATUSES.includes(row.status))) return;
  await storage.updateStrategyPlan(plan.id, { tradedStatus: "not_traded", awaitingCleanEntry: true });
}

export async function createEvent(
  storage: IStorage,
  profile: BrokerConfig,
  plan: StrategyPlan,
  trade: StrategyTrade,
  reports: BrokerReconciliationReports,
  trigger: ReconcileTrigger,
  resolution: string,
  reasonCode: string,
  options: Partial<InsertStrategyTradeReconciliationEvent> = {},
) {
  const unresolvedEpisode = resolution === "unresolved";
  const dedupKey = unresolvedEpisode && trigger !== "manual_review"
    ? `trade-unresolved:${profile.id}:${trade.id}:${trade.updatedAt || trade.status}`
    : null;
  const priorEpisodeEvent = dedupKey
    ? (await storage.getReconciliationEventsByPlan(plan.id, 1000))
      .find((row) => row.tradeId === trade.id && row.notificationDedupKey === dedupKey)
    : undefined;
  const event = await storage.createTradeReconciliationEvent({
    tradeId: trade.id,
    planId: plan.id,
    strategyConfigId: plan.configId,
    brokerConfigId: profile.id,
    brokerName: reports.provider,
    brokerApiVersion: reports.apiVersion,
    reconciliationContractVersion: reports.contractVersion,
    executionBasketId: options.executionBasketId ?? null,
    ownerUserId: profile.ownerUserId ?? null,
    actorUserId: options.actorUserId ?? null,
    triggerSource: trigger,
    platformOrderRef: options.platformOrderRef ?? null,
    brokerOrderId: options.brokerOrderId ?? trade.orderId ?? null,
    resolution,
    reasonCode,
    tradingSymbol: trade.tradingSymbol,
    exchange: trade.exchange,
    productType: trade.productType,
    netPositionQuantity: options.netPositionQuantity ?? null,
    matchingWorkingOrderCount: options.matchingWorkingOrderCount ?? null,
    orderReportStatus: options.orderReportStatus ?? reports.orderBook.availability,
    positionReportStatus: options.positionReportStatus ?? reports.positions.availability,
    manualEvidenceSource: options.manualEvidenceSource ?? null,
    manualEvidenceObservedAt: options.manualEvidenceObservedAt ?? null,
    manualEvidenceSummary: options.manualEvidenceSummary ?? null,
    retryAttempt: options.retryAttempt ?? 0,
    notificationStatus: resolution === "unresolved" && trigger !== "manual_review"
      ? !profile.ownerUserId
        ? "failed"
        : !priorEpisodeEvent
          ? "pending"
          : ["failed", "pending", "sending"].includes(priorEpisodeEvent.notificationStatus)
            ? priorEpisodeEvent.notificationStatus
            : "not_required"
      : "not_required",
    notificationDedupKey: priorEpisodeEvent ? null : dedupKey,
    notificationError: resolution === "unresolved" && !profile.ownerUserId && trigger !== "manual_review"
      ? "No owner is assigned to this broker profile"
      : priorEpisodeEvent && ["failed", "pending", "sending"].includes(priorEpisodeEvent.notificationStatus)
        ? priorEpisodeEvent.notificationError
        : null,
    verifiedAt: new Date(),
    note: options.note ?? null,
  });
  return event;
}

export async function getUnresolvedTradesForStrategyProfile(
  storage: IStorage,
  plan: StrategyPlan,
): Promise<StrategyTrade[]> {
  const plans = (await storage.getStrategyPlansByConfig(plan.configId))
    .filter((candidate) => candidate.brokerConfigId === plan.brokerConfigId);
  const tradeGroups = await Promise.all(plans.map((candidate) => storage.getUnresolvedTradesByPlan(candidate.id)));
  return tradeGroups.flat();
}

export async function resolveTradeEvidence(
  storage: IStorage,
  profile: BrokerConfig,
  plan: StrategyPlan,
  trade: StrategyTrade,
  allTrades: StrategyTrade[],
  attempts: StrategyOrderAttempt[],
  reports: BrokerReconciliationReports,
  trigger: ReconcileTrigger,
): Promise<{ resolution: string; reasonCode: string; reason: string }> {
  if (
    reports.orderBook.availability !== "available"
    || reports.tradeBook.availability !== "available"
    || reports.positions.availability !== "available"
  ) {
    return { resolution: "unresolved", reasonCode: "report_unavailable", reason: "One or more exact-profile broker reports were unavailable or malformed." };
  }
  let evidenceMaxAgeSeconds: number;
  try {
    const setting = await storage.getSetting(BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SETTING);
    evidenceMaxAgeSeconds = resolveBrokerReconciliationEvidenceMaxAgeSeconds(setting?.value);
  } catch {
    return {
      resolution: "unresolved",
      reasonCode: "evidence_freshness_setting_unavailable",
      reason: "The configured broker-evidence freshness limit could not be loaded; keep this trade unresolved until the setting is available.",
    };
  }
  const nowMs = Date.now();
  const reportTimes = [reports.orderBook.fetchedAt, reports.tradeBook.fetchedAt, reports.positions.fetchedAt]
    .map((timestamp) => timestamp instanceof Date ? timestamp.getTime() : Number.NaN);
  const maxEvidenceAgeMs = evidenceMaxAgeSeconds * 1000;
  if (reportTimes.some((timestamp) => !Number.isFinite(timestamp) || timestamp > nowMs || nowMs - timestamp > maxEvidenceAgeMs)) {
    return {
      resolution: "unresolved",
      reasonCode: "stale_or_untimed_report",
      reason: `At least one broker report is older than the configured ${evidenceMaxAgeSeconds}-second evidence limit or has no valid observation time; fetch current evidence before resolving this trade.`,
    };
  }

  const orders = reportRows<ReconciliationOrder>(reports, "orderBook");
  const trades = reportRows<ReconciliationOrder>(reports, "tradeBook");
  const positions = reportRows<ReconciliationPosition>(reports, "positions");
  const attempt = pickAttempt(trade, attempts);
  const expectedOrderId = trade.orderId || attempt?.brokerOrderId || undefined;
  const expectedSide = attempt?.side || trade.exitAction || trade.action;
  const order = expectedOrderId ? orders.find((row) => row.brokerOrderId === expectedOrderId) : undefined;
  const fill = expectedOrderId ? aggregateTradeBookFill(trades, expectedOrderId) : undefined;
  const positionRows = positions.filter((row) => sameContract(row, {
    tradingSymbol: trade.tradingSymbol,
    exchange: trade.exchange,
    productType: trade.productType || "",
  }));
  const explicitPosition = positionRows.length === 1 && positionRows[0].quantityExplicit ? positionRows[0] : undefined;
  const ambiguous = !singleStrategyAttribution(trade, allTrades) || positionRows.length > 1;
  const workingOrderCount = orders.filter((row) =>
    sameContract(row, { tradingSymbol: trade.tradingSymbol, exchange: trade.exchange, productType: trade.productType || "" })
    && isWorkingOrderStatus(row.status)).length;
  const matchingContractOrders = orders.filter((row) => sameContract(row, {
    tradingSymbol: trade.tradingSymbol,
    exchange: trade.exchange,
    productType: trade.productType || "",
  }));
  if (matchingContractOrders.some((row) => !isRecognizedOrderStatus(row.status))) {
    return { resolution: "unresolved", reasonCode: "unknown_matching_order_status", reason: "A matching contract order has an unrecognized lifecycle status; the position cannot be called flat or safely retried." };
  }

  if (ambiguous) {
    return { resolution: "unresolved", reasonCode: "ambiguous_contract_attribution", reason: "Multiple strategy legs or position rows share this contract; account-level net quantity cannot be assigned safely." };
  }

  if (order && !isRecognizedOrderStatus(order.status)) {
    return { resolution: "unresolved", reasonCode: "unknown_order_status", reason: `Broker Order Book returned unrecognized lifecycle status "${order.status || "blank"}".` };
  }
  if (order && (
    !sameContract(order, { tradingSymbol: trade.tradingSymbol, exchange: trade.exchange, productType: trade.productType || "" })
    || canonicalSide(order.side) !== canonicalSide(expectedSide)
  )) {
    return { resolution: "unresolved", reasonCode: "orderbook_contract_or_side_mismatch", reason: "Order Book returned the expected Order ID with a different contract, product, exchange, or transaction side." };
  }
  if (fill && (
    !sameContract(fill, { tradingSymbol: trade.tradingSymbol, exchange: trade.exchange, productType: trade.productType || "" })
    || canonicalSide(fill.side) !== canonicalSide(expectedSide)
  )) {
    return { resolution: "unresolved", reasonCode: "tradebook_contract_or_side_mismatch", reason: "Trade Book returned the matching Order ID with a different contract, product, exchange, or transaction side." };
  }
  if (fill && attempt && fill.quantity > attempt.requestedQuantity) {
    return { resolution: "unresolved", reasonCode: "tradebook_fill_exceeds_request", reason: "Trade Book reports more filled quantity than this platform order attempt requested." };
  }
  if (fill && order && isRejectedOrderStatus(order.status)) {
    return { resolution: "unresolved", reasonCode: "orderbook_tradebook_conflict", reason: "Order Book shows a rejected/cancelled terminal status while Trade Book reports a fill for the same broker Order ID." };
  }

  const exitAttempt = (attempt && ["SE", "SO"].includes(attempt.purpose)) || (!attempt && Boolean(trade.exitAction));
  const hasTradeBookFill = Boolean(fill && fill.quantity > 0);
  if (hasTradeBookFill && exitAttempt) {
    if (confirmsBrokerFlat(explicitPosition, workingOrderCount)) {
      const patch = {
        status: "closed",
        quantity: 0,
        exitPrice: fill!.averagePrice > 0 ? fill!.averagePrice : null,
        exitAction: attempt?.side || null,
        exitedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const updated = await storage.updateUnresolvedStrategyTrade(trade.id, patch);
      if (!updated) await storage.updateStrategyTrade(trade.id, patch);
      await synchronizePlanTradeState(storage, plan, "flat");
      return { resolution: "closed", reasonCode: "exit_tradebook_fill_and_flat_position", reason: "Trade Book records execution for the exact exit Order ID and profile Positions explicitly report zero exposure with no working order." };
    }
    if (
      explicitPosition?.quantity !== 0
      && explicitPosition
      && workingOrderCount === 0
      && positionDirectionMatchesTrade(trade, explicitPosition.quantity)
      && Math.abs(explicitPosition.quantity) <= Math.abs(trade.quantity || trade.requestedQuantity || 0)
    ) {
      const patch = {
        status: "close_failed",
        quantity: Math.abs(explicitPosition.quantity),
        rejectedReason: "Trade Book confirms an exit fill, but exact-profile Positions still report exposure; retry only after a fresh no-working-order check.",
        updatedAt: new Date().toISOString(),
      };
      const updated = await storage.updateUnresolvedStrategyTrade(trade.id, patch);
      if (!updated) await storage.updateStrategyTrade(trade.id, patch);
      return { resolution: "open", reasonCode: "exit_fill_position_remaining", reason: "Trade Book confirms an exit fill but Positions still show exposure; the normal exit retry path may continue after reconciliation." };
    }
    return { resolution: "unresolved", reasonCode: "exit_fill_without_safe_position_evidence", reason: "Trade Book confirms an exit execution, but the current Positions report does not safely confirm whether exposure remains." };
  }
  if (hasTradeBookFill && !exitAttempt) {
    if (
      explicitPosition
      && explicitPosition.quantity !== 0
      && workingOrderCount === 0
      && Math.abs(explicitPosition.quantity) === fill!.quantity
      && positionDirectionMatchesTrade(trade, explicitPosition.quantity)
    ) {
      const patch = {
        status: "open",
        quantity: fill!.quantity,
        ...(fill!.averagePrice > 0 ? { price: fill!.averagePrice } : {}),
        orderId: expectedOrderId,
        rejectedReason: null,
        updatedAt: new Date().toISOString(),
      };
      const updated = await storage.updateUnresolvedStrategyTrade(trade.id, patch);
      if (!updated) await storage.updateStrategyTrade(trade.id, patch);
      await synchronizePlanTradeState(storage, plan, "open");
      return { resolution: "open", reasonCode: "entry_tradebook_fill_and_open_position", reason: "Trade Book records execution for the exact entry Order ID and Positions confirm attributable live exposure." };
    }
    if (explicitPosition?.quantity !== 0 && explicitPosition && workingOrderCount === 0) {
      return { resolution: "unresolved", reasonCode: "entry_position_quantity_or_side_mismatch", reason: "The Trade Book fill and exact-profile net position disagree in quantity or direction; the position cannot be safely assigned to this order." };
    }
    if (workingOrderCount > 0) {
      return { resolution: "unresolved", reasonCode: "entry_fill_with_working_order", reason: "Trade Book shows a fill, but a matching order remains working and the final basket quantity is not yet known." };
    }
  }

  if (order && isFilledOrderStatus(order.status) && !hasTradeBookFill) {
    return { resolution: "unresolved", reasonCode: "order_fill_not_in_trade_book", reason: "Order Book shows a terminal filled order, but matching Trade Book fill evidence is missing." };
  }
  if (order && isWorkingOrderStatus(order.status)) {
    return { resolution: "unresolved", reasonCode: "matching_working_order", reason: "A matching order remains working; no duplicate exit will be submitted." };
  }

  if (order && isRejectedOrderStatus(order.status)) {
    if (exitAttempt) {
      if (confirmsBrokerFlat(explicitPosition, workingOrderCount)) {
        const patch = {
          status: "broker_flat",
          quantity: 0,
          rejectedReason: `Exit order was ${order.status}; Positions explicitly reported zero exposure and no matching order remains. No exit fill or P&L was inferred.`,
          updatedAt: new Date().toISOString(),
        };
        const updated = await storage.updateUnresolvedStrategyTrade(trade.id, patch);
        if (!updated) await storage.updateStrategyTrade(trade.id, patch);
        await synchronizePlanTradeState(storage, plan, "flat");
        return { resolution: "broker_flat", reasonCode: "rejected_exit_broker_flat", reason: "The exit order was rejected/cancelled, but exact-profile Positions explicitly confirm zero exposure with no working order." };
      }
      if (
        !explicitPosition
        || workingOrderCount > 0
        || !positionDirectionMatchesTrade(trade, explicitPosition.quantity)
        || Math.abs(explicitPosition.quantity) !== Math.abs(trade.quantity || trade.requestedQuantity || 0)
      ) {
        return {
          resolution: "unresolved",
          reasonCode: "exit_rejected_position_not_confirmed",
          reason: "The exit was rejected/cancelled, but live Positions do not confirm attributable open exposure with no working order.",
        };
      }
      const patch = {
        status: "close_failed",
        quantity: Math.abs(explicitPosition.quantity),
        rejectedReason: `Broker confirmed exit ${order.status}`,
        updatedAt: new Date().toISOString(),
      };
      const updated = await storage.updateUnresolvedStrategyTrade(trade.id, patch);
      if (!updated) await storage.updateStrategyTrade(trade.id, patch);
      return { resolution: "open", reasonCode: "exit_rejected_position_confirmed", reason: `Broker confirmed the exit order was ${order.status}; exact-profile Positions confirms exposure and no matching working order.` };
    }
    if (explicitPosition && explicitPosition.quantity !== 0) {
      return { resolution: "unresolved", reasonCode: "entry_rejected_but_position_present", reason: "The exact entry Order ID is rejected/cancelled, but matching non-zero Positions conflict with that result and cannot be assigned safely." };
    }
    const status = upper(order.status).startsWith("CANCEL") ? "cancelled" : "rejected_order";
    const updated = await storage.updateUnresolvedStrategyTrade(trade.id, {
      status,
      quantity: 0,
      price: 0,
      rejectedReason: `Broker confirmed ${order.status}`,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) await storage.updateStrategyTrade(trade.id, {
      status,
      quantity: 0,
      price: 0,
      rejectedReason: `Broker confirmed ${order.status}`,
      updatedAt: new Date().toISOString(),
    });
    await synchronizePlanTradeState(storage, plan, "flat");
    return { resolution: status, reasonCode: "terminal_entry_order_confirmed", reason: `The exact broker Order ID is confirmed ${order.status}.` };
  }

  if (confirmsBrokerFlat(explicitPosition, workingOrderCount)) {
    const patch = {
      status: "broker_flat",
      quantity: 0,
      rejectedReason: "Broker Positions explicitly reported zero; no matching working order. No fill, exit price, or P&L was inferred.",
      updatedAt: new Date().toISOString(),
    };
    const updated = await storage.updateUnresolvedStrategyTrade(trade.id, patch);
    if (!updated && ["open", "close_failed"].includes(trade.status)) await storage.updateStrategyTrade(trade.id, patch);
    await synchronizePlanTradeState(storage, plan, "flat");
    return {
      resolution: "broker_flat",
      reasonCode: "explicit_zero_position_no_working_order",
      reason: trade.exitAction
        ? "Positions explicitly report zero exposure and no matching working order."
        : "Flat at broker; no platform exit signal recorded.",
    };
  }

  if (order && isWorkingOrderStatus(order.status)) {
    return { resolution: "unresolved", reasonCode: "matching_working_order", reason: "A matching order remains working; no duplicate exit will be submitted." };
  }
  if (explicitPosition && explicitPosition.quantity !== 0) {
    return { resolution: "unresolved", reasonCode: "position_attribution_needs_order_evidence", reason: "A non-zero profile position exists, but matching order/trade evidence does not safely attribute it to this strategy leg." };
  }
  return { resolution: "unresolved", reasonCode: "insufficient_exact_evidence", reason: "The reports do not prove a fill, terminal rejection/cancellation, or explicit zero exposure." };
}

export async function reconcileBrokerProfile(
  storage: IStorage,
  profile: BrokerConfig,
  trigger: ReconcileTrigger = "scheduled",
  actorUserId?: string,
): Promise<{ checked: number; resolved: number; unresolved: number; timedOut?: number; safeOpenTradeIds?: string[]; retryEligibleTradeIds?: string[]; skippedReason?: string }> {
  if (inFlightProfiles.has(profile.id)) {
    return { checked: 0, resolved: 0, unresolved: 0, safeOpenTradeIds: [], retryEligibleTradeIds: [], skippedReason: "A reconciliation is already running for this profile." };
  }
  inFlightProfiles.add(profile.id);
  let lockClient: PoolClient | undefined;
  try {
    lockClient = await pool.connect();
    const lockResult = await lockClient.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
      [`trade-reconciliation:${profile.id}`],
    );
    if (!lockResult.rows[0]?.locked) {
      return { checked: 0, resolved: 0, unresolved: 0, safeOpenTradeIds: [], retryEligibleTradeIds: [], skippedReason: "Another API worker is reconciling this broker profile." };
    }
    const plans = (await storage.getStrategyPlansByBrokerConfigId(profile.id))
      .filter((plan) => plan.brokerConfigId === profile.id);
    const planTrades = await Promise.all(plans.map(async (plan) => ({
      plan,
      trades: await storage.getStrategyTradesByPlan(plan.id),
    })));
    const attempts = await storage.getOrderAttemptsByProfile(profile.id, 1000);
    let timeoutHours = resolveBrokerTradeUnresolvedAutoResolveTimeoutHours(undefined);
    let timeoutSettingAvailable = true;
    try {
      const timeoutRow = await storage.getSetting(BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING);
      timeoutHours = resolveBrokerTradeUnresolvedAutoResolveTimeoutHours(timeoutRow?.value);
    } catch (error) {
      timeoutSettingAvailable = false;
      console.error(`[TRADE-RECONCILIATION] Could not read unresolved timeout setting for profile ${profile.id}; timeout release is skipped:`, error);
    }
    const candidates = planTrades.flatMap(({ plan, trades }) =>
      trades.filter((trade) => isTradeEligibleForReconciliation(trade.status)).map((trade) => ({ plan, trade })));
    if (candidates.length === 0) {
      return { checked: 0, resolved: 0, unresolved: 0, safeOpenTradeIds: [], retryEligibleTradeIds: [], timedOut: 0 };
    }
    const adapter = resolveBrokerReconciliationAdapter(profile);
    const unavailableReason = !adapter
      ? `No explicitly supported reconciliation adapter for ${profile.brokerName}:${profile.apiVersion || "missing"}.`
      : !profile.isConnected || !profile.accessToken || !profile.sessionId || !profile.baseUrl
        ? "The selected broker profile has no connected report session."
        : undefined;
    if (unavailableReason) {
      const unavailableReports: BrokerReconciliationReports = {
        provider: profile.brokerName,
        apiVersion: profile.apiVersion || "unsupported",
        contractVersion: adapter?.contractVersion || "unsupported",
        orderBook: { availability: "unavailable", fetchedAt: new Date(), rows: [], error: unavailableReason },
        tradeBook: { availability: "unavailable", fetchedAt: new Date(), rows: [], error: unavailableReason },
        positions: { availability: "unavailable", fetchedAt: new Date(), rows: [], error: unavailableReason },
      };
      for (const { trade } of candidates) {
        if (
          !["unresolved", "pending_basket"].includes(trade.status)
        ) {
          const updatedAt = new Date().toISOString();
          await storage.updateStrategyTrade(trade.id, {
            status: "unresolved",
            ...(trade.rejectedReason?.startsWith("[error_routing:manual_review]")
              ? {}
              : { rejectedReason: `[trade_reconciliation:adapter_or_session_unavailable] ${unavailableReason}` }),
            updatedAt,
          });
          trade.status = "unresolved";
          trade.updatedAt = updatedAt;
        }
      }
      const timedOut = timeoutSettingAvailable
        ? await timeOutUnresolvedEpisodes(storage, profile, planTrades, attempts, timeoutHours, new Date())
        : 0;
      for (const { plan, trade } of candidates) {
        if (!["unresolved", "pending_basket"].includes(trade.status)) continue;
        const attempt = pickAttempt(trade, attempts);
        const event = await createEvent(storage, profile, plan, trade, unavailableReports, trigger, "unresolved", "adapter_or_session_unavailable", {
          actorUserId,
          executionBasketId: attempt?.basketId ?? null,
          platformOrderRef: attempt?.platformOrderRef ?? null,
          brokerOrderId: attempt?.brokerOrderId || trade.orderId || null,
          orderReportStatus: "unavailable",
          positionReportStatus: "unavailable",
          note: unavailableReason,
        });
        addPfl(plan, profile, trade, "error", `[RECONCILIATION] ${unavailableReason} The trade remains in its existing lifecycle state; no broker action was submitted.`);
        await notifyOwnerIfNeeded(storage, event, trade, plan, profile, unavailableReason);
      }
      broadcastToBrokerConfig("refresh", { t: Date.now(), brokerConfigId: profile.id }, profile.id);
      return {
        checked: candidates.length,
        resolved: 0,
        unresolved: candidates.filter(({ trade }) => ["unresolved", "pending_basket"].includes(trade.status)).length,
        safeOpenTradeIds: [],
        retryEligibleTradeIds: [],
        skippedReason: unavailableReason,
        timedOut,
      };
    }
    if (!adapter) throw new Error("Reconciliation adapter disappeared before report fetch.");
    let reports: BrokerReconciliationReports;
    try {
      reports = await adapter.fetchReports(profile);
    } catch {
      const failedAt = new Date();
      const unavailable = {
        availability: "unavailable" as const,
        fetchedAt: failedAt,
        rows: [],
        error: "Broker report request failed before a normalized response was available.",
      };
      reports = {
        provider: adapter.provider,
        apiVersion: adapter.apiVersion,
        contractVersion: adapter.contractVersion,
        orderBook: unavailable,
        tradeBook: unavailable,
        positions: unavailable,
      };
    }
    const allTrades = planTrades.flatMap(({ trades }) => trades);
    let resolved = 0;
    let unresolved = 0;
    const safeOpenTradeIds: string[] = [];
    const retryEligibleTradeIds: string[] = [];

    for (const { plan, trade } of candidates) {
      const outcome = await resolveTradeEvidence(storage, profile, plan, trade, allTrades, attempts, reports, trigger);
      if (
        outcome.resolution === "unresolved"
        && !["unresolved", "pending_basket"].includes(trade.status)
      ) {
        const updatedAt = new Date().toISOString();
        await storage.updateStrategyTrade(trade.id, {
          status: "unresolved",
          ...(trade.rejectedReason?.startsWith("[error_routing:manual_review]")
            ? {}
            : { rejectedReason: `[trade_reconciliation:${outcome.reasonCode}] ${outcome.reason}` }),
          updatedAt,
        });
        trade.status = "unresolved";
        trade.updatedAt = updatedAt;
      }
      const attempt = pickAttempt(trade, attempts);
      const orders = reportRows<ReconciliationOrder>(reports, "orderBook");
      const positions = reportRows<ReconciliationPosition>(reports, "positions");
      const matchingPosition = positions.find((row) => sameContract(row, {
        tradingSymbol: trade.tradingSymbol,
        exchange: trade.exchange,
        productType: trade.productType || "",
      }));
      const workingCount = orders.filter((row) =>
        sameContract(row, { tradingSymbol: trade.tradingSymbol, exchange: trade.exchange, productType: trade.productType || "" })
        && isWorkingOrderStatus(row.status)).length;
      if (
        outcome.resolution === "open"
        && matchingPosition?.quantityExplicit
        && matchingPosition.quantity !== 0
        && workingCount === 0
        && singleStrategyAttribution(trade, allTrades)
      ) {
        safeOpenTradeIds.push(trade.id);
      }
      if (["exit_rejected_position_confirmed", "exit_fill_position_remaining"].includes(outcome.reasonCode)) {
        retryEligibleTradeIds.push(trade.id);
      }
      const event = await createEvent(
        storage,
        profile,
        plan,
        trade,
        reports,
        trigger,
        outcome.resolution,
        outcome.reasonCode,
        {
          actorUserId,
          executionBasketId: attempt?.basketId ?? null,
          platformOrderRef: attempt?.platformOrderRef ?? null,
          brokerOrderId: attempt?.brokerOrderId || trade.orderId || null,
          netPositionQuantity: matchingPosition ? String(matchingPosition.quantity) : null,
          matchingWorkingOrderCount: workingCount,
          orderReportStatus: reports.orderBook.availability === "available"
             ? orders.find((row) => row.brokerOrderId === (attempt?.brokerOrderId || trade.orderId))?.status || "not_present"
            : "unavailable",
        },
      );
      const isUnresolved = outcome.resolution === "unresolved";
      if (isUnresolved) {
        unresolved++;
        addPfl(plan, profile, trade, "error", `[RECONCILIATION] ${outcome.reason} Hold applies only to this strategy and broker profile. AlgoApp Order Ref=${attempt?.platformOrderRef || "not recorded"}; broker Order ID=${attempt?.brokerOrderId || trade.orderId || "not recorded"}.`);
        await notifyOwnerIfNeeded(storage, event, trade, plan, profile, outcome.reason);
      } else {
        resolved++;
        addPfl(plan, profile, trade, "info", `[RECONCILIATION] ${outcome.reason} AlgoApp Order Ref=${attempt?.platformOrderRef || "not recorded"}; broker Order ID=${attempt?.brokerOrderId || trade.orderId || "not recorded"}.`);
      }
    }
    const timedOut = timeoutSettingAvailable
      ? await timeOutUnresolvedEpisodes(storage, profile, planTrades, attempts, timeoutHours, new Date())
      : 0;
    unresolved = Math.max(0, unresolved - timedOut);
    broadcastToBrokerConfig("refresh", { t: Date.now(), brokerConfigId: profile.id }, profile.id);
    return { checked: candidates.length, resolved, unresolved, safeOpenTradeIds, retryEligibleTradeIds, timedOut };
  } finally {
    if (lockClient) {
      await lockClient.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`trade-reconciliation:${profile.id}`]).catch(() => undefined);
      lockClient.release();
    }
    inFlightProfiles.delete(profile.id);
  }
}

export function requestImmediateReconciliation(
  storage: IStorage,
  profile: BrokerConfig,
  planId: string,
  trigger: Exclude<ReconcileTrigger, "scheduled" | "manual_review" | "manual_recheck">,
): void {
  if (!planId) return;
  void reconcileBrokerProfile(storage, profile, trigger).catch((error) => {
    console.error(`[TRADE-RECONCILIATION] Immediate ${trigger} check failed for profile ${profile.id}:`, error);
  });
}

export async function recordManualTradeReviewUnlocked(
  storage: IStorage,
  input: {
    profile: BrokerConfig;
    plan: StrategyPlan;
    trade: StrategyTrade;
    actorUserId: string;
    outcome: "confirmed_open" | "broker_flat" | "confirmed_rejected" | "confirmed_cancelled" | "unresolved";
    observedAt: Date;
    evidenceSource: string;
    evidenceSummary: string;
    brokerOrderId: string | null;
    tradingSymbol: string;
    exchange: string;
    productType: string;
    quantity: number;
    averagePrice: number | null;
    brokerOrderStatus: string | null;
    matchingWorkingOrderCount: number;
  },
  audit: typeof addPfl = addPfl,
): Promise<void> {
  const { profile, plan, trade } = input;
  if (!profile.ownerUserId || profile.ownerUserId !== input.actorUserId) {
    throw new Error("Only this broker profile's exact owner can record a manual review.");
  }
  if (plan.brokerConfigId !== profile.id || trade.planId !== plan.id) throw new Error("The selected strategy trade does not belong to this broker profile.");
  if (!["unresolved", "pending_basket"].includes(trade.status)) throw new Error("This trade is no longer unresolved.");
  const observedAtMs = new Date(input.observedAt).getTime();
  let evidenceMaxAgeSeconds: number;
  try {
    const setting = await storage.getSetting(BROKER_RECONCILIATION_EVIDENCE_MAX_AGE_SETTING);
    evidenceMaxAgeSeconds = resolveBrokerReconciliationEvidenceMaxAgeSeconds(setting?.value);
  } catch {
    throw new Error("The configured broker-evidence freshness limit could not be loaded. Refresh the setting and retry.");
  }
  if (
    !Number.isFinite(observedAtMs)
    || observedAtMs > Date.now()
    || Date.now() - observedAtMs > evidenceMaxAgeSeconds * 1000
  ) {
    throw new Error(`Manual broker evidence must be checked within the configured ${evidenceMaxAgeSeconds}-second freshness window. Refresh the broker reports before recording a resolution.`);
  }
  if (!sameContract({
    tradingSymbol: trade.tradingSymbol,
    exchange: trade.exchange,
    productType: trade.productType || "",
  }, {
    tradingSymbol: input.tradingSymbol,
    exchange: input.exchange,
    productType: input.productType,
  })) throw new Error("Manual evidence must match the exact trade contract, exchange, and product.");
  const profilePlans = (await storage.getStrategyPlansByBrokerConfigId(profile.id))
    .filter((candidate) => candidate.brokerConfigId === profile.id);
  const profileTradeGroups = await Promise.all(profilePlans.map((candidate) => storage.getStrategyTradesByPlan(candidate.id)));
  const sameContractStrategies = profileTradeGroups.flat().filter((candidate) =>
    candidate.id !== trade.id
    && ACTIVE_OR_UNRESOLVED_STATUSES.includes(candidate.status)
    && sameContract({
      tradingSymbol: candidate.tradingSymbol,
      exchange: candidate.exchange,
      productType: candidate.productType || "",
    }, {
      tradingSymbol: trade.tradingSymbol,
      exchange: trade.exchange,
      productType: trade.productType || "",
    }));
  if (sameContractStrategies.length > 0 && input.outcome !== "unresolved") {
    throw new Error("Other live strategy records share this exact contract on the profile; manual evidence cannot be attributed safely. Keep it unresolved.");
  }
  if (trade.orderId && input.brokerOrderId !== trade.orderId) throw new Error("Manual evidence must match the recorded broker Order ID.");
  const linkedAttempts = (await storage.getOrderAttemptsByPlan(plan.id, 500))
    .filter((attempt) => attempt.tradeId === trade.id && attempt.brokerOrderId);
  const latestLinkedAttempt = [...linkedAttempts].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0];
  const isExitAttempt = Boolean(
    latestLinkedAttempt && ["SE", "SO"].includes(latestLinkedAttempt.purpose)
    || (!latestLinkedAttempt && trade.exitAction),
  );
  if (
    input.brokerOrderId
    && linkedAttempts.length > 0
    && !linkedAttempts.some((attempt) => attempt.brokerOrderId === input.brokerOrderId)
  ) {
    throw new Error("Manual evidence Order ID does not match an attempt recorded for this strategy trade.");
  }
  if (input.evidenceSource.trim().length < 3 || input.evidenceSummary.trim().length < 10) {
    throw new Error("Name the evidence source and provide a concise evidence summary.");
  }
  if (
    input.outcome === "confirmed_open"
    && (
      input.quantity === 0
      || !input.averagePrice
      || input.averagePrice <= 0
      || !positionDirectionMatchesTrade(trade, input.quantity)
      || Math.abs(input.quantity) > Math.abs(trade.quantity || trade.requestedQuantity || 0)
    )
  ) {
    throw new Error("Confirmed open requires a non-zero broker position quantity and positive average fill price.");
  }
  if (input.outcome === "broker_flat" && (input.quantity !== 0 || input.matchingWorkingOrderCount !== 0)) {
    throw new Error("Broker-flat requires explicit zero quantity and no matching working order.");
  }
  if (["confirmed_rejected", "confirmed_cancelled"].includes(input.outcome)) {
    const expected = input.outcome === "confirmed_rejected" ? "REJECTED" : "CANCELLED";
    if (!input.brokerOrderId || !input.brokerOrderStatus || upper(input.brokerOrderStatus) !== expected) {
      throw new Error("Rejected/cancelled requires the exact broker Order ID and matching terminal status.");
    }
    if (!isExitAttempt && (input.quantity !== 0 || input.matchingWorkingOrderCount !== 0)) {
      throw new Error("A rejected/cancelled entry requires zero exact-contract Positions exposure and no matching working order.");
    }
    if (
      isExitAttempt
      && (
        input.quantity === 0
        || input.matchingWorkingOrderCount !== 0
        || !positionDirectionMatchesTrade(trade, input.quantity)
        || Math.abs(input.quantity) > Math.abs(trade.quantity || trade.requestedQuantity || 0)
      )
    ) {
      throw new Error("A rejected/cancelled exit requires the matching non-zero signed Positions quantity and no matching working order.");
    }
  }

  const currentReports = {
    provider: profile.brokerName,
    apiVersion: profile.apiVersion || "unsupported",
    contractVersion: "manual-review-v1",
    orderBook: { availability: "unavailable" as const, fetchedAt: input.observedAt, rows: [] },
    tradeBook: { availability: "unavailable" as const, fetchedAt: input.observedAt, rows: [] },
    positions: { availability: "unavailable" as const, fetchedAt: input.observedAt, rows: [] },
  };
  const resolution = input.outcome === "confirmed_open" || (isExitAttempt && ["confirmed_rejected", "confirmed_cancelled"].includes(input.outcome)) ? "open"
    : input.outcome === "broker_flat" ? "broker_flat"
      : input.outcome === "confirmed_rejected" ? "rejected_order"
        : input.outcome === "confirmed_cancelled" ? "cancelled"
          : "unresolved";
  const event = await createEvent(
    storage,
    profile,
    plan,
    trade,
    currentReports,
    "manual_review",
    resolution,
    `manual_${input.outcome}`,
    {
      actorUserId: input.actorUserId,
      brokerOrderId: input.brokerOrderId,
      netPositionQuantity: String(input.quantity),
      matchingWorkingOrderCount: input.matchingWorkingOrderCount,
      orderReportStatus: input.brokerOrderStatus || "user_submitted",
      positionReportStatus: "user_submitted",
      manualEvidenceSource: input.evidenceSource.trim(),
      manualEvidenceObservedAt: input.observedAt,
      manualEvidenceSummary: input.evidenceSummary.trim(),
      note: "User-submitted evidence; not a live broker API response.",
    },
  );
  if (input.outcome === "confirmed_open") {
    const updated = await storage.updateUnresolvedStrategyTrade(trade.id, {
      status: "open",
      quantity: Math.abs(input.quantity),
      price: input.averagePrice!,
      orderId: input.brokerOrderId,
      rejectedReason: null,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("The unresolved trade changed during manual review; reload the profile and recheck.");
    await synchronizePlanTradeState(storage, plan, "open");
  } else if (isExitAttempt && ["confirmed_rejected", "confirmed_cancelled"].includes(input.outcome)) {
    const updated = await storage.updateUnresolvedStrategyTrade(trade.id, {
      status: "close_failed",
      quantity: Math.abs(input.quantity),
      rejectedReason: `Owner-submitted evidence confirms the exit was ${input.brokerOrderStatus}; the signed Positions quantity remains open and no matching order is working.`,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("The unresolved trade changed during manual review; reload the profile and recheck.");
    await synchronizePlanTradeState(storage, plan, "open");
  } else if (input.outcome === "broker_flat") {
    const updated = await storage.updateUnresolvedStrategyTrade(trade.id, {
      status: "broker_flat",
      quantity: 0,
      rejectedReason: "Owner-submitted broker evidence confirms zero exposure; no fill, exit price, or P&L was inferred.",
      updatedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("The unresolved trade changed during manual review; reload the profile and recheck.");
    await synchronizePlanTradeState(storage, plan, "flat");
  } else if (input.outcome === "confirmed_rejected" || input.outcome === "confirmed_cancelled") {
    const updated = await storage.updateUnresolvedStrategyTrade(trade.id, {
      status: resolution,
      quantity: 0,
      price: 0,
      rejectedReason: `Owner-submitted evidence: ${input.brokerOrderStatus}`,
      updatedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("The unresolved trade changed during manual review; reload the profile and recheck.");
    await synchronizePlanTradeState(storage, plan, "flat");
  }
  audit(plan, profile, trade, resolution === "unresolved" ? "error" : "info",
    `[MANUAL REVIEW] User-submitted evidence (${input.evidenceSource.trim()}) recorded at ${input.observedAt.toISOString()}; outcome=${resolution}. This is not a live broker API result. ${input.evidenceSummary.trim()}`);
  if (resolution === "unresolved") await notifyOwnerIfNeeded(storage, event, trade, plan, profile, "Manual review left the lifecycle unresolved.");
}

export async function recordManualTradeReview(
  storage: IStorage,
  input: Parameters<typeof recordManualTradeReviewUnlocked>[1],
): Promise<void> {
  const client: PoolClient = await pool.connect();
  try {
    const lockResult = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
      [`trade-reconciliation:${input.profile.id}`],
    );
    if (!lockResult.rows[0]?.locked) {
      throw new Error("A broker reconciliation is already running for this profile. Recheck after it finishes.");
    }
    const [currentTrade, currentPlan, currentProfile] = await Promise.all([
      storage.getStrategyTrade(input.trade.id),
      storage.getStrategyPlan(input.plan.id),
      storage.getBrokerConfig(input.profile.id),
    ]);
    if (!currentTrade || !currentPlan || !currentProfile) throw new Error("The selected trade, strategy, or broker profile no longer exists.");
    await recordManualTradeReviewUnlocked(storage, {
      ...input,
      trade: currentTrade,
      plan: currentPlan,
      profile: currentProfile,
    });
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`trade-reconciliation:${input.profile.id}`]).catch(() => undefined);
    client.release();
  }
}

export async function runReconciliationCycle(
  storage: IStorage,
  profiles: BrokerConfig[],
  reconcile: typeof reconcileBrokerProfile = reconcileBrokerProfile,
  resumeExit: (storage: IStorage, planId: string, blockType: string, profile: BrokerConfig) => Promise<void> = async (storage, planId, blockType, profile) => {
    const executor = await import("./te-kotak-neo-v3");
    executor.startPersistentExit(storage, planId, blockType, profile);
  },
): Promise<number> {
  let checkedProfiles = 0;
  for (const profile of profiles.filter((item) => !item.isArchived)) {
    try {
      const plans = (await storage.getStrategyPlansByBrokerConfigId(profile.id))
        .filter((plan) => plan.brokerConfigId === profile.id);
      let hasCandidate = false;
      for (const plan of plans) {
        const trades = await storage.getStrategyTradesByPlan(plan.id);
        if (trades.some((trade) => ACTIVE_OR_UNRESOLVED_STATUSES.includes(trade.status))) {
          hasCandidate = true;
          break;
        }
      }
      if (!hasCandidate) continue;
      checkedProfiles++;
      const result = await reconcile(storage, profile, "scheduled");
      for (const tradeId of result.retryEligibleTradeIds || []) {
        const trade = await storage.getStrategyTrade(tradeId);
        if (trade) await resumeExit(storage, trade.planId, trade.blockType, profile);
      }
    } catch (error) {
      console.error(`[TRADE-RECONCILIATION] Scheduled profile check failed (${profile.id}); continuing with other broker profiles:`, error);
    }
  }
  return checkedProfiles;
}

export function resolveBrokerTradeReconciliationIntervalSeconds(value: string | undefined): number {
  const configuredInterval = Number(value ?? "60");
  return Number.isInteger(configuredInterval) && configuredInterval >= 5 && configuredInterval <= 3600
    ? configuredInterval
    : 60;
}

export function startTradeReconciliationMonitor(storage: IStorage): void {
  if (monitorStarted) return;
  monitorStarted = true;
  let cycle = 0;
  const schedule = async () => {
    try {
      const intervalRow = await storage.getSetting("broker_trade_reconciliation_interval_seconds");
      const intervalSeconds = resolveBrokerTradeReconciliationIntervalSeconds(intervalRow?.value);
      const profiles = await storage.getBrokerConfigs();
      const checkedProfiles = await runReconciliationCycle(storage, profiles);
      cycle++;
      if (cycle % 10 === 1) console.log(`[TRADE-RECONCILIATION] Cycle ${cycle}: checked ${checkedProfiles} eligible profile(s); interval=${intervalSeconds}s`);
      monitorTimer = setTimeout(() => void schedule(), intervalSeconds * 1000);
    } catch (error) {
      console.error("[TRADE-RECONCILIATION] Scheduler cycle failed:", error);
      monitorTimer = setTimeout(() => void schedule(), 60_000);
    }
  };
  void schedule();
}

export function stopTradeReconciliationMonitor(): void {
  if (monitorTimer) clearTimeout(monitorTimer);
  monitorTimer = undefined;
  monitorStarted = false;
}

