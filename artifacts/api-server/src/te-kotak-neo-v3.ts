// ═══════════════════════════════════════════════════════════════════════════════
// IMPORTS
// ═══════════════════════════════════════════════════════════════════════════════
import type { IStorage } from "./storage";
import type {
  StrategyPlan,
  StrategyTrade,
  BrokerConfig,
  WebhookData,
  ActionMapperEntry,
  PlanTradeLeg,
  InstrumentConfig,
  IndexMarginSetting,
  StrategyOrderAttempt,
} from "@workspace/db";
import { tradingCache } from "./cache";
import EL, { normalizeKotakApiVersion } from "./kotak-api-adapter";
import { addProcessFlowLog } from "./process-flow-log";
import TL from "./tl-kotak-neo-v3";
import {
  isOptionExchange,
  isStrikeSpec,
  parseStrikeSpec,
  getATMStrike,
  getOTMStrike,
  getTargetExpiry,
} from "./option-symbol-builder";
import { liveContractCache, brokerSymbolToTokenMap, scripMasterSyncStatus } from "./smc-kotak-neo-v3";
import { cmBuildTokenAndPriceMap, cmGetExactScripMasterOptionPrice } from "./cm-kotak-neo-v3";
import {
  chooseKotakEntryStrikeInput,
  getBufferedLimitPrice,
  resolveKotakLmtPriceSource,
  retryScripMasterFallbackLookup,
} from "./kotak-market-price";
import {
  registerOrderCallbackForConfig,
  deregisterOrderCallbackForConfig,
  registerExitOrderForConfig,
  registerOrderRejectCallbackForConfig,
  deregisterOrderRejectCallbackForConfig,
} from "./hsi-kotak-neo";
import { subscribe as subscribeMarketData } from "./md-kotak-neo-v3";
import { registerNewTrail } from "./tsl-kotak-neo-v3";
import {
  getSFeedSymbolQuoteDiagnostics,
  getSFeedIndexSpotDiagnostics,
  subscribeNativeIndex,
  subscribeNativeSymbol,
} from "./kotak-native-feed";
import { routeBrokerFailure, type ErrorRouteContext } from "./kotak-error-routing";
import { safeErrorMessage, type KotakFailure } from "./kotak-error-policy";
import { exitRetryCapReached, parseExitRetryIntervalMs, parseMaxCloseRetryCount } from "./exit-retry-policy";
import {
  createExecutionReferenceContext,
  createFollowupExecutionReferenceContext,
  createPlatformOrderAttempt,
  getPersistedExitRetryCount,
  makeTradeChainRef,
} from "./platform-order-references";
import { getUnresolvedTradesForStrategyProfile, reconcileBrokerProfile, requestImmediateReconciliation } from "./trade-reconciliation";
import {
  isKotakAuthFailure,
  persistUnknownKotakBasket,
  prepareKotakExitFromUnresolvedBasket,
  recheckKotakBasketWithReports,
  reconcileKotakOrderHistory,
  type KotakBasketRecheckResult,
} from "./kotak-order-reconciliation";

// ⚠️ SPECIAL INSTRUCTION: NO AI OR DEVELOPER IS PERMITTED TO UNLOCK, MODIFY, OR TAMPER WITH ANY 🔒 LOCKED BLOCK WITHOUT EXPLICIT, PRIOR AUTHORIZATION FROM THE USER.
// ⚠️ CODING RULE: Any task that requires modifying a 🔒 LOCKED BLOCK MUST (a) explicitly name the locked block in the task description, and (b) obtain the user's written permission before the block is opened. No exceptions.
//
// 📋 TE PERMANENT INVARIANTS — rules established through production incidents; never reverse without user sign-off:
//   [1] SIGNAL DISPATCH ORDER: EXIT signals fire before ENTRY. For ENTRY, neutral=ENTRY dispatches before uptrend/downtrend.
//   [2] REVERSAL CLOSE FILTER: openOpposites targets the opposite directional block ONLY. || t.blockType === "neutralLegs" must NEVER be added.
//   [3] NEUTRAL PRESERVATION ON EXIT: executeSellSignal closes ctx.resolvedBlockType only — neutral legs never touched by EXIT signals.
//   [4] FRESH-SESSION NEUTRAL SEED: buildEntryBasket seeds neutralLegs when hasOpenNeutral=false — restores hedge before directional SELL.
//   [5] BUY-BEFORE-SELL SORT: All entry baskets sort BUY legs before SELL legs for margin safety — universally applied.
//   [6] STRIKE & CONTRACT RESOLUTION: resolveOrderParams holiday fallback scanner (±3 days) must not be removed or weakened.
//   [7] NIFTY WEEKLY EXPIRY = TUESDAY. Never Thursday. Embedded in instrument_config.expiryDay — do not hard-code.

// ═══════════════════════════════════════════════════════════════════════════════
// FILL PRICE LOOKUP
// After a Kotak order is placed, fetch actual execution price from order history
// ═══════════════════════════════════════════════════════════════════════════════
// Build #253: getFillPrice — HSI primary (real-time avgPrc via WS event), REST fallback, 0 last resort.
// Never returns the raw fallback/ctx.price on total failure — prevents index spot price stored as option fill price.
// Build #260: REST retry count and delay read from app_settings (fill_price_rest_retry_count, fill_price_rest_retry_delay_ms).
export async function getFillPrice(
  storage: IStorage,
  brokerConfig: BrokerConfig,
  orderId: string,
  _fallback: number,
  requestedQuantity?: number,
): Promise<{ fillPrice: number; status: string; reason: string; filledQty: number; failure?: KotakFailure }> {
  // ── Step 1: Await HSI order-confirmation (primary path) ────────────────────
  // Build #268: race both confirm and reject callbacks so an RMS rejection
  // resolves immediately instead of waiting the full 10s timeout.
  const hsiResult = await new Promise<{ avgPrc: number; source: string; rejected?: true; rejReason?: string } | null>((resolve) => {
    const timeout = setTimeout(() => {
      deregisterOrderCallbackForConfig(brokerConfig, orderId);
      deregisterOrderRejectCallbackForConfig(brokerConfig, orderId);
      resolve(null);
    }, 10_000);
    registerOrderCallbackForConfig(brokerConfig, orderId, (result) => {
      clearTimeout(timeout);
      deregisterOrderCallbackForConfig(brokerConfig, orderId);
      deregisterOrderRejectCallbackForConfig(brokerConfig, orderId);
      resolve(result);
    });
    registerOrderRejectCallbackForConfig(brokerConfig, orderId, (reason) => {
      clearTimeout(timeout);
      deregisterOrderCallbackForConfig(brokerConfig, orderId);
      deregisterOrderRejectCallbackForConfig(brokerConfig, orderId);
      resolve({ avgPrc: 0, source: "rejected", rejected: true, rejReason: reason });
    });
  });

  // Build #268: HSI rejection resolves immediately — skip REST, return REJECTED status.
  if (hsiResult?.rejected) {
    const reason = safeErrorMessage(hsiResult.rejReason || "");
    console.warn(`[TE] Order ${orderId.slice(0, 8)} REJECTED via HSI: ${reason}`);
    return { fillPrice: 0, status: "REJECTED", reason, filledQty: 0 };
  }

  if (hsiResult && hsiResult.avgPrc > 0) {
    console.log(`[TE] Fill price from HSI (${orderId.slice(0, 8)}): ${hsiResult.avgPrc} [${hsiResult.source}]`);
    return { fillPrice: hsiResult.avgPrc, status: "COMPLETED", reason: "", filledQty: 0 };
  }

  // ── Step 2: REST fallback — HSI disconnected or timed out ──────────────────
  console.warn(`[TE] WARN: HSI fill confirmation timeout for ${orderId.slice(0, 8)} — falling back to REST getOrderHistory`);
  // Build #272: hoisted above try/catch so it's visible in the UNCONFIRMED check after the catch block
  let restAuthError: string | null = null;
  let lastFailure: KotakFailure | undefined;
  try {
    // Build #260: retry count and delay driven by app_settings (configurable from Settings UI)
    const retryCountRaw = await storage.getSetting("fill_price_rest_retry_count");
    const retryDelayRaw = await storage.getSetting("fill_price_rest_retry_delay_ms");
    const configuredRetryCount = parseInt(retryCountRaw?.value ?? "3", 10) || 3;
    const retryCount = Math.min(5, Math.max(1, configuredRetryCount));
    const retryDelayMs = Math.max(0, parseInt(retryDelayRaw?.value ?? "2000", 10) || 2000);

    // Build #272: detect auth/session errors separately from order-not-found failures
    let lastSummary: ReturnType<typeof reconcileKotakOrderHistory> | null = null;
    for (let attempt = 1; attempt <= retryCount; attempt++) {
      if (attempt > 1) {
        console.log(`[TE] REST fill retry ${attempt}/${retryCount} for ${orderId.slice(0, 8)} — waiting ${retryDelayMs}ms`);
        await new Promise(r => setTimeout(r, retryDelayMs));
      }

      const histResult = await EL.getOrderHistory(brokerConfig, orderId);

      if (!histResult.success || !Array.isArray(histResult.data) || histResult.data.length === 0) {
        // Build #272: detect session/auth errors — no point retrying if the session is expired
        if (!histResult.success) {
          lastFailure = histResult.failure;
          const errorMessage = histResult.error || histResult.failure?.errorMessage || "";
          if (isKotakAuthFailure(histResult.failure, errorMessage)) {
            restAuthError = safeErrorMessage(histResult.error || "session/auth error");
            console.warn(`[TE] REST fill lookup: session/auth error for ${orderId.slice(0, 8)} — skipping retries`);
            break;
          }
        }
        if (attempt === retryCount) {
          console.warn(`[TE] REST fill lookup failed after ${retryCount} attempt(s) for ${orderId.slice(0, 8)}`);
        }
        continue;
      }

      lastSummary = reconcileKotakOrderHistory(histResult.data, orderId, requestedQuantity);
      if (["COMPLETED", "REJECTED", "CANCELLED"].includes(lastSummary.status)) {
        return {
          fillPrice: lastSummary.averagePrice,
          status: lastSummary.status,
          reason: lastSummary.reason,
          filledQty: lastSummary.filledQuantity,
        };
      }

      if (attempt === retryCount) {
        // A positive Trade Book row is actual fill evidence. A miss does not
        // prove zero fill because Kotak's Trade Book is limited to recent trades.
        const tradeBook = await EL.getTradeBook(brokerConfig);
        if (tradeBook.success && Array.isArray(tradeBook.data)) {
          lastSummary = reconcileKotakOrderHistory(
            histResult.data,
            orderId,
            requestedQuantity,
            tradeBook.data,
          );
          if (["COMPLETED", "REJECTED", "CANCELLED"].includes(lastSummary.status)) {
            return {
              fillPrice: lastSummary.averagePrice,
              status: lastSummary.status,
              reason: lastSummary.reason,
              filledQty: lastSummary.filledQuantity,
            };
          }
        }
      }
    }
    if (lastSummary) {
      return {
        fillPrice: lastSummary.averagePrice,
        status: lastSummary.status === "PARTIAL_TERMINAL" ? "PARTIAL_TERMINAL" : "UNKNOWN",
        reason: lastSummary.reason || "Order outcome remains unresolved",
        filledQty: lastSummary.filledQuantity,
        failure: lastFailure,
      };
    }
  } catch (err: any) {
    console.error(`[TE] REST order report lookup failed for ${orderId.slice(0, 8)}`);
  }

  // Build #272: session/auth error detected in REST — order was placed but fill is unconfirmed.
  // Return UNCONFIRMED so the basket writes an open trade with price=0 rather than treating the
  // order as rejected. MTM monitor skips price=0 legs to prevent false SL/PT triggers.
  if (restAuthError !== null) {
    console.warn(`[TE] WARN: Order ${orderId.slice(0, 8)} placed but UNCONFIRMED — session/auth error: "${restAuthError}" — will write open with price=0 for manual review`);
    return { fillPrice: 0, status: "UNCONFIRMED", reason: `fill_unconfirmed_session_error | ${restAuthError}`, filledQty: 0, failure: lastFailure };
  }

  // ── Step 3: Total failure — return 0, never ctx.price ─────────────────────
  console.warn(`[TE] WARN: Both HSI and REST fill lookup failed for ${orderId.slice(0, 8)} — storing 0 (MTM guard will skip this leg)`);
  return { fillPrice: 0, status: "UNKNOWN", reason: "HSI timeout + REST failure", filledQty: 0, failure: lastFailure };
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRANSACTION TYPE MAPPING
// Maps universal action names (BUY/SELL) to broker-specific codes via TL
// ═══════════════════════════════════════════════════════════════════════════════
const KOTAK_TT_FALLBACK: Record<string, string> = { BUY: "B", SELL: "S" };

function mapTransactionType(action: string): string {
  if (TL.isReady()) {
    const mapped = TL.mapValueFromAllowed("transactionType", "order_place", action);
    if (mapped) return mapped;
    console.error(`[TE] Transaction type mapping not found in DB for action="${action}" — check broker_field_mappings.allowed_values for transactionType`);
  } else {
    console.warn(`[TE] TL not ready — cannot map transaction type for action="${action}"`);
  }
  return KOTAK_TT_FALLBACK[action.toUpperCase()] ?? action;
}

function mapPriceType(pt: string | null | undefined): string {
  if (pt === "LMT") return "L";
  return pt || "MKT";
}

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES & INTERFACES
// ═══════════════════════════════════════════════════════════════════════════════
export interface SignalContext {
  blockType?: string;
  resolvedAction?: "ENTRY" | "EXIT" | "HOLD";
  parentExchange?: string | null;
  parentTicker?: string | null;
  isLegInterchange?: boolean;
}

export interface TradeResult {
  success: boolean;
  action: "open" | "close" | "hold" | "error";
  broker: string;
  planId: string;
  trade?: StrategyTrade;
  orderId?: string;
  pnl?: number;
  message: string;
  executionTimeMs?: number;
}

export type ResolvedSignal = {
  signalType: string;
  blockType: string;
  resolvedAction: "ENTRY" | "EXIT" | "HOLD";
};

// ═══════════════════════════════════════════════════════════════════════════════
// SIGNAL RESOLUTION
// ═══════════════════════════════════════════════════════════════════════════════
export function resolveSignalFromActionMapper(
  signalData: Record<string, any>,
  actionMapperJson: string | null | undefined,
): ResolvedSignal {
  const results = resolveAllSignalsFromActionMapper(signalData, actionMapperJson);
  return results[0];
}

// 🔒 LOCKED BLOCK START — Invariant [1]: Dispatch order is EXIT→ENTRY; within ENTRY, neutral fires before uptrend/downtrend. Altering this sequence causes unhedged SELL orders.
export function resolveAllSignalsFromActionMapper(
  signalData: Record<string, any>,
  actionMapperJson: string | null | undefined,
): ResolvedSignal[] {
  let actionMapper: ActionMapperEntry[] = [];
  try {
    actionMapper = JSON.parse(actionMapperJson || "[]");
  } catch {}

  if (actionMapper.length > 0) {
    for (const entry of actionMapper) {
      const fieldKey = entry.fieldKey || "alert";
      const fieldValue = signalData[fieldKey];
      if (fieldValue !== undefined && fieldValue !== null && String(fieldValue) === entry.signalValue) {
        const actions: ResolvedSignal[] = [];

        if (entry.uptrend === "EXIT") actions.push({ signalType: "sell", blockType: "uptrendLegs", resolvedAction: "EXIT" });
        if (entry.downtrend === "EXIT") actions.push({ signalType: "sell", blockType: "downtrendLegs", resolvedAction: "EXIT" });
        if (entry.neutral === "EXIT") actions.push({ signalType: "sell", blockType: "neutralLegs", resolvedAction: "EXIT" });

        if (entry.neutral === "ENTRY") actions.push({ signalType: "buy", blockType: "neutralLegs", resolvedAction: "ENTRY" });
        if (entry.uptrend === "ENTRY") actions.push({ signalType: "buy", blockType: "uptrendLegs", resolvedAction: "ENTRY" });
        if (entry.downtrend === "ENTRY") actions.push({ signalType: "buy", blockType: "downtrendLegs", resolvedAction: "ENTRY" });

        if (actions.length > 0) {
          console.log(`[SIGNAL] Resolved ${actions.length} action(s) for signal "${fieldValue}": ${actions.map((a) => `${a.resolvedAction}@${a.blockType}`).join(", ")}`);
          return actions;
        }

        if (entry.uptrend === "HOLD" || entry.downtrend === "HOLD" || entry.neutral === "HOLD") {
          return [{ signalType: "hold", blockType: "neutralLegs", resolvedAction: "HOLD" }];
        }
      }
    }
  }

  const fallbackType = signalData.signalType || (signalData.actionBinary === 1 ? "buy" : signalData.actionBinary === 0 ? "sell" : "hold");
  const fallbackAction = fallbackType === "buy" ? "ENTRY" : fallbackType === "sell" ? "EXIT" : "HOLD";
  return [
    {
      signalType: fallbackType,
      blockType: fallbackType === "buy" ? "uptrendLegs" : fallbackType === "sell" ? "downtrendLegs" : "neutralLegs",
      resolvedAction: fallbackAction as "ENTRY" | "EXIT" | "HOLD",
    },
  ];
}
// 🔒 LOCKED BLOCK END

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN ENTRY POINT
// ═══════════════════════════════════════════════════════════════════════════════
export async function processTradeSignal(
  storage: IStorage,
  webhookData: WebhookData,
  strategyConfigId: string,
  signalContext?: SignalContext,
): Promise<TradeResult[]> {
  console.log(`[PFL] ▶ processTradeSignal: signal=${webhookData.signalType} alert=${webhookData.alert} config=${strategyConfigId.slice(0, 8)} resolvedAction=${signalContext?.resolvedAction || "N/A"} blockType=${signalContext?.blockType || "N/A"}`);
  const results: TradeResult[] = [];

  const cachedResult = tradingCache.getActivePlansByConfigId(strategyConfigId);
  const fromCache = !!cachedResult;
  let plans = cachedResult;
  if (!plans) {
    const allPlans = await storage.getStrategyPlansByConfig(strategyConfigId);
    plans = allPlans.filter((p) => p.brokerConfigId && (p.deploymentStatus === "active" || p.deploymentStatus === "deployed"));
    tradingCache.setActivePlansByConfigId(strategyConfigId, plans);
  }

  // TASK #120: Signal-Time Audit Log
  if (plans.length > 0) {
    const planAudit = plans.map(p => `${p.name} [${p.id.slice(0, 4)}]=${p.deploymentStatus}`).join(" | ");
    const auditMsg = `Active Plans Resolved (${fromCache ? "cache hit" : "DB query"}): ${planAudit}`;
    console.log(`[PFL] ℹ ${auditMsg}`);
    addProcessFlowLog({
      planId: plans[0].id, planName: plans[0].name, signalType: webhookData.signalType || "unknown",
      alert: webhookData.alert || "", resolvedAction: "N/A", blockType: "",
      actionTaken: "info", message: auditMsg, broker: "none",
    });
  }

  if (plans.length === 0) {
    console.warn(`[PFL] ⚠ No active/deployed plans found for config ${strategyConfigId.slice(0, 8)} — signal dropped. Check if plan is still in 'draft' or 'closed' state.`);
    addProcessFlowLog({
      planId: "", planName: "UNKNOWN", signalType: webhookData.signalType || "unknown",
      alert: webhookData.alert || "", resolvedAction: "N/A", blockType: "",
      actionTaken: "dropped", message: `No active/deployed plans for config ${strategyConfigId.slice(0, 8)}. Signal dropped.`,
      broker: "none",
    });
    return [{ success: false, action: "hold", broker: "none", planId: "", message: "No active plans found for this strategy" }];
  }
  console.log(`[PFL] Found ${plans.length} active plan(s): ${plans.map((p) => `${p.name}[${p.id.slice(0, 8)}]`).join(", ")}`);

  const brokerConfigIds = Array.from(new Set(plans.map((p) => p.brokerConfigId!)));
  const brokerConfigs = new Map<string, BrokerConfig>();
  for (const bcId of brokerConfigIds) {
    let bc = tradingCache.getBrokerConfig(bcId);
    if (!bc) {
      bc = (await storage.getBrokerConfig(bcId)) || undefined;
      if (bc) tradingCache.setBrokerConfig(bcId, bc);
    }
    if (bc) brokerConfigs.set(bcId, bc);
  }

  const isEntry = signalContext?.resolvedAction === "ENTRY";

  // EXIT / HOLD signals: all plans fire in parallel — no capital gating
  if (!isEntry) {
    const tradePromises = plans.map((plan) => {
      const bc = brokerConfigs.get(plan.brokerConfigId!);
      if (!bc) return Promise.resolve<TradeResult>({ success: false, action: "error", broker: "unknown", planId: plan.id, message: "Broker config not found" });
      return executeTradeForPlan(storage, plan, bc, webhookData, signalContext);
    });
    const settled = await Promise.allSettled(tradePromises);
    for (const r of settled) {
      if (r.status === "fulfilled") results.push(r.value);
      else results.push({ success: false, action: "error", broker: "unknown", planId: "", message: r.reason?.message || "Trade execution failed" });
    }
    return results.length > 0 ? results : [{ success: false, action: "hold", broker: "none", planId: "", message: "No broker plans matched" }];
  }

  // ENTRY path ────────────────────────────────────────────────────────────────
  // autoResume=false: skip entirely
  const autoResumeOff = plans.filter(p => p.autoResume === false);
  for (const plan of autoResumeOff) {
    const bc = brokerConfigs.get(plan.brokerConfigId!);
    const msg = `Plan "${plan.name}" skipped — Auto Resume is OFF`;
    console.log(`[PFL] ↷ ${msg}`);
    logPFL(plan, bc?.brokerName || "unknown", webhookData, "skipped", msg, { resolvedAction: signalContext?.resolvedAction });
    results.push({ success: false, action: "hold", broker: bc?.brokerName || "unknown", planId: plan.id, message: msg });
  }

  // Market-price safety is checked after the plan's legs and expiry are known.
  // The earlier feed gate looked up the underlying ticker in an option-token map,
  // so it could block before resolving the exact contract needed for a REST quote.
  const gateablePlans = plans.filter(p => p.autoResume !== false);

  // #183: Read available capital from DB snapshots (refreshed by Capital Manager at 09:00 IST)
  // E10+E20: missing/zero snapshot → Infinity = no gate
  const brokerAvailableCapital = new Map<string, number>();
  const uniqueBrokerIds = Array.from(new Set(gateablePlans.map(p => p.brokerConfigId!)));
  const capitalSnapshots = await storage.getAllCapitalSnapshots();
  const snapshotByUcc = new Map(capitalSnapshots.map(s => [s.ucc, s]));
  for (const bcId of uniqueBrokerIds) {
    const bc = brokerConfigs.get(bcId);
    if (!bc) { brokerAvailableCapital.set(bcId, Infinity); continue; }
    const snap = bc.ucc ? snapshotByUcc.get(bc.ucc) : undefined;
    const cash = snap?.availableCapital ? Number(snap.availableCapital) : 0;
    brokerAvailableCapital.set(bcId, cash === 0 ? Infinity : cash);
    console.log(`[PFL] Capital ${bc.name} (snapshot): ₹${cash === 0 ? "∞ (no snapshot)" : cash.toFixed(0)}`);
  }

  // Sort by rank ascending (null/undefined → 999 = lowest priority)
  const rankedPlans = [...gateablePlans].sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));

  // Expiry day IST name for uplift check
  const nowIST = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const todayDayName = dayNames[nowIST.getDay()];

  // #185: Group plans by brokerConfigId (= UCC) and execute groups concurrently
  const concurrencySettingRaw = await storage.getSetting("te_ucc_concurrency");
  const uccConcurrency = Math.max(1, parseInt(concurrencySettingRaw?.value || "50", 10) || 50);

  // #209 Auto-pause threshold (consecutive capital-skips before plan auto-pauses)
  const autoPauseSettingRaw = await storage.getSetting("auto_pause_skip_threshold");
  const autoPauseThreshold = Math.max(1, parseInt(autoPauseSettingRaw?.value || "3", 10) || 3);

  // #256 Load expiry multipliers from index_margin_settings (single source of truth — configurable via Settings → Indices)
  const allIdxMarginSettings = await storage.getAllIndexMarginSettings();
  const expiryMultiplierByIndex = new Map<string, number>();
  for (const ims of allIdxMarginSettings) {
    expiryMultiplierByIndex.set(ims.indexName, Number(ims.expiryMultiplier));
  }

  const plansByBcId = new Map<string, typeof rankedPlans>();
  for (const plan of rankedPlans) {
    const bcId = plan.brokerConfigId!;
    if (!plansByBcId.has(bcId)) plansByBcId.set(bcId, []);
    plansByBcId.get(bcId)!.push(plan);
  }

  // Each UCC group processes plans sequentially (rank order) to honour per-UCC capital
  const uccTasks = Array.from(plansByBcId.entries()).map(([bcId, groupPlans]) => {
    return async (): Promise<TradeResult[]> => {
      const bc = brokerConfigs.get(bcId);
      if (!bc) {
        return groupPlans.map(plan => ({
          success: false as const, action: "error" as const,
          broker: "unknown", planId: plan.id, message: "Broker config not found",
        }));
      }
      const groupResults: TradeResult[] = [];
      let remaining = brokerAvailableCapital.get(bcId) ?? Infinity;

      for (const plan of groupPlans) {
        const estimatedMargin = plan.estimatedMargin ? Number(plan.estimatedMargin) : null;
        if (estimatedMargin === null || estimatedMargin <= 0) {
          console.log(`[PFL] Plan "${plan.name}" — no margin estimate, firing ungated`);
          groupResults.push(await executeTradeForPlan(storage, plan, bc, webhookData, signalContext));
          continue;
        }

        // Leg interchange (EXIT+ENTRY same signal e.g. SELL_UT+BUY_DT / SELL_DT+BUY_UT):
        // new legs replace old legs at approx same margin — CM gate bypassed unconditionally.
        if (signalContext?.isLegInterchange) {
          const msg = `Plan "${plan.name}" — leg interchange (EXIT+ENTRY same signal), CM gate bypassed`;
          console.log(`[PFL] ↔ ${msg}`);
          logPFL(plan, bc.brokerName, webhookData, "info", msg, { resolvedAction: signalContext?.resolvedAction, ticker: plan.ticker || "", exchange: plan.exchange || "" });
          groupResults.push(await executeTradeForPlan(storage, plan, bc, webhookData, signalContext));
          continue;
        }

        // E9: expiry day uplift — multiplier from index_margin_settings (configurable via Settings → Indices), not hardcoded
        const instrConf = tradingCache.getInstrumentConfig(plan.ticker || "", plan.exchange || "");
        const isExpiryDay = !!(instrConf?.expiryDay && instrConf.expiryDay === todayDayName);
        const expiryMult = isExpiryDay ? (expiryMultiplierByIndex.get(plan.ticker || "") ?? 1.25) : 1;
        const gatingMargin = estimatedMargin * expiryMult;

        if (gatingMargin > remaining) {
          const msg = `Plan "${plan.name}" (rank=${plan.rank ?? "unranked"}) SKIPPED — margin ₹${gatingMargin.toFixed(0)}${isExpiryDay ? ` (${expiryMult}x expiry)` : ""} > available ₹${remaining.toFixed(0)}`;
          console.log(`[PFL] ⛔ ${msg}`);
          logPFL(plan, bc.brokerName, webhookData, "skipped", msg, { resolvedAction: signalContext?.resolvedAction, ticker: plan.ticker || "", exchange: plan.exchange || "" });
          groupResults.push({ success: false, action: "hold", broker: bc.brokerName, planId: plan.id, message: msg });

          // #209 Auto-pause guardrail: increment skip counter, auto-pause if threshold hit
          try {
            const newCount = await storage.incrementConsecutiveCapitalSkips(plan.id);
            if (newCount >= autoPauseThreshold) {
              const paused = await storage.autoPausePlan(plan.id, "insufficient_funds");
              if (paused) {
                const pauseMsg = `AUTO-PAUSED after ${newCount} consecutive capital skips — top up funds or re-rank to resume`;
                console.log(`[PFL] 🛑 ${pauseMsg}`);
                logPFL(plan, bc.brokerName, webhookData, "info", pauseMsg, { resolvedAction: signalContext?.resolvedAction, ticker: plan.ticker || "", exchange: plan.exchange || "" });
                tradingCache.invalidatePlans(plan.configId);
              }
            }
          } catch (err) {
            console.warn(`[PFL] Auto-pause increment failed for plan ${plan.id}: ${err}`);
          }
        } else {
          remaining -= gatingMargin;
          const tradeRes = await executeTradeForPlan(storage, plan, bc, webhookData, signalContext);
          groupResults.push(tradeRes);
          // #209 Reset skip counter on successful order placement (fire-and-forget)
          if (tradeRes.success) {
            void storage.resetConsecutiveCapitalSkips(plan.id).catch(() => {});
          }
        }
      }
      return groupResults;
    };
  });

  const groupResultArrays = await runWithConcurrency(uccTasks, uccConcurrency);
  for (const groupResults of groupResultArrays) results.push(...groupResults);

  return results.length > 0 ? results : [{ success: false, action: "hold", broker: "none", planId: "", message: "No broker plans matched" }];
}

