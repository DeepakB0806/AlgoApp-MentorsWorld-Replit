import type { IStorage } from "./storage";
import type { BrokerConfig } from "@workspace/db";
import {
  getKotakApiProfileInfo,
  normalizeKotakApiVersion,
  type KotakApiVersion,
} from "./kotak-api-adapter";
import {
  getKotakLegacyV2ArchiveHistory,
  isKotakLegacyV2ArchivedInProcess,
  setKotakLegacyV2ArchiveState,
  type KotakLegacyV2ArchiveHistory,
  type KotakLegacyV2ConnectionEvent,
} from "./kotak-legacy-v2-archive-state";
import * as legacyHsi from "./hsi-kotak-neo-v3";
import * as currentHsi from "./hsi-kotak-neo-v4";

const legacyConfigIds = new Set<string>();

function isCurrent(config: BrokerConfig): boolean {
  return normalizeKotakApiVersion(config.apiVersion) === "v3_current";
}

export async function startHsiGateway(storage: IStorage): Promise<void> {
  let archived = true;
  let history: KotakLegacyV2ArchiveHistory = { hsi: [], hsm: [] };
  try {
    archived = (await storage.getSetting("kotak_legacy_v2_archived"))?.value === "true";
    const savedHistory = await storage.getSetting("kotak_legacy_v2_archive_history");
    if (savedHistory?.value) {
      const parsed = JSON.parse(savedHistory.value) as Partial<KotakLegacyV2ArchiveHistory>;
      history = {
        hsi: Array.isArray(parsed.hsi) ? parsed.hsi : [],
        hsm: Array.isArray(parsed.hsm) ? parsed.hsm : [],
      };
    }
  } catch (error) {
    console.error("[HSI] Could not load Legacy v2 archive state; Legacy v2 startup is disabled:", error);
    archived = true;
  }
  setKotakLegacyV2ArchiveState(archived, history);

  // The existing v3-suffixed gateway is intentionally given only Legacy v2
  // configs. The existing module itself is not modified.
  const legacyStorage: IStorage = {
    ...storage,
    getBrokerConfigs: async () => {
      const configs = await storage.getBrokerConfigs();
      return archived ? [] : configs.filter(config =>
        config.brokerName === "kotak_neo" &&
        config.isConnected &&
        !isCurrent(config),
      );
    },
  };
  if (!archived) {
    const configs = await legacyStorage.getBrokerConfigs();
    configs.forEach(config => legacyConfigIds.add(config.id));
    await legacyHsi.startHsiGateway(legacyStorage);
  } else {
    console.log("[HSI] Legacy v2 gateway startup skipped because the API version is archived");
  }
  await currentHsi.startHsiGateway(storage);
}

export function refreshConfig(config: BrokerConfig): void {
  if (!isCurrent(config) && isKotakLegacyV2ArchivedInProcess()) return;
  if (config.isArchived) {
    stopConfig(config.id);
    return;
  }
  // Version changes clear credentials and mark the config disconnected before
  // the user performs a fresh login. Never start either gateway from that
  // reset record.
  if (!config.isConnected || !config.accessToken || !config.sessionId) return;
  if (isCurrent(config)) {
    currentHsi.refreshConfig(config);
  } else {
    legacyConfigIds.add(config.id);
    legacyHsi.refreshConfig(config);
  }
}

export function stopConfig(id: string): void {
  legacyConfigIds.delete(id);
  legacyHsi.stopConfig(id);
  currentHsi.stopConfig(id);
}

export function forceReconnect(apiVersion?: KotakApiVersion): { ok: boolean; message: string } {
  if (isKotakLegacyV2ArchivedInProcess() && apiVersion === "v2_legacy") {
    return { ok: false, message: "Legacy v2 is archived. Restore it before reconnecting HSI." };
  }
  if (isKotakLegacyV2ArchivedInProcess() && !apiVersion) {
    return currentHsi.forceReconnect("v3_current");
  }
  if (apiVersion === "v3_current") return currentHsi.forceReconnect(apiVersion);
  if (apiVersion === "v2_legacy") return legacyHsi.forceReconnect(apiVersion);

  const legacy = legacyHsi.forceReconnect("v2_legacy");
  const current = currentHsi.forceReconnect("v3_current");
  if (legacy.ok || current.ok) {
    return { ok: true, message: [legacy.ok && "HSI Legacy v2 reconnect triggered", current.ok && "HSI Current v3 reconnect triggered"].filter(Boolean).join("; ") };
  }
  return { ok: false, message: "No active broker config — HSI was never started" };
}

