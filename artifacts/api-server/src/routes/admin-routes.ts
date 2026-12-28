import type { Express } from "express";
import { isIP } from "node:net";
import type { IStorage } from "../storage";
import { sendEmail } from "../services/email";
import { rescheduleScripMasterSync } from "../scrip-sync-scheduler";
import { insertErrorRoutingSchema } from "@workspace/db";
import { z } from "zod/v4";
import { requireSuperAdmin } from "./helpers";
import { resetTradingHaltCache } from "./webhook-routes";
import {
  getHsiStatus,
  getHsiStatuses,
  getHsiHistory,
  getHsiHistories,
  forceReconnect as forceHsiReconnect,
} from "../hsi-kotak-neo";
import {
  getHsmStatus,
  getHsmStatuses,
  getHsmHistory,
  getHsmHistories,
  forceReconnect as forceHsmReconnect,
} from "../hsm-kotak-neo-v3";
import { isKotakApiVersion } from "../kotak-api-adapter";
import { runProbe, runProbeForBoth, getLastProbeResults } from "../kotak-probe";
import {
  isLegacyV2Archived,
  LEGACY_V2_ARCHIVED_SETTING,
  LEGACY_V2_HISTORY_SETTING,
  mergeLegacyV2ArchiveHistory,
  readLegacyV2ArchiveHistory,
} from "../kotak-legacy-v2-archive";
import {
  APP_MANAGED_KEY_NAMES,
  decryptAppManagedKey,
  getAppManagedKeyStatuses,
  isAppManagedKeySettingName,
  saveAppManagedKeys,
  type AppManagedKeyName,
} from "../key-settings";
import {
  validateMarketQuoteRetrySetting,
  validateScripMasterFallbackRetrySetting,
} from "../kotak-market-price";
import { startNativeFeed } from "../kotak-native-feed";
import { sanitizeTradeFailureMessage } from "../webhook-trade-audit";
import {
  BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING,
  parseBrokerReconciliationEvidenceMaxAgeSeconds,
  parseBrokerTradeUnresolvedAutoResolveTimeoutHours,
} from "../broker-reconciliation-settings";

const errorRouteInput = insertErrorRoutingSchema.extend({
  errorPattern: z.string().trim().max(500),
  operationScope: z.enum(["place_order", "modify_order", "cancel_order", "any"]).optional(),
  sourceScope: z.enum(["rest", "hsi", "either"]).optional(),
  kotakCode: z.string().trim().max(100).nullable().optional(),
  priority: z.number().int().min(0).max(100000).optional(),
  actionType: z.enum(["stop_retry_unresolved", "system_halt", "cancel_plan", "ignore", "terminal_close"]).optional(),
  description: z.string().max(1000).nullable().optional(),
}).strict();