// ═══════════════════════════════════════════════════════════════════════════════
// PLAN HELPERS
// ═══════════════════════════════════════════════════════════════════════════════
export function parseTradeParams(plan: StrategyPlan): Record<string, any> | null {
  if (!plan.tradeParams) return null;
  try { return typeof plan.tradeParams === "string" ? JSON.parse(plan.tradeParams) : plan.tradeParams; } 
  catch { return null; }
}

function selectLegs(tradeParams: Record<string, any> | null, blockType: string): PlanTradeLeg[] {
  if (!tradeParams) return [];
  const legs = tradeParams[blockType];
  if (Array.isArray(legs) && legs.length > 0) return legs;
  if (Array.isArray(tradeParams.legs) && tradeParams.legs.length > 0) return tradeParams.legs;
  return [];
}

function getBlockConfig(tradeParams: Record<string, any> | null, blockType: string): Record<string, any> {
  if (!tradeParams) return {};
  const configKey = blockType.replace("Legs", "Config");
  return tradeParams[configKey] || {};
}

// #185: Run an array of async tasks with bounded concurrency
async function runWithConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]();
    }
  });
  await Promise.all(workers);
  return results;
}

function logPFL(plan: StrategyPlan, broker: string, data: WebhookData, actionTaken: string, message: string, extra?: Partial<{ resolvedAction: string; blockType: string; ticker: string; exchange: string; price: number; orderId: string; executionTimeMs: number }>) {
  addProcessFlowLog({
    planId: plan.id, planName: plan.name, signalType: data.signalType || "unknown", alert: data.alert || "",
    resolvedAction: extra?.resolvedAction || "N/A", blockType: extra?.blockType || "",
    actionTaken, message, broker, ticker: extra?.ticker, exchange: extra?.exchange, price: extra?.price, orderId: extra?.orderId, executionTimeMs: extra?.executionTimeMs,
  });
}