export function getHsiStatus() {
  if (isKotakLegacyV2ArchivedInProcess()) return currentHsi.getHsiStatus();
  const legacy = legacyHsi.getHsiStatus();
  return "brokerConfigId" in legacy && legacy.brokerConfigId
    ? legacy
    : currentHsi.getHsiStatus();
}

export function getHsiStatuses(configs: BrokerConfig[] = []) {
  const legacyStatuses = legacyHsi.getHsiStatuses(configs);
  const currentStatuses = currentHsi.getHsiStatuses(configs);
  return legacyStatuses.map((status, index) => {
    const current = currentStatuses[index];
    if (status.apiVersion === "v3_current") return { ...current, archived: false };
    if (isKotakLegacyV2ArchivedInProcess()) {
      return {
        ...status,
        archived: true,
        lifecycle: "not_running" as const,
        runningInstanceCount: 0,
        connectedInstanceCount: 0,
        authenticatedInstanceCount: 0,
        connected: false,
        reconnecting: false,
        authOk: false,
      };
    }
    return { ...status, archived: false };
  });
}

function mergeEvents(
  first: KotakLegacyV2ConnectionEvent[],
  second: KotakLegacyV2ConnectionEvent[],
): KotakLegacyV2ConnectionEvent[] {
  const unique = new Map<string, KotakLegacyV2ConnectionEvent>();
  for (const event of [...first, ...second]) {
    if ((event.type === "connected" || event.type === "disconnected") && typeof event.timestamp === "string") {
      unique.set(`${event.type}:${event.timestamp}`, event);
    }
  }
  return [...unique.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

export function getHsiHistory() {
  return mergeEvents(legacyHsi.getHsiHistory(), getKotakLegacyV2ArchiveHistory().hsi);
}

export function getHsiHistories() {
  const legacy = legacyHsi.getHsiHistories();
  const current = currentHsi.getHsiHistories();
  return {
    v2_legacy: mergeEvents(legacy.v2_legacy, getKotakLegacyV2ArchiveHistory().hsi),
    v3_current: current.v3_current,
  };
}

export function setLegacyV2ArchiveState(
  archived: boolean,
  history?: KotakLegacyV2ArchiveHistory,
): void {
  setKotakLegacyV2ArchiveState(archived, history);
  if (!archived) return;
  for (const configId of legacyConfigIds) legacyHsi.stopConfig(configId);
  legacyConfigIds.clear();
}

export function registerOrderCallbackForConfig(
  config: BrokerConfig,
  orderId: string,
  cb: (result: { avgPrc: number; source: "trade" | "order" }) => void,
): void {
  if (isCurrent(config)) currentHsi.registerOrderCallback(orderId, cb);
  else legacyHsi.registerOrderCallback(orderId, cb);
}

export function deregisterOrderCallbackForConfig(config: BrokerConfig, orderId: string): void {
  if (isCurrent(config)) currentHsi.deregisterOrderCallback(orderId);
  else legacyHsi.deregisterOrderCallback(orderId);
}

export function registerOrderRejectCallbackForConfig(
  config: BrokerConfig,
  orderId: string,
  cb: (reason: string) => void,
): void {
  if (isCurrent(config)) currentHsi.registerOrderRejectCallback(orderId, cb);
  else legacyHsi.registerOrderRejectCallback(orderId, cb);
}

export function deregisterOrderRejectCallbackForConfig(config: BrokerConfig, orderId: string): void {
  if (isCurrent(config)) currentHsi.deregisterOrderRejectCallback(orderId);
  else legacyHsi.deregisterOrderRejectCallback(orderId);
}

export function registerExitOrderForConfig(config: BrokerConfig, orderId: string, tradeId: string): void {
  if (isCurrent(config)) currentHsi.registerExitOrder(orderId, tradeId);
  else legacyHsi.registerExitOrder(orderId, tradeId);
}

export function getHsiProfileLabel(config: BrokerConfig): string {
  return getKotakApiProfileInfo(config.apiVersion).label;
}