export function registerAdminRoutes(app: Express, storage: IStorage) {
  app.get("/api/settings/key-settings", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    try {
      res.json({ settings: await getAppManagedKeyStatuses(storage) });
    } catch {
      res.status(500).json({ error: "Failed to read Key Settings status" });
    }
  });

  app.post("/api/settings/key-settings/reveal-all", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;

    res.setHeader("Cache-Control", "no-store, no-cache, private, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    try {
      const values: Partial<Record<AppManagedKeyName, string>> = {};
      const invalidKeys: AppManagedKeyName[] = [];
      for (const keyName of APP_MANAGED_KEY_NAMES) {
        const stored = await storage.getKeySetting(keyName);
        if (!stored?.encryptedValue) continue;
        try {
          values[keyName] = decryptAppManagedKey(keyName, stored.encryptedValue);
        } catch {
          invalidKeys.push(keyName);
        }
      }
      res.json({ values, invalidKeys });
    } catch {
      res.status(500).json({ error: "Unable to load Key Settings values" });
    }
  });

  app.post("/api/settings/key-settings", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;

    const allowedKeys = new Set<string>(APP_MANAGED_KEY_NAMES);
    const body = req.body;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => !allowedKeys.has(key)) ||
      Object.values(body).some((value) => typeof value !== "string" || value.length > 4096)
    ) {
      res.status(400).json({ error: "Invalid Key Settings payload" });
      return;
    }

    const updates = body as Partial<Record<AppManagedKeyName, string>>;
    const changedKeys = APP_MANAGED_KEY_NAMES.filter(
      (keyName) => typeof updates[keyName] === "string" && updates[keyName]!.trim() !== "",
    );
    if (changedKeys.length === 0) {
      res.status(400).json({ error: "Enter at least one new value to save" });
      return;
    }

    const relayUrl = updates.RELAY_TARGET_URL?.trim();
    if (relayUrl) {
      try {
        const parsedUrl = new URL(relayUrl);
        if (!["http:", "https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
          throw new Error("invalid relay URL");
        }
      } catch {
        res.status(400).json({ error: "Relay URL must be a valid HTTP or HTTPS URL without embedded credentials" });
        return;
      }
    }

    const relayPublicIp = updates.RELAY_PUBLIC_IP?.trim();
    if (relayPublicIp && isIP(relayPublicIp) !== 4) {
      res.status(400).json({ error: "Relay Public IP must be a valid IPv4 address" });
      return;
    }

    try {
      await saveAppManagedKeys(storage, updates);
      if (changedKeys.some((keyName) => keyName === "RELAY_TARGET_URL" || keyName === "RELAY_SECRET_KEY")) {
        startNativeFeed(storage).catch(() => {
          console.warn("[SFEED] Failed to refresh relay connections after Key Settings changed");
        });
      }
      res.json({
        settings: await getAppManagedKeyStatuses(storage),
        restartRequired: changedKeys.some((keyName) => keyName !== "RELAY_PUBLIC_IP"),
      });
    } catch {
      res.status(500).json({ error: "Failed to save Key Settings" });
    }
  });

  app.get("/api/settings/mail", async (req, res) => {
    try {
      const apiKey = process.env.MAILJET_API_KEY || "";
      const secretKey = process.env.MAILJET_SECRET_KEY || "";
      
      const cleanApiKey = apiKey.trim().replace(/[^a-f0-9]/gi, '');
      const cleanSecretKey = secretKey.trim().replace(/[^a-f0-9]/gi, '');
      
      res.json({
        apiKeyConfigured: !!apiKey,
        apiKeyLength: cleanApiKey.length,
        apiKeyRawLength: apiKey.length,
        secretKeyConfigured: !!secretKey,
        secretKeyLength: cleanSecretKey.length,
        secretKeyRawLength: secretKey.length,
        fromEmail: "algoapp@mentorsworld.org",
        fromName: "AlgoTrading Platform",
      });
    } catch (error: any) {
      console.error("Error getting mail settings:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/test-email", async (req, res) => {
    try {
      const to = req.body?.to || "webadmin@mentorsworld.org";
      
      console.log(`Testing email to: ${to}`);
      console.log(`MAILJET_API_KEY exists: ${!!process.env.MAILJET_API_KEY}`);
      console.log(`MAILJET_SECRET_KEY exists: ${!!process.env.MAILJET_SECRET_KEY}`);
      
      const success = await sendEmail({
        to,
        subject: "AlgoTrading Platform - Email Test",
        textContent: "This is a test email from AlgoTrading Platform. If you received this, the Mailjet SMTP configuration is working correctly.",
        htmlContent: `
          <div style="font-family: Arial, sans-serif; padding: 20px;">
            <h2 style="color: #10b981;">Email Test Successful!</h2>
            <p>This is a test email from <strong>AlgoTrading Platform</strong>.</p>
            <p>If you received this, the Mailjet SMTP configuration is working correctly.</p>
            <p style="color: #666; font-size: 12px;">Sent at: ${new Date().toISOString()}</p>
          </div>
        `,
      });
      
      if (success) {
        res.json({ success: true, message: `Test email sent successfully to ${to}` });
      } else {
        res.status(500).json({ success: false, message: "Failed to send test email - check server logs" });
      }
    } catch (error: any) {
      console.error("Test email error:", error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get("/api/settings/:key", async (req, res) => {
    try {
      if (req.params.key === BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING && !requireSuperAdmin(req, res)) return;
      if (isAppManagedKeySettingName(req.params.key)) {
        res.status(404).json({ error: "Setting not found" });
        return;
      }
      const setting = await storage.getSetting(req.params.key);
      res.json(setting || { key: req.params.key, value: null });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch setting" });
    }
  });

  // Register the bodyless action before the generic POST /api/settings/:key
  // route, which otherwise matches this path first.
  app.post("/api/settings/resume-trading", async (req, res) => {
    try {
      await storage.setSetting("trading_halted", "false");
      resetTradingHaltCache();
      res.json({ success: true, message: "Trading Resumed" });
    } catch (error) {
      res.status(500).json({ error: "Failed to resume trading" });
    }
  });

  app.post("/api/settings/:key", async (req, res) => {
    try {
      if (req.params.key === BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING && !requireSuperAdmin(req, res)) return;
      if (isAppManagedKeySettingName(req.params.key)) {
        res.status(404).json({ error: "Setting not found" });
        return;
      }
      if (req.params.key === LEGACY_V2_ARCHIVED_SETTING || req.params.key === LEGACY_V2_HISTORY_SETTING) {
        res.status(409).json({ error: "Legacy v2 archive state is managed only by the archive and restore actions." });
        return;
      }
      const { value } = req.body;
      if (typeof value !== "string") {
        res.status(400).json({ error: "Value must be a string" });
        return;
      }
      const quoteRetryValidation = validateMarketQuoteRetrySetting(req.params.key, value);
      if (quoteRetryValidation.kind === "invalid") {
        res.status(400).json({ error: quoteRetryValidation.error });
        return;
      }
      const scripMasterRetryValidation = validateScripMasterFallbackRetrySetting(req.params.key, value);
      if (scripMasterRetryValidation.kind === "invalid") {
        res.status(400).json({ error: scripMasterRetryValidation.error });
        return;
      }
      if (req.params.key === "broker_trade_reconciliation_interval_seconds") {
        const seconds = Number(value);
        if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) {
          res.status(400).json({ error: "Broker trade reconciliation interval must be a whole number from 5 to 3600 seconds." });
          return;
        }
      }
      if (req.params.key === "broker_trade_reconciliation_evidence_max_age_seconds") {
        if (parseBrokerReconciliationEvidenceMaxAgeSeconds(value) === undefined) {
          res.status(400).json({ error: "Maximum broker evidence age must be a whole number from 1 to 3600 seconds." });
          return;
        }
      }
      if (
        req.params.key === BROKER_TRADE_UNRESOLVED_AUTO_RESOLVE_TIMEOUT_SETTING
        && parseBrokerTradeUnresolvedAutoResolveTimeoutHours(value) === undefined
      ) {
        res.status(400).json({ error: "Unresolved trade timeout must be one of 24, 36, 48, 60, or 72 hours." });
        return;
      }
      const savedValue = quoteRetryValidation.kind === "valid"
        ? quoteRetryValidation.value
        : scripMasterRetryValidation.kind === "valid"
          ? scripMasterRetryValidation.value
          : value;
      const setting = await storage.setSetting(req.params.key, savedValue);
      if (req.params.key === "scrip_master_sync_time") {
        rescheduleScripMasterSync(storage).catch(err =>
          console.error(`[SCRIP-MASTER] Failed to reschedule after settings save: ${err}`)
        );
      }
      if (req.params.key === "margin_calc_time") {
        import("../cm-kotak-neo-v3").then(m =>
          m.scheduleMarginCalc(storage).catch(err =>
            console.error(`[MARGIN-SCHED] Failed to reschedule after settings save: ${err}`)
          )
        );
      }
      if (req.params.key === "fit_check_time") {
        import("../cm-kotak-neo-v3").then(m =>
          m.scheduleFitCheck(storage).catch(err =>
            console.error(`[FIT-CHECK] Failed to reschedule after settings save: ${err}`)
          )
        );
      }
      res.json(setting);
    } catch (error) {
      res.status(500).json({ error: "Failed to save setting" });
    }
  });

  app.get("/api/webhook-logs", async (req, res) => {
    try {
      const logs = await storage.getWebhookLogs();
      res.json(logs);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch webhook logs" });
    }
  });

  app.post("/api/admin/sync-data", async (req, res) => {
    try {
      const syncKey = req.headers["x-sync-key"];
      if (syncKey !== process.env.SESSION_SECRET) {
        return res.status(403).json({ error: "Forbidden" });
      }

      const { strategyConfigs: configs, strategyPlans: plans, brokerConfigs: brokers } = req.body;
      const results: any = { configs: [], plans: [], brokers: [] };
      const { db: database } = await import("../db");
      const schema = await import("@workspace/db");

      if (brokers && Array.isArray(brokers)) {
        for (const broker of brokers) {
          const existing = await storage.getBrokerConfig(broker.id);
          if (!existing) {
            const [inserted] = await database.insert(schema.brokerConfigs).values(broker).returning();
            results.brokers.push({ id: inserted.id, action: "inserted" });
          } else {
            results.brokers.push({ id: broker.id, action: "already_exists" });
          }
        }
      }

      if (configs && Array.isArray(configs)) {
        for (const config of configs) {
          const existing = await storage.getStrategyConfig(config.id);
          if (!existing) {
            const [inserted] = await database.insert(schema.strategyConfigs).values(config).returning();
            results.configs.push({ id: inserted.id, action: "inserted" });
          } else {
            results.configs.push({ id: config.id, action: "already_exists" });
          }
        }
      }

      if (plans && Array.isArray(plans)) {
        for (const plan of plans) {
          const existing = await storage.getStrategyPlan(plan.id);
          if (!existing) {
            const [inserted] = await database.insert(schema.strategyPlans).values(plan).returning();
            results.plans.push({ id: inserted.id, action: "inserted" });
          } else {
            results.plans.push({ id: plan.id, action: "already_exists" });
          }
        }
      }

      res.json({ success: true, results });
    } catch (error: any) {
      console.error("Sync data error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // ── Error Routing CRUD ────────────────────────────────────────────────────

  app.get("/api/error-routes", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    try {
      const routes = await storage.getAllErrorRoutes();
      res.json(routes);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch error routes" });
    }
  });

  app.post("/api/error-routes", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    try {
      const parsed = errorRouteInput.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.message });
      if (!parsed.data.errorPattern && !parsed.data.kotakCode) return res.status(400).json({ error: "Message pattern or Kotak code is required" });
      const route = await storage.createErrorRoute(parsed.data);
      return res.status(201).json(route);
    } catch (error: any) {
      if (error.message?.includes("unique")) {
        return res.status(409).json({ error: "A rule with this pattern, code and scope already exists" });
      }
      return res.status(500).json({ error: "Failed to create error route" });
    }
  });

  app.patch("/api/error-routes/:id", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });
      const parsed = errorRouteInput.partial().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.message });
      const current = (await storage.getAllErrorRoutes()).find(r => r.id === id);
      if (!current) return res.status(404).json({ error: "Route not found" });
      const merged = { ...current, ...parsed.data };
      if (!merged.errorPattern && !merged.kotakCode) return res.status(400).json({ error: "Message pattern or Kotak code is required" });
      const route = await storage.updateErrorRoute(id, parsed.data);
      if (!route) return res.status(404).json({ error: "Route not found" });
      return res.json(route);
    } catch (error: any) {
      if (error.code === "23505") return res.status(409).json({ error: "A rule with this pattern, code and scope already exists" });
      return res.status(500).json({ error: "Failed to update error route" });
    }
  });

  app.delete("/api/error-routes/:id", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });
      const deleted = await storage.deleteErrorRoute(id);
      if (!deleted) return res.status(404).json({ error: "Route not found" });
      return res.json({ success: true });
    } catch (error) {
      return res.status(500).json({ error: "Failed to delete error route" });
    }
  });

  app.get("/api/broker-error-events", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    try {
      res.json(await storage.getBrokerErrorEvents(50));
    } catch {
      res.status(500).json({ error: "Failed to fetch broker error events" });
    }
  });

  app.get("/api/admin/trade-failure-audits", async (req, res) => {
    if (!requireSuperAdmin(req, res)) return;
    res.setHeader("Cache-Control", "private, no-store");
    const requestedLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 50;
    try {
      const audits = await storage.getTradeFailureAuditsFromDB(limit);
      const tradeIds = [...new Set(audits.map((audit) => audit.tradeId).filter((id): id is string => Boolean(id)))];
      const orderIds = [...new Set(audits.map((audit) => audit.orderId).filter((id): id is string => Boolean(id)))];
      const brokerEvents = await storage.getBrokerErrorEventsForTradeOrOrderIds(tradeIds, orderIds);
      const auditsWithBrokerEvidence = audits.map((audit) => ({
        ...audit,
        brokerErrors: brokerEvents
          .filter((event) => (audit.tradeId && event.tradeId === audit.tradeId) || (audit.orderId && event.orderId === audit.orderId))
          .map((event) => ({
            id: event.id,
            occurredAt: event.occurredAt,
            operation: event.operation,
            source: event.source,
            httpStatus: event.httpStatus,
            kotakStatus: event.kotakStatus,
            kotakCode: event.kotakCode,
            errorMessage: event.errorMessage ? sanitizeTradeFailureMessage(event.errorMessage, 1000) : null,
            actionTaken: event.actionTaken,
            reconciliationStatus: event.reconciliationStatus,
          })),
      }));
      return res.json({ audits: auditsWithBrokerEvidence });
    } catch {
      return res.status(500).json({ error: "Failed to fetch trade failure audits" });
    }
  });

  app.get("/api/admin/hsi/status", (_req, res) => {
    try {
      res.json(getHsiStatus());
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/hsi/status-by-version", async (_req, res) => {
    try {
      res.json(getHsiStatuses(await storage.getBrokerConfigs()));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/hsi/reconnect", async (_req, res) => {
    try {
      const apiVersion = isKotakApiVersion(_req.body?.apiVersion) ? _req.body.apiVersion : undefined;
      if (apiVersion === "v2_legacy" && await isLegacyV2Archived(storage)) {
        return res.status(409).json({ ok: false, message: "Legacy v2 is archived. Restore it before reconnecting HSI." });
      }
      const result = forceHsiReconnect(apiVersion);
      res.status(result.ok ? 200 : 400).json(result);
    } catch (error: any) {
      res.status(500).json({ ok: false, message: error.message });
    }
  });

  app.get("/api/admin/hsi/history", (_req, res) => {
    try {
      res.json(getHsiHistory());
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/hsi/history-by-version", (_req, res) => {
    try {
      res.json(getHsiHistories());
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/hsm/status", (_req, res) => {
    try {
      res.json(getHsmStatus());
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/hsm/status-by-version", async (_req, res) => {
    try {
      const [configs, archived] = await Promise.all([
        storage.getBrokerConfigs(),
        isLegacyV2Archived(storage),
      ]);
      res.json(getHsmStatuses(configs).map(status => ({
        ...status,
        archived: archived && status.apiVersion === "v2_legacy",
      })));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/hsm/reconnect", async (_req, res) => {
    try {
      const apiVersion = isKotakApiVersion(_req.body?.apiVersion) ? _req.body.apiVersion : undefined;
      if (apiVersion === "v2_legacy" && await isLegacyV2Archived(storage)) {
        return res.status(409).json({ ok: false, message: "Legacy v2 is archived. Restore it before reconnecting HSM." });
      }
      const result = forceHsmReconnect(apiVersion);
      res.status(result.ok ? 200 : 400).json(result);
    } catch (error: any) {
      res.status(500).json({ ok: false, message: error.message });
    }
  });

  app.get("/api/admin/hsm/history", async (_req, res) => {
    try {
      const saved = await readLegacyV2ArchiveHistory(storage);
      const history = mergeLegacyV2ArchiveHistory(saved, { hsi: [], hsm: getHsmHistory() }).hsm;
      res.json(history);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/hsm/history-by-version", async (_req, res) => {
    try {
      const histories = getHsmHistories();
      const saved = await readLegacyV2ArchiveHistory(storage);
      const legacy = mergeLegacyV2ArchiveHistory(saved, { hsi: [], hsm: histories.v2_legacy }).hsm;
      res.json({ ...histories, v2_legacy: legacy });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // ── Kotak Probe & Test Harness ─────────────────────────────────────────────

  app.post("/api/admin/probe/run", async (req, res) => {
    try {
      const configs = await storage.getBrokerConfigs();
      const active = configs.find(c => c.brokerName === "kotak_neo" && c.isConnected);
      if (!active) return res.status(404).json({ error: "No connected Kotak Neo broker found" });
      const target: string = req.body?.target ?? "both";
      if (target === "both") {
        const results = await runProbeForBoth(active);
        res.json(results);
      } else if (target === "hsi" || target === "hsm") {
        const result = await runProbe(active, target);
        res.json(result);
      } else {
        res.status(400).json({ error: "target must be hsm, hsi, or both" });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/admin/probe/status", (_req, res) => {
    try {
      res.json(getLastProbeResults());
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // ── Daily Strategy Fit Log (#247) ──────────────────────────────────────────
  app.get("/api/admin/fit-log", async (req, res) => {
    try {
      const todayIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const date = typeof req.query.date === "string" ? req.query.date : todayIST;
      const ucc = typeof req.query.ucc === "string" ? req.query.ucc : undefined;
      const rows = ucc
        ? await storage.getDailyStrategyFitByUcc(ucc, date)
        : await storage.getDailyStrategyFitByDate(date);
      res.json(rows);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch fit log" });
    }
  });
}
