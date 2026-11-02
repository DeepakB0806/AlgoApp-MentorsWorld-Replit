import type { IStorage } from "./storage";
import type { StrategyPlan, StrategyTrade } from "@workspace/db";
import { getPrice, subscribe } from "./md-kotak-neo-v3";
import { startPersistentSquareOff, persistentSquareOffActive, parseTradeParams } from "./te-kotak-neo-v3";
import { brokerSymbolToTokenMap } from "./smc-kotak-neo-v3";
import { addProcessFlowLog } from "./process-flow-log";
import EL from "./kotak-api-adapter";
import {
  getAdaptivePollInterval,
  getAnyConfiguredExchangeSessionStatus,
  getExchangeSessionStatus,
  getISTDatetimeNow,
  onMarketCalendarChange,
  type ExchangeSessionStatus,
} from "./market-calendar";

const LOG_PREFIX = "[MTM-MONITOR]";
const TICK_INTERVAL_MS = 5_000;


function resolveThreshold(value: number, mode: string, capital: number): number {
  if (mode === "percentage") return (capital * value) / 100;
  return value;
}

async function computePlanMTM(
  trades: StrategyTrade[],
  storage: IStorage,
  planBrokerConfigId: string | null | undefined,
  planId: string,
): Promise<{ mtm: number; capital: number }> {
  const bc = planBrokerConfigId ? await storage.getBrokerConfig(planBrokerConfigId) : undefined;
  let mtm = 0;
  let capital = 0;

  for (const trade of trades) {
    const entryPrice = trade.price ?? 0;
    const qty = trade.quantity ?? 0;

    // Build #253 — MTM sanity guard: skip legs where entryPrice looks like an index spot price,
    // not an option premium. NFO/BFO options are never priced above ₹5,000 per lot at entry.
    // This protects against wrong fill prices stored from the ctx.price fallback (e.g. ₹23,624).
    const exch = (trade.exchange ?? "").toUpperCase();
    if ((exch === "NFO" || exch === "BFO") && entryPrice > 5000) {
      console.warn(`${LOG_PREFIX} WARN: skipping ${trade.tradingSymbol} — entry price ₹${entryPrice} looks like index spot, not option premium (tradeId=${trade.id})`);
      continue;
    }

    // Build #272 — MTM sanity guard: skip legs where entryPrice is 0 — fill was unconfirmed due to
    // session/auth error at entry time. These trades are open for manual review; skipping them here
    // prevents false SL/profit-target triggers on a position whose real fill price is unknown.
    if ((exch === "NFO" || exch === "BFO") && entryPrice === 0) {
      console.warn(`${LOG_PREFIX} WARN: skipping ${trade.tradingSymbol} — entry price is ₹0 (fill unconfirmed — requires manual review) (tradeId=${trade.id})`);
      continue;
    }

    capital += entryPrice * qty;

    const token = brokerSymbolToTokenMap.get(trade.tradingSymbol);
    if (token && bc?.brokerName === "kotak_neo" && bc.feedUrl && bc.sessionId && bc.ucc) {
      subscribe(trade.tradingSymbol, trade.exchange ?? "NFO", bc.id);
    }
    const ltp = bc
      ? await getPrice(trade.tradingSymbol, bc, EL.mapExchange(trade.exchange ?? "NFO"), token)
      : null;

    if (ltp === null) continue;

    const legMTM = trade.action === "BUY"
      ? (ltp - entryPrice) * qty
      : (entryPrice - ltp) * qty;
    mtm += legMTM;
  }

  return { mtm, capital };
}

