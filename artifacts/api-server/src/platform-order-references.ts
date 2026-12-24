import { randomBytes } from "node:crypto";
import type { BrokerConfig, StrategyPlan, StrategyOrderAttempt } from "@workspace/db";
import type { IStorage } from "./storage";
import { resolveBrokerReconciliationAdapter } from "./broker-reconciliation-adapters";

function shortCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

function prefixed(prefix: string, value: string | null | undefined): string {
  const cleaned = String(value ?? "").trim().replace(/[^A-Za-z0-9-]/g, "");
  if (!cleaned) throw new Error(`Cannot create an AlgoApp Order Ref without the ${prefix} link code.`);
  return cleaned.startsWith(`${prefix}-`) ? cleaned : `${prefix}-${cleaned}`;
}

export function normalizeBlockCode(blockType: string): "UT" | "DT" | "NE" {
  const value = blockType.toLowerCase();
  if (value.includes("uptrend")) return "UT";
  if (value.includes("downtrend")) return "DT";
  if (value.includes("neutral")) return "NE";
  throw new Error(`Cannot create an AlgoApp Order Ref for unsupported strategy block "${blockType}".`);
}

export async function getPersistedExitRetryCount(
  storage: IStorage,
  planId: string,
  trades: Array<Pick<StrategyOrderAttempt, "tradeId">>,
  purpose: "SE" | "SO",
  blockType?: string,
): Promise<number> {
  const tradeIds = new Set(trades.map((trade) => trade.tradeId).filter((id): id is string => Boolean(id)));
  if (tradeIds.size === 0) return 0;
  const attempts = await storage.getOrderAttemptsByPlan(planId, 1000);
  const blockCode = blockType ? normalizeBlockCode(blockType) : undefined;
  const lastSequence = Math.max(0, ...attempts
    .filter((attempt) =>
      attempt.tradeId
      && tradeIds.has(attempt.tradeId)
      && attempt.purpose === purpose
      && (!blockCode || attempt.blockCode === blockCode))
    .map((attempt) => attempt.attemptSequence));
  // A strategy EXIT begins with its signal-driven order before PersistentExit
  // starts retrying. Square Off's persistent loop counts its first order too.
  return Math.max(0, lastSequence - (purpose === "SE" ? 1 : 0));
}

function normalizedStrikeKey(value: string): string {
  const key = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!key) throw new Error("Cannot create an AlgoApp Order Ref without the resolved strike key.");
  return key;
}

export async function createExecutionReferenceContext(
  storage: IStorage,
  plan: StrategyPlan,
  profile: BrokerConfig,
  input: {
    webhookId: string;
    action: string;
    blockType: string;
    webhookDataId: string | null;
  },
): Promise<{
  basketId: string;
  basketRef: string;
  basketAttemptSequence: number;
  parentRef: string;
}> {
  const [webhook, strategyConfig] = await Promise.all([
    storage.getWebhook(input.webhookId),
    storage.getStrategyConfig(plan.configId),
  ]);
  if (!webhook?.uniqueCode || !strategyConfig?.uniqueCode || !plan.uniqueCode) {
    throw new Error("Cannot submit without the persisted Webhook → Mother Configurator → Trade Plan reference chain.");
  }
  if (!profile.apiVersion) throw new Error("Cannot submit without an explicit broker API compatibility version.");
  const parentRef = [
    prefixed("P", webhook.uniqueCode),
    prefixed("MC", strategyConfig.uniqueCode),
    prefixed("TPS", plan.uniqueCode),
  ].join("-");
  const basketRef = `${parentRef}-BK-${shortCode()}`;
  const startedAt = new Date();
  const basket = await storage.createExecutionBasket({
    basketRef,
    planId: plan.id,
    brokerConfigId: profile.id,
    webhookDataId: input.webhookDataId,
    actorUserId: profile.ownerUserId || plan.createdBy || null,
    action: input.action,
    targetBlockCode: normalizeBlockCode(input.blockType),
    basketState: "submitting",
    startedAt,
    completedAt: null,
  });
  return {
    basketId: basket.id,
    basketRef,
    basketAttemptSequence: 1,
    parentRef,
  };
}

