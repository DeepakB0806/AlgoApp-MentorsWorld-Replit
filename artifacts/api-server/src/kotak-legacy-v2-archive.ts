import type { IStorage } from "./storage";
import type { BrokerConfig } from "@workspace/db";
import { normalizeKotakApiVersion } from "./kotak-api-adapter";
import { getHsiHistories, getHsiStatuses, setLegacyV2ArchiveState } from "./hsi-kotak-neo";
import { getHsmHistories, getHsmStatuses } from "./hsm-kotak-neo-v3";
import {
  getKotakLegacyV2ArchiveHistory,
  type KotakLegacyV2ArchiveHistory,
  type KotakLegacyV2ConnectionEvent,
} from "./kotak-legacy-v2-archive-state";

export const LEGACY_V2_ARCHIVED_SETTING = "kotak_legacy_v2_archived";
export const LEGACY_V2_HISTORY_SETTING = "kotak_legacy_v2_archive_history";

export interface LegacyV2ArchivePreflight {
  legacyProfileCount: number;
  connectedProfileCount: number;
  runningHsiInstances: number;
  runningHsmInstances: number;
  activePlanCount: number;
  unresolvedTradeCount: number;
  blockers: string[];
}

export function isLegacyV2ArchivedValue(value: string | undefined): boolean {
  return value === "true";
}

export function getLegacyV2ArchiveBlockers(
  summary: Omit<LegacyV2ArchivePreflight, "blockers">,
): string[] {
  const blockers: string[] = [];
  if (summary.connectedProfileCount > 0) {
    blockers.push(`${summary.connectedProfileCount} Legacy v2 broker profile(s) still report a connected session`);
  }
  if (summary.runningHsiInstances > 0) {
    blockers.push(`${summary.runningHsiInstances} Legacy v2 HSI gateway instance(s) are running or reconnecting`);
  }
  if (summary.runningHsmInstances > 0) {
    blockers.push(`${summary.runningHsmInstances} Legacy v2 HSM gateway instance(s) are running`);
  }
  if (summary.activePlanCount > 0) {
    blockers.push(`${summary.activePlanCount} Legacy v2-linked plan(s) are active or deployed`);
  }
  if (summary.unresolvedTradeCount > 0) {
    blockers.push(`${summary.unresolvedTradeCount} Legacy v2-linked trade(s) are open or unresolved`);
  }
  return blockers;
}

function sanitizeEvents(events: unknown): KotakLegacyV2ConnectionEvent[] {
  if (!Array.isArray(events)) return [];
  return events.filter((event): event is KotakLegacyV2ConnectionEvent =>
    !!event &&
    typeof event === "object" &&
    ((event as KotakLegacyV2ConnectionEvent).type === "connected" ||
      (event as KotakLegacyV2ConnectionEvent).type === "disconnected") &&
    typeof (event as KotakLegacyV2ConnectionEvent).timestamp === "string",
  );
}

