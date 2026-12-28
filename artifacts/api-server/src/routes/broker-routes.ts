import fs from "fs";
import path from "path";
import zlib from "zlib";
import { z } from "zod/v4";
import type { Express } from "express";
import type { IStorage } from "../storage";
import { insertBrokerConfigSchema, webhookStatusLogs, brokerTestLogs, brokerSessionLogs, type BrokerConfig } from "@workspace/db";
import { tradingCache } from "../cache";
import { db } from "../db";
import { and, desc, eq, isNull, sql, or } from "drizzle-orm";
import { users } from "../models/auth";
import EL, {
  getKotakApiProfileInfo,
  isKotakApiVersion,
  normalizeKotakApiVersion,
} from "../kotak-api-adapter";
import { startPersistentExit, startPersistentSquareOff } from "../te-kotak-neo-v3";
import { unresolvedTradeWouldBeCleared } from "../kotak-order-reconciliation";
import { refreshConfig as hsiRefreshConfig, stopConfig as stopHsiConfig } from "../hsi-kotak-neo";
import { configureNativeFeed, getNativeFeedStatus, requestNativeFeedReconnect, stopNativeFeed } from "../kotak-native-feed";
import { scripMasterSyncStatus } from "../smc-kotak-neo-v3";
import { calculatePlanMargins, refreshCapitalForBrokerConfig } from "../cm-kotak-neo-v3";
import { getScripSyncStatus } from "../scrip-sync-scheduler";
import { addProcessFlowLog, getProcessFlowLogs, getProcessFlowPlans } from "../process-flow-log";
import { processTick, updateLastWsTick } from "../tsl-kotak-neo-v3";
import {
  testBinanceConnectivity,
  authenticateBinance,
  getPositions as getBinancePositions,
  getOrderBook as getBinanceOrders,
  getHoldings as getBinanceHoldings,
  getAccountBalance as getBinanceBalance,
  getProxyStatus as getBinanceProxyStatus,
  type BinanceSession
} from "../binance-api";
import {
  isRevealableBrokerCredentialField,
  preserveConfiguredCredentials,
  requireBrokerReadAccess,
  requireBrokerWriteAccess,
  toPublicBrokerConfig,
} from "./broker-config-security";
import { getUserFromRequest, requireSuperAdmin } from "./helpers";
import { safeErrorMessage } from "../kotak-error-policy";
import {
  compareKotakObservedIp,
  decodeKotakIpHistoryLog,
  encodeKotakIpHistoryMetadata,
} from "../kotak-ip-history";
import { readAppManagedKey } from "../key-settings";
import { getDefaultBrokerApiVersion, isSupportedBrokerApiVersion } from "../broker-api-version-registry";
import {
  finalizeStrategyPlanAfterManualSquareOff,
  getUnresolvedTimeoutWindow,
  reconcileBrokerProfile,
  recordManualTradeReview,
} from "../trade-reconciliation";
import {
  BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING,
  resolveBrokerTradeUnresolvedAutoResolveTimeoutHours,
} from "../broker-reconciliation-settings";
import {
  getDashboardProfiles,
  resolveDashboardProfile,
  sendDashboardAccessError,
} from "./dashboard-access";
import {
  normalizeKotakHolding,
  normalizeKotakOrder,
  normalizeKotakPosition,
} from "../kotak-dashboard-normalization";
import {
  archiveLegacyV2,
  getLegacyV2ArchivePreflight,
  getLegacyV2ArchiveStatus,
  isLegacyV2Archived,
  restoreLegacyV2,
} from "../kotak-legacy-v2-archive";

function getBinanceSessionFromConfig(config: { consumerKey: string | null; consumerSecret: string | null; environment: string | null }): BinanceSession | null {
  if (!config.consumerKey || !config.consumerSecret) return null;
  return {
    apiKey: config.consumerKey,
    apiSecret: config.consumerSecret,
    isTestnet: config.environment !== "prod",
  };
}