export async function createFollowupExecutionReferenceContext(
  storage: IStorage,
  plan: StrategyPlan,
  profile: BrokerConfig,
  input: {
    webhookDataId: string | null;
    webhookId?: string | null;
    action: string;
    blockType: string;
    purpose: "SE" | "SO" | "RB";
    tradeId: string;
    optionType: string;
    strikeKey: string;
  },
): Promise<{
  basketId: string;
  basketRef: string;
  basketAttemptSequence: number;
  tradeChainRef: string;
  attemptSequence: number;
}> {
  if (!profile.apiVersion) throw new Error("Cannot create an order attempt without an explicit provider API version.");
  const priorAttempts = await storage.getOrderAttemptsByPlan(plan.id, 1000);
  const sourceAttempt = priorAttempts
    .filter((attempt) => attempt.tradeId === input.tradeId)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  const reusablePurposeAttempt = sourceAttempt?.purpose === input.purpose
    && sourceAttempt.submissionState !== "filled"
      ? sourceAttempt
      : undefined;

  if (reusablePurposeAttempt) {
    const reusableBasket = await storage.getExecutionBasketById(reusablePurposeAttempt.basketId);
    if (!reusableBasket) throw new Error("The saved basket for this order chain is missing; refusing to create a dangling Order Ref.");
    return {
      basketId: reusablePurposeAttempt.basketId,
      basketRef: reusableBasket.basketRef,
      basketAttemptSequence: reusablePurposeAttempt.basketAttemptSequence,
      tradeChainRef: reusablePurposeAttempt.tradeChainRef,
      attemptSequence: Math.max(
        0,
        ...priorAttempts
          .filter((attempt) => attempt.tradeChainRef === reusablePurposeAttempt.tradeChainRef && attempt.purpose === input.purpose)
          .map((attempt) => attempt.attemptSequence),
      ) + 1,
    };
  }

  let parentRef: string;
  if (input.webhookId) {
    const webhook = await storage.getWebhook(input.webhookId);
    const strategyConfig = await storage.getStrategyConfig(plan.configId);
    if (!webhook?.uniqueCode || !strategyConfig?.uniqueCode || !plan.uniqueCode) {
      throw new Error("Cannot submit without the persisted Webhook → Mother Configurator → Trade Plan reference chain.");
    }
    parentRef = [
      prefixed("P", webhook.uniqueCode),
      prefixed("MC", strategyConfig.uniqueCode),
      prefixed("TPS", plan.uniqueCode),
    ].join("-");
  } else if (sourceAttempt) {
    const sourceBasket = await storage.getExecutionBasketById(sourceAttempt.basketId);
    if (!sourceBasket) throw new Error("The source basket for this trade chain is missing.");
    const marker = sourceBasket.basketRef.indexOf("-BK-");
    if (marker < 1) throw new Error("The saved basket reference does not contain the required P → MC → TPS hierarchy.");
    parentRef = sourceBasket.basketRef.slice(0, marker);
  } else if (input.webhookDataId) {
    const sourceData = await storage.getWebhookDataById(input.webhookDataId);
    if (!sourceData) throw new Error("The source webhook record for this trade is missing.");
    const webhook = await storage.getWebhook(sourceData.webhookId);
    const strategyConfig = await storage.getStrategyConfig(plan.configId);
    if (!webhook?.uniqueCode || !strategyConfig?.uniqueCode || !plan.uniqueCode) {
      throw new Error("Cannot submit without the persisted Webhook → Mother Configurator → Trade Plan reference chain.");
    }
    parentRef = [
      prefixed("P", webhook.uniqueCode),
      prefixed("MC", strategyConfig.uniqueCode),
      prefixed("TPS", plan.uniqueCode),
    ].join("-");
  } else {
    throw new Error("Cannot create a follow-up order reference without a source webhook or prior trade-chain reference.");
  }

  const basketRef = `${parentRef}-BK-${shortCode()}`;
  const basket = await storage.createExecutionBasket({
    basketRef,
    planId: plan.id,
    brokerConfigId: profile.id,
    webhookDataId: input.webhookDataId,
    actorUserId: profile.ownerUserId || plan.createdBy || null,
    action: input.action,
    targetBlockCode: normalizeBlockCode(input.blockType),
    basketState: "submitting",
    startedAt: new Date(),
    completedAt: null,
  });
  return {
    basketId: basket.id,
    basketRef,
    basketAttemptSequence: 1,
    tradeChainRef: sourceAttempt?.tradeChainRef || makeTradeChainRef(),
    attemptSequence: Math.max(
      0,
      ...priorAttempts
        .filter((attempt) => attempt.tradeChainRef === sourceAttempt?.tradeChainRef && attempt.purpose === input.purpose)
        .map((attempt) => attempt.attemptSequence),
    ) + 1,
  };
}