function parseBoundedRetrySetting(value: string | null | undefined, fallback: number, min: number, max: number): number {
  if (value == null || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

async function getKotakMarketQuote(
  storage: IStorage,
  brokerConfig: BrokerConfig,
  exchange: string,
  token: string,
): Promise<{ result: Awaited<ReturnType<typeof EL.getQuote>>; retryCount: number; retryDelayMs: number }> {
  const [retryCountSetting, retryDelaySetting] = await Promise.all([
    storage.getSetting("market_quote_rest_retry_count"),
    storage.getSetting("market_quote_rest_retry_delay_ms"),
  ]);
  const retryCount = parseBoundedRetrySetting(retryCountSetting?.value, 3, 1, 5);
  const retryDelayMs = parseBoundedRetrySetting(retryDelaySetting?.value, 1_000, 0, 30_000);
  const result = await EL.getQuote(brokerConfig, exchange, token, { retryCount, retryDelayMs });
  return { result, retryCount, retryDelayMs };
}

function getNearestScripMasterExpiry(ticker: string, targetExpiryDate: string): string | null {
  const targetTime = Date.parse(`${targetExpiryDate}T00:00:00Z`);
  if (!Number.isFinite(targetTime)) return null;
  const normalizedTicker = ticker.trim().toUpperCase();
  const todayIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const todayTime = Date.parse(`${todayIST}T00:00:00Z`);
  let closestDate: string | null = null;
  let closestDistance = Infinity;

  for (const key of liveContractCache.keys()) {
    const [keyTicker, expiryDate] = key.split("_");
    if (keyTicker?.toUpperCase() !== normalizedTicker || !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate || "")) continue;
    const expiryTime = Date.parse(`${expiryDate}T00:00:00Z`);
    if (!Number.isFinite(expiryTime) || expiryTime < todayTime) continue;
    const distance = Math.abs(expiryTime - targetTime);
    if (distance <= 3 * 24 * 60 * 60 * 1000 && distance < closestDistance) {
      closestDate = expiryDate;
      closestDistance = distance;
    }
  }
  return closestDate;
}

const ENTRY_SAFE_SFEED_TICK_MAX_AGE_MS = 3_000;

async function getKotakLmtPriceBase(
  storage: IStorage,
  brokerConfig: BrokerConfig,
  exchange: string,
  tradingSymbol: string,
): Promise<Awaited<ReturnType<typeof resolveKotakLmtPriceSource>>> {
  const mappedToken = brokerSymbolToTokenMap.get(tradingSymbol) || null;
  const todayIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const scripMasterIsCurrent = scripMasterSyncStatus.lastSyncDateIST === todayIST;
  const exactScripMasterContract = scripMasterIsCurrent
    ? cmGetExactScripMasterOptionPrice(tradingSymbol, mappedToken, exchange, { todayIST })
    : null;
  if (scripMasterIsCurrent && !exactScripMasterContract && !mappedToken) {
    return { success: false, details: [`Today's Scrip Master does not confirm the exact contract/token for ${tradingSymbol}.`] };
  }
  const token = mappedToken || exactScripMasterContract?.token || null;
  if (!token) {
    return {
      success: false,
      details: [
        scripMasterIsCurrent
          ? `No exact Scrip Master token was found for ${tradingSymbol}.`
          : `Scrip Master is not confirmed synced for ${todayIST} IST; exact token unavailable for ${tradingSymbol}.`,
      ],
    };
  }
  const normalizedExchange = exchange.trim().toUpperCase();
  const nativeExchange = ["BFO", "BSE_FO", "BSEFO"].includes(normalizedExchange)
    ? "bse_fo"
    : ["NFO", "NSE_FO", "NSEFO"].includes(normalizedExchange)
      ? "nse_fo"
      : EL.mapExchange(exchange);
  subscribeNativeSymbol(tradingSymbol, exchange, brokerConfig.id);
  const sfeed = getSFeedSymbolQuoteDiagnostics(tradingSymbol, nativeExchange, token, {
    brokerConfigId: brokerConfig.id,
    maxAgeMs: ENTRY_SAFE_SFEED_TICK_MAX_AGE_MS,
  });
  return resolveKotakLmtPriceSource([
    {
      source: "SFeed option tick",
      lookup: async () => sfeed.status === "fresh" && sfeed.quote
        ? { price: sfeed.quote.ltp, details: [`Exact profile-scoped SFeed option tick age=${sfeed.ageMs}ms.`] }
        : {
            error: sfeed.status === "stale"
              ? `Exact profile-scoped SFeed option tick was stale (${sfeed.ageMs}ms).`
              : "No fresh exact profile-scoped SFeed option tick was available.",
          },
    },
    {
      source: "Scrip Master reference",
      lookup: async () => {
        if (!scripMasterIsCurrent) {
          return { error: `Scrip Master is not confirmed synced for ${todayIST} IST.` };
        }
        const contractPrice = exactScripMasterContract;
        if (!contractPrice) return { error: "No valid exact-contract pScripBasePrice was found in today's Scrip Master." };
        return {
          price: contractPrice.referencePrice,
          details: [
            `Exact Scrip Master contract ${contractPrice.ticker} ${contractPrice.expiryDate} ${contractPrice.strike}${contractPrice.optionType} matched symbol and token.`,
            "pScripBasePrice is a reference value, not a live quote or fill.",
          ],
        };
      },
    },
    {
      source: "REST market quote",
      lookup: async () => {
        const rest = await getKotakMarketQuote(storage, brokerConfig, nativeExchange, token);
        return rest.result.success && Number.isFinite(rest.result.ltp) && (rest.result.ltp ?? 0) > 0
          ? {
              price: rest.result.ltp,
              details: ["Kotak REST quote used the exact Scrip Master pSymbol token."],
              retryCount: rest.retryCount,
              retryDelayMs: rest.retryDelayMs,
            }
          : {
              error: `REST quote failed after ${rest.retryCount} attempt(s), delay=${rest.retryDelayMs}ms: ${safeErrorMessage(rest.result.error || "No valid positive LTP returned.")}`,
              retryCount: rest.retryCount,
              retryDelayMs: rest.retryDelayMs,
            };
      },
    },
  ]);
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRADE ROUTING
// ═══════════════════════════════════════════════════════════════════════════════
async function executeTradeForPlan(
  storage: IStorage,
  plan: StrategyPlan,
  brokerConfig: BrokerConfig,
  data: WebhookData,
  signalContext?: SignalContext,
): Promise<TradeResult> {
  const startTime = Date.now();

  // TASK #120: Point-of-Execution Re-validation — close the cache staleness window
  try {
    const livePlan = await storage.getStrategyPlan(plan.id);
    if (!livePlan || (livePlan.deploymentStatus !== "active" && livePlan.deploymentStatus !== "deployed")) {
      const warnMsg = `Plan "${plan.name}" skipped — deploymentStatus changed to '${livePlan?.deploymentStatus}' between cache and execution`;
      console.warn(`[PFL] ⚠ ${warnMsg}`);
      logPFL(plan, brokerConfig.brokerName, data, "skipped", warnMsg, { resolvedAction: signalContext?.resolvedAction });
      return { success: false, action: "hold", broker: brokerConfig.brokerName, planId: plan.id, message: warnMsg };
    }
  } catch (e) {
    console.error(`[TE] DB read failed during plan re-validation for ${plan.id}`, e);
  }
  // -------------------------------------------------------

  const broker = brokerConfig.brokerName;
  const signalType = data.signalType;
  let price = Number(data.price) || 0;
  const ticker = plan.ticker || data.indices || signalContext?.parentTicker || "UNKNOWN";
  const exchange = plan.exchange || data.exchange || signalContext?.parentExchange;
  const resolvedAction = signalContext?.resolvedAction || "N/A";
  console.log(`[PFL] ── Plan "${plan.name}" [${plan.id.slice(0, 8)}] | broker=${broker} signal=${signalType} alert=${data.alert} action=${resolvedAction} ticker=${ticker} exchange=${exchange || "NONE"} price=${price}`);

  if (!exchange) {
    console.log(`[PFL] ✗ Plan "${plan.name}" — NO EXCHANGE configured (plan/webhook/parent all empty)`);
    logPFL(plan, broker, data, "error", "No exchange configured", { resolvedAction, ticker, price, executionTimeMs: Date.now() - startTime });
    return { success: false, action: "error", broker, planId: plan.id, message: "No exchange configured", executionTimeMs: Date.now() - startTime };
  }

  const resolvedBlockType = signalContext?.blockType || (signalType === "buy" ? "uptrendLegs" : signalType === "sell" ? "downtrendLegs" : "neutralLegs");
  const now = new Date().toISOString();
  const today = now.split("T")[0];
  const lotMultiplier = plan.lotMultiplier || 1;

  if (signalType === "hold" || !signalType) {
    return { success: true, action: "hold", broker, planId: plan.id, message: "Hold signal", executionTimeMs: Date.now() - startTime };
  }

  const tradeParams = parseTradeParams(plan);

  // ═══════════════════════════════════════════════════════════════════════════
  // ACTIVE DAY GATE
  // Checks whether today (IST) falls within the plan's configured Start Day →
  // End Day window. If not, the signal is held — not an error. This enforces
  // the weeklyStartDay / weeklyEndDay settings from Time Logic & Expiry.
  // ═══════════════════════════════════════════════════════════════════════════
  const timeLogicGate = tradeParams?.timeLogic as { weeklyStartDay?: string; weeklyEndDay?: string } | undefined;
  if (timeLogicGate?.weeklyStartDay && timeLogicGate?.weeklyEndDay) {
    const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
    const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const istDayName = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][istDate.getDay()];
    const startIdx = WEEKDAYS.indexOf(timeLogicGate.weeklyStartDay);
    const endIdx = WEEKDAYS.indexOf(timeLogicGate.weeklyEndDay);
    const todayIdx = WEEKDAYS.indexOf(istDayName);
    // Wrap-around support: Wed–Tue (startIdx=2 > endIdx=1) means Wed,Thu,Fri,Mon,Tue are active.
    // Non-wrapping: Mon–Thu (startIdx=0 <= endIdx=3) means simple range check.
    const isActiveDay = startIdx <= endIdx
      ? (todayIdx >= startIdx && todayIdx <= endIdx)
      : (todayIdx >= startIdx || todayIdx <= endIdx);
    if (todayIdx < 0 || !isActiveDay) {
      const msg = `Signal held — today is ${istDayName}, outside active window ${timeLogicGate.weeklyStartDay}–${timeLogicGate.weeklyEndDay}`;
      console.log(`[TE] ${msg}`);
      logPFL(plan, broker, data, "held", msg, { resolvedAction, ticker, exchange, price, executionTimeMs: Date.now() - startTime });
      return { success: true, action: "hold", broker, planId: plan.id, message: msg, executionTimeMs: Date.now() - startTime };
    }
  }

  const legs = selectLegs(tradeParams, resolvedBlockType);
  const blockConfig = getBlockConfig(tradeParams, resolvedBlockType);
  const neutralLegsRaw = tradeParams?.neutralLegs;
  const neutralLegs: PlanTradeLeg[] = Array.isArray(neutralLegsRaw) ? neutralLegsRaw : [];

  if (legs.length === 0) {
    const skipMsg = `No legs configured for ${resolvedBlockType} — signal skipped`;
    console.debug(`[TE] Skipping empty ${resolvedBlockType} block (no legs configured)`);
    return { success: true, action: "hold", broker, planId: plan.id, message: skipMsg, executionTimeMs: Date.now() - startTime };
  }

  console.log(`[PFL] Plan "${plan.name}" — ${legs.length} leg(s) found for ${resolvedBlockType}`);

  let instrumentConfig: InstrumentConfig | undefined;
  let idxMarginSetting: IndexMarginSetting | undefined;
  if (isOptionExchange(exchange)) {
    instrumentConfig = tradingCache.getInstrumentConfig(ticker, exchange);
    if (!instrumentConfig) {
      instrumentConfig = await storage.getInstrumentConfig(ticker, exchange);
      if (instrumentConfig) tradingCache.setInstrumentConfig(ticker, exchange, instrumentConfig);
    }
    // index_margin_settings is the single source of truth for expiryDay, lotSize, strikeInterval (Task #220)
    idxMarginSetting = await storage.getIndexMarginSetting(ticker);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // EXPIRY DATE RESOLUTION
  // Reads timeLogic from plan's tradeParams to determine the target expiry
  // date for the multi-expiry contract cache lookup.
  // ═══════════════════════════════════════════════════════════════════════════
  let targetExpiryDate: string | undefined;
  if (isOptionExchange(exchange) && instrumentConfig) {
    const timeLogic = tradeParams?.timeLogic as { expiryType?: string; expiryWeekOffset?: number } | undefined;
    const expiryType = timeLogic?.expiryType || "weekly";
    const weekOffset = timeLogic?.expiryWeekOffset || 0;
    // Read expiryDay from index_margin_settings (single source of truth); fall back to instrumentConfig
    const expiryDay = idxMarginSetting?.expiryDay || instrumentConfig.expiryDay;
    if (!expiryDay) {
      const msg = `CRITICAL: expiryDay missing in index_margin_settings for ${ticker}. Cannot calculate target expiry.`;
      console.error(`[TE] ✗ ${msg}`);
      logPFL(plan, broker, data, "error", msg, { resolvedAction, ticker, exchange, price, executionTimeMs: Date.now() - startTime });
      return { success: false, action: "error", broker, planId: plan.id, message: msg, executionTimeMs: Date.now() - startTime };
    }
    const targetDate = getTargetExpiry(expiryDay, expiryType, weekOffset);
    const ey = targetDate.getFullYear();
    const em = String(targetDate.getMonth() + 1).padStart(2, "0");
    const ed = String(targetDate.getDate()).padStart(2, "0");
    targetExpiryDate = `${ey}-${em}-${ed}`;
    console.log(`[TE] Resolved target expiry: ${expiryDay} + ${expiryType} + offset=${weekOffset} → ${targetExpiryDate}`);
  }

  const actionForPrice = signalContext?.resolvedAction
    || (signalType === "buy" ? "ENTRY" : signalType === "sell" ? "EXIT" : "HOLD");
  const strikeNeedsSpot = actionForPrice === "ENTRY"
    && broker === "kotak_neo"
    && normalizeKotakApiVersion(brokerConfig.apiVersion) === "v3_current"
    && isOptionExchange(exchange)
    && [...legs, ...neutralLegs].some((leg) =>
      (leg.type === "CE" || leg.type === "PE") && isStrikeSpec(leg.strike),
    );
  let marketSpotSource = "signal price";
  if (strikeNeedsSpot) {
    subscribeNativeIndex(ticker, brokerConfig.id);
    const spot = getSFeedIndexSpotDiagnostics(ticker, {
      brokerConfigId: brokerConfig.id,
      now: Date.now(),
      maxAgeMs: ENTRY_SAFE_SFEED_TICK_MAX_AGE_MS,
    });
    const candidateSFeedValue = spot.spot?.value;
    const freshSFeedValue = spot.status === "fresh"
      && typeof candidateSFeedValue === "number"
      && Number.isFinite(candidateSFeedValue)
      && candidateSFeedValue > 0
      ? candidateSFeedValue
      : null;
    let fallbackExpiry: string | null = null;
    let scripMasterFallback: ReturnType<typeof cmBuildTokenAndPriceMap> = null;
    let scripMasterAttempts = 0;
    let scripMasterRetryDelayMs = 0;
    let scripMasterFallbackLastError: string | undefined;
    if (freshSFeedValue == null && targetExpiryDate) {
      const [retryCountSetting, retryDelaySetting] = await Promise.all([
        storage.getSetting("scrip_master_fallback_retry_count"),
        storage.getSetting("scrip_master_fallback_retry_delay_ms"),
      ]);
      const retryCount = parseBoundedRetrySetting(retryCountSetting?.value, 3, 1, 5);
      scripMasterRetryDelayMs = parseBoundedRetrySetting(retryDelaySetting?.value, 50, 0, 30_000);
      const lookup = await retryScripMasterFallbackLookup(() => {
        const expiry = getNearestScripMasterExpiry(ticker, targetExpiryDate);
        if (!expiry) return null;
        const map = cmBuildTokenAndPriceMap(
          ticker,
          exchange,
          expiry,
          idxMarginSetting?.strikeInterval ?? instrumentConfig?.strikeInterval ?? 50,
        );
        if (!map?.parityAtmStrike) return null;
        return { expiry, map };
      }, { retryCount, retryDelayMs: scripMasterRetryDelayMs });
      scripMasterAttempts = lookup.attempts;
      scripMasterFallbackLastError = lookup.lastError;
      fallbackExpiry = lookup.value?.expiry ?? null;
      scripMasterFallback = lookup.value?.map ?? null;
    }
    const strikeInput = chooseKotakEntryStrikeInput(
      freshSFeedValue,
      scripMasterFallback?.parityAtmStrike ?? null,
    );
    if (strikeInput?.source === "SFeed index spot") {
      price = strikeInput.price;
      marketSpotSource = strikeInput.source;
      logPFL(
        plan,
        broker,
        data,
        "info",
        `Entry strike input: fresh SFeed index spot selected (age=${spot.ageMs}ms).`,
        { resolvedAction: actionForPrice, ticker, exchange, price },
      );
    } else if (strikeInput?.source === "Scrip Master parity ATM") {
      // pScripBasePrice is used only to infer a strike anchor here. It is not a
      // live option quote and is never used as the basket LMT price or fill.
      price = strikeInput.price;
      marketSpotSource = `${strikeInput.source} (${fallbackExpiry})`;
      logPFL(
        plan,
        broker,
        data,
        "info",
        `SFeed index spot ${spot.status}${spot.ageMs == null ? "" : ` (age=${spot.ageMs}ms)`}; Scrip Master fallback resolved ATM ${price} from parity after ${scripMasterAttempts} attempt(s) with ${scripMasterRetryDelayMs}ms retry delay. pScripBasePrice is used for strike resolution only; the exact option LMT price still requires a REST quote.`,
        { resolvedAction: actionForPrice, ticker, exchange, price },
      );
    } else {
      const message = `Entry held: SFeed index spot is ${spot.status}${spot.ageMs == null ? "" : ` (${spot.ageMs}ms old)`}; Scrip Master parity fallback failed after ${scripMasterAttempts} attempt(s) with ${scripMasterRetryDelayMs}ms retry delay for ${ticker} ${targetExpiryDate || "target expiry"}. No safe strike anchor exists, so no option contract or LMT price can be resolved.${scripMasterFallbackLastError ? ` Last lookup error: ${safeErrorMessage(scripMasterFallbackLastError)}` : ""}`;
      logPFL(plan, broker, data, "held", message, {
        resolvedAction: actionForPrice,
        ticker,
        exchange,
        price: Number(data.price) || 0,
        executionTimeMs: Date.now() - startTime,
      });
      return {
        success: false,
        action: "hold",
        broker,
        planId: plan.id,
        message,
        executionTimeMs: Date.now() - startTime,
      };
    }
  }

  let openTrades = tradingCache.getOpenTradesByPlanId(plan.id);
  if (!openTrades) {
    openTrades = await storage.getOpenTradesByPlan(plan.id);
    tradingCache.setOpenTradesByPlanId(plan.id, openTrades);
  }

  const ctx: TradeContext = { ticker, exchange, price, resolvedBlockType, lotMultiplier, now, today, data, openTrades, signalContext, startTime, legs, neutralLegs, blockConfig, instrumentConfig, idxMarginSetting, targetExpiryDate, marketSpotSource };

  // ═══════════════════════════════════════════════════════════════════════════
  // POST-EOD ENTRY GATE
  // Blocks new ENTRY signals after the plan's configured exitTime (IST).
  // Applies universally to all strategies. EXIT signals always bypass.
  // ═══════════════════════════════════════════════════════════════════════════
  const resolvedAction2 = signalContext?.resolvedAction || (signalType === "buy" ? "ENTRY" : signalType === "sell" ? "EXIT" : "HOLD");

  if (resolvedAction2 === "ENTRY") {
    const eodTimeLogic = tradeParams?.timeLogic as { exitTime?: string } | undefined;
    const exitTimeStr = eodTimeLogic?.exitTime;

    if (exitTimeStr) {
      const [exitHour, exitMinute] = exitTimeStr.split(":").map(Number);
      const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      const currentHour = istDate.getHours();
      const currentMinute = istDate.getMinutes();
      const isPastExitTime = (currentHour > exitHour) || (currentHour === exitHour && currentMinute >= exitMinute);

      const productMode = ctx.blockConfig.productMode as string | undefined;
      let shouldBlock = false;
      if (productMode === "MIS" && isPastExitTime) {
        shouldBlock = true;
      } else if (productMode === "NRML" && isPastExitTime && ctx.targetExpiryDate === ctx.today) {
        shouldBlock = true;
      }
      // No default fallback — unknown productMode does not block

      if (shouldBlock) {
        const curTime = `${String(currentHour).padStart(2, "0")}:${String(currentMinute).padStart(2, "0")}`;
        const msg = `Signal held — entry blocked after EOD exitTime (${exitTimeStr} IST, current ${curTime} IST)`;
        console.log(`[TE] ${msg}`);
        logPFL(plan, broker, data, "held", msg, { resolvedAction: "ENTRY", ticker, exchange, price, executionTimeMs: Date.now() - startTime });
        return { success: true, action: "hold", broker, planId: plan.id, message: msg, executionTimeMs: Date.now() - startTime };
      }
    }
  }

  if (signalType === "buy") {
    return executeBuySignal(storage, plan, brokerConfig, ctx);
  }

  if (signalType === "sell") {
    const resolvedAction2 = signalContext?.resolvedAction || "EXIT";
    if (plan.awaitingCleanEntry && resolvedAction2 === "EXIT" && openTrades.length === 0) {
      if (broker === "kotak_neo" && normalizeKotakApiVersion(brokerConfig.apiVersion) === "v3_current") {
        try {
          openTrades = await storage.getOpenTradesByPlan(plan.id);
          tradingCache.setOpenTradesByPlanId(plan.id, openTrades);
          ctx.openTrades = openTrades;
        } catch {
          return {
            success: true,
            action: "hold",
            broker,
            planId: plan.id,
            message: "Kotak EXIT held before sending an order because open-position state could not be refreshed.",
            executionTimeMs: Date.now() - startTime,
          };
        }

        if (openTrades.length === 0) {
          const prepared = await prepareKotakExitFromUnresolvedBasket(
            storage,
            plan.id,
            async (triggerTradeId) => {
              if (!brokerConfig.isConnected || !brokerConfig.accessToken || !brokerConfig.sessionId || !brokerConfig.baseUrl) {
                throw new Error("Kotak Current v3 session is not authenticated");
              }
              return recheckKotakUnresolvedBasket(storage, plan.id, triggerTradeId, brokerConfig);
            },
          ).catch(() => ({
            status: "held" as const,
            message: "Kotak EXIT held because the unresolved entry basket could not be safely rechecked. No EXIT order was sent.",
            orderId: undefined,
          }));

          if (prepared.status === "held") {
            return {
              success: true,
              action: "hold",
              broker,
              planId: plan.id,
              orderId: prepared.orderId,
              message: prepared.message,
              executionTimeMs: Date.now() - startTime,
            };
          }
          openTrades = prepared.openTrades;
          tradingCache.setOpenTradesByPlanId(plan.id, openTrades);
          ctx.openTrades = openTrades;
        }
      }

      if (openTrades.length === 0) {
        return {
          success: true,
          action: "hold",
          broker,
          planId: plan.id,
          message: "Awaiting clean entry",
          executionTimeMs: Date.now() - startTime,
        };
      }
    }
    return executeSellSignal(storage, plan, brokerConfig, ctx);
  }

  return { success: false, action: "error", broker, planId: plan.id, message: "Unknown signal", executionTimeMs: Date.now() - startTime };
}

// ═══════════════════════════════════════════════════════════════════════════════
// TRADE CONTEXT & ORDER PARAMETER RESOLUTION
// ═══════════════════════════════════════════════════════════════════════════════
interface TradeContext {
  ticker: string; exchange: string; price: number; resolvedBlockType: string; lotMultiplier: number; now: string; today: string; data: WebhookData; openTrades: StrategyTrade[]; signalContext?: SignalContext; startTime: number; legs: PlanTradeLeg[]; neutralLegs: PlanTradeLeg[]; blockConfig: Record<string, any>; instrumentConfig?: InstrumentConfig; idxMarginSetting?: IndexMarginSetting; targetExpiryDate?: string; marketSpotSource?: string;
}

// 🔒 LOCKED BLOCK START — Invariant [6]: Strike resolution, IST stale-expiry guard, and holiday fallback scanner (±3 days). Do not weaken or remove any of these checks.
function resolveOrderParams(
  leg: PlanTradeLeg,
  ctx: TradeContext,
  legIndex: number,
): { tradingSymbol: string; quantity: number; productCode: string; priceMode: string; transactionType: string } | { error: string } {
  const isOption = isOptionExchange(ctx.exchange) && (leg.type === "CE" || leg.type === "PE");

  if (isOption && !ctx.instrumentConfig) {
    return { error: `Missing instrument_config for ${ctx.ticker}/${ctx.exchange}` };
  }

  // Read lotSize/strikeInterval from index_margin_settings (single source of truth, Task #220)
  const lotSize = ctx.idxMarginSetting?.lotSize ?? ctx.instrumentConfig?.lotSize ?? 1;
  const strikeInterval = ctx.idxMarginSetting?.strikeInterval ?? ctx.instrumentConfig?.strikeInterval ?? 50;

  let tradingSymbol = ctx.ticker;
  if (isOption && isStrikeSpec(leg.strike) && (leg.type === "CE" || leg.type === "PE")) {
    if (!ctx.price || ctx.price <= 0) {
      return { error: `Cannot calculate ${leg.strike} strike for ${ctx.ticker} — spot price is missing.` };
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // EXPIRY-AWARE CONTRACT RESOLUTION
    // Reads the plan's timeLogic to resolve the target expiry, then looks up
    // the contract in the multi-expiry cache keyed by ticker_YYYY-MM-DD_strike_optType.
    // ═══════════════════════════════════════════════════════════════════════════
    const spec = parseStrikeSpec(leg.strike);
    const atm = getATMStrike(ctx.price, strikeInterval);
    const targetStrike = getOTMStrike(atm, spec, strikeInterval, leg.type);

    const fallbackNow = new Date();
    const fallbackDate = `${fallbackNow.getFullYear()}-${String(fallbackNow.getMonth() + 1).padStart(2, "0")}-${String(fallbackNow.getDate()).padStart(2, "0")}`;
    const expiryDateStr = ctx.targetExpiryDate || fallbackDate;

    // IST stale-expiry guard — abort if requested expiry is already in the past
    const nowIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const todayISTStr = `${nowIST.getUTCFullYear()}-${String(nowIST.getUTCMonth() + 1).padStart(2, "0")}-${String(nowIST.getUTCDate()).padStart(2, "0")}`;
    if (expiryDateStr < todayISTStr) {
      return { error: `ABORT: Resolved expiry ${expiryDateStr} is in the past (today IST is ${todayISTStr}). Scrip master may not have rolled over yet — trigger a manual sync or wait for the scheduled daily sync.` };
    }

    const cacheKey = `${ctx.ticker}_${expiryDateStr}_${targetStrike}_${leg.type}`;

    let resolvedContract = liveContractCache.get(cacheKey);
    let resolvedExpiry = expiryDateStr;

    // ═══════════════════════════════════════════════════════════════════════════
    // FIX 3: HOLIDAY EXPIRY FALLBACK SCANNER
    // When NSE shifts a weekly expiry due to a holiday (e.g. Thursday → Wednesday),
    // the scrip master CSV stores the actual date while getTargetExpiry returns the
    // theoretical calendar date. Scan cache keys within a ±3-day window and use
    // the nearest actual expiry if the exact key misses.
    // Cache key format: ${ticker}_${YYYY-MM-DD}_${strike}_${optType}
    // Cache value type: { brokerSymbol: string, token: string } — NO metadata fields.
    // ═══════════════════════════════════════════════════════════════════════════
    if (!resolvedContract) {
      console.warn(`[TE] Exact match missed for ${cacheKey}. Initiating Holiday Fallback scan...`);
      let minDiff = Infinity;
      const targetTime = new Date(expiryDateStr).getTime();
      const nowTime = new Date().setHours(0, 0, 0, 0);

      for (const [key, contract] of liveContractCache.entries()) {
        const parts = key.split("_");
        if (parts.length !== 4) continue;
        const [keyTicker, keyDate, keyStrike, keyOptType] = parts;
        if (keyTicker !== ctx.ticker) continue;
        if (Number(keyStrike) !== Number(targetStrike)) continue;
        if (keyOptType !== leg.type) continue;
        const contractTime = new Date(keyDate).getTime();
        if (contractTime < nowTime) continue;
        const diff = Math.abs(contractTime - targetTime);
        if (diff < minDiff && diff <= 3 * 24 * 60 * 60 * 1000) {
          minDiff = diff;
          resolvedContract = contract;
          resolvedExpiry = keyDate;
        }
      }

      if (resolvedContract) {
        console.warn(`[TE] Holiday Fallback: ${cacheKey} → using ${ctx.ticker}_${resolvedExpiry}_${targetStrike}_${leg.type} (shifted by ${Math.round(minDiff / 86400000)}d)`);
      } else {
        return { error: `No contract in multi-expiry cache for ${cacheKey}. Holiday Fallback also failed (±3d window). Run Scrip Master Sync or check expiry settings.` };
      }
    }

    tradingSymbol = resolvedContract.brokerSymbol;
    console.log(`[TE] Cache HIT: ${cacheKey} → ${tradingSymbol} (expiry=${resolvedExpiry})`);
  } else if (leg.type === "FUT") {
    tradingSymbol = `${ctx.ticker}-FUT`;
  }

  const quantity = (leg.lots || 1) * lotSize * ctx.lotMultiplier;

  const dbProductDefault = TL.isReady() ? TL.getDefaultByUniversalName("productType", "order_place") : null;
  const productCode = ctx.blockConfig.productMode || dbProductDefault;
  if (!productCode) return { error: "ABORT: Product Type (NRML/MIS) not found in plan config or global DB defaults." };

  const dbPriceDefault = TL.isReady() ? TL.getDefaultByUniversalName("priceType", "order_place") : null;
  const priceMode = ctx.blockConfig.priceMode || dbPriceDefault;
  if (!priceMode) return { error: "ABORT: Price Type (LMT/MKT) not found in plan config or global DB defaults." };

  const transactionType = mapTransactionType(leg.action);

  console.log(`[TRADE] Leg[${legIndex}] order params: symbol=${tradingSymbol} qty=${quantity} product=${productCode} price=${priceMode}`);
  return { tradingSymbol, quantity, productCode, priceMode, transactionType };
}
// 🔒 LOCKED BLOCK END

// ═══════════════════════════════════════════════════════════════════════════════
// SHARED BASKET EXECUTOR (ENTERPRISE STATE MACHINE ROLLBACK)
// Places legs sequentially. On margin shortfall: writes each leg to DB as
// "pending_basket" BEFORE placement so rollback has a real DB ID to update.
// Rollback transitions: pending_basket → rolling_back → rolled_back/rollback_failed
// ═══════════════════════════════════════════════════════════════════════════════
// 🔒 LOCKED BLOCK START — Invariant [5]: Order placement sequence, margin shortfall retry, and rollback state machine. Do not alter retry logic, delay handling, or rollback transitions.
type BasketItem = { leg: PlanTradeLeg; blockType: string; legIndex: number };

async function promoteKnownBasketLegs(
  storage: IStorage,
  planId: string,
  trades: StrategyTrade[],
  now: string,
): Promise<StrategyTrade[]> {
  const opened: StrategyTrade[] = [];
  for (const trade of trades) {
    const updated = trade.status === "open"
      ? trade
      : await storage.updateStrategyTrade(trade.id, { status: "open", updatedAt: now }) || trade;
    opened.push(updated);
    if (updated.trailingStep && updated.trailingStep > 0) registerNewTrail(updated);
    subscribeMarketData(updated.tradingSymbol);
  }
  if (opened.length > 0) {
    await storage.updateStrategyPlan(planId, { tradedStatus: "traded", updatedAt: now });
    tradingCache.invalidateOpenTrades(planId);
  }
  return opened;
}

async function executeLegBasket(
  storage: IStorage, plan: StrategyPlan, brokerConfig: BrokerConfig, ctx: TradeContext,
  items: BasketItem[],
): Promise<{ trades: any[]; orderIds: string[]; error?: string }> {
  const broker = brokerConfig.brokerName;
  let finalTrades: StrategyTrade[] = [];
  let finalOrderIds: string[] = [];
  let finalError: string | undefined;

  const retrySetting = await storage.getSetting("margin_shortfall_retry_count");
  if (!retrySetting?.value && retrySetting?.value !== "0") {
    const abortMsg = "ABORT: margin_shortfall_retry_count is missing from app_settings.";
    logPFL(plan, broker, ctx.data, "error", abortMsg);
    throw new Error(abortMsg);
  }
  const maxRetries = parseInt(retrySetting.value, 10);

  const executionReferences = broker === "kotak_neo"
    ? await createExecutionReferenceContext(storage, plan, brokerConfig, {
        webhookId: ctx.data.webhookId,
        action: ctx.signalContext?.resolvedAction || "ENTRY",
        blockType: ctx.resolvedBlockType,
        webhookDataId: ctx.data.id || null,
      })
    : null;
  const tradeChainsByLeg = new Map<string, string>();
  const orderAttemptsByLeg = new Map<string, StrategyOrderAttempt>();
  const rollbackSequenceByChain = new Map<string, number>();

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const landedLegs: StrategyTrade[] = [];
    const attemptOrderIds: string[] = [];
    let attemptFailed = false;

    const effectiveMultiplier = Math.max(1, ctx.lotMultiplier - attempt);

    for (const { leg, blockType, legIndex } of items) {
      // --- TASK #116: MID-LOOP ABORT GUARD ---
      if (persistentSquareOffActive.has(plan.id)) {
        console.log(`[TE] executeLegBasket aborted mid-loop for plan ${plan.id} (Square Off detected)`);
        return { trades: [], orderIds: [], error: "Aborted due to manual square-off" };
      }
      // ----------------------------------------
      const tempCtx = { ...ctx, lotMultiplier: effectiveMultiplier };
      const resolved = resolveOrderParams(leg, tempCtx, legIndex);
      if ("error" in resolved) {
        logPFL(plan, broker, ctx.data, "error", `[TE] ${resolved.error}`);
        finalError = resolved.error;
        attemptFailed = true;
        break;
      }

      let orderId: string | undefined;
      let productType = "PAPER";
      let orderStatus = "COMPLETE";
      let orderReason = "";
      // User-authorized #361: metadata propagation only; retain basket/rollback sequencing.
      let orderFailure: KotakFailure | undefined;
      let platformOrderAttempt: StrategyOrderAttempt | undefined;
      let fillPrice = ctx.price;

      // FIX 2: Track actual filled quantity from broker confirmation
      let actualFilledQty = resolved.quantity;

      if (broker === "kotak_neo") {
        const bufferSetting = await storage.getSetting("limit_order_buffer_points");
        if (!bufferSetting?.value && resolved.priceMode === "LMT") {
          const abortMsg = "ABORT: limit_order_buffer_points is missing from app_settings.";
          logPFL(plan, broker, ctx.data, "error", abortMsg);
          throw new Error(abortMsg);
        }
        const bufferPoints = parseFloat(bufferSetting?.value || "0");
        if (resolved.priceMode === "LMT" && (!Number.isFinite(bufferPoints) || bufferPoints < 0)) {
          const abortMsg = "ABORT: limit_order_buffer_points must be a finite non-negative value for LMT pricing.";
          logPFL(plan, broker, ctx.data, "error", abortMsg);
          throw new Error(abortMsg);
        }
        let basePriceForLimit = ctx.price || 0;
        let lmtPriceSource = isOptionExchange(ctx.exchange) && resolved.priceMode === "LMT" ? "" : "existing entry price";
        let lmtPriceDetails: string[] = [];
        if (isOptionExchange(ctx.exchange) && resolved.priceMode === "LMT") {
          const priceBase = await getKotakLmtPriceBase(storage, brokerConfig, ctx.exchange, resolved.tradingSymbol);
          if (!priceBase.success) {
            const abortMsg = `ABORT: No valid exact-contract LMT price for ${resolved.tradingSymbol}; no order was sent. ${priceBase.details.join(" ")}`;
            logPFL(plan, broker, ctx.data, "error", abortMsg, {
              resolvedAction: ctx.signalContext?.resolvedAction,
              ticker: ctx.ticker,
              exchange: ctx.exchange,
            });
            throw new Error(abortMsg);
          }
          basePriceForLimit = priceBase.basePrice;
          lmtPriceSource = priceBase.source;
          lmtPriceDetails = priceBase.details;
        }
        const finalPrice = resolved.priceMode === "LMT"
          ? getBufferedLimitPrice(basePriceForLimit, leg.action, bufferPoints)
          : "0";
        if (resolved.priceMode === "LMT" && (!Number.isFinite(Number(finalPrice)) || Number(finalPrice) <= 0)) {
          const abortMsg = `ABORT: LMT base or calculated limit is invalid for ${resolved.tradingSymbol}; no order was sent.`;
          logPFL(plan, broker, ctx.data, "error", abortMsg, {
            resolvedAction: ctx.signalContext?.resolvedAction,
            ticker: ctx.ticker,
            exchange: ctx.exchange,
          });
          throw new Error(abortMsg);
        }
        if (resolved.priceMode === "LMT") {
          logPFL(
            plan,
            broker,
            ctx.data,
            "info",
            `Entry LMT source=${lmtPriceSource}; base=₹${basePriceForLimit.toFixed(2)}; buffer=₹${bufferPoints.toFixed(2)}; final limit=₹${finalPrice}.${lmtPriceDetails.length ? ` ${lmtPriceDetails.join(" ")}` : ""}`,
            {
              resolvedAction: ctx.signalContext?.resolvedAction,
              ticker: resolved.tradingSymbol,
              exchange: ctx.exchange,
              price: Number(finalPrice),
            },
          );
        }
        if (executionReferences) {
          const legKey = `${blockType}:${legIndex}:${resolved.tradingSymbol}`;
          const tradeChainRef = tradeChainsByLeg.get(legKey) || makeTradeChainRef();
          tradeChainsByLeg.set(legKey, tradeChainRef);
          platformOrderAttempt = await createPlatformOrderAttempt(storage, plan, brokerConfig, {
            basketId: executionReferences.basketId,
            webhookDataId: ctx.data.id || null,
            blockType,
            legIndex,
            optionType: leg.type,
            strikeKey: String(leg.strike),
            purpose: "EN",
            basketAttemptSequence: attempt + 1,
            attemptSequence: attempt + 1,
            tradeChainRef,
            tradingSymbol: resolved.tradingSymbol,
            exchange: ctx.exchange,
            side: resolved.transactionType,
            quantity: resolved.quantity,
          });
          orderAttemptsByLeg.set(legKey, platformOrderAttempt);
          await storage.updateOrderAttempt(platformOrderAttempt.id, {
            submissionState: "submitting",
            submittedAt: new Date(),
          });
          logPFL(plan, broker, ctx.data, "info", `[ORDER REF] ${platformOrderAttempt.platformOrderRef} persisted before broker submission; it is internal and will not be sent to Kotak.`, {
            resolvedAction: ctx.signalContext?.resolvedAction,
            blockType,
            ticker: resolved.tradingSymbol,
            exchange: ctx.exchange,
          });
        }
        const orderResult = await EL.placeOrder(brokerConfig, {
          tradingSymbol: resolved.tradingSymbol, exchange: EL.mapExchange(ctx.exchange),
          transactionType: resolved.transactionType, quantity: String(resolved.quantity),
          productType: resolved.productCode,
          priceType: mapPriceType(resolved.priceMode), price: finalPrice,
          validity: "DAY", afterMarket: "NO",
        });

        if (!orderResult.success) {
          orderFailure = orderResult.failure;
          orderStatus = "REJECTED";
          orderReason = safeErrorMessage(orderResult.error || "Unknown placeOrder error");
          if (platformOrderAttempt) {
            await storage.updateOrderAttempt(platformOrderAttempt.id, {
              submissionState: "response_error",
              brokerOrderStatus: "REJECTED",
              resolvedAt: new Date(),
            });
          }
        } else {
          orderId = orderResult.data?.orderNo;
          productType = resolved.productCode;
          if (platformOrderAttempt) {
            await storage.updateOrderAttempt(platformOrderAttempt.id, {
              brokerOrderId: orderId || null,
              submissionState: orderId ? "registered" : "unknown",
            });
          }
          if (orderId) {
            const statusObj = await getFillPrice(storage, brokerConfig, orderId, ctx.price, resolved.quantity);
            fillPrice = statusObj.fillPrice;
            orderStatus = statusObj.status;
            orderReason = statusObj.reason;
            orderFailure = statusObj.failure;
            if (platformOrderAttempt) {
              await storage.updateOrderAttempt(platformOrderAttempt.id, {
                brokerOrderStatus: statusObj.status,
                submissionState: ["COMPLETE", "COMPLETED"].includes(statusObj.status.toUpperCase())
                  ? "filled"
                  : ["REJECTED", "CANCELLED"].includes(statusObj.status.toUpperCase())
                    ? "terminal"
                    : statusObj.status === "UNKNOWN" || statusObj.status === "UNCONFIRMED"
                      ? "unknown"
                      : "reported",
                ...(statusObj.status === "UNKNOWN" || statusObj.status === "UNCONFIRMED"
                  ? {}
                  : { resolvedAt: new Date() }),
              });
            }

            // FIX 2: Persist partial fill data when broker fills less than ordered
            if (["UNKNOWN", "REJECTED", "CANCELLED"].includes(statusObj.status)) {
              actualFilledQty = Math.max(0, statusObj.filledQty);
            } else if (statusObj.filledQty > 0 && statusObj.filledQty !== resolved.quantity) {
              actualFilledQty = statusObj.filledQty;
              logPFL(plan, broker, ctx.data, "warn", `[WARN] Partial fill detected for ${resolved.tradingSymbol}: Ordered ${resolved.quantity}, Filled ${actualFilledQty}`);
            }
          } else {
            orderStatus = "UNKNOWN";
            fillPrice = 0;
            actualFilledQty = 0;
            orderReason = "Kotak accepted the request but returned no order ID";
          }
        }

        if (orderStatus === "REJECTED" || orderStatus === "CANCELLED") {
          logPFL(plan, broker, ctx.data, "error", `[ORDER] ${orderId || "N/A"} → ${orderStatus} | symbol: ${resolved.tradingSymbol} | reason: ${orderReason}`);
        } else {
          logPFL(plan, broker, ctx.data, "info", `[ORDER] ${orderId || "N/A"} → ${orderStatus} | symbol: ${resolved.tradingSymbol} | qty: ${actualFilledQty}`);
        }

        if (items.length > 1) {
          const settingRow = await storage.getSetting("order_execution_delay_ms");
          if (!settingRow?.value && settingRow?.value !== "0") {
            const abortMsg = "ABORT: order_execution_delay_ms is missing from app_settings.";
            logPFL(plan, broker, ctx.data, "error", abortMsg);
            throw new Error(abortMsg);
          }
          const _parsed = parseInt(settingRow.value, 10);
          const delayMs = Math.max(0, _parsed);
          await new Promise(r => setTimeout(r, delayMs));
        }
      } else {
        orderId = `PT-${Date.now()}-L${legIndex}`;
      }

      // Build #272: UNCONFIRMED = order was placed at broker but fill could not be confirmed due to
      // session/auth expiry. Write as open with price=0 so manual square-off is possible. The MTM
      // monitor skips price=0 legs, preventing false SL/PT exits.
      if (orderStatus === "UNCONFIRMED") {
        console.warn(`[TE] WARN: Order ${orderId?.slice(0, 8)} placed but UNCONFIRMED (${orderReason}) — writing as open with price=0 for manual review`);
        logPFL(plan, broker, ctx.data, "warn", `[UNCONFIRMED] ${orderId || "N/A"} → ${resolved.tradingSymbol} — session error, fill unconfirmed, open with price=0`);
        // orderReason is stored in rejectedReason field via stagedTrade below — no further action needed.
        // Do NOT set attemptFailed — basket success path will promote this leg to "open".
      }

      // Confirmed terminal failures remain non-open rows. UNKNOWN is handled
      // separately after staging so it cannot trigger a rejection rollback.
      if (orderStatus === "REJECTED" || orderStatus === "CANCELLED") {
        const lowerReason = orderReason.toLowerCase();
        let terminalTrade: StrategyTrade | undefined;
        if (orderId) {
          const existingByOrderId = await storage.getTradeByOrderId(orderId);
          if (existingByOrderId?.planId === plan.id && existingByOrderId.status === "unresolved") {
            terminalTrade = await storage.updateUnresolvedStrategyTrade(existingByOrderId.id, {
              status: orderStatus === "CANCELLED" ? "cancelled" : "rejected_order",
              requestedQuantity: resolved.quantity,
              quantity: 0,
              price: 0,
              ltp: 0,
              rejectedReason: orderReason || null,
              updatedAt: ctx.now,
            });
          } else {
            terminalTrade = existingByOrderId?.planId === plan.id
              ? existingByOrderId
              : await storage.createStrategyTrade({
                planId: plan.id,
                orderId,
                tradingSymbol: resolved.tradingSymbol,
                exchange: ctx.exchange,
                requestedQuantity: resolved.quantity,
                quantity: 0,
                price: 0,
                action: (leg.action || "BUY").toUpperCase(),
                blockType,
                legIndex,
                orderType: resolved.priceMode,
                productType,
                status: orderStatus === "CANCELLED" ? "cancelled" : "rejected_order",
                pnl: 0,
                ltp: 0,
                executedAt: ctx.now,
                createdAt: ctx.now,
                updatedAt: ctx.now,
                timeUnix: ctx.data.timeUnix || null,
                ticker: ctx.data.indices || ctx.ticker,
                indicator: ctx.data.indicator || null,
                alert: ctx.data.alert || null,
                localTime: ctx.data.localTime || null,
                mode: ctx.data.mode || null,
                modeDesc: ctx.data.modeDesc || null,
                webhookDataId: ctx.data.id || undefined,
                rejectedReason: orderReason || null,
              });
          }
          if (platformOrderAttempt && terminalTrade) {
            await storage.updateOrderAttempt(platformOrderAttempt.id, { tradeId: terminalTrade.id });
          }
          attemptOrderIds.push(orderId);
        }

        // ── Entry guard: check routing switchboard before margin step-down ──────
        const entryHandledAction = await handleBrokerError(storage, orderReason, {
          planId: plan.id,
          now: ctx.now,
          brokerConfigId: brokerConfig.id,
          orderId,
          entryTradeId: terminalTrade?.id,
          failure: orderFailure,
        });
        if (terminalTrade) {
          try {
            await storage.updateBrokerErrorEventsByTradeId(terminalTrade.id, {
              reconciliationStatus: "resolved",
              actionTaken: orderStatus === "CANCELLED" ? "confirmed_zero_fill_cancel" : "confirmed_zero_fill_reject",
            });
          } catch {
            console.warn("[TE] Could not update the terminal-order audit event; broker state remains unchanged");
          }
        }
        if (entryHandledAction === "system_halt" || entryHandledAction === "cancel_plan") {
          finalError = orderReason;
          const opened = await promoteKnownBasketLegs(storage, plan.id, landedLegs, ctx.now);
          finalTrades.push(...opened);
          return { trades: finalTrades, orderIds: attemptOrderIds, error: finalError };
        }
        // ── end entry guard ───────────────────────────────────────────────────

        if (lowerReason.includes("margin") || lowerReason.includes("rms") || lowerReason.includes("shortfall")) {
          console.warn(`[TE] Margin shortfall detected. Initiating Enterprise State Machine Rollback for attempt ${attempt + 1}...`);

          // FIX 3b: State machine rollback — each landed leg already has a DB record
          for (const landed of landedLegs) {
            await storage.updateStrategyTrade(landed.id, { status: "rolling_back", updatedAt: ctx.now });

            const reverseAction = landed.action?.toUpperCase() === "BUY" ? "SELL" : "BUY";
            logPFL(plan, broker, ctx.data, "warn", `[ROLLBACK] Reversing ${landed.tradingSymbol} qty=${landed.quantity}`);

            const rbBufferSetting = await storage.getSetting("limit_order_buffer_points");
            if (!rbBufferSetting?.value && rbBufferSetting?.value !== "0") {
              const abortMsg = "ABORT: limit_order_buffer_points is missing from app_settings.";
              logPFL(plan, broker, ctx.data, "error", abortMsg);
              throw new Error(abortMsg);
            }
            const rbBufferPoints = parseFloat(rbBufferSetting.value);
            const rbPriceMode = (ctx.blockConfig.priceMode as string | undefined)
              || (TL.isReady() ? TL.getDefaultByUniversalName("priceType", "order_place") : null);
            if (rbPriceMode === "LMT" && (!Number.isFinite(rbBufferPoints) || rbBufferPoints < 0)) {
              logPFL(plan, broker, ctx.data, "error", `ABORT: limit_order_buffer_points is invalid for rollback of ${landed.tradingSymbol}. Marking rollback_failed.`);
              await storage.updateStrategyTrade(landed.id, { status: "rollback_failed", updatedAt: ctx.now });
              startPersistentRollback(storage, plan.id, brokerConfig);
              continue;
            }
            if (!rbPriceMode) {
              logPFL(plan, broker, ctx.data, "error", `ABORT: Price Type (LMT/MKT) missing for rollback of ${landed.tradingSymbol}. Marking rollback_failed.`);
              await storage.updateStrategyTrade(landed.id, { status: "rollback_failed", updatedAt: ctx.now });
              startPersistentRollback(storage, plan.id, brokerConfig);
              continue;
            }
            if (!landed.productType) {
              logPFL(plan, broker, ctx.data, "error", `ABORT: productType missing for rollback of ${landed.tradingSymbol}. Marking rollback_failed.`);
              await storage.updateStrategyTrade(landed.id, { status: "rollback_failed", updatedAt: ctx.now });
              startPersistentRollback(storage, plan.id, brokerConfig);
              continue;
            }
            let rbBasePriceForLimit = landed.ltp || landed.price || 0;
            let rbPriceSource = isOptionExchange(ctx.exchange) && rbPriceMode === "LMT" ? "" : "existing trade price";
            let rbPriceDetails: string[] = [];
            if (isOptionExchange(ctx.exchange) && rbPriceMode === "LMT") {
              const priceBase = await getKotakLmtPriceBase(storage, brokerConfig, ctx.exchange, landed.tradingSymbol);
              if (!priceBase.success) {
                logPFL(plan, broker, ctx.data, "error", `ABORT: No valid exact-contract LMT price for ${landed.tradingSymbol}; no rollback order was sent. ${priceBase.details.join(" ")}`);
                await storage.updateStrategyTrade(landed.id, { status: "rollback_failed", updatedAt: ctx.now });
                startPersistentRollback(storage, plan.id, brokerConfig);
                continue;
              }
              rbBasePriceForLimit = priceBase.basePrice;
              rbPriceSource = priceBase.source;
              rbPriceDetails = priceBase.details;
            }
            const rbPrice = rbPriceMode === "LMT"
              ? getBufferedLimitPrice(rbBasePriceForLimit, reverseAction, rbBufferPoints)
              : "0";
            if (rbPriceMode === "LMT" && (!Number.isFinite(Number(rbPrice)) || Number(rbPrice) <= 0)) {
              logPFL(plan, broker, ctx.data, "error", `ABORT: Invalid LMT base or calculated rollback limit for ${landed.tradingSymbol}; no rollback order was sent. Marking rollback_failed.`);
              await storage.updateStrategyTrade(landed.id, { status: "rollback_failed", updatedAt: ctx.now });
              startPersistentRollback(storage, plan.id, brokerConfig);
              continue;
            }
            if (rbPriceMode === "LMT") {
              logPFL(
                plan,
                broker,
                ctx.data,
                "info",
                `Basket rollback LMT source=${rbPriceSource}; base=₹${rbBasePriceForLimit.toFixed(2)}; buffer=₹${rbBufferPoints.toFixed(2)}; final limit=₹${rbPrice}.${rbPriceDetails.length ? ` ${rbPriceDetails.join(" ")}` : ""}`,
                { ticker: landed.tradingSymbol, exchange: ctx.exchange, price: Number(rbPrice) },
              );
            }
            let rollbackOrderAttempt: StrategyOrderAttempt | undefined;
            const sourceOrderAttempt = [...orderAttemptsByLeg.values()].find((orderAttempt) => orderAttempt.tradeId === landed.id);
            if (executionReferences && sourceOrderAttempt) {
              const rollbackSequence = (rollbackSequenceByChain.get(sourceOrderAttempt.tradeChainRef) || 0) + 1;
              rollbackSequenceByChain.set(sourceOrderAttempt.tradeChainRef, rollbackSequence);
              rollbackOrderAttempt = await createPlatformOrderAttempt(storage, plan, brokerConfig, {
                basketId: executionReferences.basketId,
                webhookDataId: ctx.data.id || null,
                blockType: landed.blockType,
                legIndex: landed.legIndex,
                optionType: sourceOrderAttempt.optionType,
                strikeKey: sourceOrderAttempt.strikeKey,
                purpose: "RB",
                basketAttemptSequence: attempt + 1,
                attemptSequence: rollbackSequence,
                tradeChainRef: sourceOrderAttempt.tradeChainRef,
                tradingSymbol: landed.tradingSymbol,
                exchange: landed.exchange,
                side: mapTransactionType(reverseAction),
                quantity: landed.quantity,
                tradeId: landed.id,
              });
              await storage.updateOrderAttempt(rollbackOrderAttempt.id, {
                submissionState: "submitting",
                submittedAt: new Date(),
              });
              logPFL(plan, broker, ctx.data, "info", `[ORDER REF] ${rollbackOrderAttempt.platformOrderRef} persisted before rollback submission; it is internal and will not be sent to Kotak.`, {
                ticker: landed.tradingSymbol,
                exchange: landed.exchange,
                blockType: landed.blockType,
              });
            }
            const rbResult = await EL.placeOrder(brokerConfig, {
              tradingSymbol: landed.tradingSymbol, exchange: EL.mapExchange(ctx.exchange),
              transactionType: mapTransactionType(reverseAction), quantity: String(landed.quantity),
              productType: landed.productType, priceType: mapPriceType(rbPriceMode), price: rbPrice,
              validity: "DAY", afterMarket: "NO",
            });

            if (rbResult.success) {
              if (rollbackOrderAttempt) {
                await storage.updateOrderAttempt(rollbackOrderAttempt.id, {
                  brokerOrderId: rbResult.data?.orderNo || null,
                  submissionState: rbResult.data?.orderNo ? "registered" : "unknown",
                });
              }
              await storage.updateStrategyTrade(landed.id, { status: "rolled_back", exitedAt: ctx.now, updatedAt: ctx.now });
              logPFL(plan, broker, ctx.data, "info", `[ROLLBACK] Successfully reversed ${landed.tradingSymbol}`);
            } else {
              if (rollbackOrderAttempt) {
                await storage.updateOrderAttempt(rollbackOrderAttempt.id, {
                  submissionState: "response_error",
                  brokerOrderStatus: "REJECTED",
                  resolvedAt: new Date(),
                });
              }
              await storage.updateStrategyTrade(landed.id, { status: "rollback_failed", updatedAt: ctx.now });
              logPFL(plan, broker, ctx.data, "error", `[FATAL] ROLLBACK FAILED for ${landed.tradingSymbol}. Initiating persistent background recovery.`);
              startPersistentRollback(storage, plan.id, brokerConfig);
            }
          }

          finalError = `Margin shortfall: ${orderReason}`;
          attemptFailed = true;

          // FIX 1: Circuit breaker AFTER rollback — rollback landed legs first, THEN abort
          if (effectiveMultiplier <= 1) {
            const msg = `Margin shortfall at minimum lot size (1x): ${orderReason}. Cannot reduce further. Aborting.`;
            logPFL(plan, broker, ctx.data, "error", `[ABORT] ${msg}`);
            if (executionReferences) await storage.updateExecutionBasket(executionReferences.basketId, { basketState: "failed", completedAt: new Date() });
            return { trades: [], orderIds: [], error: msg };
          }

          break;
        } else {
          finalError = `Order rejected: ${orderReason}`;
          const opened = await promoteKnownBasketLegs(storage, plan.id, landedLegs, ctx.now);
          if (executionReferences) await storage.updateExecutionBasket(executionReferences.basketId, { basketState: "partial_failure", completedAt: new Date() });
          return { trades: opened, orderIds: attemptOrderIds, error: finalError };
        }
      }

      // FIX 3a: Immediate DB write as "pending_basket" — leg gets a real ID before any rollback can occur
      // #264: read TSL from schema columns; fall back to trade_params JSON for unmigrated plans
      const tslSchemaEnabled = plan.trailingSLEnabled;
      const tslJsonCfg = tslSchemaEnabled == null ? (parseTradeParams(plan) as any)?.trailingSL : null;
      const tslEnabled = tslSchemaEnabled != null
        ? tslSchemaEnabled === true && (plan.trailingSLType ?? "none") !== "none"
        : tslJsonCfg?.enabled === true && tslJsonCfg?.tslType !== "none";
      const tslType: string = plan.trailingSLType ?? tslJsonCfg?.tslType ?? "none";
      const isAmtTsl = tslType === "amount";
      const tslActivateAt    = plan.trailingSLActivateAt            ?? tslJsonCfg?.activateAt;
      const tslLockProfitAt  = plan.trailingSLLockProfitAt          ?? tslJsonCfg?.lockProfitAt;
      const tslWhenStep      = plan.trailingSLWhenProfitIncreaseBy  ?? tslJsonCfg?.whenProfitIncreaseBy;
      const tslIncreaseBy    = plan.trailingSLIncreaseTslBy         ?? tslJsonCfg?.increaseTslBy;
      // #278: TSL amount values are configured in ₹ per lot (lotSize units). processTick compares
      // them against (ltp - entryPrice) which is a per-unit price move, so divide by lotSize × leg.lots
      // to convert to a per-unit price threshold. lotMultiplier cancels out and is not needed here.
      // percentage_of_capital type is handled entirely inside the locked processTick block — no stored threshold.
      const tslLotSize = ctx.idxMarginSetting?.lotSize ?? ctx.instrumentConfig?.lotSize ?? 1;
      const tslLegLots = (leg as any).lots || 1;
      const tslUnitDivisor = isAmtTsl ? (tslLotSize * tslLegLots) : 1;
      const resolvedActivateAt: number | null = tslEnabled ? (Number(tslActivateAt) / tslUnitDivisor || null) : null;
      const resolvedLockProfit: number | null = tslEnabled ? (Number(tslLockProfitAt) / tslUnitDivisor || null) : null;
      const resolvedProfitStep: number | null = tslEnabled ? (Number(tslWhenStep) / tslUnitDivisor || null) : null;
      const resolvedTrailingStep: number | null = tslEnabled ? (Number(tslIncreaseBy) / tslUnitDivisor || null) : null;
      const initialSl: number | null =
        (leg as any).initialSl
        ?? (ctx.blockConfig as any)?.initialSl
        ?? null;
      const trailingStepVal: number | null =
        (leg as any).trailingStep
        ?? (ctx.blockConfig as any)?.trailingStep
        ?? resolvedTrailingStep;
      const stagedTrade = {
        planId: plan.id, orderId: orderId || null,
        tradingSymbol: resolved.tradingSymbol, exchange: ctx.exchange,
        quantity: actualFilledQty, requestedQuantity: resolved.quantity,
        price: fillPrice, action: (leg.action || "BUY").toUpperCase(), blockType, legIndex,
        orderType: resolved.priceMode, productType,
        status: orderStatus === "UNKNOWN" ? "unresolved" : orderStatus === "PARTIAL_TERMINAL" ? "open" : "pending_basket",
        pnl: 0, ltp: fillPrice,
        executedAt: ctx.now, createdAt: ctx.now, updatedAt: ctx.now,
        timeUnix: ctx.data.timeUnix || null, ticker: ctx.data.indices || ctx.ticker,
        indicator: ctx.data.indicator || null, alert: ctx.data.alert || null,
        localTime: ctx.data.localTime || null, mode: ctx.data.mode || null, modeDesc: ctx.data.modeDesc || null,
        webhookDataId: ctx.data.id || undefined,
        rejectedReason: orderReason || null,
        ...(productType === "NRML" && (initialSl !== null || tslEnabled) ? {
          initialSlPrice: initialSl !== null ? Number(initialSl) : null,
          trailingStep: trailingStepVal !== null ? Number(trailingStepVal) : null,
          currentSlPrice: initialSl !== null ? Number(initialSl) : null,
          highWaterMark: fillPrice,
        } : {}),
        ...(productType === "NRML" && tslEnabled ? {
          tslType: tslType || "none",
          tslLockProfit: resolvedLockProfit,
          tslProfitStep: resolvedProfitStep,
          tslActivateAt: resolvedActivateAt,
        } : {}),
      };

      const previouslyLanded = [...landedLegs];
      let unresolvedBasket: StrategyTrade[] | null = null;
      let savedTrade: StrategyTrade;
      if (orderStatus === "UNKNOWN") {
        unresolvedBasket = await persistUnknownKotakBasket(
          storage,
          stagedTrade as any,
          previouslyLanded,
          ctx.now,
        );
        savedTrade = unresolvedBasket[unresolvedBasket.length - 1];
      } else {
        savedTrade = await storage.createStrategyTrade(stagedTrade as any);
      }
      if (platformOrderAttempt) {
        await storage.updateOrderAttempt(platformOrderAttempt.id, { tradeId: savedTrade.id });
      }
      landedLegs.push(savedTrade);
      if (orderId) attemptOrderIds.push(orderId);

      if (orderStatus === "UNKNOWN") {
        await storage.updateExecutionBasket(executionReferences!.basketId, {
          basketState: "unresolved",
          completedAt: new Date(),
        });
        const failure: KotakFailure = orderFailure ?? {
          operation: orderId ? "order_history" : "place_order",
          source: "rest",
          httpStatus: null,
          kotakCode: null,
          kotakStatus: null,
          errorMessage: orderReason || "Kotak order outcome could not be confirmed",
        };
        await handleBrokerError(storage, orderReason || "Kotak order outcome could not be confirmed", {
          planId: plan.id,
          now: ctx.now,
          brokerConfigId: brokerConfig.id,
          orderId,
          entryTradeId: savedTrade.id,
          failure,
        });
        const message = "Kotak entry outcome is unresolved. No remaining basket legs were sent; recheck with Kotak before another entry.";
        logPFL(plan, broker, ctx.data, "error", `[UNRESOLVED] ${orderId || "order ID unavailable"} → ${resolved.tradingSymbol} | requested ${resolved.quantity}, confirmed fill ${actualFilledQty}`);
        requestImmediateReconciliation(storage, brokerConfig, plan.id, "uncertain_order");
        return {
          trades: unresolvedBasket || [savedTrade],
          orderIds: attemptOrderIds,
          error: message,
        };
      }

      if (orderStatus === "PARTIAL_TERMINAL") {
        if (executionReferences) await storage.updateExecutionBasket(executionReferences.basketId, { basketState: "partial", completedAt: new Date() });
        try {
          await storage.createBrokerErrorEvent({
            brokerConfigId: brokerConfig.id,
            planId: plan.id,
            tradeId: savedTrade.id,
            orderId: orderId || null,
            operation: "order_history",
            source: "rest",
            httpStatus: null,
            kotakCode: null,
            kotakStatus: "Ok",
            errorMessage: "Kotak reports a terminal order with a confirmed partial fill",
            actionTaken: "confirmed_partial_terminal_fill",
            reconciliationStatus: "resolved",
          });
        } catch {
          console.warn("[TE] Could not persist the partial-fill audit event; confirmed position is still being opened");
        }
        const opened = await promoteKnownBasketLegs(storage, plan.id, [...previouslyLanded, savedTrade], ctx.now);
        const message = `Kotak order remainder is terminal; ${actualFilledQty}/${resolved.quantity} filled and retained as open exposure.`;
        logPFL(plan, broker, ctx.data, "warn", `[PARTIAL TERMINAL] ${orderId || "N/A"} → ${resolved.tradingSymbol} | filled ${actualFilledQty}/${resolved.quantity}`);
        return { trades: opened, orderIds: attemptOrderIds, error: message };
      }
    }

    if (!attemptFailed) {
      // Basket succeeded: promote all "pending_basket" records to "open"
      for (const landed of landedLegs) {
        const updated = await storage.updateStrategyTrade(landed.id, { status: "open", updatedAt: ctx.now });
        finalTrades.push(updated || landed);
      }
      // Wire each newly-opened trade into TSL engine + HSM subscriptions.
      // registerNewTrail is a no-op when trailingStep is null/zero (MIS trades).
      // Feed subscription is idempotent — safe to call even if already subscribed.
      for (const openTrade of finalTrades) {
        if (openTrade.trailingStep && openTrade.trailingStep > 0) {
          registerNewTrail(openTrade);
        }
        subscribeMarketData(openTrade.tradingSymbol);
      }
      finalOrderIds = attemptOrderIds;
        if (executionReferences) await storage.updateExecutionBasket(executionReferences.basketId, { basketState: "complete", completedAt: new Date() });
      return { trades: finalTrades, orderIds: finalOrderIds };
    } else if (attempt < maxRetries && finalError?.includes("Margin shortfall")) {
      const retryRow = await storage.getSetting("squareoff_retry_interval_ms");
      if (!retryRow?.value && retryRow?.value !== "0") {
        const abortMsg = "ABORT: squareoff_retry_interval_ms is missing from app_settings.";
        logPFL(plan, broker, ctx.data, "error", abortMsg);
        throw new Error(abortMsg);
      }
      const retryDelay = Math.max(0, parseInt(retryRow.value, 10));
      console.log(`[TE] Retrying basket at lotMultiplier=${Math.max(1, ctx.lotMultiplier - attempt - 1)} in ${retryDelay}ms...`);
      await new Promise(r => setTimeout(r, retryDelay));
    } else {
      break;
    }
  }

  if (executionReferences) {
    await storage.updateExecutionBasket(executionReferences.basketId, {
      basketState: finalError ? "failed" : "complete",
      completedAt: new Date(),
    });
  }
  return { trades: [], orderIds: [], error: finalError };
}
// 🔒 LOCKED BLOCK END

// 🔒 LOCKED BLOCK START — Invariants [4][5]: hasOpenNeutral auto-seed (fresh-session margin protection) + BUY-before-SELL sort must remain. Removing either breaks margin safety.
// Assembles the entry basket for the resolved block. Sorted BUY-before-SELL universally.
// TASK #112: Auto-seeds neutral legs on fresh sessions (no open neutral) before the
// directional block — prevents margin rejection on SELL without hedge.
// Safe during reversals: neutral remains in currentOpen (remainingOpen) → hasOpenNeutral=true → skipped.
// TASK #259: resolvedBlockType !== "neutralLegs" guard is MANDATORY. When the MC dispatcher
// sends ENTRY@neutralLegs explicitly, ctx.legs === ctx.neutralLegs (selectLegs returns neutralLegs).
// Without this guard both are pushed → 4 broker orders instead of 2 (confirmed 2× lots in production).
// Do NOT remove this guard. Fresh-session reversal behavior (Task #112) is unaffected — reversals
// always resolve to uptrendLegs/downtrendLegs, never neutralLegs.
function buildEntryBasket(ctx: TradeContext, currentOpen: StrategyTrade[]): BasketItem[] {
  const items: BasketItem[] = [];

  const hasOpenNeutral = currentOpen.some(t => t.blockType === "neutralLegs");
  if (!hasOpenNeutral && ctx.neutralLegs.length > 0 && ctx.resolvedBlockType !== "neutralLegs") {
    console.log(`[TE] Fresh session: auto-seeding ${ctx.neutralLegs.length} neutral leg(s) before directional entry.`);
    ctx.neutralLegs.forEach((leg, i) => items.push({ leg, blockType: "neutralLegs", legIndex: i }));
  }

  ctx.legs.forEach((leg, i) => items.push({ leg, blockType: ctx.resolvedBlockType, legIndex: i }));
  items.sort((a, b) => {
    const aB = (a.leg.action || "BUY").toUpperCase() === "BUY";
    const bB = (b.leg.action || "BUY").toUpperCase() === "BUY";
    return aB === bB ? 0 : aB ? -1 : 1;
  });
  return items;
}
// 🔒 LOCKED BLOCK END

// ═══════════════════════════════════════════════════════════════════════════════
// BUY EXECUTION (HANDLES "ENTRY" SIGNALS)
// ═══════════════════════════════════════════════════════════════════════════════
async function executeBuySignal(
  storage: IStorage, plan: StrategyPlan, brokerConfig: BrokerConfig, ctx: TradeContext,
): Promise<TradeResult> {
  const broker = brokerConfig.brokerName;
  {
    const unresolved = await getUnresolvedTradesForStrategyProfile(storage, plan);
    if (ctx.signalContext?.resolvedAction !== "EXIT" && unresolved.length > 0) {
      return {
        success: false, action: "error", broker, planId: plan.id,
        message: `${unresolved.length} order outcome(s) remain unresolved for this strategy and broker profile. No new entry was sent; reconcile this profile first.`,
        executionTimeMs: Date.now() - ctx.startTime,
      };
    }
  }

  // 1. Prevent duplicate entries for THIS exact directional block
  const existingOpen = ctx.openTrades.find((t) => t.blockType === ctx.resolvedBlockType);
  if (existingOpen) {
    return { success: true, action: "hold", broker, planId: plan.id, message: `${ctx.resolvedBlockType} position already open`, executionTimeMs: Date.now() - ctx.startTime };
  }

  // 🔒 LOCKED BLOCK START — Invariant [2]: openOpposites = targetOppositeBlock ONLY. NEVER add || t.blockType === "neutralLegs" — doing so caused the March 2026 production incident.
  // 2. REVERSALS: Close opposite directional block ONLY (Preserve neutralLegs)
  let targetOppositeBlock: string | null = null;
  if (ctx.resolvedBlockType === "uptrendLegs") targetOppositeBlock = "downtrendLegs";
  else if (ctx.resolvedBlockType === "downtrendLegs") targetOppositeBlock = "uptrendLegs";

  const openOpposites = targetOppositeBlock
    ? ctx.openTrades.filter(t => t.blockType === targetOppositeBlock)
    : [];

  if (openOpposites.length > 0) {
    openOpposites.sort((a, b) => {
      const aFirst = a.action === "SELL"; const bFirst = b.action === "SELL";
      return aFirst === bFirst ? 0 : aFirst ? -1 : 1;
    });
    let closePnl = 0;
    const delaySetting = await storage.getSetting("order_execution_delay_ms");
    if (!delaySetting?.value && delaySetting?.value !== "0") {
      const abortMsg = "ABORT: order_execution_delay_ms is missing from app_settings.";
      logPFL(plan, broker, ctx.data, "error", abortMsg);
      throw new Error(abortMsg);
    }
    const _parsedDelay = parseInt(delaySetting.value, 10);
    const delayMs = Math.max(0, _parsedDelay);

    for (let ci = 0; ci < openOpposites.length; ci++) {
      const closed = await closeTrade(storage, openOpposites[ci], ctx.price, ctx.now, brokerConfig, ctx.blockConfig?.priceMode as string | undefined, ctx.data.id, "SE");
      closePnl += closed.pnl || 0;
      if (ci < openOpposites.length - 1) await new Promise(r => setTimeout(r, delayMs));
    }
    if (ctx.signalContext?.resolvedAction === "EXIT") {
      return { success: true, action: "close", broker, planId: plan.id,
        message: "Successfully closed all positions (Pure EXIT).", executionTimeMs: Date.now() - ctx.startTime };
    }
  } else if (ctx.signalContext?.resolvedAction === "EXIT") {
    return { success: true, action: "hold", broker, planId: plan.id, pnl: 0,
      message: "Nothing to close (Pure EXIT on empty positions).",
      executionTimeMs: Date.now() - ctx.startTime };
  }
  // 🔒 LOCKED BLOCK END

  if (broker === "kotak_neo" && (!brokerConfig.isConnected || !brokerConfig.accessToken || !brokerConfig.sessionId || !brokerConfig.baseUrl)) {
    return { success: false, action: "error", broker, planId: plan.id, message: "Kotak Neo session expired", executionTimeMs: Date.now() - ctx.startTime };
  }

  const remainingOpen = ctx.openTrades.filter(t => !openOpposites.some(o => o.id === t.id));
  const basket = buildEntryBasket(ctx, remainingOpen);
  const result = await executeLegBasket(storage, plan, brokerConfig, ctx, basket);
  if (result.error) {
    return { success: false, action: "error", broker, planId: plan.id, message: result.error, executionTimeMs: Date.now() - ctx.startTime };
  }

  tradingCache.invalidateOpenTrades(plan.id);

  // #240: Mark plan as traded unconditionally on entry; clear awaitingCleanEntry in same call
  await storage.updateStrategyPlan(plan.id, {
    tradedStatus: "traded",
    ...(plan.awaitingCleanEntry ? { awaitingCleanEntry: false } : {}),
  });
  if (plan.configId) tradingCache.invalidatePlans(plan.configId);

  return { success: true, action: "open", broker, planId: plan.id, trade: result.trades[0], orderId: result.orderIds[0], message: `ENTRY success`, executionTimeMs: Date.now() - ctx.startTime };
}

// ═══════════════════════════════════════════════════════════════════════════════
// SELL EXECUTION (HANDLES "EXIT" SIGNALS)
// ═══════════════════════════════════════════════════════════════════════════════
async function executeSellSignal(
  storage: IStorage, plan: StrategyPlan, brokerConfig: BrokerConfig, ctx: TradeContext,
): Promise<TradeResult> {
  const broker = brokerConfig.brokerName;
  {
    const unresolved = await getUnresolvedTradesForStrategyProfile(storage, plan);
    if (ctx.signalContext?.resolvedAction !== "EXIT" && unresolved.length > 0) {
      return {
        success: false, action: "error", broker, planId: plan.id,
        message: `${unresolved.length} order outcome(s) remain unresolved for this strategy and broker profile. No new entry was sent; reconcile this profile first.`,
        executionTimeMs: Date.now() - ctx.startTime,
      };
    }
  }
  let closePnl = 0;

  // 🔒 LOCKED BLOCK START — Invariant [3]: allToClose = ctx.resolvedBlockType ONLY. Never extend filter to neutralLegs — neutral is preserved on EXIT signals.
  // EXIT: Close directional block ONLY (Preserve neutralLegs)
  const allToClose = ctx.openTrades.filter(t => t.blockType === ctx.resolvedBlockType);
  // 🔒 LOCKED BLOCK END
  if (allToClose.length > 0) {
    // Sort: BUY-to-cover SELL positions first (margin safety)
    allToClose.sort((a, b) => {
      const aFirst = a.action === "SELL"; const bFirst = b.action === "SELL";
      return aFirst === bFirst ? 0 : aFirst ? -1 : 1;
    });
    let anyFailed = false;
    const delaySetting = await storage.getSetting("order_execution_delay_ms");
    if (!delaySetting?.value && delaySetting?.value !== "0") {
      const abortMsg = "ABORT: order_execution_delay_ms is missing from app_settings.";
      logPFL(plan, broker, ctx.data, "error", abortMsg);
      throw new Error(abortMsg);
    }
    const _parsedDelay = parseInt(delaySetting.value, 10);
    const delayMs = Math.max(0, _parsedDelay);

    for (let ci = 0; ci < allToClose.length; ci++) {
      const closed = await closeTrade(storage, allToClose[ci], ctx.price, ctx.now, brokerConfig, ctx.blockConfig?.priceMode as string | undefined, ctx.data.id, "SE");
      closePnl += closed.pnl || 0;
      if (closed.status === "close_failed") anyFailed = true;
      if (ci < allToClose.length - 1) await new Promise(r => setTimeout(r, delayMs));
    }
    if (anyFailed) {
      console.warn(`[TE] Plan "${plan.name}" — leg close_failed on ${ctx.resolvedBlockType}, starting persistent exit retry`);
      startPersistentExit(storage, plan.id, ctx.resolvedBlockType, brokerConfig, ctx.blockConfig?.priceMode as string | undefined);
    }
    if (ctx.signalContext?.resolvedAction === "EXIT") {
      const exitMsg = anyFailed ? "Leg close failed — persistent retry started." : "Successfully closed all positions (Pure EXIT).";
      logPFL(plan, broker, ctx.data, anyFailed ? "close_failed" : "closed", exitMsg, {
        resolvedAction: "EXIT", blockType: ctx.resolvedBlockType,
        ticker: ctx.ticker, exchange: ctx.exchange, price: ctx.price,
        executionTimeMs: Date.now() - ctx.startTime,
      });
      if (anyFailed) requestImmediateReconciliation(storage, brokerConfig, plan.id, "signal_exit");
      return { success: true, action: "close", broker, planId: plan.id, pnl: closePnl,
        message: exitMsg,
        executionTimeMs: Date.now() - ctx.startTime };
    }
  } else if (ctx.signalContext?.resolvedAction === "EXIT") {
    logPFL(plan, broker, ctx.data, "hold", "Nothing to close (Pure EXIT on empty positions).", {
      resolvedAction: "EXIT", blockType: ctx.resolvedBlockType,
      ticker: ctx.ticker, exchange: ctx.exchange, price: ctx.price,
      executionTimeMs: Date.now() - ctx.startTime,
    });
    requestImmediateReconciliation(storage, brokerConfig, plan.id, "signal_exit");
    return { success: true, action: "hold", broker, planId: plan.id, pnl: 0,
      message: "Nothing to close (Pure EXIT on empty positions).",
      executionTimeMs: Date.now() - ctx.startTime };
  }

  // OPPOSITE CHECK: Prevent duplicate entries against the exact opposite directional block
  let targetOppositeBlock: string | null = null;
  if (ctx.resolvedBlockType === "uptrendLegs") targetOppositeBlock = "downtrendLegs";
  else if (ctx.resolvedBlockType === "downtrendLegs") targetOppositeBlock = "uptrendLegs";

  const existingOpenOther = targetOppositeBlock ? ctx.openTrades.find(t => t.blockType === targetOppositeBlock) : undefined;
  if (existingOpenOther) {
    return { success: true, action: "hold", broker, planId: plan.id, message: "Opposite position already open", pnl: closePnl, executionTimeMs: Date.now() - ctx.startTime };
  }

  if (broker === "kotak_neo" && (!brokerConfig.isConnected || !brokerConfig.accessToken || !brokerConfig.sessionId || !brokerConfig.baseUrl)) {
    return { success: false, action: "error", broker, planId: plan.id, message: "Kotak Neo session expired", executionTimeMs: Date.now() - ctx.startTime };
  }

  const remainingOpen = ctx.openTrades.filter(t => !allToClose.some(o => o.id === t.id));
  const basket = buildEntryBasket(ctx, remainingOpen);
  const result = await executeLegBasket(storage, plan, brokerConfig, ctx, basket);
  if (result.error) {
    return { success: false, action: "error", broker, planId: plan.id, message: result.error, pnl: closePnl, executionTimeMs: Date.now() - ctx.startTime };
  }

  tradingCache.invalidateOpenTrades(plan.id);

  // #240: Mark plan as traded unconditionally on entry; clear awaitingCleanEntry in same call
  await storage.updateStrategyPlan(plan.id, {
    tradedStatus: "traded",
    ...(plan.awaitingCleanEntry ? { awaitingCleanEntry: false } : {}),
  });
  if (plan.configId) tradingCache.invalidatePlans(plan.configId);

  return { success: true, action: "open", broker, planId: plan.id, trade: result.trades[0], orderId: result.orderIds[0], pnl: closePnl, message: `ENTRY success`, executionTimeMs: Date.now() - ctx.startTime };
}

// ═══════════════════════════════════════════════════════════════════════════════
// CENTRALISED ERROR ROUTING SWITCHBOARD
// Uses structured, operation-scoped DB rules. Failed exits remain unresolved.
// Legacy terminal_close means stop and review, never a confirmed local close.
// ═══════════════════════════════════════════════════════════════════════════════
async function handleBrokerError(
  storage: IStorage,
  errorStr: string,
  context: ErrorRouteContext,
): Promise<string | null> {
  const action = await routeBrokerFailure(storage, errorStr, context);
  if (context.trade) tradingCache.invalidateOpenTrades(context.trade.planId);
  if (context.planId) {
    addProcessFlowLog({
      planId: context.planId, planName: "N/A", signalType: "N/A",
      alert: "N/A", resolvedAction: "N/A", blockType: "N/A",
      actionTaken: action ?? "retry_or_review", broker: "kotak_neo",
      message: `Broker error: ${action ?? "no terminal action"}; ${context.trade ? "exit unresolved, not marked closed" : context.entryTradeId ? "entry unresolved, not resubmitted" : "entry rejected"}`,
    });
  }
  return action;
}

export async function recheckKotakUnresolvedBasket(
  storage: IStorage,
  planId: string,
  triggerTradeId: string,
  brokerConfig: BrokerConfig,
): Promise<KotakBasketRecheckResult> {
  const result = await recheckKotakBasketWithReports(storage, planId, triggerTradeId, {
    getOrderHistory: (orderId) => EL.getOrderHistory(brokerConfig, orderId),
    getTradeBook: () => EL.getTradeBook(brokerConfig),
  });
  if (result.status === "resolved") {
    const opened = result.trades.filter((trade) => trade.status === "open");
    await promoteKnownBasketLegs(storage, planId, opened, new Date().toISOString());
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════════════════════
async function closeTrade(
  storage: IStorage,
  trade: StrategyTrade,
  currentPrice: number,
  now: string,
  brokerConfig: BrokerConfig,
  priceMode?: string,
  webhookDataId?: string | null,
  orderPurpose: "SE" | "SO" = "SO",
): Promise<StrategyTrade> {
  if (trade.rejectedReason?.startsWith("[error_routing:manual_review]")) return trade;
  const broker = brokerConfig.brokerName;
  let exitPrice = currentPrice;
  const exitAction = trade.action === "BUY" ? "SELL" : "BUY";
  const transactionType = mapTransactionType(exitAction);
  let platformOrderAttempt: StrategyOrderAttempt | undefined;
  let platformBasketId: string | undefined;
  console.log(`[TRADE] Closing leg: symbol=${trade.tradingSymbol} action=${exitAction} transactionType=${transactionType}`);

  if (broker === "kotak_neo" && (!brokerConfig.isConnected || !brokerConfig.accessToken || !brokerConfig.sessionId || !brokerConfig.baseUrl)) {
    const message = `Kotak session is unavailable for ${trade.tradingSymbol}; no close order was sent and the position remains unresolved.`;
    addProcessFlowLog({
      planId: trade.planId,
      planName: "Auto-Close Guard",
      signalType: "SYSTEM",
      alert: "BROKER_SESSION_UNAVAILABLE",
      resolvedAction: exitAction,
      blockType: "SQUARE_OFF",
      actionTaken: "close_failed",
      message,
      broker,
      ticker: trade.tradingSymbol,
      exchange: trade.exchange,
    });
    const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
    tradingCache.invalidateOpenTrades(trade.planId);
    return failedUpdate || trade;
  }

  if (broker === "kotak_neo" && brokerConfig.isConnected && brokerConfig.accessToken && brokerConfig.sessionId && brokerConfig.baseUrl) {
    if (!trade.tradingSymbol || !trade.exchange || !trade.productType) {
      const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
      tradingCache.invalidateOpenTrades(trade.planId);
      return failedUpdate || trade;
    }

    // PRE-FLIGHT DEAD CONTRACT GUARD
    if (isOptionExchange(trade.exchange)) {
      const preflightToken = brokerSymbolToTokenMap.get(trade.tradingSymbol);
      const todayIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const currentScripMaster = scripMasterSyncStatus.lastSyncDateIST === todayIST;
      const exactCurrentContract = currentScripMaster
        ? cmGetExactScripMasterOptionPrice(trade.tradingSymbol, preflightToken || null, trade.exchange, { todayIST })
        : null;
      if (
        (!preflightToken && !exactCurrentContract)
        || (currentScripMaster && !exactCurrentContract)
      ) {
        const msg = `Exact Scrip Master contract/token is unavailable for ${trade.tradingSymbol}; no close order was sent and the position remains unresolved.`;
        console.warn(msg);
        addProcessFlowLog({
          planId: trade.planId,
          planName: "Auto-Close Guard",
          signalType: "SYSTEM",
          alert: "EXPIRED_CONTRACT",
          resolvedAction: exitAction,
          blockType: "SQUARE_OFF",
          actionTaken: "close_failed",
          message: msg,
          broker,
          ticker: trade.tradingSymbol,
          exchange: trade.exchange,
        });
        const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
        tradingCache.invalidateOpenTrades(trade.planId);
        return failedUpdate || trade;
      }
    }

    const ctPriceMode = priceMode || (TL.isReady() ? TL.getDefaultByUniversalName("priceType", "order_place") : null);
    if (!ctPriceMode) {
      console.error(`[TE] ABORT: Price Type (LMT/MKT) missing for closeTrade on ${trade.tradingSymbol}. Marking close_failed.`);
      const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
      tradingCache.invalidateOpenTrades(trade.planId);
      return failedUpdate || trade;
    }
    const ctBufferSetting = await storage.getSetting("limit_order_buffer_points");
    if (!ctBufferSetting?.value && ctBufferSetting?.value !== "0") {
      console.error(`[TE] ABORT: limit_order_buffer_points is missing from app_settings. Marking close_failed for ${trade.tradingSymbol}.`);
      const failedUpd = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
      tradingCache.invalidateOpenTrades(trade.planId);
      return failedUpd || trade;
    }
    const ctBufferPoints = parseFloat(ctBufferSetting.value);
    let ctBasePriceForLimit = exitPrice;
    let ctPriceBaseSource = isOptionExchange(trade.exchange) && ctPriceMode === "LMT" ? "" : "existing close price";
    let ctPriceBaseDetails: string[] = [];
    if (isOptionExchange(trade.exchange) && ctPriceMode === "LMT") {
      const priceBase = await getKotakLmtPriceBase(storage, brokerConfig, trade.exchange, trade.tradingSymbol);
      if (!priceBase.success) {
        const qfMsg = `LMT price unavailable for ${trade.tradingSymbol}; no close order was sent. ${priceBase.details.join(" ")}`;
        console.warn(`[TE] ${qfMsg}`);
        addProcessFlowLog({
          planId: trade.planId,
          planName: "Auto-Close Guard",
          signalType: "SYSTEM",
          alert: "LMT_PRICE_UNAVAILABLE",
          resolvedAction: exitAction,
          blockType: "SQUARE_OFF",
          actionTaken: "close_failed",
          message: qfMsg,
          broker,
          ticker: trade.tradingSymbol,
          exchange: trade.exchange,
        });
        const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
        tradingCache.invalidateOpenTrades(trade.planId);
        return failedUpdate || trade;
      }
      ctBasePriceForLimit = priceBase.basePrice;
      ctPriceBaseSource = priceBase.source;
      ctPriceBaseDetails = priceBase.details;
    }
    const ctFinalPrice = ctPriceMode === "LMT"
      ? getBufferedLimitPrice(ctBasePriceForLimit, exitAction, ctBufferPoints)
      : "0";
    if (ctPriceMode === "LMT" && (!Number.isFinite(ctBufferPoints) || ctBufferPoints < 0 || Number(ctFinalPrice) <= 0)) {
      const message = `Invalid LMT pricing input for ${trade.tradingSymbol}; no close order was sent.`;
      addProcessFlowLog({
        planId: trade.planId,
        planName: "Auto-Close Guard",
        signalType: "SYSTEM",
        alert: "LMT_PRICE_INVALID",
        resolvedAction: exitAction,
        blockType: "SQUARE_OFF",
        actionTaken: "close_failed",
        message,
        broker,
        ticker: trade.tradingSymbol,
        exchange: trade.exchange,
      });
      const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
      tradingCache.invalidateOpenTrades(trade.planId);
      return failedUpdate || trade;
    }
    if (ctPriceMode === "LMT") {
      addProcessFlowLog({
        planId: trade.planId,
        planName: "Auto-Close Guard",
        signalType: "SYSTEM",
        alert: "LMT_PRICE_SOURCE",
        resolvedAction: exitAction,
        blockType: "SQUARE_OFF",
        actionTaken: "info",
        message: `LMT source=${ctPriceBaseSource}; base=₹${ctBasePriceForLimit.toFixed(2)}; buffer=₹${ctBufferPoints.toFixed(2)}; final limit=₹${ctFinalPrice}.${ctPriceBaseDetails.length ? ` ${ctPriceBaseDetails.join(" ")}` : ""}`,
        broker,
        ticker: trade.tradingSymbol,
        exchange: trade.exchange,
        price: Number(ctFinalPrice),
      });
    }

    const universalPayload: Record<string, any> = {
      tradingSymbol: trade.tradingSymbol,
      exchange: EL.mapExchange(trade.exchange),
      transactionType,
      quantity: String(trade.quantity),
      productType: trade.productType,
      priceType: mapPriceType(ctPriceMode),
      price: ctFinalPrice,
      validity: "DAY",
      afterMarket: "NO",
    };

    if (brokerConfig.apiVersion === "v3_current") {
      try {
        const plan = await storage.getStrategyPlan(trade.planId);
        if (!plan || plan.brokerConfigId !== brokerConfig.id) {
          throw new Error("Trade plan is not linked to the exact broker profile.");
        }
        const planAttempts = await storage.getOrderAttemptsByPlan(plan.id, 1000);
        const sourceAttempt = planAttempts
          .filter((attempt) => attempt.tradeId === trade.id)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
        const sourceDataId = webhookDataId || trade.webhookDataId || null;
        const sourceData = sourceDataId ? await storage.getWebhookDataById(sourceDataId) : undefined;
        const leg = selectLegs(parseTradeParams(plan), trade.blockType)[trade.legIndex];
        const symbolContract = trade.tradingSymbol.match(/(\d+(?:\.\d+)?)(CE|PE)$/i);
        const optionType = sourceAttempt?.optionType || leg?.type || symbolContract?.[2] || "EQ";
        const strikeKey = sourceAttempt?.strikeKey || String(leg?.strike ?? symbolContract?.[1] ?? trade.tradingSymbol);
        const followup = await createFollowupExecutionReferenceContext(storage, plan, brokerConfig, {
          webhookDataId: sourceDataId,
          webhookId: sourceData?.webhookId,
          action: orderPurpose === "SE" ? "EXIT" : "SQUARE_OFF",
          blockType: trade.blockType,
          purpose: orderPurpose,
          tradeId: trade.id,
          optionType,
          strikeKey,
        });
        platformBasketId = followup.basketId;
        platformOrderAttempt = await createPlatformOrderAttempt(storage, plan, brokerConfig, {
          basketId: followup.basketId,
          webhookDataId: sourceDataId,
          blockType: trade.blockType,
          legIndex: trade.legIndex,
          optionType,
          strikeKey,
          purpose: orderPurpose,
          basketAttemptSequence: followup.basketAttemptSequence,
          attemptSequence: followup.attemptSequence,
          tradeChainRef: followup.tradeChainRef,
          tradingSymbol: trade.tradingSymbol,
          exchange: trade.exchange,
          side: transactionType,
          quantity: trade.quantity,
          tradeId: trade.id,
        });
        await storage.updateOrderAttempt(platformOrderAttempt.id, {
          submissionState: "submitting",
          submittedAt: new Date(),
        });
        addProcessFlowLog({
          planId: plan.id,
          planName: plan.name,
          signalType: "SYSTEM",
          alert: "PLATFORM_ORDER_REFERENCE",
          resolvedAction: orderPurpose === "SE" ? "EXIT" : "SQUARE_OFF",
          blockType: trade.blockType,
          actionTaken: "info",
          message: `[ORDER REF] ${platformOrderAttempt.platformOrderRef} persisted before broker submission; it is internal and will not be sent to Kotak.`,
          broker,
          ticker: trade.tradingSymbol,
          exchange: trade.exchange,
          orderId: trade.orderId || undefined,
          webhookDataId: sourceDataId,
          tradeId: trade.id,
        });
      } catch (referenceError) {
        const message = `AlgoApp order reference could not be persisted; no exit order was sent. ${referenceError instanceof Error ? referenceError.message : String(referenceError)}`;
        addProcessFlowLog({
          planId: trade.planId,
          planName: "Order Reference Guard",
          signalType: "SYSTEM",
          alert: "PLATFORM_ORDER_REFERENCE_FAILED",
          resolvedAction: orderPurpose === "SE" ? "EXIT" : "SQUARE_OFF",
          blockType: trade.blockType,
          actionTaken: "error",
          message,
          broker,
          ticker: trade.tradingSymbol,
          exchange: trade.exchange,
          tradeId: trade.id,
          failureStage: "platform_order_reference",
        });
        const failedUpdate = await storage.updateStrategyTrade(trade.id, { status: "close_failed", ltp: exitPrice, updatedAt: now });
        return failedUpdate || trade;
      }
    }

    const orderResult = await EL.placeOrder(brokerConfig, universalPayload);
    if (!orderResult.success) {
      console.error(`[TE] Failed to close Kotak trade: ${orderResult.error}`);
      if (platformOrderAttempt && platformBasketId) {
        await storage.updateOrderAttempt(platformOrderAttempt.id, {
          submissionState: "response_error",
          brokerOrderStatus: "REJECTED",
          resolvedAt: new Date(),
        });
        await storage.updateExecutionBasket(platformBasketId, { basketState: "response_error", completedAt: new Date() });
      }

      // ── Centralised Error Routing Switchboard ────────────────────────────────
      await handleBrokerError(storage, orderResult.error || "", {
        trade, planId: trade.planId, now, exitAction, brokerConfigId: brokerConfig.id, failure: orderResult.failure,
      });
      requestImmediateReconciliation(storage, brokerConfig, trade.planId, "uncertain_order");
      // The routing decision never establishes a close. A concurrent confirmed
      // HSI close is retained by the guarded write; do not overwrite it here.
      return await storage.getStrategyTrade(trade.id) || { ...trade, status: "close_failed" };
    }

    const closeOrderId = orderResult.data?.orderNo;
    if (platformOrderAttempt) {
      await storage.updateOrderAttempt(platformOrderAttempt.id, {
        brokerOrderId: closeOrderId || null,
        submissionState: closeOrderId ? "registered" : "unknown",
      });
    }
    if (closeOrderId) {
      // Build #253: register exit order in HSI registry BEFORE awaiting getFillPrice,
      // so HSI can close the trade proactively even if this call path is interrupted.
      registerExitOrderForConfig(brokerConfig, closeOrderId, trade.id);
      const fillResult = await getFillPrice(storage, brokerConfig, closeOrderId, exitPrice);
      if (platformOrderAttempt && platformBasketId) {
        await storage.updateOrderAttempt(platformOrderAttempt.id, {
          brokerOrderStatus: fillResult.status,
          submissionState: ["COMPLETE", "COMPLETED"].includes(fillResult.status.toUpperCase())
            ? "filled"
            : ["REJECTED", "CANCELLED"].includes(fillResult.status.toUpperCase())
              ? "terminal"
              : fillResult.status === "UNKNOWN" || fillResult.status === "UNCONFIRMED"
                ? "unknown"
                : "reported",
          ...(fillResult.status === "UNKNOWN" || fillResult.status === "UNCONFIRMED"
            ? {}
            : { resolvedAt: new Date() }),
        });
      }
      if (!(fillResult.fillPrice > 0 && ["COMPLETE", "COMPLETED"].includes(fillResult.status.toUpperCase()))) {
        // Accepted is not executed. Do not resubmit an ambiguous/rejected exit.
        await handleBrokerError(storage, fillResult.reason || "Exit execution unconfirmed", {
          trade, planId: trade.planId, brokerConfigId: brokerConfig.id, now, exitAction,
        });
        if (platformBasketId) await storage.updateExecutionBasket(platformBasketId, { basketState: "unresolved", completedAt: new Date() });
        requestImmediateReconciliation(storage, brokerConfig, trade.planId, "uncertain_order");
        return await storage.getStrategyTrade(trade.id) || { ...trade, status: "close_failed" };
      }
      exitPrice = fillResult.fillPrice;
    } else {
      await handleBrokerError(storage, "Exit accepted without order identifier; execution unconfirmed", {
        trade, planId: trade.planId, brokerConfigId: brokerConfig.id, now, exitAction,
      });
      if (platformBasketId) await storage.updateExecutionBasket(platformBasketId, { basketState: "unresolved", completedAt: new Date() });
      requestImmediateReconciliation(storage, brokerConfig, trade.planId, "uncertain_order");
      return await storage.getStrategyTrade(trade.id) || { ...trade, status: "close_failed" };
    }
  }

  // Build #253: If HSI already closed this trade via exitOrderRegistry (handleOrderConfirm),
  // skip the write to avoid overwriting correct exitPrice/pnl with stale values.
  const latestTrade = await storage.getStrategyTrade(trade.id);
  if (latestTrade?.status === "closed" && (latestTrade?.exitPrice ?? 0) > 0) {
    console.log(`[TRADE] Trade ${trade.id} already closed by HSI — skipping redundant DB write`);
    tradingCache.invalidateOpenTrades(trade.planId);
    return latestTrade;
  }

  const entryPrice = trade.price || 0;
  const qty = trade.quantity || 1;
  const pnl = trade.action === "BUY" ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty;

  // Build #253: 3-retry wrapper — DB write failure here causes ghost trade (stays "open" in DB forever)
  let updated: typeof trade | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      updated = await storage.updateStrategyTrade(trade.id, {
        status: "closed", pnl: Math.round(pnl * 100) / 100, ltp: exitPrice, exitPrice, exitAction, exitedAt: now, updatedAt: now,
      }) ?? undefined;
      break;
    } catch (err: any) {
      if (attempt < 3) {
        console.warn(`[TRADE] updateStrategyTrade "closed" failed (attempt ${attempt}/3) tradeId=${trade.id}: ${err?.message} — retrying in 500ms`);
        await new Promise(r => setTimeout(r, 500));
      } else {
        console.error(`[TRADE] WARN: updateStrategyTrade "closed" failed after 3 retries — tradeId=${trade.id} may remain open (ghost trade risk)`);
      }
    }
  }

  tradingCache.invalidateOpenTrades(trade.planId);

  const remainingOpen = await storage.getOpenTradesByPlan(trade.planId);
  if (remainingOpen.length === 0) {
    // #240: Clear traded status when last leg closes
    await storage.updateStrategyPlan(trade.planId, { awaitingCleanEntry: true, tradedStatus: "not_traded" });
    const plan = await storage.getStrategyPlan(trade.planId);
    if (plan?.configId) tradingCache.invalidatePlans(plan.configId);
  }

  if (platformBasketId) await storage.updateExecutionBasket(platformBasketId, { basketState: "complete", completedAt: new Date() });
  return updated || trade;
}

export async function squareOffPlan(
  storage: IStorage,
  planId: string,
  brokerConfig: BrokerConfig,
  allowedTradeIds?: string[],
): Promise<{ closed: number; failed: number; errors: string[] }> {
  const allUnclosedTrades = await storage.getUnclosedTradesByPlan(planId);
  const allowed = allowedTradeIds ? new Set(allowedTradeIds) : null;
  const openTrades = allowed ? allUnclosedTrades.filter((trade) => allowed.has(trade.id)) : allUnclosedTrades;
  // MARGIN SAFETY: Close short positions (SELL-opened) first to free margin before closing longs
  openTrades.sort((a, b) => {
    const aFirst = a.action === "SELL";
    const bFirst = b.action === "SELL";
    return aFirst === bFirst ? 0 : aFirst ? -1 : 1;
  });
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const plan = await storage.getStrategyPlan(planId);
  const broker = brokerConfig.brokerName;
  let closed = 0;
  let failed = 0;
  const errors: string[] = [];

  console.log(`[TE] squareOffPlan: planId=${planId}, unclosedTrades=${openTrades.length}`);

  const delaySetting = await storage.getSetting("order_execution_delay_ms");
  if (!delaySetting?.value && delaySetting?.value !== "0") {
    const abortMsg = "ABORT: order_execution_delay_ms is missing from app_settings.";
    console.error(`[TE] ${abortMsg}`);
    throw new Error(abortMsg);
  }
  const _parsedDelay = parseInt(delaySetting.value, 10);
  const delayMs = Math.max(0, _parsedDelay);

  for (const trade of openTrades) {
    try {
      const currentPrice = trade.ltp || trade.price || 0;
      const result = await closeTrade(storage, trade, currentPrice, now, brokerConfig, "MKT", null, "SO");
      if (result.status === "closed") {
        closed++;
        const pnl = result.pnl || 0;
        if (plan) {
          addProcessFlowLog({
            planId: plan.id,
            planName: plan.name,
            signalType: "square_off",
            alert: "Square off all positions",
            resolvedAction: "CLOSE",
            blockType: "square_off",
            actionTaken: "squared_off",
            message: `Squared off trade: ${trade.tradingSymbol} qty=${trade.quantity} exitPrice=${result.exitPrice} pnl=${pnl}`,
            broker,
            ticker: trade.tradingSymbol || undefined,
            exchange: trade.exchange || undefined,
            price: result.exitPrice || currentPrice,
          });
        }
      } else {
        failed++;
        const errMsg = `Failed to close trade ${trade.id} (${trade.tradingSymbol})`;
        errors.push(errMsg);
        if (plan) {
          addProcessFlowLog({
            planId: plan.id,
            planName: plan.name,
            signalType: "square_off",
            alert: "Square off all positions",
            resolvedAction: "CLOSE",
            blockType: "square_off",
            actionTaken: "close_failed",
            message: errMsg,
            broker,
            ticker: trade.tradingSymbol || undefined,
            exchange: trade.exchange || undefined,
          });
        }
      }
      // Add delay to prevent rate limits and allow RMS to update margin
      await new Promise(r => setTimeout(r, delayMs));
    } catch (err: any) {
      failed++;
      const errMsg = `Error closing trade ${trade.id}: ${err?.message || err}`;
      errors.push(errMsg);
      console.error(`[TE] ${errMsg}`);
      if (plan) {
        addProcessFlowLog({
          planId: plan.id,
          planName: plan.name,
          signalType: "square_off",
          alert: "Square off all positions",
          resolvedAction: "CLOSE",
          blockType: "square_off",
          actionTaken: "close_failed",
          message: errMsg,
          broker,
          ticker: trade.tradingSymbol || undefined,
          exchange: trade.exchange || undefined,
        });
      }
    }
  }

  tradingCache.invalidateOpenTrades(planId);
  console.log(`[TE] squareOffPlan complete: closed=${closed}, failed=${failed}`);
  return { closed, failed, errors };
}

export const persistentSquareOffActive = new Set<string>();

export function startPersistentSquareOff(
  storage: IStorage,
  planId: string,
  brokerConfig: BrokerConfig,
): void {
  if (persistentSquareOffActive.has(planId)) {
    console.log(`[TE] PersistentSquareOff already running for plan ${planId}, skipping duplicate`);
    return;
  }
  persistentSquareOffActive.add(planId);

  let retryAttempt = 0;

  async function attempt() {
    // --- TASK #116: KILL ALL CONFLICTING LOOPS ON SQUARE-OFF ---
    persistentEntryActive.delete(planId);
    persistentRollbackActive.delete(planId);
    for (const k of persistentExitActive.keys()) {
      if (k.startsWith(`${planId}:`)) persistentExitActive.delete(k);
    }
    // -----------------------------------------------------------
    const unclosed = (await storage.getUnclosedTradesByPlan(planId))
      .filter(t => !t.rejectedReason?.startsWith("[error_routing:manual_review]"));
    if (unclosed.length === 0) {
      console.log(`[TE] PersistentSquareOff stopped — no automatically retryable legs for plan ${planId}; review unresolved events`);
      persistentSquareOffActive.delete(planId);
      return;
    }

    const reconciliation = await reconcileBrokerProfile(storage, brokerConfig, "square_off");
    const safeTradeIds = reconciliation.safeOpenTradeIds || [];
    if (safeTradeIds.length === 0) {
      console.warn(`[TE] PersistentSquareOff paused for plan ${planId}: broker reports did not prove an attributable open position with no working order.`);
      persistentSquareOffActive.delete(planId);
      return;
    }
    const persistedRetryCount = await getPersistedExitRetryCount(
      storage,
      planId,
      unclosed.filter((trade) => safeTradeIds.includes(trade.id)).map((trade) => ({ tradeId: trade.id })),
      "SO",
    );
    retryAttempt = Math.max(retryAttempt, persistedRetryCount);
    // Max retry cap — if configured, stop retrying after N attempts and leave for Force-Close
    const maxRetrySetting = await storage.getSetting("max_close_retry_count");
    const maxRetries = parseMaxCloseRetryCount(maxRetrySetting?.value);
    if (maxRetries === null) {
      console.error("[TE] PersistentSquareOff stopped: max_close_retry_count is invalid.");
      persistentSquareOffActive.delete(planId);
      return;
    }
    if (exitRetryCapReached(maxRetries, retryAttempt)) {
      console.error(`[TE] PersistentSquareOff cap reached (${maxRetries} attempts) for plan ${planId}. Stopping — use Force-Close button to manually clear.`);
      persistentSquareOffActive.delete(planId);
      return;
    }
    retryAttempt++;

    console.log(`[TE] PersistentSquareOff — ${unclosed.length} unclosed leg(s) for plan ${planId}, attempt ${retryAttempt}${maxRetries > 0 ? `/${maxRetries}` : ""}...`);
    await squareOffPlan(storage, planId, brokerConfig, safeTradeIds);
    const settingRow = await storage.getSetting("squareoff_retry_interval_ms");
    const intervalMs = parseExitRetryIntervalMs(settingRow?.value);
    if (intervalMs === null) {
      const abortMsg = "ABORT: squareoff_retry_interval_ms is missing from app_settings.";
      console.error(`[TE] ${abortMsg}`);
      throw new Error(abortMsg);
    }
    setTimeout(attempt, intervalMs);
  }

  attempt().catch((err) => {
    console.error(`[TE] PersistentSquareOff error for plan ${planId}:`, err?.message || err);
    persistentSquareOffActive.delete(planId);
  });
}

export const persistentExitActive = new Set<string>();

export function startPersistentExit(
  storage: IStorage,
  planId: string,
  blockType: string,
  brokerConfig: BrokerConfig,
  priceMode?: string,
): void {
  const key = `${planId}:${blockType}`;
  if (persistentExitActive.has(key)) {
    console.log(`[TE] PersistentExit already running for plan ${planId} block ${blockType}, skipping duplicate`);
    return;
  }
  persistentExitActive.add(key);
  let retryAttempt = 0;

  async function attempt() {
    // --- TASK #116: WAKE-UP GUARD ---
    if (!persistentExitActive.has(key)) return;
    // ---------------------------------
    const unclosed = await storage.getUnclosedTradesByPlan(planId);
    const toRetry = unclosed.filter(t => t.blockType === blockType && !t.rejectedReason?.startsWith("[error_routing:manual_review]"));
    if (toRetry.length === 0) {
      console.log(`[TE] PersistentExit stopped — no automatically retryable ${blockType} legs for plan ${planId}; review unresolved events`);
      persistentExitActive.delete(key);
      return;
    }
    const plan = await storage.getStrategyPlan(planId);
    if (!plan?.brokerConfigId || plan.brokerConfigId !== brokerConfig.id) {
      console.error(`[TE] PersistentExit stopped: plan ${planId} no longer belongs to broker profile ${brokerConfig.id}.`);
      persistentExitActive.delete(key);
      return;
    }
    const reconciliation = await reconcileBrokerProfile(storage, brokerConfig, "scheduled");
    const eligibleIds = new Set(reconciliation.retryEligibleTradeIds || []);
    const safelyRetryable = toRetry.filter((trade) => eligibleIds.has(trade.id));
    if (safelyRetryable.length === 0) {
      console.warn(`[TE] PersistentExit paused for plan ${planId} block ${blockType}: broker reports did not prove attributable exposure and no working order.`);
      persistentExitActive.delete(key);
      return;
    }
    const persistedRetryCount = await getPersistedExitRetryCount(
      storage,
      planId,
      safelyRetryable.map((trade) => ({ tradeId: trade.id })),
      "SE",
      blockType,
    );
    retryAttempt = Math.max(retryAttempt, persistedRetryCount);
    const maxRetrySetting = await storage.getSetting("max_close_retry_count");
    const maxRetries = parseMaxCloseRetryCount(maxRetrySetting?.value);
    if (maxRetries === null) {
      console.error(`[TE] PersistentExit stopped: max_close_retry_count is invalid.`);
      persistentExitActive.delete(key);
      return;
    }
    if (exitRetryCapReached(maxRetries, retryAttempt)) {
      console.error(`[TE] PersistentExit cap reached (${maxRetries} attempts) for plan ${planId} block ${blockType}.`);
      persistentExitActive.delete(key);
      return;
    }
    retryAttempt++;
    console.log(`[TE] PersistentExit — ${safelyRetryable.length} broker-confirmed open ${blockType} leg(s) for plan ${planId}, attempt ${retryAttempt}${maxRetries > 0 ? `/${maxRetries}` : ""}...`);
    const now = new Date().toISOString();
    for (const trade of safelyRetryable) {
      const currentPrice = trade.ltp || trade.price || 0;
      await closeTrade(storage, trade, currentPrice, now, brokerConfig, priceMode, null, "SE")
        .catch(err => console.error(`[TE] PersistentExit closeTrade error:`, err?.message || err));
    }
    tradingCache.invalidateOpenTrades(planId);
    const settingRow = await storage.getSetting("squareoff_retry_interval_ms");
    const intervalMs = parseExitRetryIntervalMs(settingRow?.value);
    if (intervalMs === null) {
      const abortMsg = "ABORT: squareoff_retry_interval_ms is missing from app_settings.";
      console.error(`[TE] ${abortMsg}`);
      throw new Error(abortMsg);
    }
    setTimeout(attempt, intervalMs);
  }

  attempt().catch((err) => {
    console.error(`[TE] PersistentExit error for plan ${planId} block ${blockType}:`, err?.message || err);
    persistentExitActive.delete(key);
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIX 3c: THE PERSISTENT ROLLBACK ENGINE
// Background retry loop for legs stuck in rollback_failed or rolling_back.
// Per-trade attempt tracking via Map; fresh DB queries each cycle.
// ═══════════════════════════════════════════════════════════════════════════════
export const persistentRollbackActive = new Set<string>();
const rollbackAttempts = new Map<string, number>();

export function startPersistentRollback(
  storage: IStorage,
  planId: string,
  brokerConfig: BrokerConfig,
): void {
  if (persistentRollbackActive.has(planId)) return;
  persistentRollbackActive.add(planId);

  async function attempt() {
    // --- TASK #116: WAKE-UP GUARD ---
    if (!persistentRollbackActive.has(planId)) return;
    // ---------------------------------
    try {
      // Fresh query at the START of each cycle (not stale array)
      const allTrades = await storage.getStrategyTradesByPlan(planId);
      const toRetry = allTrades.filter(t => t.status === "rollback_failed" || t.status === "rolling_back");

      if (toRetry.length === 0) {
        persistentRollbackActive.delete(planId);
        return;
      }

      const plan = await storage.getStrategyPlan(planId);
      const rbRetrySetting = await storage.getSetting("rollback_api_retry_count");
      const maxRetries = rbRetrySetting?.value ? parseInt(rbRetrySetting.value, 10) : 5;
      const now = new Date().toISOString();
      const mockWebhookData = { signalType: "rollback", alert: "Persistent Margin Recovery" } as WebhookData;

      for (const trade of toRetry) {
        const attempts = rollbackAttempts.get(trade.id) || 0;
        if (attempts >= maxRetries) {
          if (plan) logPFL(plan, brokerConfig.brokerName, mockWebhookData, "error", `[FATAL] Rollback retries exhausted for ${trade.tradingSymbol}. Manual intervention required!`);
          continue;
        }

        rollbackAttempts.set(trade.id, attempts + 1);

        const reverseAction = trade.action === "BUY" ? "SELL" : "BUY";
        const revTransactionType = mapTransactionType(reverseAction);

        const prPriceMode = TL.isReady()
          ? TL.getDefaultByUniversalName("priceType", "order_place")
          : null;
        if (!prPriceMode) {
          console.error(`[TE] ABORT: Price Type (LMT/MKT) missing from TL defaults for persistent rollback of ${trade.tradingSymbol}. Marking rollback_failed.`);
          const now2 = new Date().toISOString();
          await storage.updateStrategyTrade(trade.id, { status: "rollback_failed", updatedAt: now2 });
          continue;
        }
        if (!trade.productType) {
          console.error(`[TE] ABORT: productType missing for persistent rollback of ${trade.tradingSymbol}. Marking rollback_failed.`);
          const now2 = new Date().toISOString();
          await storage.updateStrategyTrade(trade.id, { status: "rollback_failed", updatedAt: now2 });
          continue;
        }
        const prBufferSetting = await storage.getSetting("limit_order_buffer_points");
        if (!prBufferSetting?.value && prBufferSetting?.value !== "0") {
          const abortMsg = "ABORT: limit_order_buffer_points is missing from app_settings.";
          if (plan) logPFL(plan, brokerConfig.brokerName, mockWebhookData, "error", abortMsg);
          else console.error(`[TE] ${abortMsg}`);
          continue;
        }
        const prBufferPoints = parseFloat(prBufferSetting.value);
        let prBasePriceForLimit = trade.ltp || trade.price || 0;
        let prPriceBaseSource = isOptionExchange(trade.exchange || "NFO") && prPriceMode === "LMT" ? "" : "existing trade price";
        let prPriceBaseDetails: string[] = [];
        if (isOptionExchange(trade.exchange || "NFO") && prPriceMode === "LMT") {
          const priceBase = await getKotakLmtPriceBase(storage, brokerConfig, trade.exchange || "NFO", trade.tradingSymbol);
          if (!priceBase.success) {
            const abortMsg = `ABORT: No valid LMT price for ${trade.tradingSymbol}; no rollback order was sent. ${priceBase.details.join(" ")}`;
            if (plan) logPFL(plan, brokerConfig.brokerName, mockWebhookData, "error", abortMsg);
            else console.error(`[TE] ${abortMsg}`);
            await storage.updateStrategyTrade(trade.id, { status: "rollback_failed", updatedAt: now });
            continue;
          }
          prBasePriceForLimit = priceBase.basePrice;
          prPriceBaseSource = priceBase.source;
          prPriceBaseDetails = priceBase.details;
        }
        const prFinalPrice = prPriceMode === "LMT"
          ? getBufferedLimitPrice(prBasePriceForLimit, reverseAction, prBufferPoints)
          : "0";
        if (prPriceMode === "LMT" && (!Number.isFinite(prBufferPoints) || prBufferPoints < 0 || Number(prFinalPrice) <= 0)) {
          const abortMsg = `ABORT: Invalid LMT pricing input for ${trade.tradingSymbol}; no rollback order was sent.`;
          if (plan) logPFL(plan, brokerConfig.brokerName, mockWebhookData, "error", abortMsg);
          else console.error(`[TE] ${abortMsg}`);
          await storage.updateStrategyTrade(trade.id, { status: "rollback_failed", updatedAt: now });
          continue;
        }
        if (prPriceMode === "LMT" && plan) {
          logPFL(
            plan,
            brokerConfig.brokerName,
            mockWebhookData,
            "info",
            `Persistent rollback LMT source=${prPriceBaseSource}; base=₹${prBasePriceForLimit.toFixed(2)}; buffer=₹${prBufferPoints.toFixed(2)}; final limit=₹${prFinalPrice}.${prPriceBaseDetails.length ? ` ${prPriceBaseDetails.join(" ")}` : ""}`,
            { ticker: trade.tradingSymbol, exchange: trade.exchange, price: Number(prFinalPrice) },
          );
        }

        const rbResult = await EL.placeOrder(brokerConfig, {
          tradingSymbol: trade.tradingSymbol,
          exchange: EL.mapExchange(trade.exchange || "NFO"),
          transactionType: revTransactionType,
          quantity: String(trade.quantity),
          productType: trade.productType,
          priceType: mapPriceType(prPriceMode),
          price: prFinalPrice,
          validity: "DAY",
          afterMarket: "NO",
        });

        if (rbResult.success) {
          await storage.updateStrategyTrade(trade.id, { status: "rolled_back", exitedAt: now, updatedAt: now });
          if (plan) logPFL(plan, brokerConfig.brokerName, mockWebhookData, "info", `[ROLLBACK] Recovered & reversed ${trade.tradingSymbol} on retry ${attempts + 1}`);
        } else {
          await storage.updateStrategyTrade(trade.id, { status: "rollback_failed", updatedAt: now });
        }
      }

      // Fresh query at the END of the loop to check remaining (prevents stale-data infinite loop)
      const freshTrades = await storage.getStrategyTradesByPlan(planId);
      const remaining = freshTrades.filter(
        t => (t.status === "rollback_failed" || t.status === "rolling_back") && (rollbackAttempts.get(t.id) || 0) < maxRetries,
      );

      if (remaining.length > 0) {
        const settingRow = await storage.getSetting("squareoff_retry_interval_ms");
        if (!settingRow?.value && settingRow?.value !== "0") {
          const abortMsg = "ABORT: squareoff_retry_interval_ms is missing from app_settings.";
          console.error(`[TE] ${abortMsg}`);
          persistentRollbackActive.delete(planId);
          return;
        }
        const intervalMs = Math.max(0, parseInt(settingRow.value, 10));
        setTimeout(attempt, intervalMs);
      } else {
        persistentRollbackActive.delete(planId);
      }
    } catch (err) {
      console.error(`[TE] PersistentRollback error for plan ${planId}:`, err);
      persistentRollbackActive.delete(planId);
    }
  }

  attempt();
}

export const persistentEntryActive = new Set<string>();

export function startPersistentEntry(
  storage: IStorage,
  planId: string,
  brokerConfig: BrokerConfig,
  webhookDataRow: WebhookData,
  signalContext: SignalContext,
): void {
  if (persistentEntryActive.has(planId)) {
    console.log(`[TE] PersistentEntry already running for plan ${planId}, skipping duplicate`);
    return;
  }
  persistentEntryActive.add(planId);

  async function attempt() {
    // --- TASK #116: WAKE-UP GUARD ---
    if (!persistentEntryActive.has(planId)) return;
    // ---------------------------------
    const allTrades = await storage.getStrategyTradesByPlan(planId);
    const failedForSignal = allTrades.filter(
      t => t.webhookDataId === webhookDataRow.id && t.status === "failed"
    );
    if (failedForSignal.length === 0) {
      console.log(`[TE] PersistentEntry complete — all legs entered for plan ${planId}`);
      persistentEntryActive.delete(planId);
      return;
    }
    console.log(`[TE] PersistentEntry — ${failedForSignal.length} failed leg(s) for plan ${planId}, retrying...`);
    const plan = await storage.getStrategyPlan(planId);
    if (plan) {
      await executeTradeForPlan(storage, plan, brokerConfig, webhookDataRow, signalContext)
        .catch(err => console.error(`[TE] PersistentEntry retry error:`, err));
    }
    const settingRow = await storage.getSetting("squareoff_retry_interval_ms");
    const intervalMs = settingRow?.value ? parseInt(settingRow.value, 10) : 2000;
    setTimeout(attempt, intervalMs);
  }

  attempt().catch((err) => {
    console.error(`[TE] PersistentEntry error for plan ${planId}:`, err?.message || err);
    persistentEntryActive.delete(planId);
  });
}

export async function closeTradeById(storage: IStorage, tradeId: string): Promise<void> {
  try {
    const trade = await storage.getStrategyTrade(tradeId);
    if (!trade) {
      console.error(`[TE] closeTradeById: trade ${tradeId} not found`);
      return;
    }
    if (trade.status !== "open") return;

    const plan = await storage.getStrategyPlan(trade.planId);
    if (!plan?.brokerConfigId) {
      console.error(`[TE] closeTradeById: no brokerConfigId for plan ${trade.planId}`);
      return;
    }

    let brokerConfig = tradingCache.getBrokerConfig(plan.brokerConfigId);
    if (!brokerConfig) {
      brokerConfig = (await storage.getBrokerConfig(plan.brokerConfigId)) || undefined;
      if (brokerConfig) tradingCache.setBrokerConfig(plan.brokerConfigId, brokerConfig);
    }
    if (!brokerConfig) {
      console.error(`[TE] closeTradeById: brokerConfig not found for id=${plan.brokerConfigId}`);
      return;
    }

    const now = new Date().toISOString();
    const currentPrice = trade.ltp || trade.price || 0;
    await closeTrade(storage, trade, currentPrice, now, brokerConfig, "MKT", null, "SO");
  } catch (err) {
    console.error(`[TE] closeTradeById error for trade ${tradeId}:`, err);
  }
}