function mergeEvents(
  ...groups: KotakLegacyV2ConnectionEvent[][]
): KotakLegacyV2ConnectionEvent[] {
  const events = new Map<string, KotakLegacyV2ConnectionEvent>();
  for (const event of groups.flat()) {
    events.set(`${event.type}:${event.timestamp}`, event);
  }
  return [...events.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

export function mergeLegacyV2ArchiveHistory(
  ...snapshots: Partial<KotakLegacyV2ArchiveHistory>[]
): KotakLegacyV2ArchiveHistory {
  return {
    hsi: mergeEvents(...snapshots.map(snapshot => sanitizeEvents(snapshot.hsi))),
    hsm: mergeEvents(...snapshots.map(snapshot => sanitizeEvents(snapshot.hsm))),
  };
}

export async function readLegacyV2ArchiveHistory(storage: IStorage): Promise<KotakLegacyV2ArchiveHistory> {
  const setting = await storage.getSetting(LEGACY_V2_HISTORY_SETTING);
  if (!setting?.value) return getKotakLegacyV2ArchiveHistory();
  try {
    const parsed = JSON.parse(setting.value) as Partial<KotakLegacyV2ArchiveHistory>;
    return mergeLegacyV2ArchiveHistory(parsed);
  } catch {
    return getKotakLegacyV2ArchiveHistory();
  }
}

export async function isLegacyV2Archived(storage: IStorage): Promise<boolean> {
  const setting = await storage.getSetting(LEGACY_V2_ARCHIVED_SETTING);
  return isLegacyV2ArchivedValue(setting?.value);
}

export async function getLegacyV2ArchiveStatus(storage: IStorage) {
  const [archiveSetting, configs, history] = await Promise.all([
    storage.getSetting(LEGACY_V2_ARCHIVED_SETTING),
    storage.getBrokerConfigs(true),
    readLegacyV2ArchiveHistory(storage),
  ]);
  const profiles = configs.filter(config =>
    config.brokerName === "kotak_neo" &&
    normalizeKotakApiVersion(config.apiVersion) === "v2_legacy",
  );
  return {
    archived: isLegacyV2ArchivedValue(archiveSetting?.value),
    profileCount: profiles.length,
    profiles: profiles.map(config => ({
      name: config.name || "Kotak Neo profile",
      environment: config.environment,
      profileArchived: config.isArchived,
    })),
    history,
  };
}

export async function getLegacyV2ArchivePreflight(storage: IStorage): Promise<LegacyV2ArchivePreflight> {
  const configs = await storage.getBrokerConfigs(true);
  const profiles = configs.filter(config =>
    config.brokerName === "kotak_neo" &&
    normalizeKotakApiVersion(config.apiVersion) === "v2_legacy",
  );
  const profileIds = new Set(profiles.map(config => config.id));
  const plans = (await storage.getStrategyPlans()).filter(plan =>
    !!plan.brokerConfigId && profileIds.has(plan.brokerConfigId),
  );
  const tradesByPlan = await Promise.all(plans.map(plan => storage.getStrategyTradesByPlan(plan.id)));
  const unresolvedStatuses = new Set([
    "pending",
    "open",
    "partially_closed",
    "close_failed",
    "rollback_failed",
    "rolling_back",
    "pending_basket",
  ]);
  const unresolvedTradeCount = tradesByPlan
    .flat()
    .filter(trade => unresolvedStatuses.has(trade.status))
    .length;
  const activePlanCount = plans.filter(plan =>
    plan.deploymentStatus === "active" || plan.deploymentStatus === "deployed",
  ).length;
  const connectedProfileCount = profiles.filter(config => config.isConnected).length;
  const hsiLegacyStatus = getHsiStatuses(profiles).find(status => status.apiVersion === "v2_legacy");
  const hsmLegacyStatus = getHsmStatuses(profiles).find(status => status.apiVersion === "v2_legacy");
  const runningHsiInstances = hsiLegacyStatus?.runningInstanceCount ?? 0;
  const runningHsmInstances = hsmLegacyStatus?.runningInstanceCount ?? 0;
  const summary = {
    legacyProfileCount: profiles.length,
    connectedProfileCount,
    runningHsiInstances,
    runningHsmInstances,
    activePlanCount,
    unresolvedTradeCount,
  };
  return { ...summary, blockers: getLegacyV2ArchiveBlockers(summary) };
}

export async function archiveLegacyV2(storage: IStorage): Promise<{
  archived: boolean;
  preflight: LegacyV2ArchivePreflight;
  history: KotakLegacyV2ArchiveHistory;
}> {
  const preflight = await getLegacyV2ArchivePreflight(storage);
  if (preflight.blockers.length > 0) {
    return {
      archived: false,
      preflight,
      history: await readLegacyV2ArchiveHistory(storage),
    };
  }

  const persistedHistory = await readLegacyV2ArchiveHistory(storage);
  const liveHsiHistory = getHsiHistories().v2_legacy;
  const liveHsmHistory = getHsmHistories().v2_legacy;
  const history = mergeLegacyV2ArchiveHistory(
    persistedHistory,
    { hsi: liveHsiHistory, hsm: liveHsmHistory },
  );

  await storage.setSetting(LEGACY_V2_HISTORY_SETTING, JSON.stringify(history));
  await storage.setSetting(LEGACY_V2_ARCHIVED_SETTING, "true");
  setLegacyV2ArchiveState(true, history);

  return { archived: true, preflight, history };
}

export async function restoreLegacyV2(storage: IStorage): Promise<void> {
  const history = await readLegacyV2ArchiveHistory(storage);
  await storage.setSetting(LEGACY_V2_ARCHIVED_SETTING, "false");
  setLegacyV2ArchiveState(false, history);
}