export function makeTradeChainRef(): string {
  return `TR-${shortCode()}`;
}

export function makePlatformOrderRef(input: {
  basketRef: string;
  tradeChainRef: string;
  blockCode: "UT" | "DT" | "NE";
  optionType: string;
  strikeKey: string;
  side: string;
  purpose: "EN" | "SE" | "SO" | "RB";
  sequence: number;
}): string {
  const sequence = String(input.sequence).padStart(3, "0");
  return [
    input.basketRef,
    input.tradeChainRef,
    input.blockCode,
    input.optionType.toUpperCase().replace(/[^A-Z0-9]/g, ""),
    normalizedStrikeKey(input.strikeKey),
    input.side.toUpperCase().startsWith("S") ? "S" : "B",
    input.purpose,
    sequence,
  ].join("-");
}

export async function createPlatformOrderAttempt(
  storage: IStorage,
  plan: StrategyPlan,
  profile: BrokerConfig,
  input: {
    basketId: string;
    webhookDataId: string | null;
    blockType: string;
    legIndex: number;
    optionType: string;
    strikeKey: string;
    purpose: "EN" | "SE" | "SO" | "RB";
    basketAttemptSequence: number;
    attemptSequence: number;
    tradeChainRef: string;
    tradingSymbol: string;
    exchange: string;
    side: string;
    quantity: number;
    tradeId?: string | null;
  },
): Promise<StrategyOrderAttempt> {
  if (!profile.apiVersion) throw new Error("Cannot create an order attempt without an explicit provider API version.");
  const basket = await storage.getExecutionBasketById(input.basketId);
  if (!basket || basket.planId !== plan.id || basket.brokerConfigId !== profile.id) {
    throw new Error("Cannot create an order reference outside its exact plan and broker-profile basket.");
  }
  const adapter = resolveBrokerReconciliationAdapter(profile);
  const platformOrderRef = makePlatformOrderRef({
    basketRef: basket.basketRef,
    tradeChainRef: input.tradeChainRef,
    blockCode: normalizeBlockCode(input.blockType),
    optionType: input.optionType,
    strikeKey: input.strikeKey,
    side: input.side,
    purpose: input.purpose,
    sequence: input.attemptSequence,
  });
  return storage.createOrderAttempt({
    platformOrderRef,
    basketId: input.basketId,
    tradeId: input.tradeId ?? null,
    planId: plan.id,
    brokerConfigId: profile.id,
    webhookDataId: input.webhookDataId,
    brokerName: profile.brokerName,
    brokerApiVersion: profile.apiVersion,
    reconciliationContractVersion: adapter?.contractVersion ?? "unsupported",
    tradeChainRef: input.tradeChainRef,
    blockCode: normalizeBlockCode(input.blockType),
    legIndex: input.legIndex,
    optionType: input.optionType,
    strikeKey: normalizedStrikeKey(input.strikeKey),
    purpose: input.purpose,
    basketAttemptSequence: input.basketAttemptSequence,
    attemptSequence: input.attemptSequence,
    tradingSymbol: input.tradingSymbol,
    exchange: input.exchange,
    side: input.side.toUpperCase(),
    requestedQuantity: input.quantity,
    brokerOrderId: null,
    submissionState: "prepared",
    brokerOrderStatus: null,
    submittedAt: null,
    resolvedAt: null,
  });
}

export function getTradeChainFromAttempt(attempt: StrategyOrderAttempt): string {
  return attempt.tradeChainRef;
}