async function runMtmCycle(storage: IStorage): Promise<number> {
  const { time: istTime, date: istDate } = getISTDatetimeNow();
  const scheduleStatuses = new Map<string, ExchangeSessionStatus>();
  let hasOpenPositions = false;

  // ── Part B: Plan-level MTM stoploss + profit target check ─────────────────
  try {
    const allPlans = await storage.getStrategyPlans();
    const deployedPlans = allPlans.filter(
      (p) => (p.deploymentStatus === "active" || p.deploymentStatus === "deployed") && p.brokerConfigId
    );

    for (const plan of deployedPlans) {
      const exchange = plan.exchange || "NFO";
      if (!scheduleStatuses.has(exchange)) {
        scheduleStatuses.set(
          exchange,
          await getExchangeSessionStatus(storage, exchange, istTime, istDate),
        );
      }
    }
    if (scheduleStatuses.size === 0) {
      scheduleStatuses.set(
        "__configured_exchanges__",
        await getAnyConfiguredExchangeSessionStatus(storage, istTime, istDate),
      );
    }

    for (const plan of deployedPlans) {
      try {
        const planExchange = plan.exchange || "NFO";
        const session = scheduleStatuses.get(planExchange)!;
        if (persistentSquareOffActive.has(plan.id)) {
          hasOpenPositions = true;
          continue;
        }
        if (!session.isOpen) {
          // Keep the normal monitoring cadence while an exchange has an open
          // position, even though MTM actions remain gated outside market hours.
          const unclosedTrades = await storage.getUnclosedTradesByPlan(plan.id);
          if (unclosedTrades.length > 0) hasOpenPositions = true;
          continue;
        }

        // #264: read SL/PT from schema columns; fall back to trade_params JSON for unmigrated plans
        const slEnabled = plan.stoplossEnabled === true && (plan.stoplossValue ?? 0) > 0;
        const ptEnabled = plan.profitTargetEnabled === true && (plan.profitTargetValue ?? 0) > 0;
        let stoplossEnabled = slEnabled;
        let stoplossValue = plan.stoplossValue ?? 0;
        let stoplossMode = plan.stoplossMode ?? "amount";
        let profitEnabled = ptEnabled;
        let profitTargetValue = plan.profitTargetValue ?? 0;
        let profitTargetMode = plan.profitTargetMode ?? "amount";

        if (!stoplossEnabled && !profitEnabled) {
          const tp = parseTradeParams(plan);
          if (!tp) continue;
          stoplossEnabled = tp.stoploss?.enabled === true && (tp.stoploss?.value ?? 0) > 0;
          stoplossValue = tp.stoploss?.value ?? 0;
          stoplossMode = tp.stoploss?.mode ?? "amount";
          profitEnabled = tp.profitTarget?.enabled === true && (tp.profitTarget?.value ?? 0) > 0;
          profitTargetValue = tp.profitTarget?.value ?? 0;
          profitTargetMode = tp.profitTarget?.mode ?? "amount";
        }

        if (!stoplossEnabled && !profitEnabled) continue;

        // #278: SL/PT amount values are per-lot; scale by lotMultiplier before threshold check.
        // Percentage mode is unaffected (capital already reflects total deployed qty × lotMultiplier).
        const lotMultiplier = (plan as any).lotMultiplier || 1;
        const scaledSlValue = stoplossMode === "amount" ? stoplossValue * lotMultiplier : stoplossValue;
        const scaledPtValue = profitTargetMode === "amount" ? profitTargetValue * lotMultiplier : profitTargetValue;

        const unclosedTrades = await storage.getUnclosedTradesByPlan(plan.id);
        if (unclosedTrades.length === 0) continue;

        const { mtm, capital } = await computePlanMTM(unclosedTrades, storage, plan.brokerConfigId, plan.id);

        if (stoplossEnabled) {
          const slThreshold = resolveThreshold(scaledSlValue, stoplossMode, capital);
          if (mtm <= -slThreshold) {
            const bc = await storage.getBrokerConfig(plan.brokerConfigId!);
            if (!bc) continue;
            const slLotNote = stoplossMode === "amount" && lotMultiplier > 1 ? ` (${stoplossValue} × ${lotMultiplier} lots)` : "";
            console.log(`${LOG_PREFIX} MTM stoploss breached for plan "${plan.name}" — MTM=${mtm.toFixed(0)}, threshold=-${slThreshold.toFixed(0)}${slLotNote}`);
            addProcessFlowLog({
              planId: plan.id,
              planName: plan.name,
              signalType: "square_off",
              alert: "MTM stoploss triggered",
              resolvedAction: "CLOSE",
              blockType: "mtm_monitor",
              actionTaken: "auto_square_off",
              message: `MTM stoploss: plan MTM ${mtm.toFixed(0)} ≤ -${slThreshold.toFixed(0)} (${stoplossMode} ${stoplossValue}${lotMultiplier > 1 ? ` × ${lotMultiplier} lots` : ""}). Persistent exit started.`,
              broker: bc.brokerName,
            });
            startPersistentSquareOff(storage, plan.id, bc);
            continue;
          }
        }

        if (profitEnabled) {
          const ptThreshold = resolveThreshold(scaledPtValue, profitTargetMode, capital);
          if (mtm >= ptThreshold) {
            const bc = await storage.getBrokerConfig(plan.brokerConfigId!);
            if (!bc) continue;
            const ptLotNote = profitTargetMode === "amount" && lotMultiplier > 1 ? ` (${profitTargetValue} × ${lotMultiplier} lots)` : "";
            console.log(`${LOG_PREFIX} MTM profit target reached for plan "${plan.name}" — MTM=${mtm.toFixed(0)}, threshold=${ptThreshold.toFixed(0)}${ptLotNote}`);
            addProcessFlowLog({
              planId: plan.id,
              planName: plan.name,
              signalType: "square_off",
              alert: "MTM profit target triggered",
              resolvedAction: "CLOSE",
              blockType: "mtm_monitor",
              actionTaken: "auto_square_off",
              message: `MTM profit target: plan MTM ${mtm.toFixed(0)} ≥ ${ptThreshold.toFixed(0)} (${profitTargetMode} ${profitTargetValue}${lotMultiplier > 1 ? ` × ${lotMultiplier} lots` : ""}). Persistent exit started.`,
              broker: bc.brokerName,
            });
            startPersistentSquareOff(storage, plan.id, bc);
          }
        }
      } catch (err: any) {
        console.error(`${LOG_PREFIX} Error checking plan "${plan.name}" (${plan.id}):`, err?.message || err);
      }
    }
  } catch (err: any) {
    console.error(`${LOG_PREFIX} MTM cycle error:`, err?.message || err);
    return TICK_INTERVAL_MS;
  }
  return getAdaptivePollInterval(
    Array.from(scheduleStatuses.values()),
    hasOpenPositions,
    TICK_INTERVAL_MS,
  );
}

export function startMtmMonitor(storage: IStorage): void {
  console.log(`${LOG_PREFIX} MTM Monitor started — ticking every 5 seconds`);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let runAgain = false;

  const schedule = (delayMs: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { void tick(); }, delayMs);
  };

  const tick = async () => {
    if (running) {
      runAgain = true;
      return;
    }
    running = true;
    let nextDelay = TICK_INTERVAL_MS;
    try {
      nextDelay = await runMtmCycle(storage);
    } catch (err: any) {
      console.error(`${LOG_PREFIX} Tick error:`, err?.message || err);
    } finally {
      running = false;
      if (runAgain) {
        runAgain = false;
        schedule(0);
      } else {
        schedule(nextDelay);
      }
    }
  };

  onMarketCalendarChange(() => {
    if (running) runAgain = true;
    else schedule(0);
  });
  schedule(TICK_INTERVAL_MS);
}