export function registerBrokerRoutes(
  app: Express,
  storage: IStorage,
  dependencies: { reconcileProfile?: typeof reconcileBrokerProfile } = {},
) {
  const reconcileProfile = dependencies.reconcileProfile || reconcileBrokerProfile;
  app.use("/api/broker-configs", (req, res, next) => {
    if (req.method === "GET") return requireBrokerReadAccess(req, res, next);
    return requireBrokerWriteAccess(req, res, next);
  });
  app.use("/api/broker-configs/:id", async (req, res, next) => {
    if (req.method !== "GET") {
      next();
      return;
    }
    const user = getUserFromRequest(req);
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    if (user.role !== "customer") {
      next();
      return;
    }
    const configId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const config = await storage.getBrokerConfigIncludingArchived(configId);
    if (!config || config.ownerUserId !== user.id) {
      res.status(404).json({ error: "Broker profile not found" });
      return;
    }
    next();
  });

  app.get("/api/dashboard/broker-profiles", async (req, res): Promise<void> => {
    const access = await getDashboardProfiles(req, storage);
    if (access.status !== "ok") {
      res.status(access.status === "unauthenticated" ? 401 : 403).json({
        error: access.status === "unauthenticated" ? "Authentication required" : "Dashboard access is not allowed",
      });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.json(access.profiles.map(({ id, name, brokerName, environment, isConnected }) => ({
      id,
      name,
      brokerName,
      environment,
      isConnected,
    })));
  });

  app.post("/api/kotak-diagnostics/client-ip", async (req, res): Promise<void> => {
    const parsed = z.object({ brokerConfigId: z.string().trim().min(1).max(36) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: "Select a Kotak broker profile." });
      return;
    }

    const access = await getDashboardProfiles(req, storage);
    if (access.status !== "ok") {
      res.status(access.status === "unauthenticated" ? 401 : 403).json({
        success: false,
        error: access.status === "unauthenticated" ? "Authentication required" : "Dashboard access is not allowed",
      });
      return;
    }

    const config = access.profiles.find((profile) => profile.id === parsed.data.brokerConfigId);
    if (!config) {
      res.status(404).json({ success: false, error: "Broker profile not found." });
      return;
    }
    if (config.brokerName !== "kotak_neo" || normalizeKotakApiVersion(config.apiVersion) !== "v3_current") {
      res.status(400).json({ success: false, error: "Select a Current v3 Kotak profile." });
      return;
    }
    if (!config.isConnected || !config.consumerKey || !config.accessToken || !config.sessionId) {
      res.status(409).json({ success: false, error: "Connect this Kotak profile before checking its observed IP." });
      return;
    }

    res.setHeader("Cache-Control", "private, no-store");
    const checkedAt = new Date().toISOString();
    const startedAt = Date.now();
    const result = await EL.getKotakObservedIp(config);
    const responseTime = Math.max(0, Date.now() - startedAt);
    const relayPublicIp = await readAppManagedKey(storage, "RELAY_PUBLIC_IP");
    const comparisonStatus = compareKotakObservedIp(
      result.success ? result.data?.ip : null,
      relayPublicIp.source === "key_settings" ? relayPublicIp.value : undefined,
      result.success,
    );
    const resolvedComparisonStatus = result.success && relayPublicIp.source === "invalid"
      ? "invalid_configuration"
      : comparisonStatus;
    const safeError = result.success
      ? null
      : safeErrorMessage(result.error || "Kotak IP check failed.", [
          config.consumerKey,
          config.accessToken,
          config.sessionId,
        ]);
    let historySaved = false;
    try {
      await storage.createBrokerTestLog({
        brokerConfigId: config.id,
        status: result.success ? "success" : "failed",
        message: encodeKotakIpHistoryMetadata({
          ip: result.success ? result.data?.ip ?? null : null,
          kotakTime: result.success ? result.data?.kotakTime ?? null : null,
          httpStatus: result.data?.httpStatus ?? null,
          kotakCode: result.data?.kotakCode ?? null,
          comparisonStatus: resolvedComparisonStatus,
        }),
        errorMessage: safeError,
        responseTime,
        testedAt: checkedAt,
      });
      historySaved = true;
    } catch {
      console.error(`[KOTAK-IP] Could not save diagnostic history for profile ${config.id}`);
    }
    res.json({
      success: result.success,
      historySaved,
      historySaveError: historySaved ? undefined : "The IP check completed, but its history could not be saved.",
      brokerConfigId: config.id,
      profileName: config.name || "Kotak profile",
      environment: config.environment || "unknown",
      checkedAt,
      ip: result.data?.ip,
      kotakTime: result.data?.kotakTime ?? null,
      httpStatus: result.data?.httpStatus ?? null,
      kotakCode: result.data?.kotakCode ?? null,
      comparisonStatus: resolvedComparisonStatus,
      error: result.success ? undefined : safeError || "Kotak IP check failed.",
    });
  });

  app.get("/api/kotak-diagnostics/client-ip/history", async (req, res): Promise<void> => {
    const parsed = z.object({ brokerConfigId: z.string().trim().min(1).max(36) }).safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Select a Kotak broker profile." });
      return;
    }

    const access = await getDashboardProfiles(req, storage);
    if (access.status !== "ok") {
      res.status(access.status === "unauthenticated" ? 401 : 403).json({
        error: access.status === "unauthenticated" ? "Authentication required" : "Dashboard access is not allowed",
      });
      return;
    }

    const config = access.profiles.find((profile) => profile.id === parsed.data.brokerConfigId);
    if (!config) {
      res.status(404).json({ error: "Broker profile not found." });
      return;
    }
    if (config.brokerName !== "kotak_neo" || normalizeKotakApiVersion(config.apiVersion) !== "v3_current") {
      res.status(400).json({ error: "Select a Current v3 Kotak profile." });
      return;
    }

    try {
      const rows = await storage.getKotakIpDiagnosticLogs(config.id, 100);
      const secrets = [config.consumerKey, config.accessToken, config.sessionId];
      const logs = rows
        .map((row) => decodeKotakIpHistoryLog(row, secrets))
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        brokerConfigId: config.id,
        profileName: config.name || "Kotak profile",
        logs,
        total: logs.length,
      });
    } catch {
      res.status(500).json({ error: "Failed to load Kotak IP check history." });
    }
  });

  app.get("/api/dashboard/owner-options", async (req, res): Promise<void> => {
    const admin = requireSuperAdmin(req, res);
    if (!admin) return;
    const customers = await db.select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      isActive: users.isActive,
      archivedAt: users.archivedAt,
    }).from(users)
      .where(eq(users.role, "customer"));
    res.setHeader("Cache-Control", "private, no-store");
    res.json(customers.sort((left, right) =>
      String(left.email || "").localeCompare(String(right.email || "")),
    ));
  });

  app.patch("/api/broker-configs/:id/dashboard-owner", async (req, res): Promise<void> => {
    const admin = requireSuperAdmin(req, res);
    if (!admin) return;

    const configId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const ownerUserId = req.body?.ownerUserId;
    if (ownerUserId !== null && (typeof ownerUserId !== "string" || ownerUserId.trim() === "")) {
      res.status(400).json({ error: "ownerUserId must be a customer id or null" });
      return;
    }

    const config = await storage.getBrokerConfigIncludingArchived(configId);
    if (!config) {
      res.status(404).json({ error: "Broker profile not found" });
      return;
    }

    if (typeof ownerUserId === "string") {
      const [customer] = await db.select({ id: users.id }).from(users).where(and(
        eq(users.id, ownerUserId),
        eq(users.role, "customer"),
        eq(users.isActive, true),
        isNull(users.archivedAt),
      ));
      if (!customer) {
        res.status(400).json({ error: "Select an active customer account" });
        return;
      }
    }

    const updated = await storage.updateBrokerConfig(configId, {
      ownerUserId: ownerUserId === null ? null : ownerUserId,
    });
    if (!updated) {
      res.status(404).json({ error: "Broker profile not found" });
      return;
    }
    tradingCache.invalidateBrokerConfig(configId);
    res.json(toPublicBrokerConfig(updated));
  });

  app.get("/api/kotak-native-feed/status", requireBrokerReadAccess);
  app.post("/api/kotak-native-feed/:brokerConfigId/reconnect", requireBrokerWriteAccess);
  app.get("/api/binance/proxy-status", requireBrokerReadAccess);

  app.get("/api/kotak-native-feed/status", async (req, res): Promise<void> => {
    const access = await getDashboardProfiles(req, storage);
    if (access.status !== "ok") {
      res.status(access.status === "unauthenticated" ? 401 : 403).json({ error: "Dashboard access is not allowed" });
      return;
    }
    const configs = access.profiles.filter((config) => config.brokerName === "kotak_neo");
    res.json(getNativeFeedStatus(configs));
  });

  app.post("/api/kotak-native-feed/:brokerConfigId/reconnect", async (req, res): Promise<void> => {
    const brokerConfigId = req.params.brokerConfigId;
    const config = await storage.getBrokerConfig(brokerConfigId);
    if (!config || config.brokerName !== "kotak_neo") {
      res.status(404).json({ error: "Kotak feed configuration not found" });
      return;
    }
    if (config.isArchived) {
      res.status(409).json({ error: "Restore the archived broker profile before reconnecting SFeed" });
      return;
    }
    if (!config.isConnected) {
      res.status(409).json({ error: "Authenticate the Kotak broker before reconnecting SFeed" });
      return;
    }
    const plans = await storage.getStrategyPlansByConfig(config.id);
    const symbols = plans
      .filter((plan) => plan.deploymentStatus === "active" || plan.deploymentStatus === "deployed")
      .map((plan) => plan.ticker)
      .filter((ticker): ticker is string => !!ticker);
    if (!requestNativeFeedReconnect(config, storage, symbols)) {
      res.status(409).json({ error: "Kotak feed credentials are not ready for reconnection" });
      return;
    }
    res.json({ success: true });
  });

  app.get("/api/binance/proxy-status", async (_req, res) => {
    res.json(getBinanceProxyStatus());
  });

  app.get("/api/broker-configs", async (req, res) => {
    try {
      const user = getUserFromRequest(req);
      if (!user) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const configs = user.role === "customer"
        ? await storage.getBrokerConfigsByOwnerUserId(user.id)
        : await storage.getBrokerConfigs(req.query.includeArchived === "true");
      res.json(configs.map(toPublicBrokerConfig));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch broker configs" });
    }
  });

  app.get("/api/broker-configs/legacy-v2/archive-state", async (_req, res) => {
    try {
      res.json(await getLegacyV2ArchiveStatus(storage));
    } catch {
      res.status(500).json({ error: "Failed to fetch Legacy v2 archive status" });
    }
  });

  app.post("/api/broker-configs/legacy-v2/archive-preflight", async (_req, res) => {
    try {
      res.json(await getLegacyV2ArchivePreflight(storage));
    } catch {
      res.status(500).json({ error: "Failed to check Legacy v2 dependencies" });
    }
  });

  app.post("/api/broker-configs/legacy-v2/archive", async (_req, res) => {
    try {
      const result = await archiveLegacyV2(storage);
      if (!result.archived) {
        res.status(409).json({
          error: "Legacy v2 was not archived because active or unresolved dependencies remain. Resolve them and check again.",
          blockers: result.preflight.blockers,
          preflight: result.preflight,
        });
        return;
      }
      res.json({
        archived: true,
        sessionState: "login_required_after_restore",
        message: "Legacy v2 is archived. Saved broker data and captured HSI/HSM history are retained.",
        preflight: result.preflight,
      });
    } catch {
      res.status(500).json({ error: "Failed to archive Legacy v2. No broker records were changed." });
    }
  });

  app.post("/api/broker-configs/legacy-v2/restore", async (_req, res) => {
    try {
      await restoreLegacyV2(storage);
      res.json({
        archived: false,
        sessionState: "login_required",
        message: "Legacy v2 is available again. Broker login is required; restore does not validate or start a Kotak session.",
      });
    } catch {
      res.status(500).json({ error: "Failed to restore Legacy v2. The previous archive state remains in effect." });
    }
  });

  app.get("/api/broker-configs/:id", async (req, res) => {
    try {
      const config = await storage.getBrokerConfigIncludingArchived(req.params.id);
      if (!config) {
        return res.status(404).json({ error: "Broker config not found" });
      }
      res.json(toPublicBrokerConfig(config));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch broker config" });
    }
  });

  app.get("/api/broker-configs/:id/credentials/:field", async (req, res): Promise<void> => {
    if (!requireSuperAdmin(req, res)) return;
    res.setHeader("Cache-Control", "no-store, no-cache, private, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    const brokerConfigId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const field = Array.isArray(req.params.field) ? req.params.field[0] : req.params.field;
    if (!isRevealableBrokerCredentialField(field)) {
      res.status(400).json({ error: "Unsupported broker credential field" });
      return;
    }

    try {
      const config = await storage.getBrokerConfig(brokerConfigId);
      if (!config) {
        res.status(404).json({ error: "Broker config not found" });
        return;
      }
      const value = config[field];
      if (typeof value !== "string" || value.length === 0) {
        res.status(404).json({ error: "Broker credential is not saved" });
        return;
      }
      res.json({ field, value });
    } catch {
      res.status(500).json({ error: "Failed to reveal broker credential" });
    }
  });

  app.post("/api/broker-configs", async (req, res) => {
    try {
      const defaultVersion = getDefaultBrokerApiVersion(req.body?.brokerName);
      if (!defaultVersion) {
        return res.status(400).json({ error: "No registered broker API adapter/version is available for this provider." });
      }
      const candidate = {
        ...req.body,
        apiVersion: req.body?.apiVersion ?? defaultVersion,
      };
      const parsed = insertBrokerConfigSchema.safeParse(candidate);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid broker config data", details: parsed.error });
      }
      if (!isSupportedBrokerApiVersion(parsed.data.brokerName, parsed.data.apiVersion)) {
        return res.status(400).json({ error: "This broker API version is not registered as supported." });
      }
      if (
        parsed.data.brokerName === "kotak_neo" &&
        parsed.data.apiVersion === "v2_legacy" &&
        await isLegacyV2Archived(storage)
      ) {
        return res.status(409).json({ error: "Legacy v2 is archived. Restore it before creating a Legacy v2 broker profile." });
      }
      const config = await storage.createBrokerConfig({ ...parsed.data, ownerUserId: null });
      res.status(201).json(toPublicBrokerConfig(config));
    } catch (error) {
      res.status(500).json({ error: "Failed to create broker config" });
    }
  });

  app.patch("/api/broker-configs/:id", async (req, res) => {
    try {
      const parsed = insertBrokerConfigSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid broker config data", details: parsed.error });
      }
      const existing = await storage.getBrokerConfig(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: "Broker config not found" });
      }
      if (existing.isArchived || parsed.data.isArchived !== undefined) {
        return res.status(409).json({ error: "Use the archive/restore action for archived broker profiles" });
      }
      if (existing.brokerName === "kotak_neo" && parsed.data.apiVersion !== undefined && !isKotakApiVersion(parsed.data.apiVersion)) {
        return res.status(400).json({ error: "Invalid Kotak API version" });
      }
      if (
        existing.brokerName === "kotak_neo" &&
        normalizeKotakApiVersion(existing.apiVersion) === "v2_legacy" &&
        await isLegacyV2Archived(storage)
      ) {
        return res.status(409).json({ error: "Legacy v2 is archived. Restore it before changing a Legacy v2 broker profile or API version." });
      }

      const safeUpdates = preserveConfiguredCredentials(parsed.data);
      // Ownership changes use the dedicated SuperAdmin-only assignment endpoint.
      delete safeUpdates.ownerUserId;
      const versionChanged =
        existing.brokerName === "kotak_neo" &&
        safeUpdates.apiVersion !== undefined &&
        normalizeKotakApiVersion(existing.apiVersion) !== safeUpdates.apiVersion;
      const update = versionChanged
        ? {
            ...safeUpdates,
            isConnected: false,
            accessToken: null,
            sessionId: null,
            baseUrl: null,
            feedUrl: null,
            dataCenter: null,
            viewToken: null,
            sidView: null,
            lastTotpUsed: null,
            lastTotpTime: null,
            connectionError: `API version changed to ${getKotakApiProfileInfo(safeUpdates.apiVersion).label}. Fresh login required.`,
            updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
          }
        : safeUpdates;
      const config = await storage.updateBrokerConfig(req.params.id, update);
      if (!config) {
        return res.status(404).json({ error: "Broker config not found" });
      }
      if (versionChanged) {
        stopNativeFeed(req.params.id);
        hsiRefreshConfig(config);
      } else if (existing.isConnected && safeUpdates.isConnected === false) {
        stopNativeFeed(req.params.id);
      }
      tradingCache.invalidateBrokerConfig(req.params.id);
      res.json(toPublicBrokerConfig(config));
    } catch (error) {
      res.status(500).json({ error: "Failed to update broker config" });
    }
  });

  app.post("/api/broker-configs/:id/archive", async (req, res): Promise<void> => {
    const existing = await storage.getBrokerConfigIncludingArchived(req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Broker config not found" });
      return;
    }
    if (existing.brokerName !== "kotak_neo" || existing.environment !== "uat" || existing.isPrimary) {
      res.status(409).json({ error: "Only a non-primary Kotak Neo Sandbox profile can be archived" });
      return;
    }
    if (normalizeKotakApiVersion(existing.apiVersion) === "v2_legacy") {
      res.status(409).json({ error: "Legacy v2 must use its version-level archive action, which checks live dependencies first." });
      return;
    }
    const archived = await storage.archiveBrokerConfig(existing.id);
    if (!archived) {
      res.status(404).json({ error: "Broker config not found" });
      return;
    }
    stopNativeFeed(existing.id);
    stopHsiConfig(existing.id);
    tradingCache.invalidateBrokerConfig(existing.id);
    res.json(toPublicBrokerConfig(archived));
  });

  app.post("/api/broker-configs/:id/restore", async (req, res): Promise<void> => {
    const existing = await storage.getBrokerConfigIncludingArchived(req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Broker config not found" });
      return;
    }
    if (existing.brokerName !== "kotak_neo" || existing.environment !== "uat") {
      res.status(409).json({ error: "Only Kotak Neo Sandbox profiles can be restored here" });
      return;
    }
    const restored = await storage.restoreBrokerConfig(existing.id);
    if (!restored) {
      res.status(404).json({ error: "Broker config not found" });
      return;
    }
    tradingCache.invalidateBrokerConfig(existing.id);
    res.json(toPublicBrokerConfig(restored));
  });

  app.delete("/api/broker-configs/:id", async (req, res) => {
    try {
      const config = await storage.getBrokerConfigIncludingArchived(req.params.id);
      if (!config) {
        return res.status(404).json({ error: "Broker config not found" });
      }
      if (config.brokerName === "kotak_neo" && normalizeKotakApiVersion(config.apiVersion) === "v2_legacy") {
        return res.status(409).json({ error: "Legacy v2 broker profiles are retained for reversible restore and cannot be deleted." });
      }
      if (config.brokerName === "kotak_neo" && config.environment === "uat") {
        return res.status(409).json({ error: "Kotak Neo Sandbox profiles must be archived so they can be restored" });
      }
      const deleted = await storage.deleteBrokerConfig(req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: "Broker config not found" });
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete broker config" });
    }
  });

  app.patch("/api/broker-configs/:id/set-primary", async (req, res) => {
    try {
      const config = await storage.getBrokerConfig(req.params.id);
      if (!config) return res.status(404).json({ error: "Broker config not found" });
      if (config.isArchived) return res.status(409).json({ error: "Archived broker profiles cannot be made primary" });
      if (
        config.brokerName === "kotak_neo" &&
        normalizeKotakApiVersion(config.apiVersion) === "v2_legacy" &&
        await isLegacyV2Archived(storage)
      ) {
        return res.status(409).json({ error: "Legacy v2 is archived and cannot be selected as the primary profile." });
      }
      if (config.brokerName === "kotak_neo" && config.environment === "uat") {
        return res.status(409).json({ error: "Kotak Neo Sandbox cannot be the primary production broker" });
      }
      await storage.setPrimaryBrokerConfig(req.params.id);
      tradingCache.invalidateBrokerConfig(req.params.id);
      res.json({ success: true, id: req.params.id });
    } catch (error) {
      res.status(500).json({ error: "Failed to set primary broker config" });
    }
  });

  // #206 List all capital snapshots (one row per UCC) — UI Funds Available chip
  app.get("/api/broker-capital-snapshots", async (_req, res) => {
    try {
      const snaps = await storage.getAllCapitalSnapshots();
      const out = snaps.map(s => ({
        ucc: s.ucc,
        brokerConfigId: s.brokerConfigId,
        brokerName: s.brokerName,
        availableCapital: s.availableCapital !== null ? Number(s.availableCapital) : null,
        snapshotAt: s.snapshotAt !== null ? Number(s.snapshotAt) : null,
      }));
      res.json(out);
    } catch (error) {
      console.error("[BROKER-ROUTES] Failed to fetch capital snapshots:", error);
      res.status(500).json({ error: "Failed to fetch capital snapshots" });
    }
  });

  // #206 Manual single-UCC refresh — server-side 30s debounce inside cm helper
  app.post("/api/broker-capital-snapshots/:brokerConfigId/refresh", async (req, res) => {
    try {
      const result = await refreshCapitalForBrokerConfig(storage, req.params.brokerConfigId);
      const snap = result.snapshot;
      const out = snap ? {
        ucc: snap.ucc,
        brokerConfigId: snap.brokerConfigId,
        brokerName: snap.brokerName,
        availableCapital: snap.availableCapital !== null && snap.availableCapital !== undefined ? Number(snap.availableCapital) : null,
        snapshotAt: snap.snapshotAt !== null && snap.snapshotAt !== undefined ? Number(snap.snapshotAt) : null,
      } : null;
      res.json({ refreshed: result.refreshed, reason: result.reason, snapshot: out });
    } catch (error) {
      console.error("[BROKER-ROUTES] Capital refresh failed:", error);
      res.status(500).json({ error: "Failed to refresh capital snapshot" });
    }
  });

  app.post("/api/broker-configs/:id/calculate-margins", async (req, res) => {
    try {
      const config = await storage.getBrokerConfig(req.params.id);
      if (!config || config.isArchived) return res.status(config ? 409 : 404).json({ error: config ? "Archived broker profiles cannot run margin operations" : "Broker config not found" });
      await calculatePlanMargins(storage, config, { skipPrimaryGuard: true });
      // #261: also refresh Available Funds so the frontend doesn't need a separate manual step
      const capitalResult = await refreshCapitalForBrokerConfig(storage, config.id);
      res.json({ success: true, capital: capitalResult.snapshot ?? null });
    } catch (error) {
      res.status(500).json({ error: "Failed to calculate margins" });
    }
  });

  app.post("/api/broker-configs/:id/test", async (req, res) => {
    try {
      const config = await storage.getBrokerConfig(req.params.id);
      if (!config || config.isArchived) {
        return res.status(config ? 409 : 404).json({ error: config ? "Archived broker profiles cannot be tested" : "Broker config not found" });
      }

      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const startTime = Date.now();

      let result: { success: boolean; message?: string; error?: string };

      if (config.brokerName === "paper_trade") {
        result = { success: true, message: "Paper Trade engine is ready — no external connection needed" };
      } else if (config.brokerName === "kotak_neo") {
        if (!config.consumerKey) {
          return res.status(400).json({ 
            success: false, 
            error: "Consumer Key (API Token) is required for Kotak Neo" 
          });
        }
        result = await EL.testConnectivity(config.consumerKey);
        const profile = getKotakApiProfileInfo(config.apiVersion);
        result = {
          ...result,
          message: `[${profile.label}] ${result.message || (result.success ? "Connection successful" : "Connection failed")}`,
        };
      } else if (config.brokerName === "binance") {
        const isTestnet = config.environment !== "prod";
        result = await testBinanceConnectivity(config.consumerKey || "", config.consumerSecret || "", isTestnet);
      } else {
        result = { success: false, message: "Broker not yet supported for live connectivity test" };
      }

      const responseTime = Date.now() - startTime;

      if (result.success || config.brokerName === "kotak_neo" || config.brokerName === "binance" || config.brokerName === "paper_trade") {
        const isAuthenticatedKotakSession =
          config.brokerName === "kotak_neo" &&
          config.isConnected &&
          !!config.accessToken &&
          !!config.sessionId;
        const updated = await storage.updateBrokerConfig(req.params.id, {
          isConnected: config.brokerName === "kotak_neo" ? isAuthenticatedKotakSession : result.success,
          lastConnected: config.brokerName !== "kotak_neo" && result.success ? now : config.lastConnected,
          connectionError: result.success ? null : result.error,
          lastTestTime: now,
          lastTestResult: result.success ? "success" : "failed",
          lastTestMessage: result.message || result.error || null,
          totalTests: (config.totalTests || 0) + 1,
          successfulTests: result.success ? (config.successfulTests || 0) + 1 : (config.successfulTests || 0),
          updatedAt: now,
        });

        await storage.createBrokerTestLog({
          brokerConfigId: req.params.id,
          status: result.success ? "success" : "failed",
          message: result.message || null,
          errorMessage: typeof result.error === 'object' ? JSON.stringify(result.error) : (result.error || null),
          responseTime,
          testedAt: now,
        });

        return res.json({ 
          success: result.success, 
          message: result.message,
          error: typeof result.error === 'object' ? JSON.stringify(result.error) : (result.error || null),
          config: toPublicBrokerConfig(updated) 
        });
      }

      const updated2 = await storage.updateBrokerConfig(req.params.id, {
        isConnected: false,
        connectionError: "Broker not yet supported for live connectivity test",
        lastTestTime: now,
        lastTestResult: "failed",
        lastTestMessage: "Broker not yet supported",
        totalTests: (config.totalTests || 0) + 1,
        updatedAt: now,
      });

      await storage.createBrokerTestLog({
        brokerConfigId: req.params.id,
        status: "failed",
        message: "Broker not yet supported",
        errorMessage: null,
        responseTime,
        testedAt: now,
      });

      res.json({ success: false, message: "Broker not yet supported", config: toPublicBrokerConfig(updated2) });
    } catch (error) {
      res.status(500).json({ error: "Connection test failed", details: error instanceof Error ? error.message : "Unknown error" });
    }
  });

  app.post("/api/broker-configs/:id/authenticate", async (req, res) => {
    try {
      const config = await storage.getBrokerConfig(req.params.id);
      if (!config || config.isArchived) {
        return res.status(config ? 409 : 404).json({ error: config ? "Archived broker profiles cannot authenticate" : "Broker config not found" });
      }

      const { totp } = req.body;
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

      if (config.brokerName === "paper_trade") {
        const updated = await storage.updateBrokerConfig(req.params.id, {
          isConnected: true,
          lastConnected: now,
          connectionError: null,
          totalLogins: (config.totalLogins || 0) + 1,
          successfulLogins: (config.successfulLogins || 0) + 1,
          updatedAt: now,
        });

        await storage.createBrokerSessionLog({
          brokerConfigId: req.params.id,
          status: "success",
          message: "Paper Trade engine activated — ready for simulated trading",
          loginAt: now,
        });

        return res.json({
          success: true,
          message: "Paper Trade engine activated",
          config: toPublicBrokerConfig(updated),
        });
      }

      if (config.brokerName === "binance") {
        if (!config.consumerKey || !config.consumerSecret) {
          return res.status(400).json({ 
            error: "API Key and Secret Key are required for Binance authentication" 
          });
        }

        const isTestnet = config.environment !== "prod";
        const result = await authenticateBinance({
          api_key: config.consumerKey,
          api_secret: config.consumerSecret,
          is_testnet: isTestnet,
        });

        const updated = await storage.updateBrokerConfig(req.params.id, {
          isConnected: result.success,
          lastConnected: result.success ? now : config.lastConnected,
          connectionError: result.success ? null : result.error,
          accessToken: result.accessToken || null,
          sessionId: result.sessionId || null,
          baseUrl: result.baseUrl || null,
          totalLogins: (config.totalLogins || 0) + 1,
          successfulLogins: result.success ? (config.successfulLogins || 0) + 1 : (config.successfulLogins || 0),
          failedLogins: result.success ? (config.failedLogins || 0) : (config.failedLogins || 0) + 1,
          updatedAt: now,
        });

        await storage.createBrokerSessionLog({
          brokerConfigId: req.params.id,
          status: result.success ? "success" : "failed",
          message: result.message || null,
          errorMessage: typeof result.error === 'object' ? JSON.stringify(result.error) : (result.error || null),
          totpUsed: null,
          accessToken: result.accessToken || null,
          sessionId: result.sessionId || null,
          baseUrl: result.baseUrl || null,
          sessionExpiry: null,
          loginAt: now,
        });

        return res.json({ 
          success: result.success, 
          message: result.message,
          error: typeof result.error === 'object' ? JSON.stringify(result.error) : (result.error || null),
          config: toPublicBrokerConfig(updated) 
        });
      }
      
      if (config.brokerName !== "kotak_neo") {
        return res.status(400).json({ error: "Authentication not yet supported for this broker" });
      }
      if (normalizeKotakApiVersion(config.apiVersion) === "v2_legacy" && await isLegacyV2Archived(storage)) {
        return res.status(409).json({ error: "Legacy v2 is archived. Restore Legacy v2 before attempting a Kotak login." });
      }

      if (!config.consumerKey || !config.mobileNumber || !config.ucc || !config.mpin) {
        return res.status(400).json({ 
          error: "Missing required credentials. Please configure Consumer Key, Mobile Number, UCC, and MPIN." 
        });
      }

      if (!totp) {
        return res.status(400).json({ error: "TOTP is required for authentication" });
      }

      const profile = getKotakApiProfileInfo(config.apiVersion);
      const result = await EL.authenticate(config, totp);
      if (normalizeKotakApiVersion(config.apiVersion) === "v2_legacy" && await isLegacyV2Archived(storage)) {
        return res.status(409).json({ error: "Legacy v2 was archived during login. Restore it before saving or using this Kotak session." });
      }

      let sessionExpiry: string | null = null;
      if (result.success && result.data?.sessionToken) {
        try {
          const parts = result.data.sessionToken.split('.');
          if (parts.length === 3) {
            const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
            if (payload.exp) {
              sessionExpiry = new Date(payload.exp * 1000).toISOString().replace('T', ' ').slice(0, 19);
            }
          }
        } catch {
        }
      }

      const updated = await storage.updateBrokerConfig(req.params.id, {
        isConnected: result.success,
        lastConnected: result.success ? now : config.lastConnected,
        connectionError: result.success ? null : result.error,
        accessToken: result.data?.sessionToken || null,
        sessionId: result.data?.sidSession || null,
        baseUrl: result.data?.baseUrl || null,
        feedUrl: result.data?.feedUrl?.trim() || null,
        dataCenter: result.data?.dataCenter?.trim() || null,
        viewToken: result.data?.viewToken || null,
        sidView: result.data?.sidView || null,
        lastTotpUsed: totp,
        lastTotpTime: now,
        totalLogins: (config.totalLogins || 0) + 1,
        successfulLogins: result.success ? (config.successfulLogins || 0) + 1 : (config.successfulLogins || 0),
        failedLogins: result.success ? (config.failedLogins || 0) : (config.failedLogins || 0) + 1,
        updatedAt: now,
      });

      console.info("[Kotak EL] Session fields persisted", JSON.stringify({
        feedUrlPresent: Boolean(updated?.feedUrl?.trim()),
        sessionIdPresent: Boolean(updated?.sessionId),
      }));

      if (result.success && updated) {
        hsiRefreshConfig(updated);
        const plans = updated.isPrimary
          ? await storage.getStrategyPlans()
          : await storage.getStrategyPlansByConfig(updated.id);
        configureNativeFeed(updated, storage, Array.from(new Set(plans
          .filter((plan) => plan.deploymentStatus === "active" || plan.deploymentStatus === "deployed" || plan.deploymentStatus === "paused")
          .map((plan) => plan.ticker)
          .filter((ticker): ticker is string => !!ticker))));
        console.log(`[WS] Refreshed native market feed and HSI config after successful login (${updated.brokerName})`);
      } else {
        stopNativeFeed(req.params.id);
      }

      await storage.createBrokerSessionLog({
        brokerConfigId: req.params.id,
        status: result.success ? "success" : "failed",
        message: `[${profile.label}] ${result.message || (result.success ? "Login successful" : "Login failed")}`,
        errorMessage: typeof result.error === 'object' ? JSON.stringify(result.error) : (result.error || null),
        totpUsed: totp ? "present" : null,
        accessToken: null,
        sessionId: null,
        baseUrl: result.data?.baseUrl || null,
        sessionExpiry,
        loginAt: now,
      });

      res.json({ 
        success: result.success, 
        message: `[${profile.label}] ${result.message || (result.success ? "Login successful" : "Login failed")}`,
        error: typeof result.error === 'object' ? JSON.stringify(result.error) : (result.error || null),
        sessionExpiry,
        config: toPublicBrokerConfig(updated) 
      });

      if (result.success && updated) {
        setImmediate(async () => {
          try {
            const { runScripMasterSync } = await import("../smc-kotak-neo-v3");
            const syncResult = await runScripMasterSync(storage, updated);
            console.log(`[BROKER-AUTH] Post-login scrip master sync: ${syncResult.success ? `${syncResult.synced} instruments synced` : syncResult.error}`);
          } catch (err: any) {
            console.error(`[BROKER-AUTH] Post-login scrip master sync error: ${err.message}`);
          }
        });
      }
    } catch (error) {
      res.status(500).json({ error: "Authentication failed", details: error instanceof Error ? error.message : "Unknown error" });
    }
  });

  app.get("/api/positions/:brokerConfigId", async (req, res) => {
    try {
      const { brokerConfigId } = req.params;
      const brokerConfig = await storage.getBrokerConfig(brokerConfigId);
      if (!brokerConfig || !brokerConfig.isConnected) {
        return res.status(400).json({ error: "Broker not connected or session expired" });
      }

      if (brokerConfig.brokerName === "binance") {
        const binanceSession = getBinanceSessionFromConfig(brokerConfig);
        if (!binanceSession) {
          return res.status(400).json({ error: "Binance API credentials missing" });
        }
        const result = await getBinancePositions(binanceSession);
        return res.json(result.success && result.data ? result.data : []);
      }

      const result = await EL.getPositions(brokerConfig);
      return res.json(result.success && result.data ? result.data : []);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch positions for broker config" });
    }
  });

  app.patch("/api/strategy-plans/:id/deployment", async (req, res): Promise<void> => {
    try {
      const { id } = req.params;
      const { deploymentStatus } = req.body;
      const validStatuses = ["draft", "deployed", "active", "paused", "squared_off", "closed", "archived"];
      if (!validStatuses.includes(deploymentStatus)) {
        res.status(400).json({ error: `Invalid deployment status. Must be one of: ${validStatuses.join(", ")}` });
        return;
      }
      const plan = await storage.getStrategyPlan(id);
      if (!plan) {
        res.status(404).json({ error: "Strategy plan not found" });
        return;
      }
      const allowedTransitions: Record<string, string[]> = {
        draft: ["deployed"],
        deployed: ["active", "closed"],
        active: ["paused", "squared_off", "closed"],
        paused: ["active", "squared_off", "closed"],
        squared_off: ["active", "closed"],
        closed: ["archived", "deployed"],
        archived: ["deployed"],
      };
      const currentStatus = plan.deploymentStatus || "draft";
      const allowed = allowedTransitions[currentStatus] || [];
      if (!allowed.includes(deploymentStatus)) {
        res.status(400).json({ error: `Cannot transition from '${currentStatus}' to '${deploymentStatus}'. Allowed: ${allowed.join(", ")}` });
        return;
      }
      if (deploymentStatus === "closed") {
        const actor = getUserFromRequest(req);
        if (!actor) {
          res.status(401).json({ error: "Authentication required to record a user-confirmed strategy close." });
          return;
        }
        if (!["customer", "team_member", "super_admin"].includes(actor.role)) {
          res.status(403).json({ error: "This account cannot close strategy trade records." });
          return;
        }
        if (actor.role === "customer") {
          const profile = plan.brokerConfigId ? await storage.getBrokerConfig(plan.brokerConfigId) : undefined;
          if (!profile || profile.ownerUserId !== actor.id) {
            res.status(403).json({ error: "Only the assigned broker-profile owner can confirm an external Square Off." });
            return;
          }
        }
        if (req.body.confirmExternalSquareOff !== true) {
          res.status(409).json({
            code: "EXTERNAL_SQUARE_OFF_CONFIRMATION_REQUIRED",
            error: "Confirm that all positions for this strategy were already squared off in the broker. AlgoApp will only close its local records and will not contact the broker or place an order.",
          });
          return;
        }
        const closed = await finalizeStrategyPlanAfterManualSquareOff(storage, id, currentStatus, actor.id);
        if (!closed) {
          res.status(409).json({ error: "The strategy state changed during close. Refresh and try again." });
          return;
        }
        tradingCache.invalidateOpenTrades(id);
        tradingCache.invalidatePlans(closed.plan.configId);
        res.json(closed.plan);
        return;
      }
      const updateData: Record<string, unknown> = { deploymentStatus, updatedAt: new Date().toISOString() };
      if (deploymentStatus === "squared_off") {
        const now = new Date().toISOString();
        let usedBroker = false;
        if (plan.brokerConfigId) {
          const brokerConfig = await storage.getBrokerConfig(plan.brokerConfigId);
          if (brokerConfig) {
            usedBroker = true;
            startPersistentSquareOff(storage, id, brokerConfig);
            console.log(`[ROUTE] Persistent square-off started for plan ${id}`);
          }
        }
        if (!usedBroker) {
          const openTrades = await storage.getOpenTradesByPlan(id);
          for (const trade of openTrades) {
            const entryPrice = trade.price || 0;
            const currentPrice = trade.ltp || entryPrice;
            const qty = trade.quantity || 1;
            const pnl = trade.action === "BUY"
              ? (currentPrice - entryPrice) * qty
              : (entryPrice - currentPrice) * qty;
            const roundedPnl = Math.round(pnl * 100) / 100;
            await storage.updateStrategyTrade(trade.id, {
              status: "closed",
              pnl: roundedPnl,
              ltp: currentPrice,
              exitPrice: currentPrice,
              exitAction: trade.action === "BUY" ? "SELL" : "BUY",
              exitedAt: now,
              updatedAt: now,
            });
            addProcessFlowLog({
              planId: id,
              planName: plan.name,
              signalType: "square_off",
              alert: "Square off all positions (paper)",
              resolvedAction: "CLOSE",
              blockType: "square_off",
              actionTaken: "squared_off",
              message: `Paper squared off trade: ${trade.tradingSymbol} qty=${trade.quantity} exitPrice=${currentPrice} pnl=${roundedPnl}`,
              broker: "paper_trade",
              ticker: trade.tradingSymbol || undefined,
              exchange: trade.exchange || undefined,
              price: currentPrice,
            });
          }
          tradingCache.invalidateOpenTrades(id);
        }
      }
      if (deploymentStatus === "active") {
        updateData.awaitingCleanEntry = true;
      }
      if (deploymentStatus === "deployed") {
        const parentConfig = await storage.getStrategyConfig(plan.configId);
        if (parentConfig) {
          updateData.deployedConfigVersion = parentConfig.configVersion || 1;
        }
      }
      if (req.body.brokerConfigId !== undefined && deploymentStatus === "deployed" && (currentStatus === "closed" || currentStatus === "archived")) {
        updateData.brokerConfigId = req.body.brokerConfigId;
      }
      if (req.body.lotMultiplier !== undefined) {
        const lm = Number(req.body.lotMultiplier);
        if (!isNaN(lm) && lm >= 1 && lm <= 10) updateData.lotMultiplier = Math.round(lm);
      }
      if (req.body.deployStoploss !== undefined) {
        const sl = Number(req.body.deployStoploss);
        if (!isNaN(sl) && sl >= 0) updateData.deployStoploss = sl;
      }
      if (req.body.deployProfitTarget !== undefined) {
        const pt = Number(req.body.deployProfitTarget);
        if (!isNaN(pt) && pt >= 0) updateData.deployProfitTarget = pt;
      }
      const updated = await storage.updateStrategyPlan(id, updateData as any);
      if (updated?.configId) tradingCache.invalidatePlans(updated.configId);
      res.json(updated);
    } catch (error) {
      res.status(500).json({ error: "Failed to update deployment status" });
    }
  });

  app.patch("/api/strategy-plans/:id/multiplier", async (req, res) => {
    try {
      const { id } = req.params;
      const lm = Number(req.body.lotMultiplier);
      if (isNaN(lm) || lm < 1 || lm > 10) {
        return res.status(400).json({ error: "lotMultiplier must be 1–10" });
      }
      const plan = await storage.getStrategyPlan(id);
      if (!plan) return res.status(404).json({ error: "Plan not found" });
      const updated = await storage.updateStrategyPlan(id, {
        lotMultiplier: Math.round(lm),
        updatedAt: new Date().toISOString(),
      });
      if (updated?.configId) tradingCache.invalidatePlans(updated.configId);
      res.json(updated);
    } catch {
      res.status(500).json({ error: "Failed to update lot multiplier" });
    }
  });

  app.get("/api/strategy-trades/:planId", async (req, res) => {
    try {
      const { planId } = req.params;
      const trades = await storage.getStrategyTradesByPlan(planId);
      res.json(trades);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch strategy trades" });
    }
  });

  app.post("/api/strategy-trades/:planId/:tradeId/recheck-kotak", async (req, res): Promise<void> => {
    try {
      const planId = String(req.params.planId);
      const tradeId = String(req.params.tradeId);
      const trade = await storage.getStrategyTrade(tradeId);
      if (!trade || trade.planId !== planId) {
        res.status(404).json({ error: "Unresolved strategy trade not found" });
        return;
      }
      if (!["unresolved", "pending_basket"].includes(trade.status)) {
        res.status(409).json({ error: "This trade is no longer unresolved; refresh the list." });
        return;
      }
      const plan = await storage.getStrategyPlan(planId);
      const brokerConfig = plan?.brokerConfigId ? await storage.getBrokerConfig(plan.brokerConfigId) : undefined;
      if (!brokerConfig || !plan || !plan.brokerConfigId) {
        res.status(404).json({ error: "The strategy's broker profile could not be found." });
        return;
      }
      const access = await getDashboardProfiles(req, storage);
      if (access.status !== "ok") {
        res.status(access.status === "unauthenticated" ? 401 : 403).json({ error: "Dashboard access is not allowed." });
        return;
      }
      if (brokerConfig.ownerUserId !== access.actor.id) {
        res.status(403).json({ error: "Only the exact broker-profile owner can request a recovery check." });
        return;
      }
      const result = await reconcileProfile(storage, brokerConfig, "manual_recheck", access.actor.id);
      const status = result.skippedReason
        ? "check_in_progress"
        : result.checked === 0
          ? "no_eligible_trades"
        : result.unresolved > 0
          ? "unresolved"
          : result.timedOut
            ? "auto_resolved_timeout"
            : "resolved";
      const message = status === "check_in_progress"
        ? `Broker profile check was not started: ${result.skippedReason}`
        : status === "no_eligible_trades"
        ? "No unresolved trade remained eligible for a broker check. Refresh the strategy and dashboard views."
        : status === "unresolved"
        ? "Broker reports were checked, but this trade remains unresolved."
        : status === "auto_resolved_timeout"
          ? "The unresolved timeout elapsed; broker state remains unverified."
          : "Broker reports were checked and no eligible unresolved trade remains.";
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ ...result, status, message });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      res.status(500).json({
        error: message || "Broker recovery check failed; the existing trade state was retained.",
      });
    }
  });

  app.post("/api/strategy-trades", async (req, res) => {
    try {
      const trade = await storage.createStrategyTrade({
        ...req.body,
        createdAt: new Date().toISOString(),
      });
      res.json(trade);
    } catch (error) {
      res.status(500).json({ error: "Failed to create strategy trade" });
    }
  });

  app.delete("/api/strategy-trades/:planId/clear", async (req, res): Promise<void> => {
    try {
      const planId = String(req.params.planId);
      const days = req.query.days;
      const unresolved = await storage.getUnresolvedTradesByPlan(planId);
      if (days && days !== "all") {
        const parsedDays = typeof days === "string" ? Number(days) : Number.NaN;
        if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
          res.status(400).json({ error: "days must be a positive integer or 'all'." });
          return;
        }
        const wouldDelete = unresolved.filter((trade) => unresolvedTradeWouldBeCleared(trade, parsedDays));
        if (wouldDelete.length > 0) {
          res.status(409).json({
            error: "Unresolved Kotak trades cannot be cleared until their broker outcomes are verified.",
            unresolvedCount: wouldDelete.length,
          });
          return;
        }
      } else if (unresolved.length > 0) {
        res.status(409).json({
          error: "Unresolved Kotak trades cannot be cleared until their broker outcomes are verified.",
          unresolvedCount: unresolved.length,
        });
        return;
      }
      let deletedCount: number;
      if (days && days !== "all") {
        deletedCount = await storage.deleteStrategyTradesByPlan(planId, Number(days));
      } else {
        deletedCount = await storage.deleteAllStrategyTradesByPlan(planId);
      }
      res.json({ success: true, deletedCount });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear strategy trades" });
    }
  });

  app.post("/api/trades/:tradeId/force-close", async (req, res) => {
    try {
      const { tradeId } = req.params;
      const trade = await storage.getStrategyTrade(tradeId);
      if (!trade) return res.status(404).json({ error: "Trade not found" });
      if (trade.status !== "close_failed") {
        return res.status(400).json({ error: "Trade is not in close_failed status" });
      }
      const now = new Date().toISOString();
      const exitAction = trade.action === "BUY" ? "SELL" : "BUY";
      const updated = await storage.updateStrategyTrade(tradeId, {
        status: "closed",
        pnl: 0,
        exitedAt: now,
        updatedAt: now,
        exitPrice: trade.ltp || trade.price || 0,
        exitAction,
      });
      tradingCache.invalidateOpenTrades(trade.planId);
      addProcessFlowLog({
        planId: trade.planId,
        planName: trade.planId,
        signalType: "manual",
        alert: "force_close",
        resolvedAction: "force_closed",
        blockType: trade.blockType || "unknown",
        actionTaken: "force_closed",
        message: `Manual operator force-close executed for ${trade.tradingSymbol}`,
        broker: "manual",
        ticker: trade.tradingSymbol || undefined,
      });
      return res.json(updated);
    } catch (error: any) {
      res.status(500).json({ error: "Failed to force-close trade" });
    }
  });

  app.get("/api/strategy-daily-pnl/:planId", async (req, res) => {
    try {
      const { planId } = req.params;
      const entries = await storage.getStrategyDailyPnl(planId);
      res.json(entries);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch daily P&L logs" });
    }
  });

  app.post("/api/strategy-daily-pnl", async (req, res) => {
    try {
      const entry = await storage.createStrategyDailyPnl({
        ...req.body,
        createdAt: new Date().toISOString(),
      });
      res.json(entry);
    } catch (error) {
      res.status(500).json({ error: "Failed to create daily P&L entry" });
    }
  });

  app.post("/api/strategy-daily-pnl/snapshot/:planId", async (req, res) => {
    try {
      const { planId } = req.params;
      const { totalPnl, openCount, closedCount } = req.body;
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

      const entries = await storage.getStrategyDailyPnl(planId);
      const todayEntry = entries.find(e => e.date === today);
      const previousDaysPnl = entries.filter(e => e.date !== today).reduce((s, e) => s + Number(e.dailyPnl || 0), 0);
      const cumulativePnl = previousDaysPnl + Number(totalPnl || 0);
      const tradesCount = (openCount || 0) + (closedCount || 0);

      if (todayEntry) {
        const updated = await storage.updateStrategyDailyPnl(todayEntry.id, {
          dailyPnl: totalPnl,
          cumulativePnl,
          openTrades: openCount,
          closedTrades: closedCount,
          tradesCount,
          status: "active",
        });
        res.json(updated);
      } else {
        const created = await storage.createStrategyDailyPnl({
          planId,
          date: today,
          dailyPnl: totalPnl,
          cumulativePnl,
          openTrades: openCount,
          closedTrades: closedCount,
          tradesCount,
          status: "active",
          createdAt: new Date().toISOString(),
        });
        res.json(created);
      }
    } catch (error) {
      res.status(500).json({ error: "Failed to snapshot daily P&L" });
    }
  });

  app.delete("/api/strategy-daily-pnl/:planId/clear", async (req, res) => {
    try {
      const { planId } = req.params;
      const { days } = req.query;
      let deleted = 0;
      if (days === "all") {
        deleted = await storage.deleteAllStrategyDailyPnlByPlan(planId);
      } else {
        const daysNum = parseInt(days as string, 10);
        if (isNaN(daysNum) || daysNum < 1) {
          return res.status(400).json({ error: "Invalid days parameter" });
        }
        deleted = await storage.deleteStrategyDailyPnlByPlan(planId, daysNum);
      }
      res.json({ deleted });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear daily P&L data" });
    }
  });

  app.get("/api/positions", async (req, res): Promise<void> => {
    try {
      const profile = await selectedDashboardProfile(req, res, storage);
      if (profile === undefined) return;
      if (!profile) {
        res.json([]);
        return;
      }
      if (!isConnectedKotakProfile(profile)) {
        res.status(503).json({ error: "This broker profile has no connected live positions source" });
        return;
      }
      const result = await EL.getPositions(profile);
      if (!result.success || !Array.isArray(result.data)) {
        res.status(502).json({ error: "Kotak positions could not be refreshed" });
        return;
      }
      res.setHeader("Cache-Control", "private, no-store");
      res.json((result.data as Record<string, unknown>[]).map(normalizeKotakPosition));
    } catch {
      res.status(500).json({ error: "Failed to fetch positions" });
    }
  });

  app.get("/api/orders", async (req, res): Promise<void> => {
    try {
      const profile = await selectedDashboardProfile(req, res, storage);
      if (profile === undefined) return;
      if (!profile) {
        res.json([]);
        return;
      }
      if (!isConnectedKotakProfile(profile)) {
        res.status(503).json({ error: "This broker profile has no connected live orders source" });
        return;
      }
      const result = await EL.getOrderBook(profile);
      if (!result.success || !Array.isArray(result.data)) {
        res.status(502).json({ error: "Kotak orders could not be refreshed" });
        return;
      }
      res.setHeader("Cache-Control", "private, no-store");
      res.json((result.data as Record<string, unknown>[]).map(normalizeKotakOrder));
    } catch {
      res.status(500).json({ error: "Failed to fetch orders" });
    }
  });

  app.get("/api/holdings", async (req, res): Promise<void> => {
    try {
      const profile = await selectedDashboardProfile(req, res, storage);
      if (profile === undefined) return;
      if (!profile) {
        res.json([]);
        return;
      }
      if (!isConnectedKotakProfile(profile)) {
        res.status(503).json({ error: "This broker profile has no connected live holdings source" });
        return;
      }
      const result = await EL.getHoldings(profile);
      if (result.sessionExpired) {
        await storage.updateBrokerConfig(profile.id, {
          accessToken: null,
          sessionId: null,
          baseUrl: null,
          isConnected: false,
        });
      }
      if (!result.success || !Array.isArray(result.data)) {
        res.status(result.sessionExpired ? 401 : 502).json({
          error: result.sessionExpired ? "Kotak session expired; reconnect this broker profile" : "Kotak holdings could not be refreshed",
        });
        return;
      }
      res.setHeader("Cache-Control", "private, no-store");
      res.json((result.data as Record<string, unknown>[]).map(normalizeKotakHolding));
    } catch {
      res.status(500).json({ error: "Failed to fetch holdings" });
    }
  });

  app.get("/api/portfolio-summary", async (req, res): Promise<void> => {
    try {
      const profile = await selectedDashboardProfile(req, res, storage);
      if (profile === undefined) return;
      if (!profile) {
        res.json({ totalValue: null, dayPnL: null, totalPnL: null, availableMargin: null });
        return;
      }
      if (!isConnectedKotakProfile(profile)) {
        res.status(503).json({ error: "This broker profile has no connected live portfolio source" });
        return;
      }
      const [limitsResult, holdingsResult] = await Promise.all([
        EL.getLimits(profile),
        EL.getHoldings(profile),
      ]);
      if (!limitsResult.success || !holdingsResult.success) {
        res.status(502).json({ error: "Kotak portfolio summary could not be refreshed" });
        return;
      }
      const holdingRows = Array.isArray(holdingsResult.data) ? holdingsResult.data as Record<string, unknown>[] : [];
      const normalizedHoldings = holdingRows.map(normalizeKotakHolding);
      const completeSum = (values: Array<number | null>): number | null =>
        values.length > 0 && values.every((value): value is number => value !== null)
          ? values.reduce((sum, value) => sum + value, 0)
          : null;
      const totalValue = completeSum(normalizedHoldings.map((holding) => holding.current_value));
      const totalPnL = completeSum(normalizedHoldings.map((holding) => holding.pnl));
      const dayPnL = completeSum(normalizedHoldings.map((holding) => holding.today_pnl));
      const limits = limitsResult.data as Record<string, unknown> | null;
      const availableMargin = limits
        ? firstFiniteNumber(limits.marginAvailable, limits.cash, limits.Net)
        : undefined;
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ totalValue, dayPnL, totalPnL, availableMargin: availableMargin ?? null });
    } catch {
      res.status(500).json({ error: "Failed to fetch portfolio summary" });
    }
  });

  app.get("/api/dashboard/live-trades", async (req, res): Promise<void> => {
    try {
      const profile = await selectedDashboardProfile(req, res, storage);
      if (profile === undefined) return;
      if (!profile) {
        res.json({ plans: [], tradesByPlanId: {} });
        return;
      }
      const plans = (await storage.getStrategyPlansByBrokerConfigId(profile.id))
        .filter((plan) => plan.brokerConfigId === profile.id);
      const tradeEntries = await Promise.all(plans.map(async (plan) => [
        plan.id,
        await storage.getStrategyTradesByPlan(plan.id),
      ] as const));
      const unresolvedTrades = tradeEntries.flatMap(([, trades]) =>
        trades.filter((trade) => ["unresolved", "pending_basket"].includes(trade.status)));
      const unresolvedTimeoutsByTradeId: Record<string, {
        episodeStartedAt: string;
        timeoutHours: number;
        deadlineAt: string;
        serverNow: string;
      }> = {};
      if (unresolvedTrades.length > 0) {
        const serverNow = new Date();
        let timeoutHours: number | undefined;
        try {
          const timeoutRow = await storage.getSetting(BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING);
          timeoutHours = resolveBrokerTradeUnresolvedAutoResolveTimeoutHours(timeoutRow?.value);
        } catch {
          // Deadline enrichment is optional to loading Live Trades. The UI
          // explicitly reports an unavailable deadline and leaves status
          // changes to the reconciliation runtime.
        }
        const configuredTimeoutHours = timeoutHours;
        if (configuredTimeoutHours !== undefined) {
          const timeoutWindows = await Promise.all(unresolvedTrades.map(async (trade) => {
            try {
              const window = await getUnresolvedTimeoutWindow(storage, trade, configuredTimeoutHours);
              return window ? [trade.id, {
                episodeStartedAt: window.episodeStartedAt.toISOString(),
                timeoutHours: window.timeoutHours,
                deadlineAt: window.deadlineAt.toISOString(),
                serverNow: serverNow.toISOString(),
              }] as const : null;
            } catch {
              return null;
            }
          }));
          for (const item of timeoutWindows) {
            if (item) unresolvedTimeoutsByTradeId[item[0]] = item[1];
          }
        }
      }
      const [attemptRowsByPlan, reconciliationEntries] = await Promise.all([
        Promise.all(plans.map(async (plan) => [plan.id, await storage.getOrderAttemptsByPlan(plan.id, 200)] as const)),
        Promise.all(plans.map(async (plan) => [plan.id, await storage.getReconciliationEventsByPlan(plan.id, 100)] as const)),
      ]);
      const [maxCloseRetrySetting, exitRetryIntervalSetting] = profile.ownerUserId === getUserFromRequest(req)?.id
        ? await Promise.all([
            storage.getSetting("max_close_retry_count"),
            storage.getSetting("squareoff_retry_interval_ms"),
          ])
        : [undefined, undefined];
      const maxCloseRetryCount = Number(maxCloseRetrySetting?.value ?? "0");
      const exitRetryIntervalMs = Number(exitRetryIntervalSetting?.value);
      const attempts = attemptRowsByPlan.flatMap(([, rows]) => rows);
      const basketIds = [...new Set(attempts.map((attempt) => attempt.basketId))];
      const baskets = await Promise.all(basketIds.map((basketId) => storage.getExecutionBasketById(basketId)));
      const basketRefs = new Map(baskets.filter((basket) => basket !== undefined).map((basket) => [basket.id, basket.basketRef]));
      const attemptEntries = attemptRowsByPlan.map(([planId, rows]) => [
        planId,
        rows.map((attempt) => ({
          ...attempt,
          basketRef: basketRefs.get(attempt.basketId) ?? null,
        })),
      ] as const);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        plans,
        tradesByPlanId: Object.fromEntries(tradeEntries),
        orderAttemptsByPlanId: Object.fromEntries(attemptEntries),
        reconciliationEventsByPlanId: Object.fromEntries(reconciliationEntries),
        unresolvedTimeoutsByTradeId,
        canManuallyRecover: profile.ownerUserId === getUserFromRequest(req)?.id,
        exitRetryPolicy: profile.ownerUserId === getUserFromRequest(req)?.id
          ? {
              maxRetries: Number.isInteger(maxCloseRetryCount) && maxCloseRetryCount >= 0 ? maxCloseRetryCount : null,
              intervalMs: Number.isInteger(exitRetryIntervalMs) && exitRetryIntervalMs >= 0 ? exitRetryIntervalMs : null,
            }
          : null,
      });
    } catch {
      res.status(500).json({ error: "Failed to fetch profile trades" });
    }
  });

  app.post("/api/dashboard/trade-reconciliation/recheck", async (req, res): Promise<void> => {
    const parsed = z.object({
      brokerConfigId: z.string().trim().min(1).max(36),
      planId: z.string().trim().min(1).max(36),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Select a broker profile and strategy to recheck." });
      return;
    }
    const access = await getDashboardProfiles(req, storage);
    if (access.status !== "ok") {
      res.status(access.status === "unauthenticated" ? 401 : 403).json({ error: "Dashboard access is not allowed." });
      return;
    }
    const profile = access.profiles.find((item) => item.id === parsed.data.brokerConfigId);
    if (!profile) {
      res.status(404).json({ error: "Broker profile not found." });
      return;
    }
    if (profile.ownerUserId !== access.actor.id) {
      res.status(403).json({ error: "Only the exact broker-profile owner can request recovery checks." });
      return;
    }
    const plan = await storage.getStrategyPlan(parsed.data.planId);
    if (!plan || plan.brokerConfigId !== profile.id) {
      res.status(404).json({ error: "Strategy was not found for this broker profile." });
      return;
    }
    const result = await reconcileProfile(storage, profile, "manual_recheck", access.actor.id);
    const status = result.skippedReason
      ? "check_in_progress"
      : result.checked === 0
        ? "no_eligible_trades"
      : result.unresolved > 0
        ? "unresolved"
        : result.timedOut
          ? "auto_resolved_timeout"
          : "resolved";
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      ...result,
      status,
      message: status === "check_in_progress"
        ? `Broker profile check was not started: ${result.skippedReason}`
        : status === "no_eligible_trades"
        ? "No unresolved trade remained eligible for a broker check."
        : status === "unresolved"
        ? "Broker reports were checked, but one or more trades remain unresolved."
        : status === "auto_resolved_timeout"
          ? "The unresolved timeout elapsed; broker state remains unverified."
          : "Broker reports were checked; refresh the strategy and dashboard views.",
    });
  });

  app.post("/api/dashboard/trade-reconciliation/manual-review", async (req, res): Promise<void> => {
    const parsed = z.object({
      brokerConfigId: z.string().trim().min(1).max(36),
      planId: z.string().trim().min(1).max(36),
      tradeId: z.string().trim().min(1).max(36),
      outcome: z.enum(["confirmed_open", "broker_flat", "confirmed_rejected", "confirmed_cancelled", "unresolved"]),
      observedAt: z.string().datetime(),
      evidenceSource: z.string().trim().min(3).max(120),
      evidenceSummary: z.string().trim().min(10).max(1200),
      brokerOrderId: z.string().trim().max(100).nullable(),
      tradingSymbol: z.string().trim().min(1).max(100),
      exchange: z.string().trim().min(1).max(30),
      productType: z.string().trim().min(1).max(30),
      quantity: z.number().int(),
      averagePrice: z.number().positive().nullable(),
      brokerOrderStatus: z.string().trim().max(60).nullable(),
      matchingWorkingOrderCount: z.number().int().min(0),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Provide the checked time, exact contract, outcome, and evidence summary." });
      return;
    }
    const access = await getDashboardProfiles(req, storage);
    if (access.status !== "ok") {
      res.status(access.status === "unauthenticated" ? 401 : 403).json({ error: "Dashboard access is not allowed." });
      return;
    }
    const profile = access.profiles.find((item) => item.id === parsed.data.brokerConfigId);
    if (!profile) {
      res.status(404).json({ error: "Broker profile not found." });
      return;
    }
    if (profile.ownerUserId !== access.actor.id) {
      res.status(403).json({ error: "Only the exact broker-profile owner can record manual evidence." });
      return;
    }
    const plan = await storage.getStrategyPlan(parsed.data.planId);
    const trade = await storage.getStrategyTrade(parsed.data.tradeId);
    if (!plan || !trade || plan.brokerConfigId !== profile.id || trade.planId !== plan.id) {
      res.status(404).json({ error: "Unresolved trade was not found for this broker profile." });
      return;
    }
    try {
      await recordManualTradeReview(storage, {
        ...parsed.data,
        profile,
        plan,
        trade,
        actorUserId: access.actor.id,
        observedAt: new Date(parsed.data.observedAt),
      });
      const attempts = (await storage.getOrderAttemptsByPlan(plan.id, 1000))
        .filter((attempt) => attempt.tradeId === trade.id)
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
      const latestAttempt = attempts[0];
      const confirmedExitFailure = ["confirmed_rejected", "confirmed_cancelled"].includes(parsed.data.outcome)
        && latestAttempt
        && ["SE", "SO"].includes(latestAttempt.purpose);
      const confirmedOpenWithRecordedExit = parsed.data.outcome === "confirmed_open"
        && attempts.some((attempt) => ["SE", "SO"].includes(attempt.purpose));
      let exitRetryQueued = false;
      if (confirmedExitFailure || confirmedOpenWithRecordedExit) {
        const freshCheck = await reconcileProfile(storage, profile, "manual_recheck", access.actor.id);
        if (freshCheck.retryEligibleTradeIds?.includes(trade.id)) {
          startPersistentExit(storage, plan.id, trade.blockType, profile);
          exitRetryQueued = true;
        }
      }
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ success: true, exitRetryQueued });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Manual evidence could not be recorded." });
    }
  });

  app.get("/api/broker-configs/:id/test-logs", async (req, res) => {
    try {
      const logs = await storage.getBrokerTestLogs(req.params.id);
      res.json(logs);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch test logs" });
    }
  });

  app.delete("/api/broker-configs/:id/test-logs", async (req, res) => {
    try {
      let days: number | undefined;
      if (req.query.days) {
        days = parseInt(req.query.days as string);
        if (!Number.isFinite(days) || days <= 0) {
          return res.status(400).json({ error: "Invalid days parameter" });
        }
      }
      const deletedCount = await storage.deleteBrokerTestLogs(req.params.id, days);
      res.json({ success: true, deletedCount });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear test logs" });
    }
  });

  app.get("/api/broker-configs/:id/session-logs", async (req, res) => {
    try {
      const logs = await storage.getBrokerSessionLogs(req.params.id);
      res.json(logs.map((log) => ({
        ...log,
        totpUsed: log.totpUsed ? "present" : null,
        accessToken: null,
        sessionId: null,
      })));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch session logs" });
    }
  });

  app.delete("/api/broker-configs/:id/session-logs", async (req, res) => {
    try {
      let days: number | undefined;
      if (req.query.days) {
        days = parseInt(req.query.days as string);
        if (!Number.isFinite(days) || days <= 0) {
          return res.status(400).json({ error: "Invalid days parameter" });
        }
      }
      const deletedCount = await storage.deleteBrokerSessionLogs(req.params.id, days);
      res.json({ success: true, deletedCount });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear session logs" });
    }
  });

  app.get("/api/broker-session-status", async (req, res): Promise<void> => {
    try {
      const profile = await selectedDashboardProfile(req, res, storage);
      if (profile === undefined) return;
      if (!profile) {
        res.json({ isAuthenticated: false, broker: null, connectedBrokers: [] });
        return;
      }
      const connected = isConnectedKotakProfile(profile);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        isAuthenticated: connected,
        broker: connected ? profile.brokerName : null,
        connectedBrokers: connected
          ? [{ id: profile.id, broker: profile.brokerName, name: profile.name, environment: profile.environment }]
          : [],
      });
    } catch {
      res.status(500).json({ error: "Failed to fetch broker session status" });
    }
  });

  const scripSyncInProgress = new Set<string>();

  app.get("/api/te/readiness/:brokerConfigId", async (req, res) => {
    try {
      const { brokerConfigId } = req.params;
      const brokerConfig = await storage.getBrokerConfig(brokerConfigId);
      if (!brokerConfig) {
        return res.status(404).json({ ready: false, instrumentCount: 0, error: "Broker config not found", stale: false, lastUpdated: null, syncing: false, isRecovering: false, recoveryAttempt: 0 });
      }

      if (brokerConfig.brokerName !== "kotak_neo") {
        return res.json({ ready: true, instrumentCount: 0, error: null, stale: false, lastUpdated: null, syncing: false, isRecovering: false, recoveryAttempt: 0 });
      }

      const instrumentConfigs = await storage.getInstrumentConfigs();
      const nfoConfigs = instrumentConfigs.filter(ic => ic.exchange === "NFO");

      if (nfoConfigs.length === 0) {
        const syncing = scripSyncInProgress.has(brokerConfigId);
        if (!syncing && brokerConfig.isConnected && brokerConfig.accessToken) {
          scripSyncInProgress.add(brokerConfigId);
          setImmediate(async () => {
            try {
              const { runScripMasterSync } = await import("../smc-kotak-neo-v3");
              const result = await runScripMasterSync(storage, brokerConfig);
              console.log(`[TE-READINESS] Auto-sync (no data): ${result.success ? `${result.synced} instruments` : result.error}`);
            } catch (err: any) {
              console.error(`[TE-READINESS] Auto-sync error: ${err.message}`);
            } finally {
              scripSyncInProgress.delete(brokerConfigId);
            }
          });
        }
        const recoveryStatus0 = getScripSyncStatus(brokerConfigId);
        return res.json({
          ready: false,
          instrumentCount: 0,
          error: syncing ? "Syncing scrip master..." : "Scrip master file not downloaded — login with TOTP to sync",
          stale: false,
          lastUpdated: null,
          syncing: syncing || scripSyncInProgress.has(brokerConfigId),
          isRecovering: recoveryStatus0.isRecovering,
          recoveryAttempt: recoveryStatus0.recoveryAttempt,
        });
      }

      const lastUpdated = nfoConfigs.reduce((latest, ic) => {
        const d = ic.updatedAt ? new Date(ic.updatedAt).getTime() : 0;
        return d > latest ? d : latest;
      }, 0);

      const toISTDate = (date: Date) => {
        const istOffset = 5.5 * 60 * 60 * 1000;
        const istTime = new Date(date.getTime() + istOffset);
        return istTime.toISOString().slice(0, 10);
      };
      const todayIST = toISTDate(new Date());
      const lastUpdatedDateIST = lastUpdated > 0 ? toISTDate(new Date(lastUpdated)) : null;

      const stale = lastUpdatedDateIST !== todayIST;
      const syncing = scripSyncInProgress.has(brokerConfigId);

      if (stale && !syncing && brokerConfig.isConnected && brokerConfig.accessToken) {
        scripSyncInProgress.add(brokerConfigId);
        setImmediate(async () => {
          try {
            const { runScripMasterSync } = await import("../smc-kotak-neo-v3");
            const result = await runScripMasterSync(storage, brokerConfig);
            console.log(`[TE-READINESS] Auto-sync (stale data): ${result.success ? `${result.synced} instruments` : result.error}`);
          } catch (err: any) {
            console.error(`[TE-READINESS] Auto-sync error: ${err.message}`);
          } finally {
            scripSyncInProgress.delete(brokerConfigId);
          }
        });
      }

      const recoveryStatus = getScripSyncStatus(brokerConfigId);
      return res.json({
        ready: true,
        instrumentCount: nfoConfigs.length,
        error: null,
        stale,
        lastUpdated: lastUpdated > 0 ? new Date(lastUpdated).toISOString() : null,
        syncing: syncing || scripSyncInProgress.has(brokerConfigId),
        isRecovering: recoveryStatus.isRecovering,
        recoveryAttempt: recoveryStatus.recoveryAttempt,
      });
    } catch (error) {
      res.status(500).json({ ready: false, instrumentCount: 0, error: "Failed to check trade readiness", stale: false, lastUpdated: null, syncing: false, isRecovering: false, recoveryAttempt: 0 });
    }
  });

  const KOTAK_ERROR_CODES: Record<string, string> = {
    "1005": "Internal Error",
    "1006": "Invalid Exchange",
    "1007": "Invalid Symbol",
    "1009": "Invalid Quantity",
    "1004": "Insufficient Balance",
    "400": "Bad Request Format",
    "401": "Session Expired / Unauthorized",
    "424": "Dependency Failure",
  };

  function enrichErrorMessage(msg: string | null): string {
    if (!msg) return "";
    const codeMatch = msg.match(/\b(1004|1005|1006|1007|1009|400|401|424)\b/);
    if (codeMatch && KOTAK_ERROR_CODES[codeMatch[1]]) {
      return `${msg} [Kotak: ${KOTAK_ERROR_CODES[codeMatch[1]]}]`;
    }
    return msg;
  }

  app.get("/api/error-logs", async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
      const category = (req.query.category as string) || "all";

      type ErrorLogEntry = {
        id: string;
        timestamp: string;
        source: string;
        category: string;
        message: string;
        details: string;
      };

      const errors: ErrorLogEntry[] = [];

      if (category === "all" || category === "webhook") {
        const webhookErrors = await db.select()
          .from(webhookStatusLogs)
          .where(eq(webhookStatusLogs.status, "failed"))
          .orderBy(desc(webhookStatusLogs.testedAt))
          .limit(limit);

        for (const log of webhookErrors) {
          errors.push({
            id: `wh-${log.id}`,
            timestamp: log.testedAt,
            source: `Webhook ${log.webhookId?.slice(0, 8) || "unknown"}`,
            category: "webhook",
            message: enrichErrorMessage(log.errorMessage || log.responseMessage || "Webhook test failed"),
            details: [
              log.statusCode ? `HTTP ${log.statusCode}` : null,
              log.responseTime ? `${log.responseTime}ms` : null,
              log.responseMessage,
            ].filter(Boolean).join(" | "),
          });
        }
      }

      if (category === "all" || category === "broker_test") {
        const testErrors = await db.select()
          .from(brokerTestLogs)
          .where(eq(brokerTestLogs.status, "failed"))
          .orderBy(desc(brokerTestLogs.testedAt))
          .limit(limit);

        for (const log of testErrors) {
          errors.push({
            id: `bt-${log.id}`,
            timestamp: log.testedAt,
            source: `Broker Test ${log.brokerConfigId?.slice(0, 8) || "unknown"}`,
            category: "broker_test",
            message: enrichErrorMessage(log.errorMessage || log.message || "Connection test failed"),
            details: [
              log.responseTime ? `${log.responseTime}ms` : null,
              log.message,
            ].filter(Boolean).join(" | "),
          });
        }
      }

      if (category === "all" || category === "broker_session") {
        const sessionErrors = await db.select()
          .from(brokerSessionLogs)
          .where(eq(brokerSessionLogs.status, "failed"))
          .orderBy(desc(brokerSessionLogs.loginAt))
          .limit(limit);

        for (const log of sessionErrors) {
          errors.push({
            id: `bs-${log.id}`,
            timestamp: log.loginAt,
            source: `Session ${log.brokerConfigId?.slice(0, 8) || "unknown"}`,
            category: "broker_session",
            message: enrichErrorMessage(log.errorMessage || log.message || "Authentication failed"),
            details: [
              log.totpUsed ? `TOTP: ****` : null,
              log.message,
            ].filter(Boolean).join(" | "),
          });
        }
      }

      errors.sort((a, b) => {
        const da = new Date(a.timestamp).getTime() || 0;
        const db2 = new Date(b.timestamp).getTime() || 0;
        return db2 - da;
      });

      res.json({
        errors: errors.slice(0, limit),
        total: errors.length,
        kotakErrorCodes: KOTAK_ERROR_CODES,
      });
    } catch (error) {
      console.error("[ERROR-LOGS] Failed to fetch error logs:", error);
      res.status(500).json({ error: "Failed to fetch error logs" });
    }
  });

  app.get("/api/process-flow-logs", async (_req, res) => {
    const planId = _req.query.planId as string | undefined;
    const limit = parseInt(_req.query.limit as string) || 100;
    const [{ entries, totalCount }, plans] = await Promise.all([
      getProcessFlowLogs(planId || undefined, limit),
      getProcessFlowPlans(),
    ]);
    res.json({ logs: entries, plans, total: totalCount });
  });

  app.get("/api/process-flow-logs/:planId", async (req, res) => {
    const limit = parseInt(req.query.limit as string) || 100;
    const [{ entries, totalCount }, plans] = await Promise.all([
      getProcessFlowLogs(req.params.planId, limit),
      getProcessFlowPlans(),
    ]);
    res.json({ logs: entries, plans, total: totalCount });
  });

  app.get("/api/broker/kotak/scrip-status", async (req, res) => {
    const nowIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const todayIST = `${nowIST.getUTCFullYear()}-${String(nowIST.getUTCMonth() + 1).padStart(2, "0")}-${String(nowIST.getUTCDate()).padStart(2, "0")}`;
    const isStale = scripMasterSyncStatus.lastSyncDateIST !== todayIST;
    const intradaySetting = await storage.getSetting("scrip_master_intraday_interval_mins");
    const intradayIntervalMins = parseInt(intradaySetting?.value || "0", 10) || 0;
    res.json({ ...scripMasterSyncStatus, isStale, todayIST, intradayIntervalMins });
  });

  app.post("/api/broker-configs/:id/sync-scrip-master", async (req, res) => {
    try {
      const brokerConfig = await storage.getBrokerConfig(req.params.id);
      if (!brokerConfig) return res.status(404).json({ error: "Broker config not found" });
      if (brokerConfig.brokerName !== "kotak_neo") {
        return res.status(400).json({ error: "Scrip master sync is only available for Kotak Neo brokers" });
      }
      const { runScripMasterSync } = await import("../smc-kotak-neo-v3");
      const result = await runScripMasterSync(storage, brokerConfig);
      if (!result.success) {
        return res.status(500).json({ error: result.error });
      }
      return res.json({ success: true, synced: result.synced });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || String(err) });
    }
  });

  app.get("/api/broker-configs/:id/scrip-master-download", async (req, res) => {
    try {
      const brokerConfig = await storage.getBrokerConfig(req.params.id);
      if (!brokerConfig) return res.status(404).json({ error: "Broker config not found" });
      if (brokerConfig.brokerName !== "kotak_neo") {
        return res.status(400).json({ error: "Scrip master download is only available for Kotak Neo brokers" });
      }
      if (!brokerConfig.consumerKey) {
        return res.status(401).json({ error: "Consumer key not configured for this broker." });
      }

      const now = new Date();
      const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const filename = `scrip_master_nfo_${dateStr}.csv`;

      const filePath = path.resolve(process.cwd(), filename);

      if (!fs.existsSync(filePath)) {
        console.warn(`[BROKER] NFO CSV not on disk — scrip master sync not yet complete`);
        return res.status(503).json({ error: "Scrip master file not ready — auto-sync runs at startup. Please wait a moment and retry." });
      }

      console.log(`[BROKER] Streaming NFO scrip master CSV from disk (gzip): ${filePath}`);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Encoding", "gzip");

      const fileStream = fs.createReadStream(filePath);
      const gzip = zlib.createGzip();

      fileStream.on("error", (err) => {
        console.error("[BROKER] Stream error:", err);
        if (!res.headersSent) res.status(500).json({ error: "Failed to stream scrip master file." });
      });

      fileStream.pipe(gzip).pipe(res);
    } catch (error: any) {
      console.error(`[BROKER] Scrip master download error:`, error.message);
      res.status(500).json({ error: error.message || "Scrip master download failed" });
    }
  });

  // ── TSL Price-Update Endpoint ─────────────────────────────────────────────
  // External WebSocket Scout pushes live LTP ticks here; calls processTick()
  // and stamps the last-WS-tick timestamp so the 15s flush suppresses stale warnings.
  const priceUpdateSchema = z.object({
    symbol: z.string().min(1),
    ltp: z.number(),
  });

  app.post("/api/price-update", (req, res) => {
    const parsed = priceUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid body — expected { symbol: string, ltp: number }" });
    }
    const { symbol, ltp } = parsed.data;
    processTick(symbol, ltp);
    updateLastWsTick();
    res.json({ ok: true });
  });
}

async function selectedDashboardProfile(
  req: Parameters<typeof resolveDashboardProfile>[0],
  res: Parameters<typeof sendDashboardAccessError>[0],
  storage: IStorage,
): Promise<BrokerConfig | null | undefined> {
  const result = await resolveDashboardProfile(req, storage);
  if (result.status === "ok") return result.profile;
  if (result.status === "no-profile") return null;
  sendDashboardAccessError(res, result);
  return undefined;
}

function isConnectedKotakProfile(profile: BrokerConfig): boolean {
  return profile.brokerName === "kotak_neo" &&
    profile.isConnected &&
    Boolean(profile.accessToken && profile.sessionId && profile.baseUrl);
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
