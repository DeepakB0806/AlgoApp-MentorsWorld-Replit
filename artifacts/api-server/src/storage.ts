import { randomUUID, randomBytes } from "crypto";
import { eq, desc, asc, and, or, inArray, lt, lte, ne, sql, isNotNull, isNull, gt, not, like, type SQL } from "drizzle-orm";
import { db } from "./db";
import { KOTAK_IP_HISTORY_MARKER } from "./kotak-ip-history";
import { 
  strategies, webhooks, webhookLogs, webhookStatusLogs, webhookData, appSettings, keySettings, brokerConfigs, webhookRegistry,
  brokerTestLogs, brokerSessionLogs, strategyConfigs, strategyPlans, strategyTrades, strategyDailyPnl,
  broker_field_mappings, universal_fields, instrumentConfigs, broker_exchange_maps, processFlowLogs, errorRouting, brokerErrorEvents,
  exchangeSettings, indexExpirySettings, indexMarginSettings, marketHolidays, brokerCapitalSnapshots, dailyStrategyFit,
  strategyExecutionBaskets, strategyOrderAttempts, strategyTradeReconciliationEvents,
  type DailyStrategyFit, type InsertDailyStrategyFit,
  type Strategy, type InsertStrategy,
  type Webhook, type InsertWebhook,
  type WebhookLog, type InsertWebhookLog,
  type WebhookStatusLog, type InsertWebhookStatusLog,
  type WebhookData, type InsertWebhookData,
  type AppSetting, type InsertAppSetting,
  type KeySetting,
  type BrokerConfig, type InsertBrokerConfig, type BrokerExchangeMap,
  type WebhookRegistry, type InsertWebhookRegistry,
  type BrokerTestLog, type InsertBrokerTestLog,
  type BrokerSessionLog, type InsertBrokerSessionLog,
  type StrategyConfig, type InsertStrategyConfig,
  type StrategyPlan, type InsertStrategyPlan,
  type StrategyTrade, type InsertStrategyTrade,
  type StrategyDailyPnl, type InsertStrategyDailyPnl,
  type BrokerFieldMapping, type InsertBrokerFieldMapping,
  type UniversalField, type InsertUniversalField,
  type InstrumentConfig, type InsertInstrumentConfig,
  type ProcessFlowLog, type InsertProcessFlowLog,
  type ErrorRouting, type InsertErrorRouting,
  type BrokerErrorEvent, type InsertBrokerErrorEvent,
  type ExchangeSetting, type InsertExchangeSetting,
  type IndexExpirySetting, type InsertIndexExpirySetting,
  type IndexMarginSetting, type InsertIndexMarginSetting,
  type MarketHoliday, type InsertMarketHoliday,
  type BrokerCapitalSnapshot, type InsertBrokerCapitalSnapshot,
  type StrategyExecutionBasket, type InsertStrategyExecutionBasket,
  type StrategyOrderAttempt, type InsertStrategyOrderAttempt,
  type StrategyTradeReconciliationEvent, type InsertStrategyTradeReconciliationEvent,
  type Position, type Order, type Holding, type PortfolioSummary
} from "@workspace/db";
import { authAuditEvents, authMfaRecoveryEvents } from "./models/auth";

const TRADE_FAILURE_AUDIT_ACTIONS = [
  "failure_audit_partial_failure",
  "failure_audit_failed",
  "failure_audit_unresolved",
  "failure_audit_partial_unresolved",
  "failure_audit_skipped",
];
const UNRESOLVED_TRADE_EPISODE_STATUSES = ["unresolved", "pending_basket"];
type StrategyTradeUpdate = Omit<Partial<InsertStrategyTrade>, "unresolvedSince"> & {
  unresolvedSince?: Date | null | SQL<unknown>;
};

function withTradeEpisodeTimestamp(patch: Partial<InsertStrategyTrade>): StrategyTradeUpdate {
  if (patch.status === undefined) return patch;
  if (UNRESOLVED_TRADE_EPISODE_STATUSES.includes(patch.status)) {
    return {
      ...patch,
      unresolvedSince: sql`COALESCE(${strategyTrades.unresolvedSince}, ${patch.unresolvedSince ?? new Date()})`,
    };
  }
  return { ...patch, unresolvedSince: null };
}

// Generate a short unique code for webhooks (6 alphanumeric chars)
function generateUniqueCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Avoiding similar chars like 0/O, 1/I
  let code = '';
  const bytes = randomBytes(6);
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

function generateConfigCode(): string { return `MC-${generateUniqueCode()}`; }
function generatePlanCode(): string { return `TPS-${generateUniqueCode()}`; }

export interface IStorage {
  // Strategies
  getStrategies(): Promise<Strategy[]>;
  getStrategy(id: string): Promise<Strategy | undefined>;
  createStrategy(strategy: InsertStrategy): Promise<Strategy>;
  updateStrategy(id: string, strategy: Partial<InsertStrategy>): Promise<Strategy | undefined>;
  deleteStrategy(id: string): Promise<boolean>;

  // Webhooks - persisted in database
  getWebhooks(): Promise<Webhook[]>;
  getWebhook(id: string): Promise<Webhook | undefined>;
  getWebhookByUniqueCode(uniqueCode: string): Promise<Webhook | undefined>;
  getWebhooksLinkingTo(webhookId: string): Promise<Webhook[]>; // Find webhooks that link to this webhook
  createWebhook(webhook: InsertWebhook, createdBy?: string): Promise<Webhook>;
  updateWebhook(id: string, webhook: Partial<InsertWebhook>): Promise<Webhook | undefined>;
  deleteWebhook(id: string): Promise<boolean>;

  // Webhook Registry - central table for all webhook codes (past and present)
  getWebhookRegistry(): Promise<WebhookRegistry[]>;
  getWebhookRegistryEntry(uniqueCode: string): Promise<WebhookRegistry | undefined>;
  createWebhookRegistryEntry(entry: InsertWebhookRegistry): Promise<WebhookRegistry>;
  markWebhookRegistryInactive(webhookId: string): Promise<WebhookRegistry | undefined>;

  // Webhook Logs - persisted in database
  getWebhookLogs(): Promise<WebhookLog[]>;
  getWebhookLogsByWebhookId(webhookId: string): Promise<WebhookLog[]>;
  createWebhookLog(log: InsertWebhookLog): Promise<WebhookLog>;

  // Webhook Status Logs - persisted in database
  getWebhookStatusLogs(webhookId: string): Promise<WebhookStatusLog[]>;
  createWebhookStatusLog(log: InsertWebhookStatusLog): Promise<WebhookStatusLog>;
  
  // Webhook Stats and Cleanup
  getWebhookLogStats(webhookId: string): Promise<{ total: number; success: number; failed: number; successRate: number; avgResponseTime: number }>;
  deleteOldWebhookLogs(webhookId: string, daysToKeep: number): Promise<number>;
  deleteAllWebhookLogs(webhookId: string): Promise<number>;
  deleteOldLogsGlobally(daysToKeep: number): Promise<number>;

  // Webhook Data - stores incoming JSON data for strategy access
  getWebhookData(limit?: number): Promise<WebhookData[]>;
  getWebhookDataById(id: string): Promise<WebhookData | undefined>;
  getWebhookDataByWebhook(webhookId: string): Promise<WebhookData[]>;
  getWebhookDataByStrategy(strategyId: string): Promise<WebhookData[]>;
  getLatestWebhookData(webhookId: string): Promise<WebhookData | undefined>;
  createWebhookData(data: InsertWebhookData): Promise<WebhookData>;
  updateWebhookData(id: string, data: Partial<InsertWebhookData>): Promise<WebhookData | undefined>;
  markWebhookDataProcessed(id: string): Promise<WebhookData | undefined>;
  getUnprocessedWebhookData(): Promise<WebhookData[]>;
  deleteWebhookData(webhookId: string, daysToKeep: number): Promise<number>;
  deleteWebhookDataOlderThan(daysToKeep: number): Promise<number>;
  deleteAllWebhookData(): Promise<number>;

  // App Settings - persisted in database
  getSetting(key: string): Promise<AppSetting | undefined>;
  setSetting(key: string, value: string): Promise<AppSetting>;

  // Key Settings - encrypted, dedicated database table
  getKeySetting(keyName: string): Promise<KeySetting | undefined>;
  setKeySetting(keyName: string, encryptedValue: string): Promise<KeySetting>;

  // Broker Configs - persisted in database
  getBrokerConfigs(includeArchived?: boolean): Promise<BrokerConfig[]>;
  archiveBrokerConfig(id: string): Promise<BrokerConfig | undefined>;
  restoreBrokerConfig(id: string): Promise<BrokerConfig | undefined>;
  getBrokerConfig(id: string): Promise<BrokerConfig | undefined>;
  getBrokerConfigIncludingArchived(id: string): Promise<BrokerConfig | undefined>;
  getBrokerConfigByUcc(ucc: string): Promise<BrokerConfig | undefined>;
  getBrokerExchangeMaps(brokerName: string): Promise<BrokerExchangeMap[]>;
  createBrokerConfig(config: InsertBrokerConfig): Promise<BrokerConfig>;
  updateBrokerConfig(id: string, config: Partial<InsertBrokerConfig>): Promise<BrokerConfig | undefined>;
  deleteBrokerConfig(id: string): Promise<boolean>;

  // Broker Test Logs
  getBrokerTestLogs(brokerConfigId: string): Promise<BrokerTestLog[]>;
  getKotakIpDiagnosticLogs(brokerConfigId: string, limit?: number): Promise<BrokerTestLog[]>;
  createBrokerTestLog(log: InsertBrokerTestLog): Promise<BrokerTestLog>;
  deleteBrokerTestLogs(brokerConfigId: string, days?: number): Promise<number>;
  deleteBrokerTestLogsOlderThan(days: number): Promise<number>;

  // Broker Session Logs
  getBrokerSessionLogs(brokerConfigId: string): Promise<BrokerSessionLog[]>;
  createBrokerSessionLog(log: InsertBrokerSessionLog): Promise<BrokerSessionLog>;
  deleteBrokerSessionLogs(brokerConfigId: string, days?: number): Promise<number>;
  deleteBrokerSessionLogsOlderThan(days: number): Promise<number>;

  // Strategy Configs (Mother Configurator) - persisted in database
  getStrategyConfigs(): Promise<StrategyConfig[]>;
  getStrategyConfig(id: string): Promise<StrategyConfig | undefined>;
  getStrategyConfigByWebhookId(webhookId: string): Promise<StrategyConfig | undefined>;
  getStrategyConfigsByWebhookId(webhookId: string): Promise<StrategyConfig[]>;
  createStrategyConfig(config: InsertStrategyConfig): Promise<StrategyConfig>;
  updateStrategyConfig(id: string, config: Partial<InsertStrategyConfig>): Promise<StrategyConfig | undefined>;
  deleteStrategyConfig(id: string): Promise<boolean>;

  // Strategy Plans (Trade Planning) - persisted in database
  getStrategyPlans(): Promise<StrategyPlan[]>;
  getStrategyPlansByConfig(configId: string): Promise<StrategyPlan[]>;
  getStrategyPlansByBrokerConfigId(brokerConfigId: string): Promise<StrategyPlan[]>;
  getStrategyPlan(id: string): Promise<StrategyPlan | undefined>;
  createStrategyPlan(plan: InsertStrategyPlan): Promise<StrategyPlan>;
  updateStrategyPlan(id: string, plan: Partial<InsertStrategyPlan>): Promise<StrategyPlan | undefined>;
  closeStrategyPlanAfterManualSquareOff(
    planId: string,
    expectedDeploymentStatus: string,
    actorUserId: string,
    observedAt: Date,
  ): Promise<{ plan: StrategyPlan; closedTrades: StrategyTrade[] } | undefined>;
  deleteStrategyPlan(id: string): Promise<boolean>;
  // #209 Auto-pause guardrail (insufficient funds)
  incrementConsecutiveCapitalSkips(planId: string): Promise<number>;
  resetConsecutiveCapitalSkips(planId: string): Promise<void>;
  autoPausePlan(planId: string, reason: string): Promise<StrategyPlan | undefined>;
  resumeAutoPausedPlan(planId: string): Promise<StrategyPlan | undefined>;

  // Strategy Trades - records trades executed by strategy plans
  getStrategyTrade(id: string): Promise<StrategyTrade | undefined>;
  getStrategyTradesByPlan(planId: string): Promise<StrategyTrade[]>;
  getStrategyTradesByWebhookDataId(webhookDataId: string): Promise<StrategyTrade[]>;
  getOpenTradesByPlan(planId: string): Promise<StrategyTrade[]>;
  getUnclosedTradesByPlan(planId: string): Promise<StrategyTrade[]>;
  getUnresolvedTradesByPlan(planId: string): Promise<StrategyTrade[]>;
  getTradesByStatuses(statuses: string[]): Promise<StrategyTrade[]>;
  createStrategyTrade(trade: InsertStrategyTrade): Promise<StrategyTrade>;
  createOrGetUnresolvedStrategyTrade(trade: InsertStrategyTrade): Promise<StrategyTrade>;
  updateUnresolvedStrategyTrade(id: string, patch: Partial<InsertStrategyTrade>): Promise<StrategyTrade | undefined>;
  timeoutUnresolvedStrategyTradeWithEvent(
    id: string,
    deadline: Date,
    timedOutAt: Date,
    event: InsertStrategyTradeReconciliationEvent,
  ): Promise<{ trade: StrategyTrade; event: StrategyTradeReconciliationEvent } | undefined>;
  finalizeUnresolvedKotakBasket(items: Array<{
    tradeId: string;
    tradePatch: Partial<InsertStrategyTrade>;
    actionTaken: string;
  }>): Promise<StrategyTrade[]>;
  updateStrategyTrade(id: string, trade: Partial<InsertStrategyTrade>): Promise<StrategyTrade | undefined>;
  markTradeExitUnresolved(id: string, trade: Partial<InsertStrategyTrade>): Promise<StrategyTrade | undefined>;
  deleteStrategyTradesByPlan(planId: string, olderThanDays?: number): Promise<number>;
  deleteAllStrategyTradesByPlan(planId: string): Promise<number>;
  deleteStrategyTradesOlderThan(days: number): Promise<number>;
  getUnsettledClosedTrades(): Promise<StrategyTrade[]>;
  markTradesPnlCalculated(ids: string[]): Promise<void>;
  getOpenTradesWithTsl(): Promise<StrategyTrade[]>;
  getTradeByOrderId(orderId: string): Promise<StrategyTrade | undefined>;

  // Durable platform-order references and recovery evidence
  createExecutionBasket(basket: InsertStrategyExecutionBasket): Promise<StrategyExecutionBasket>;
  updateExecutionBasket(id: string, patch: Partial<InsertStrategyExecutionBasket>): Promise<StrategyExecutionBasket | undefined>;
  getExecutionBasketsByProfile(brokerConfigId: string, limit?: number): Promise<StrategyExecutionBasket[]>;
  getExecutionBasketById(id: string): Promise<StrategyExecutionBasket | undefined>;
  createOrderAttempt(attempt: InsertStrategyOrderAttempt): Promise<StrategyOrderAttempt>;
  updateOrderAttempt(id: string, patch: Partial<InsertStrategyOrderAttempt>): Promise<StrategyOrderAttempt | undefined>;
  getOrderAttemptsByProfile(brokerConfigId: string, limit?: number): Promise<StrategyOrderAttempt[]>;
  getOrderAttemptsByPlan(planId: string, limit?: number): Promise<StrategyOrderAttempt[]>;
  getOrderAttemptByPlatformRef(platformOrderRef: string): Promise<StrategyOrderAttempt | undefined>;
  createTradeReconciliationEvent(event: InsertStrategyTradeReconciliationEvent): Promise<StrategyTradeReconciliationEvent>;
  updateTradeReconciliationEvent(id: string, patch: Partial<InsertStrategyTradeReconciliationEvent>): Promise<StrategyTradeReconciliationEvent | undefined>;
  getReconciliationEventByDedupKey(key: string): Promise<StrategyTradeReconciliationEvent | undefined>;
  getReconciliationEventsByProfile(brokerConfigId: string, limit?: number): Promise<StrategyTradeReconciliationEvent[]>;
  getReconciliationEventsByPlan(planId: string, limit?: number): Promise<StrategyTradeReconciliationEvent[]>;
  getUnresolvedEpisodeStart(tradeId: string): Promise<Date | undefined>;

  // Strategy Daily P&L - daily P&L log entries
  getStrategyDailyPnl(planId: string): Promise<StrategyDailyPnl[]>;
  createStrategyDailyPnl(entry: InsertStrategyDailyPnl): Promise<StrategyDailyPnl>;
  updateStrategyDailyPnl(id: string, entry: Partial<InsertStrategyDailyPnl>): Promise<StrategyDailyPnl | undefined>;
  deleteStrategyDailyPnlByPlan(planId: string, olderThanDays?: number): Promise<number>;
  deleteAllStrategyDailyPnlByPlan(planId: string): Promise<number>;

  // Broker Field Mappings
  getBrokerFieldMappings(brokerName: string, category?: string): Promise<BrokerFieldMapping[]>;
  getBrokerFieldMappingById(id: number): Promise<BrokerFieldMapping | undefined>;
  getBrokerFieldMappingStats(brokerName: string): Promise<{ matched: number; pending: number; gap: number; not_applicable: number; total: number }>;
  upsertBrokerFieldMappings(fields: InsertBrokerFieldMapping[]): Promise<BrokerFieldMapping[]>;
  updateBrokerFieldMapping(id: number, data: Partial<InsertBrokerFieldMapping>): Promise<BrokerFieldMapping | undefined>;
  deleteBrokerFieldMappings(brokerName: string): Promise<number>;

  // Universal Fields
  getUniversalFields(category?: string): Promise<UniversalField[]>;
  getUniversalField(id: number): Promise<UniversalField | undefined>;
  createUniversalField(field: InsertUniversalField): Promise<UniversalField>;
  updateUniversalField(id: number, data: Partial<InsertUniversalField>): Promise<UniversalField | undefined>;
  deleteUniversalField(id: number): Promise<boolean>;
  ensureUniversalFields(): Promise<{ inserted: number; existing: number }>;

  // Instrument Configs
  getInstrumentConfigs(): Promise<InstrumentConfig[]>;
  getInstrumentConfig(ticker: string, exchange: string): Promise<InstrumentConfig | undefined>;
  upsertInstrumentConfig(data: InsertInstrumentConfig): Promise<InstrumentConfig>;

  // Process Flow Logs - persisted to DB
  addProcessFlowLogToDB(log: InsertProcessFlowLog): Promise<ProcessFlowLog>;
  getProcessFlowLogsFromDB(planId?: string, limit?: number): Promise<ProcessFlowLog[]>;
  getProcessFlowPlansFromDB(): Promise<{ planId: string; planName: string; count: number }[]>;
  getTradeFailureAuditsFromDB(limit?: number): Promise<ProcessFlowLog[]>;
  deleteProcessFlowLogsOlderThan(days: number): Promise<number>;

  // Error Routing
  getAllErrorRoutes(): Promise<ErrorRouting[]>;
  getActiveErrorRoutes(): Promise<ErrorRouting[]>;
  createErrorRoute(route: InsertErrorRouting): Promise<ErrorRouting>;
  upsertErrorRoute(route: InsertErrorRouting): Promise<boolean>;
  updateErrorRoute(id: number, patch: Partial<InsertErrorRouting>): Promise<ErrorRouting | undefined>;
  deleteErrorRoute(id: number): Promise<boolean>;
  createBrokerErrorEvent(event: InsertBrokerErrorEvent): Promise<BrokerErrorEvent>;
  updateBrokerErrorEventsByTradeId(tradeId: string, patch: Partial<InsertBrokerErrorEvent>): Promise<void>;
  updateBrokerErrorEvent(id: string, patch: Partial<InsertBrokerErrorEvent>): Promise<void>;
  getBrokerErrorEvents(limit?: number): Promise<BrokerErrorEvent[]>;
  getBrokerErrorEventsForTradeOrOrderIds(tradeIds: string[], orderIds: string[]): Promise<BrokerErrorEvent[]>;
  deleteBrokerErrorEventsOlderThan(days: number): Promise<number>;
  deleteAuthAuditEventsOlderThan(days: number, subjectUserId?: string): Promise<number>;
  deleteAuthMfaRecoveryEventsOlderThan(days: number, targetUserId?: string): Promise<number>;
  clearAuthAuditIpsOlderThan(days: number, userId?: string): Promise<number>;

  // Market Calendar — Exchange Settings
  getExchangeSettings(): Promise<ExchangeSetting[]>;
  getExchangeSetting(exchange: string): Promise<ExchangeSetting | undefined>;
  upsertExchangeSetting(exchange: string, data: Partial<InsertExchangeSetting>): Promise<ExchangeSetting>;

  // Market Calendar — Index Expiry Settings
  getIndexExpirySettings(): Promise<IndexExpirySetting[]>;
  upsertIndexExpirySetting(indexName: string, data: Partial<InsertIndexExpirySetting>): Promise<IndexExpirySetting>;

  // Index Margin Settings — per-index SPAN/Exposure/Multiplier for Distance-SPAN engine
  getAllIndexMarginSettings(): Promise<IndexMarginSetting[]>;
  getIndexMarginSetting(indexName: string): Promise<IndexMarginSetting | undefined>;
  upsertIndexMarginSetting(data: InsertIndexMarginSetting): Promise<IndexMarginSetting>;

  // Market Calendar — Holidays
  getMarketHolidays(year?: number, exchange?: string): Promise<MarketHoliday[]>;
  bulkReplaceMarketHolidays(year: number, exchange: string, rows: InsertMarketHoliday[]): Promise<number>;
  isTradingDay(dateStr: string, exchange: string): Promise<boolean>;

  // Startup utilities
  backfillUniqueCodes(): Promise<void>;

  // Capital Snapshots (#183)
  getCapitalSnapshot(ucc: string): Promise<BrokerCapitalSnapshot | undefined>;
  upsertCapitalSnapshot(data: InsertBrokerCapitalSnapshot): Promise<BrokerCapitalSnapshot>;
  getAllCapitalSnapshots(): Promise<BrokerCapitalSnapshot[]>;

  // Primary broker config (#184)
  getPrimaryBrokerConfig(): Promise<BrokerConfig | undefined>;
  setPrimaryBrokerConfig(id: string): Promise<void>;
  getBrokerConfigsByOwnerUserId(ownerUserId: string): Promise<BrokerConfig[]>;

  // Daily Strategy Fit audit rows (#247)
  upsertDailyStrategyFit(row: InsertDailyStrategyFit & { id: string }): Promise<DailyStrategyFit>;
  getDailyStrategyFitByDate(date: string): Promise<DailyStrategyFit[]>;
  getDailyStrategyFitByUcc(ucc: string, date?: string): Promise<DailyStrategyFit[]>;

  // Trading Data (fetched from broker or mock)
  getPositions(): Promise<Position[]>;
  getOrders(): Promise<Order[]>;
  getHoldings(): Promise<Holding[]>;
  getPortfolioSummary(): Promise<PortfolioSummary>;
}

// Database storage for persistent data (broker configs)
// Memory storage for transient data (strategies, webhooks, etc.)
export class DatabaseStorage implements IStorage {
  private strategiesMap: Map<string, Strategy>;
  private webhooksMap: Map<string, Webhook>;
  private webhookLogsMap: Map<string, WebhookLog>;

  constructor() {
    this.strategiesMap = new Map();
    this.webhooksMap = new Map();
    this.webhookLogsMap = new Map();
    this.initializeSampleData();
  }

  private initializeSampleData() {
    // Sample strategies
    const strategy1: Strategy = {
      id: randomUUID(),
      name: "NIFTY Momentum",
      description: "Momentum-based intraday strategy for NIFTY50",
      type: "intraday",
      status: "active",
      symbol: "NIFTY50",
      exchange: "NSE",
      quantity: 50,
      entryCondition: "RSI > 70 and price above 20 EMA",
      exitCondition: "RSI < 30 or target hit",
      stopLoss: 1.5,
      targetProfit: 3.0,
      totalTrades: 45,
      winningTrades: 28,
      profitLoss: 125000,
    };
    this.strategiesMap.set(strategy1.id, strategy1);

    const strategy2: Strategy = {
      id: randomUUID(),
      name: "Bank NIFTY Scalper",
      description: "Quick scalping strategy for Bank NIFTY",
      type: "scalping",
      status: "inactive",
      symbol: "BANKNIFTY",
      exchange: "NSE",
      quantity: 25,
      entryCondition: "Breakout above resistance",
      exitCondition: "Quick profit booking at 0.5%",
      stopLoss: 0.3,
      targetProfit: 0.5,
      totalTrades: 120,
      winningTrades: 85,
      profitLoss: 78500,
    };
    this.strategiesMap.set(strategy2.id, strategy2);

    // Sample webhook
    const webhook1: Webhook = {
      id: randomUUID(),
      uniqueCode: generateUniqueCode(),
      name: "TradingView Alert",
      strategyId: strategy1.id,
      webhookUrl: "https://api.example.com/webhook/trade",
      secretKey: "sk_live_xxxxxxxxxxxx",
      isActive: true,
      triggerType: "both",
      lastTriggered: "2026-01-22 10:30:00",
      totalTriggers: 15,
      fieldConfig: null,
      dataTableName: null,
      linkedWebhookId: null,
      linkedByWebhooks: null,
    };
    this.webhooksMap.set(webhook1.id, webhook1);
  }

  // Strategies (in-memory)
  async getStrategies(): Promise<Strategy[]> {
    return Array.from(this.strategiesMap.values());
  }

  async getStrategy(id: string): Promise<Strategy | undefined> {
    return this.strategiesMap.get(id);
  }

  async createStrategy(insertStrategy: InsertStrategy): Promise<Strategy> {
    const id = randomUUID();
    const strategy: Strategy = {
      id,
      name: insertStrategy.name,
      description: insertStrategy.description ?? null,
      type: insertStrategy.type,
      status: insertStrategy.status ?? "inactive",
      symbol: insertStrategy.symbol,
      exchange: insertStrategy.exchange ?? "NSE",
      quantity: insertStrategy.quantity ?? 1,
      entryCondition: insertStrategy.entryCondition ?? null,
      exitCondition: insertStrategy.exitCondition ?? null,
      stopLoss: insertStrategy.stopLoss ?? null,
      targetProfit: insertStrategy.targetProfit ?? null,
      totalTrades: 0,
      winningTrades: 0,
      profitLoss: 0,
    };
    this.strategiesMap.set(id, strategy);
    return strategy;
  }

  async updateStrategy(id: string, update: Partial<InsertStrategy>): Promise<Strategy | undefined> {
    const strategy = this.strategiesMap.get(id);
    if (!strategy) return undefined;
    const updated = { ...strategy, ...update };
    this.strategiesMap.set(id, updated);
    return updated;
  }

  async deleteStrategy(id: string): Promise<boolean> {
    return this.strategiesMap.delete(id);
  }

  // Webhooks - PERSISTENT in PostgreSQL database
  async getWebhooks(): Promise<Webhook[]> {
    return await db.select().from(webhooks);
  }

  async getWebhook(id: string): Promise<Webhook | undefined> {
    const [webhook] = await db.select().from(webhooks).where(eq(webhooks.id, id));
    return webhook || undefined;
  }

  async getWebhookByUniqueCode(uniqueCode: string): Promise<Webhook | undefined> {
    const [webhook] = await db.select().from(webhooks).where(eq(webhooks.uniqueCode, uniqueCode.toUpperCase()));
    return webhook || undefined;
  }

  async getWebhooksLinkingTo(webhookId: string): Promise<Webhook[]> {
    return await db.select().from(webhooks).where(eq(webhooks.linkedWebhookId, webhookId));
  }

  async createWebhook(insertWebhook: InsertWebhook, createdBy?: string): Promise<Webhook> {
    const id = randomUUID();
    const uniqueCode = generateUniqueCode();
    const [webhook] = await db.insert(webhooks).values({
      id,
      uniqueCode,
      name: insertWebhook.name,
      strategyId: insertWebhook.strategyId ?? null,
      webhookUrl: insertWebhook.webhookUrl,
      secretKey: insertWebhook.secretKey ?? null,
      isActive: insertWebhook.isActive ?? true,
      triggerType: insertWebhook.triggerType,
      lastTriggered: null,
      totalTriggers: 0,
    }).returning();
    
    // Also register in webhook registry for historical tracking
    await this.createWebhookRegistryEntry({
      uniqueCode,
      webhookId: id,
      webhookName: insertWebhook.name,
      createdBy: createdBy ?? null,
      isActive: true,
      deletedAt: null,
      notes: null,
    });
    
    return webhook;
  }

  async updateWebhook(id: string, update: Partial<InsertWebhook>): Promise<Webhook | undefined> {
    const [webhook] = await db.update(webhooks)
      .set(update)
      .where(eq(webhooks.id, id))
      .returning();
    return webhook || undefined;
  }

  async deleteWebhook(id: string): Promise<boolean> {
    // Mark registry entry as inactive before deleting
    await this.markWebhookRegistryInactive(id);
    await db.delete(webhooks).where(eq(webhooks.id, id));
    return true;
  }

  // Webhook Registry - PERSISTENT in PostgreSQL database
  async getWebhookRegistry(): Promise<WebhookRegistry[]> {
    return await db.select().from(webhookRegistry).orderBy(desc(webhookRegistry.createdAt));
  }

  async getWebhookRegistryEntry(uniqueCode: string): Promise<WebhookRegistry | undefined> {
    const [entry] = await db.select().from(webhookRegistry).where(eq(webhookRegistry.uniqueCode, uniqueCode.toUpperCase()));
    return entry || undefined;
  }

  async createWebhookRegistryEntry(entry: InsertWebhookRegistry): Promise<WebhookRegistry> {
    const id = randomUUID();
    const [registryEntry] = await db.insert(webhookRegistry).values({
      id,
      uniqueCode: entry.uniqueCode,
      webhookId: entry.webhookId ?? null,
      webhookName: entry.webhookName,
      createdBy: entry.createdBy ?? null,
      isActive: entry.isActive ?? true,
      deletedAt: entry.deletedAt ?? null,
      notes: entry.notes ?? null,
    }).returning();
    return registryEntry;
  }

  async markWebhookRegistryInactive(webhookId: string): Promise<WebhookRegistry | undefined> {
    const [entry] = await db.update(webhookRegistry)
      .set({ 
        isActive: false, 
        deletedAt: new Date(),
        webhookId: null 
      })
      .where(eq(webhookRegistry.webhookId, webhookId))
      .returning();
    return entry || undefined;
  }

  // Webhook Logs - PERSISTENT in PostgreSQL database
  async getWebhookLogs(): Promise<WebhookLog[]> {
    return await db.select().from(webhookLogs).orderBy(desc(webhookLogs.timestamp)).limit(100);
  }

  async getWebhookLogsByWebhookId(webhookId: string): Promise<WebhookLog[]> {
    return await db.select().from(webhookLogs)
      .where(eq(webhookLogs.webhookId, webhookId))
      .orderBy(desc(webhookLogs.timestamp))
      .limit(100);
  }

  async createWebhookLog(insertLog: InsertWebhookLog): Promise<WebhookLog> {
    const id = randomUUID();
    const [log] = await db.insert(webhookLogs).values({
      id,
      webhookId: insertLog.webhookId,
      timestamp: insertLog.timestamp,
      payload: insertLog.payload ?? null,
      status: insertLog.status,
      response: insertLog.response ?? null,
      executionTime: insertLog.executionTime ?? null,
      timeUnix: insertLog.timeUnix ?? null,
      exchange: insertLog.exchange ?? null,
      indices: insertLog.indices ?? null,
      indicator: insertLog.indicator ?? null,
      alert: insertLog.alert ?? null,
      price: insertLog.price ?? null,
      localTime: insertLog.localTime ?? null,
      mode: insertLog.mode ?? null,
      modeDesc: insertLog.modeDesc ?? null,
      firstLine: insertLog.firstLine ?? null,
      midLine: insertLog.midLine ?? null,
      slowLine: insertLog.slowLine ?? null,
      st: insertLog.st ?? null,
      ht: insertLog.ht ?? null,
      rsi: insertLog.rsi ?? null,
      rsiScaled: insertLog.rsiScaled ?? null,
      alertSystem: insertLog.alertSystem ?? null,
      actionBinary: insertLog.actionBinary ?? null,
      lockState: insertLog.lockState ?? null,
    }).returning();
    return log;
  }

  // Webhook Status Logs - PERSISTENT in PostgreSQL database
  async getWebhookStatusLogs(webhookId: string): Promise<WebhookStatusLog[]> {
    return await db.select().from(webhookStatusLogs)
      .where(eq(webhookStatusLogs.webhookId, webhookId))
      .orderBy(desc(webhookStatusLogs.testedAt))
      .limit(100);
  }

  async createWebhookStatusLog(insertLog: InsertWebhookStatusLog): Promise<WebhookStatusLog> {
    const id = randomUUID();
    const [log] = await db.insert(webhookStatusLogs).values({
      id,
      webhookId: insertLog.webhookId,
      testPayload: insertLog.testPayload ?? null,
      status: insertLog.status,
      statusCode: insertLog.statusCode ?? null,
      responseMessage: insertLog.responseMessage ?? null,
      errorMessage: insertLog.errorMessage ?? null,
      responseTime: insertLog.responseTime ?? null,
      testedAt: insertLog.testedAt,
    }).returning();
    return log;
  }

  // Webhook Stats - PERSISTENT in PostgreSQL database
  async getWebhookLogStats(webhookId: string): Promise<{ total: number; success: number; failed: number; successRate: number; avgResponseTime: number }> {
    const logs = await db.select().from(webhookStatusLogs)
      .where(eq(webhookStatusLogs.webhookId, webhookId));
    
    const total = logs.length;
    const success = logs.filter(l => l.status === "success").length;
    const failed = logs.filter(l => l.status === "failed").length;
    const successRate = total > 0 ? Math.round((success / total) * 100) : 0;
    
    const responseTimes = logs.filter(l => l.responseTime != null).map(l => l.responseTime!);
    const avgResponseTime = responseTimes.length > 0 
      ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length)
      : 0;
    
    return { total, success, failed, successRate, avgResponseTime };
  }

  async deleteOldWebhookLogs(webhookId: string, daysToKeep: number): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
    
    const result = await db.delete(webhookStatusLogs)
      .where(
        and(
          eq(webhookStatusLogs.webhookId, webhookId),
          lt(webhookStatusLogs.testedAt, cutoffDate.toISOString())
        )
      )
      .returning();
    
    return result.length;
  }

  async deleteAllWebhookLogs(webhookId: string): Promise<number> {
    const result = await db.delete(webhookStatusLogs)
      .where(eq(webhookStatusLogs.webhookId, webhookId))
      .returning();
    
    return result.length;
  }

  async deleteOldLogsGlobally(daysToKeep: number): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
    
    const result = await db.delete(webhookStatusLogs)
      .where(lt(webhookStatusLogs.testedAt, cutoffDate.toISOString()))
      .returning();
    
    return result.length;
  }

  // Webhook Data - PERSISTENT in PostgreSQL database
  async getWebhookData(maxRows?: number): Promise<WebhookData[]> {
    const query = db.select().from(webhookData).orderBy(desc(webhookData.receivedAt));
    if (maxRows) {
      return await query.limit(maxRows);
    }
    return await query;
  }

  async getWebhookDataById(id: string): Promise<WebhookData | undefined> {
    const [row] = await db.select().from(webhookData).where(eq(webhookData.id, id)).limit(1);
    return row;
  }

  async getWebhookDataByWebhook(webhookId: string): Promise<WebhookData[]> {
    return await db.select().from(webhookData)
      .where(eq(webhookData.webhookId, webhookId))
      .orderBy(desc(webhookData.receivedAt));
  }

  async getWebhookDataByStrategy(strategyId: string): Promise<WebhookData[]> {
    return await db.select().from(webhookData)
      .where(eq(webhookData.strategyId, strategyId))
      .orderBy(desc(webhookData.receivedAt));
  }

  async getLatestWebhookData(webhookId: string): Promise<WebhookData | undefined> {
    const [latest] = await db.select().from(webhookData)
      .where(eq(webhookData.webhookId, webhookId))
      .orderBy(desc(webhookData.receivedAt))
      .limit(1);
    return latest || undefined;
  }

  async createWebhookData(data: InsertWebhookData): Promise<WebhookData> {
    const id = randomUUID();
    const [created] = await db.insert(webhookData).values({ ...data, id }).returning();
    return created;
  }

  async markWebhookDataProcessed(id: string): Promise<WebhookData | undefined> {
    const [updated] = await db.update(webhookData)
      .set({ isProcessed: true, processedAt: new Date().toISOString() })
      .where(eq(webhookData.id, id))
      .returning();
    return updated || undefined;
  }

  async updateWebhookData(id: string, data: Partial<InsertWebhookData>): Promise<WebhookData | undefined> {
    const [updated] = await db.update(webhookData).set(data).where(eq(webhookData.id, id)).returning();
    return updated || undefined;
  }

  async getUnprocessedWebhookData(): Promise<WebhookData[]> {
    return await db.select().from(webhookData)
      .where(and(eq(webhookData.isProcessed, false), eq(webhookData.processStatus, "pending")))
      .orderBy(desc(webhookData.receivedAt));
  }

  async deleteWebhookData(webhookId: string, daysToKeep: number): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
    
    const result = await db.delete(webhookData)
      .where(
        and(
          eq(webhookData.webhookId, webhookId),
          lt(webhookData.receivedAt, cutoffDate.toISOString())
        )
      )
      .returning();
    
    return result.length;
  }

  async deleteWebhookDataOlderThan(daysToKeep: number): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
    
    const result = await db.delete(webhookData)
      .where(lt(webhookData.receivedAt, cutoffDate.toISOString()))
      .returning();
    
    return result.length;
  }

  async deleteAllWebhookData(): Promise<number> {
    const result = await db.delete(webhookData).returning();
    return result.length;
  }

  // App Settings - PERSISTENT in PostgreSQL database
  async getSetting(key: string): Promise<AppSetting | undefined> {
    const [setting] = await db.select().from(appSettings).where(eq(appSettings.key, key));
    return setting || undefined;
  }

  async setSetting(key: string, value: string): Promise<AppSetting> {
    const existing = await this.getSetting(key);
    const now = new Date().toISOString();
    
    if (existing) {
      const [updated] = await db.update(appSettings)
        .set({ value, updatedAt: now })
        .where(eq(appSettings.key, key))
        .returning();
      return updated;
    } else {
      const id = randomUUID();
      const [setting] = await db.insert(appSettings).values({
        id,
        key,
        value,
        createdAt: now,
        updatedAt: now,
      }).returning();
      return setting;
    }
  }

  async getKeySetting(keyName: string): Promise<KeySetting | undefined> {
    const [setting] = await db.select().from(keySettings).where(eq(keySettings.keyName, keyName));
    return setting || undefined;
  }

  async setKeySetting(keyName: string, encryptedValue: string): Promise<KeySetting> {
    const now = new Date();
    const [setting] = await db.insert(keySettings)
      .values({ keyName, encryptedValue, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: keySettings.keyName,
        set: { encryptedValue, updatedAt: now },
      })
      .returning();
    return setting;
  }

  // Broker Configs - PERSISTENT in PostgreSQL database
  async getBrokerConfigs(includeArchived = false): Promise<BrokerConfig[]> {
    const rows = await db.select().from(brokerConfigs);
    return includeArchived ? rows : rows.filter((config) => !config.isArchived);
  }

  async getBrokerConfigsByOwnerUserId(ownerUserId: string): Promise<BrokerConfig[]> {
    return await db.select().from(brokerConfigs)
      .where(and(
        eq(brokerConfigs.ownerUserId, ownerUserId),
        eq(brokerConfigs.isArchived, false),
      ));
  }

  async archiveBrokerConfig(id: string): Promise<BrokerConfig | undefined> {
    const [config] = await db.update(brokerConfigs)
      .set({ isArchived: true })
      .where(eq(brokerConfigs.id, id))
      .returning();
    return config;
  }

  async restoreBrokerConfig(id: string): Promise<BrokerConfig | undefined> {
    const [config] = await db.update(brokerConfigs)
      .set({ isArchived: false })
      .where(eq(brokerConfigs.id, id))
      .returning();
    return config;
  }

  async getBrokerConfig(id: string): Promise<BrokerConfig | undefined> {
    const [config] = await db.select().from(brokerConfigs).where(and(eq(brokerConfigs.id, id), eq(brokerConfigs.isArchived, false)));
    return config || undefined;
  }

  async getBrokerConfigIncludingArchived(id: string): Promise<BrokerConfig | undefined> {
    const [config] = await db.select().from(brokerConfigs).where(eq(brokerConfigs.id, id));
    return config || undefined;
  }

  async getBrokerConfigByUcc(ucc: string): Promise<BrokerConfig | undefined> {
    const [config] = await db.select().from(brokerConfigs).where(and(eq(brokerConfigs.ucc, ucc), eq(brokerConfigs.isArchived, false)));
    return config || undefined;
  }

  async getBrokerExchangeMaps(brokerName: string): Promise<BrokerExchangeMap[]> {
    return await db.select().from(broker_exchange_maps)
      .where(and(eq(broker_exchange_maps.brokerName, brokerName), eq(broker_exchange_maps.isActive, true)));
  }

  async createBrokerConfig(insertConfig: InsertBrokerConfig): Promise<BrokerConfig> {
    const id = randomUUID();
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const [config] = await db.insert(brokerConfigs).values({
      id,
      brokerName: insertConfig.brokerName,
      apiVersion: insertConfig.apiVersion,
      consumerKey: insertConfig.consumerKey ?? null,
      consumerSecret: insertConfig.consumerSecret ?? null,
      mobileNumber: insertConfig.mobileNumber ?? null,
      ucc: insertConfig.ucc ?? null,
      consumerId: insertConfig.consumerId ?? null,
      mpin: insertConfig.mpin ?? null,
      isConnected: false,
      accessToken: null,
      sessionId: null,
      baseUrl: null,
      feedUrl: null,
      viewToken: null,
      sidView: null,
      lastTotpUsed: null,
      lastTotpTime: null,
      lastConnected: null,
      connectionError: null,
      totalLogins: 0,
      successfulLogins: 0,
      failedLogins: 0,
      lastTestTime: null,
      lastTestResult: null,
      lastTestMessage: null,
      totalTests: 0,
      successfulTests: 0,
      createdAt: now,
      updatedAt: now,
    }).returning();
    return config;
  }

  async updateBrokerConfig(id: string, update: Partial<InsertBrokerConfig>): Promise<BrokerConfig | undefined> {
    const [config] = await db
      .update(brokerConfigs)
      .set(update)
      .where(eq(brokerConfigs.id, id))
      .returning();
    return config || undefined;
  }

  async deleteBrokerConfig(id: string): Promise<boolean> {
    const result = await db.delete(brokerConfigs).where(eq(brokerConfigs.id, id));
    return (result.rowCount ?? 0) > 0;
  }

  // Broker Test Logs
  async getBrokerTestLogs(brokerConfigId: string): Promise<BrokerTestLog[]> {
    return await db.select().from(brokerTestLogs)
      .where(eq(brokerTestLogs.brokerConfigId, brokerConfigId))
      .orderBy(desc(brokerTestLogs.testedAt));
  }

  async getKotakIpDiagnosticLogs(brokerConfigId: string, limit = 100): Promise<BrokerTestLog[]> {
    const boundedLimit = Math.max(1, Math.min(Math.floor(limit), 200));
    return await db.select().from(brokerTestLogs)
      .where(and(
        eq(brokerTestLogs.brokerConfigId, brokerConfigId),
        like(brokerTestLogs.message, `${KOTAK_IP_HISTORY_MARKER}%`),
      ))
      .orderBy(desc(brokerTestLogs.testedAt))
      .limit(boundedLimit);
  }

  async createBrokerTestLog(log: InsertBrokerTestLog): Promise<BrokerTestLog> {
    const id = randomUUID();
    const [result] = await db.insert(brokerTestLogs).values({ ...log, id }).returning();
    return result;
  }

  async deleteBrokerTestLogs(brokerConfigId: string, days?: number): Promise<number> {
    if (days) {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - days);
      const cutoffStr = cutoffDate.toISOString();
      const deleted = await db.delete(brokerTestLogs)
        .where(and(eq(brokerTestLogs.brokerConfigId, brokerConfigId), lt(brokerTestLogs.testedAt, cutoffStr)))
        .returning();
      return deleted.length;
    }
    const deleted = await db.delete(brokerTestLogs)
      .where(eq(brokerTestLogs.brokerConfigId, brokerConfigId))
      .returning();
    return deleted.length;
  }

  async deleteBrokerTestLogsOlderThan(days: number): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);
    const cutoffStr = cutoffDate.toISOString();
    const deleted = await db.delete(brokerTestLogs)
      .where(lt(brokerTestLogs.testedAt, cutoffStr))
      .returning();
    return deleted.length;
  }

  // Broker Session Logs
  async getBrokerSessionLogs(brokerConfigId: string): Promise<BrokerSessionLog[]> {
    return await db.select().from(brokerSessionLogs)
      .where(eq(brokerSessionLogs.brokerConfigId, brokerConfigId))
      .orderBy(desc(brokerSessionLogs.loginAt));
  }

  async createBrokerSessionLog(log: InsertBrokerSessionLog): Promise<BrokerSessionLog> {
    const id = randomUUID();
    const [result] = await db.insert(brokerSessionLogs).values({ ...log, id }).returning();
    return result;
  }

  async deleteBrokerSessionLogs(brokerConfigId: string, days?: number): Promise<number> {
    if (days) {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - days);
      const cutoffStr = cutoffDate.toISOString();
      const deleted = await db.delete(brokerSessionLogs)
        .where(and(eq(brokerSessionLogs.brokerConfigId, brokerConfigId), lt(brokerSessionLogs.loginAt, cutoffStr)))
        .returning();
      return deleted.length;
    }
    const deleted = await db.delete(brokerSessionLogs)
      .where(eq(brokerSessionLogs.brokerConfigId, brokerConfigId))
      .returning();
    return deleted.length;
  }

  async deleteBrokerSessionLogsOlderThan(days: number): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);
    const cutoffStr = cutoffDate.toISOString();
    const deleted = await db.delete(brokerSessionLogs)
      .where(lt(brokerSessionLogs.loginAt, cutoffStr))
      .returning();
    return deleted.length;
  }

  // Strategy Configs (Mother Configurator) - PERSISTENT in PostgreSQL
  async getStrategyConfigs(): Promise<StrategyConfig[]> {
    return await db.select().from(strategyConfigs).orderBy(desc(strategyConfigs.createdAt));
  }

  async getStrategyConfig(id: string): Promise<StrategyConfig | undefined> {
    const [config] = await db.select().from(strategyConfigs).where(eq(strategyConfigs.id, id));
    return config || undefined;
  }

  async getStrategyConfigByWebhookId(webhookId: string): Promise<StrategyConfig | undefined> {
    const [config] = await db.select().from(strategyConfigs).where(eq(strategyConfigs.webhookId, webhookId));
    return config || undefined;
  }

  async getStrategyConfigsByWebhookId(webhookId: string): Promise<StrategyConfig[]> {
    return await db.select().from(strategyConfigs).where(eq(strategyConfigs.webhookId, webhookId));
  }

  async createStrategyConfig(insertConfig: InsertStrategyConfig): Promise<StrategyConfig> {
    const id = randomUUID();
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const uniqueCode = generateConfigCode();
    const [config] = await db.insert(strategyConfigs).values({
      id,
      name: insertConfig.name,
      description: insertConfig.description ?? null,
      webhookId: insertConfig.webhookId ?? null,
      indicators: insertConfig.indicators ?? null,
      actionMapper: insertConfig.actionMapper ?? null,
      uptrendBlock: insertConfig.uptrendBlock ?? null,
      downtrendBlock: insertConfig.downtrendBlock ?? null,
      neutralBlock: insertConfig.neutralBlock ?? null,
      status: insertConfig.status ?? "draft",
      createdBy: insertConfig.createdBy ?? null,
      createdAt: now,
      updatedAt: now,
      uniqueCode,
      linkedConfigCode: insertConfig.linkedConfigCode ?? null,
    }).returning();
    return config;
  }

  async updateStrategyConfig(id: string, update: Partial<InsertStrategyConfig>): Promise<StrategyConfig | undefined> {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const [config] = await db.update(strategyConfigs)
      .set({ ...update, updatedAt: now })
      .where(eq(strategyConfigs.id, id))
      .returning();
    return config || undefined;
  }

  async deleteStrategyConfig(id: string): Promise<boolean> {
    const result = await db.delete(strategyConfigs).where(eq(strategyConfigs.id, id));
    return (result.rowCount ?? 0) > 0;
  }

  // Strategy Plans (Trade Planning) - PERSISTENT in PostgreSQL
  async getStrategyPlans(): Promise<StrategyPlan[]> {
    return await db.select().from(strategyPlans).orderBy(desc(strategyPlans.createdAt));
  }

  async getStrategyPlansByConfig(configId: string): Promise<StrategyPlan[]> {
    return await db.select().from(strategyPlans)
      .where(eq(strategyPlans.configId, configId))
      .orderBy(desc(strategyPlans.createdAt));
  }

  async getStrategyPlansByBrokerConfigId(brokerConfigId: string): Promise<StrategyPlan[]> {
    return await db.select().from(strategyPlans)
      .where(eq(strategyPlans.brokerConfigId, brokerConfigId))
      .orderBy(desc(strategyPlans.createdAt));
  }

  async getStrategyPlan(id: string): Promise<StrategyPlan | undefined> {
    const [plan] = await db.select().from(strategyPlans).where(eq(strategyPlans.id, id));
    return plan || undefined;
  }

  async createStrategyPlan(insertPlan: InsertStrategyPlan): Promise<StrategyPlan> {
    const id = randomUUID();
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const uniqueCode = generatePlanCode();
    const [plan] = await db.insert(strategyPlans).values({
      id,
      name: insertPlan.name,
      description: insertPlan.description ?? null,
      configId: insertPlan.configId,
      selectedIndicators: insertPlan.selectedIndicators ?? null,
      tradeParams: insertPlan.tradeParams ?? null,
      status: insertPlan.status ?? "draft",
      brokerConfigId: insertPlan.brokerConfigId ?? null,
      createdBy: insertPlan.createdBy ?? null,
      createdAt: now,
      updatedAt: now,
      uniqueCode,
      linkedPlanCode: insertPlan.linkedPlanCode ?? null,
    }).returning();
    return plan;
  }

  async updateStrategyPlan(id: string, update: Partial<InsertStrategyPlan>): Promise<StrategyPlan | undefined> {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const [plan] = await db.update(strategyPlans)
      .set({ ...update, updatedAt: now })
      .where(eq(strategyPlans.id, id))
      .returning();
    return plan || undefined;
  }

  async closeStrategyPlanAfterManualSquareOff(
    planId: string,
    expectedDeploymentStatus: string,
    actorUserId: string,
    observedAt: Date,
  ): Promise<{ plan: StrategyPlan; closedTrades: StrategyTrade[] } | undefined> {
    const now = observedAt.toISOString();
    const planUpdatedAt = now.replace("T", " ").slice(0, 19);
    const finalizableTradeStatuses = [
      "open",
      "partially_closed",
      "closing",
      "close_failed",
      "unresolved",
      "pending_basket",
      "rolling_back",
      "rollback_failed",
    ];

    return db.transaction(async (tx) => {
      const [lockedPlan] = await tx.select().from(strategyPlans)
        .where(eq(strategyPlans.id, planId))
        .for("update");
      if (!lockedPlan || (lockedPlan.deploymentStatus || "draft") !== expectedDeploymentStatus) {
        return undefined;
      }

      const [profile] = lockedPlan.brokerConfigId
        ? await tx.select().from(brokerConfigs).where(eq(brokerConfigs.id, lockedPlan.brokerConfigId)).limit(1)
        : [];
      if (lockedPlan.brokerConfigId && !profile) {
        throw new Error("Cannot audit a manual strategy close because its broker profile is missing.");
      }

      const closedTrades = await tx.update(strategyTrades)
        .set({
          status: "closed",
          exitedAt: now,
          updatedAt: now,
          unresolvedSince: null,
        })
        .where(and(
          eq(strategyTrades.planId, planId),
          inArray(strategyTrades.status, finalizableTradeStatuses),
        ))
        .returning();

      if (profile) {
        const attempts = closedTrades.length > 0
          ? await tx.select().from(strategyOrderAttempts)
            .where(inArray(strategyOrderAttempts.tradeId, closedTrades.map((trade) => trade.id)))
            .orderBy(desc(strategyOrderAttempts.createdAt))
          : [];
        const latestAttemptByTradeId = new Map<string, typeof attempts[number]>();
        for (const attempt of attempts) {
          if (attempt.tradeId && !latestAttemptByTradeId.has(attempt.tradeId)) {
            latestAttemptByTradeId.set(attempt.tradeId, attempt);
          }
        }
        for (const trade of closedTrades) {
          const attempt = latestAttemptByTradeId.get(trade.id);
          await tx.insert(strategyTradeReconciliationEvents).values({
            id: randomUUID(),
            tradeId: trade.id,
            planId: lockedPlan.id,
            strategyConfigId: lockedPlan.configId,
            brokerConfigId: profile.id,
            brokerName: profile.brokerName,
            brokerApiVersion: profile.apiVersion,
            reconciliationContractVersion: "user-confirmed-close-v1",
            executionBasketId: attempt?.basketId ?? null,
            ownerUserId: profile.ownerUserId,
            actorUserId,
            triggerSource: "manual_review",
            platformOrderRef: attempt?.platformOrderRef ?? null,
            brokerOrderId: attempt?.brokerOrderId ?? trade.orderId,
            resolution: "closed",
            reasonCode: "user_confirmed_external_square_off",
            tradingSymbol: trade.tradingSymbol,
            exchange: trade.exchange,
            productType: trade.productType,
            netPositionQuantity: null,
            matchingWorkingOrderCount: null,
            orderReportStatus: "not_checked",
            positionReportStatus: "not_checked",
            manualEvidenceSource: "strategy_close_confirmation",
            manualEvidenceObservedAt: observedAt,
            manualEvidenceSummary: "The authenticated user confirmed the broker position had already been manually squared off before closing this strategy. This is user attestation, not broker verification.",
            retryAttempt: 0,
            notificationStatus: "not_required",
            notificationDedupKey: null,
            notificationError: null,
            verifiedAt: observedAt,
            note: "AlgoApp did not contact the broker or submit an order. Existing order IDs, quantities, prices, and P&L were not rewritten.",
          });
        }
      }

      await tx.insert(processFlowLogs).values({
        id: randomUUID(),
        planId: lockedPlan.id,
        planName: lockedPlan.name,
        signalType: "MANUAL_CLOSE",
        alert: "User confirmed prior external Square Off",
        resolvedAction: "CLOSE",
        blockType: "strategy",
        actionTaken: "user_confirmed_closed",
        message: `Strategy closed by authenticated user confirmation. ${closedTrades.length} local trade record(s) were marked closed. This is not broker-verified; no broker request or order was sent.`,
        broker: profile?.brokerName ?? "not_connected",
        ticker: null,
        exchange: null,
        price: null,
        orderId: null,
        webhookDataId: null,
        tradeId: closedTrades.length === 1 ? closedTrades[0].id : null,
        failureStage: null,
        executionTimeMs: null,
        timestamp: now,
      });

      const [updatedPlan] = await tx.update(strategyPlans)
        .set({
          deploymentStatus: "closed",
          tradedStatus: "not_traded",
          awaitingCleanEntry: true,
          updatedAt: planUpdatedAt,
        })
        .where(eq(strategyPlans.id, planId))
        .returning();
      if (!updatedPlan) throw new Error("Strategy disappeared while finalizing the manual close.");
      return { plan: updatedPlan, closedTrades };
    });
  }

  async deleteStrategyPlan(id: string): Promise<boolean> {
    const result = await db.delete(strategyPlans).where(eq(strategyPlans.id, id));
    return (result.rowCount ?? 0) > 0;
  }

  // ── #209 Auto-pause guardrail (insufficient funds) ──────────────────────────
  async incrementConsecutiveCapitalSkips(planId: string): Promise<number> {
    const [row] = await db.update(strategyPlans)
      .set({ consecutiveCapitalSkips: sql`${strategyPlans.consecutiveCapitalSkips} + 1` })
      .where(eq(strategyPlans.id, planId))
      .returning({ count: strategyPlans.consecutiveCapitalSkips });
    return row?.count ?? 0;
  }

  async resetConsecutiveCapitalSkips(planId: string): Promise<void> {
    await db.update(strategyPlans)
      .set({ consecutiveCapitalSkips: 0 })
      .where(and(eq(strategyPlans.id, planId), gt(strategyPlans.consecutiveCapitalSkips, 0)));
  }

  async autoPausePlan(planId: string, reason: string): Promise<StrategyPlan | undefined> {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const [plan] = await db.update(strategyPlans)
      .set({ deploymentStatus: "paused", autoPauseReason: reason, autoPausedAt: now, updatedAt: now })
      .where(and(eq(strategyPlans.id, planId), sql`${strategyPlans.autoPauseReason} IS NULL`))
      .returning();
    return plan || undefined;
  }

  async resumeAutoPausedPlan(planId: string): Promise<StrategyPlan | undefined> {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const [plan] = await db.update(strategyPlans)
      .set({
        deploymentStatus: "active",
        autoPauseReason: null,
        autoPausedAt: null,
        consecutiveCapitalSkips: 0,
        updatedAt: now,
      })
      .where(and(eq(strategyPlans.id, planId), eq(strategyPlans.autoPauseReason, "insufficient_funds")))
      .returning();
    return plan || undefined;
  }

  async getStrategyTrade(id: string): Promise<StrategyTrade | undefined> {
    const [result] = await db.select().from(strategyTrades).where(eq(strategyTrades.id, id));
    return result;
  }

  async getStrategyTradesByPlan(planId: string): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades).where(eq(strategyTrades.planId, planId)).orderBy(desc(strategyTrades.createdAt));
  }

  async getStrategyTradesByWebhookDataId(webhookDataId: string): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(eq(strategyTrades.webhookDataId, webhookDataId))
      .orderBy(desc(strategyTrades.createdAt));
  }

  async getOpenTradesByPlan(planId: string): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(and(
        eq(strategyTrades.planId, planId),
        eq(strategyTrades.status, "open")
      ));
  }

  async getUnclosedTradesByPlan(planId: string): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(and(
        eq(strategyTrades.planId, planId),
        inArray(strategyTrades.status, ["open", "close_failed"])
      ));
  }

  async getUnresolvedTradesByPlan(planId: string): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(and(
        eq(strategyTrades.planId, planId),
        inArray(strategyTrades.status, ["unresolved", "pending_basket"]),
      ))
      .orderBy(desc(strategyTrades.createdAt));
  }

  async getTradesByStatuses(statuses: string[]): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(inArray(strategyTrades.status, statuses))
      .orderBy(desc(strategyTrades.createdAt));
  }

  async getUnsettledClosedTrades(): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(and(
        eq(strategyTrades.status, "closed"),
        eq(strategyTrades.pnlCalculated, false)
      ));
  }

  async markTradesPnlCalculated(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await db.update(strategyTrades)
      .set({ pnlCalculated: true })
      .where(inArray(strategyTrades.id, ids));
  }

  async getOpenTradesWithTsl(): Promise<StrategyTrade[]> {
    return await db.select().from(strategyTrades)
      .where(and(
        inArray(strategyTrades.status, ["open", "partially_closed"]),
        isNotNull(strategyTrades.trailingStep),
        gt(strategyTrades.trailingStep, 0)
      ));
  }

  async getTradeByOrderId(orderId: string): Promise<StrategyTrade | undefined> {
    const [result] = await db.select().from(strategyTrades)
      .where(eq(strategyTrades.orderId, orderId))
      .limit(1);
    return result;
  }

  async createExecutionBasket(basket: InsertStrategyExecutionBasket): Promise<StrategyExecutionBasket> {
    const [row] = await db.insert(strategyExecutionBaskets)
      .values({ ...basket, id: randomUUID() })
      .returning();
    return row;
  }

  async updateExecutionBasket(
    id: string,
    patch: Partial<InsertStrategyExecutionBasket>,
  ): Promise<StrategyExecutionBasket | undefined> {
    const [row] = await db.update(strategyExecutionBaskets)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(strategyExecutionBaskets.id, id))
      .returning();
    return row;
  }

  async getExecutionBasketsByProfile(brokerConfigId: string, limit = 100): Promise<StrategyExecutionBasket[]> {
    return db.select().from(strategyExecutionBaskets)
      .where(eq(strategyExecutionBaskets.brokerConfigId, brokerConfigId))
      .orderBy(desc(strategyExecutionBaskets.startedAt))
      .limit(Math.max(1, Math.min(500, Math.floor(limit))));
  }

  async getExecutionBasketById(id: string): Promise<StrategyExecutionBasket | undefined> {
    const [row] = await db.select().from(strategyExecutionBaskets)
      .where(eq(strategyExecutionBaskets.id, id))
      .limit(1);
    return row;
  }

  async createOrderAttempt(attempt: InsertStrategyOrderAttempt): Promise<StrategyOrderAttempt> {
    const [row] = await db.insert(strategyOrderAttempts)
      .values({ ...attempt, id: randomUUID() })
      .returning();
    return row;
  }

  async updateOrderAttempt(
    id: string,
    patch: Partial<InsertStrategyOrderAttempt>,
  ): Promise<StrategyOrderAttempt | undefined> {
    const [row] = await db.update(strategyOrderAttempts)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(strategyOrderAttempts.id, id))
      .returning();
    return row;
  }

  async getOrderAttemptsByProfile(brokerConfigId: string, limit = 200): Promise<StrategyOrderAttempt[]> {
    return db.select().from(strategyOrderAttempts)
      .where(eq(strategyOrderAttempts.brokerConfigId, brokerConfigId))
      .orderBy(desc(strategyOrderAttempts.createdAt))
      .limit(Math.max(1, Math.min(1000, Math.floor(limit))));
  }

  async getOrderAttemptsByPlan(planId: string, limit = 200): Promise<StrategyOrderAttempt[]> {
    return db.select().from(strategyOrderAttempts)
      .where(eq(strategyOrderAttempts.planId, planId))
      .orderBy(desc(strategyOrderAttempts.createdAt))
      .limit(Math.max(1, Math.min(1000, Math.floor(limit))));
  }

  async getOrderAttemptByPlatformRef(platformOrderRef: string): Promise<StrategyOrderAttempt | undefined> {
    const [row] = await db.select().from(strategyOrderAttempts)
      .where(eq(strategyOrderAttempts.platformOrderRef, platformOrderRef))
      .limit(1);
    return row;
  }

  async createTradeReconciliationEvent(
    event: InsertStrategyTradeReconciliationEvent,
  ): Promise<StrategyTradeReconciliationEvent> {
    const [inserted] = await db.insert(strategyTradeReconciliationEvents)
      .values({ ...event, id: randomUUID() })
      .onConflictDoNothing()
      .returning();
    if (inserted) return inserted;

    if (event.notificationDedupKey) {
      const [existing] = await db.select().from(strategyTradeReconciliationEvents)
        .where(eq(strategyTradeReconciliationEvents.notificationDedupKey, event.notificationDedupKey))
        .limit(1);
      if (existing) return existing;
    }
    throw new Error("Reconciliation event insert conflicted without a matching notification deduplication key");
  }

  async updateTradeReconciliationEvent(
    id: string,
    patch: Partial<InsertStrategyTradeReconciliationEvent>,
  ): Promise<StrategyTradeReconciliationEvent | undefined> {
    const [row] = await db.update(strategyTradeReconciliationEvents)
      .set(patch)
      .where(eq(strategyTradeReconciliationEvents.id, id))
      .returning();
    return row;
  }

  async getReconciliationEventByDedupKey(key: string): Promise<StrategyTradeReconciliationEvent | undefined> {
    const [row] = await db.select().from(strategyTradeReconciliationEvents)
      .where(eq(strategyTradeReconciliationEvents.notificationDedupKey, key))
      .limit(1);
    return row;
  }

  async getReconciliationEventsByProfile(
    brokerConfigId: string,
    limit = 200,
  ): Promise<StrategyTradeReconciliationEvent[]> {
    return db.select().from(strategyTradeReconciliationEvents)
      .where(eq(strategyTradeReconciliationEvents.brokerConfigId, brokerConfigId))
      .orderBy(desc(strategyTradeReconciliationEvents.createdAt))
      .limit(Math.max(1, Math.min(1000, Math.floor(limit))));
  }

  async getReconciliationEventsByPlan(
    planId: string,
    limit = 200,
  ): Promise<StrategyTradeReconciliationEvent[]> {
    return db.select().from(strategyTradeReconciliationEvents)
      .where(eq(strategyTradeReconciliationEvents.planId, planId))
      .orderBy(desc(strategyTradeReconciliationEvents.createdAt))
      .limit(Math.max(1, Math.min(1000, Math.floor(limit))));
  }

  async getUnresolvedEpisodeStart(tradeId: string): Promise<Date | undefined> {
    const [latestTerminalEvent] = await db.select({ createdAt: strategyTradeReconciliationEvents.createdAt })
      .from(strategyTradeReconciliationEvents)
      .where(and(
        eq(strategyTradeReconciliationEvents.tradeId, tradeId),
        ne(strategyTradeReconciliationEvents.resolution, "unresolved"),
      ))
      .orderBy(desc(strategyTradeReconciliationEvents.createdAt))
      .limit(1);
    const conditions = [
      eq(strategyTradeReconciliationEvents.tradeId, tradeId),
      eq(strategyTradeReconciliationEvents.resolution, "unresolved"),
    ];
    if (latestTerminalEvent) {
      conditions.push(gt(strategyTradeReconciliationEvents.createdAt, latestTerminalEvent.createdAt));
    }
    const [firstCurrentEpisodeEvent] = await db.select({ createdAt: strategyTradeReconciliationEvents.createdAt })
      .from(strategyTradeReconciliationEvents)
      .where(and(...conditions))
      .orderBy(asc(strategyTradeReconciliationEvents.createdAt))
      .limit(1);
    return firstCurrentEpisodeEvent?.createdAt;
  }

  async createStrategyTrade(trade: InsertStrategyTrade): Promise<StrategyTrade> {
    const id = randomUUID();
    const unresolvedSince = UNRESOLVED_TRADE_EPISODE_STATUSES.includes(trade.status || "")
      ? trade.unresolvedSince ?? new Date()
      : null;
    const [result] = await db.insert(strategyTrades).values({ ...trade, id, unresolvedSince }).returning();
    return result;
  }

  async createOrGetUnresolvedStrategyTrade(trade: InsertStrategyTrade): Promise<StrategyTrade> {
    return db.transaction(async (tx) => {
      const [plan] = await tx.select({ deploymentStatus: strategyPlans.deploymentStatus })
        .from(strategyPlans)
        .where(eq(strategyPlans.id, trade.planId))
        .for("update");
      if (!plan) throw new Error("Cannot persist an unresolved trade for a missing strategy plan");

      if (trade.webhookDataId) {
        const [terminalForSignal] = await tx.select().from(strategyTrades)
          .where(and(
            eq(strategyTrades.planId, trade.planId),
            eq(strategyTrades.webhookDataId, trade.webhookDataId),
            eq(strategyTrades.legIndex, trade.legIndex ?? 0),
            inArray(strategyTrades.status, ["closed", "auto_resolved_timeout"]),
          ))
          .limit(1);
        if (terminalForSignal) return terminalForSignal;
      }

      const orderLookup = trade.orderId
        ? and(eq(strategyTrades.planId, trade.planId), eq(strategyTrades.orderId, trade.orderId))
        : undefined;
      if (orderLookup) {
        const [closedByOrderId] = await tx.select().from(strategyTrades).where(orderLookup).limit(1);
        if (["closed", "auto_resolved_timeout"].includes(closedByOrderId?.status || "")) return closedByOrderId;
      }
      if (plan.deploymentStatus === "closed") {
        throw new Error("A closed strategy cannot create a new unresolved trade record.");
      }

      if (!trade.orderId && trade.webhookDataId) {
        const [pendingWithoutOrderId] = await tx.select().from(strategyTrades)
          .where(and(
            eq(strategyTrades.planId, trade.planId),
            eq(strategyTrades.webhookDataId, trade.webhookDataId),
            eq(strategyTrades.legIndex, trade.legIndex ?? 0),
            isNull(strategyTrades.orderId),
            eq(strategyTrades.status, "pending_basket"),
          ))
          .limit(1);
        if (pendingWithoutOrderId) {
          const [updated] = await tx.update(strategyTrades)
            .set({
              status: "unresolved",
              unresolvedSince: sql`COALESCE(${strategyTrades.unresolvedSince}, ${new Date()})`,
              requestedQuantity: trade.requestedQuantity,
              quantity: trade.quantity,
              price: trade.price,
              rejectedReason: trade.rejectedReason,
              updatedAt: trade.updatedAt,
            })
            .where(and(eq(strategyTrades.id, pendingWithoutOrderId.id), eq(strategyTrades.status, "pending_basket")))
            .returning();
          if (updated) return updated;
        }
      }

      const [inserted] = await tx.insert(strategyTrades)
        .values({ ...trade, id: randomUUID(), status: "unresolved", unresolvedSince: trade.unresolvedSince ?? new Date() })
        .onConflictDoNothing()
        .returning();
      if (inserted) return inserted;

      const lookup = orderLookup ?? (trade.webhookDataId
        ? and(
            eq(strategyTrades.planId, trade.planId),
            eq(strategyTrades.webhookDataId, trade.webhookDataId),
            eq(strategyTrades.legIndex, trade.legIndex ?? 0),
            isNull(strategyTrades.orderId),
            eq(strategyTrades.status, "unresolved"),
          )
        : undefined);
      if (!lookup) throw new Error("Cannot make an unresolved order idempotent without an order or signal ID");

      const [existing] = await tx.select().from(strategyTrades).where(lookup).limit(1);
      if (!existing) throw new Error("Unresolved order insert conflicted but its existing row could not be found");
      if (!["unresolved", "pending_basket"].includes(existing.status)) return existing;

      const [updated] = await tx.update(strategyTrades)
        .set({
          status: "unresolved",
          unresolvedSince: sql`COALESCE(${strategyTrades.unresolvedSince}, ${new Date()})`,
          requestedQuantity: trade.requestedQuantity,
          quantity: trade.quantity,
          price: trade.price,
          rejectedReason: trade.rejectedReason,
          updatedAt: trade.updatedAt,
        })
        .where(and(
          eq(strategyTrades.id, existing.id),
          inArray(strategyTrades.status, ["unresolved", "pending_basket"]),
        ))
        .returning();
      return updated || existing;
    });
  }

  async updateUnresolvedStrategyTrade(id: string, patch: Partial<InsertStrategyTrade>): Promise<StrategyTrade | undefined> {
    const [row] = await db.update(strategyTrades).set(withTradeEpisodeTimestamp(patch))
      .where(and(eq(strategyTrades.id, id), inArray(strategyTrades.status, ["unresolved", "pending_basket"])))
      .returning();
    return row;
  }

  async timeoutUnresolvedStrategyTradeWithEvent(
    id: string,
    deadline: Date,
    timedOutAt: Date,
    event: InsertStrategyTradeReconciliationEvent,
  ): Promise<{ trade: StrategyTrade; event: StrategyTradeReconciliationEvent } | undefined> {
    return db.transaction(async (tx) => {
      const [trade] = await tx.update(strategyTrades)
        .set({
          status: "auto_resolved_timeout",
          unresolvedSince: null,
          updatedAt: timedOutAt.toISOString(),
        })
        .where(and(
          eq(strategyTrades.id, id),
          inArray(strategyTrades.status, UNRESOLVED_TRADE_EPISODE_STATUSES),
          lte(strategyTrades.unresolvedSince, deadline),
        ))
        .returning();
      if (!trade) return undefined;

      const [createdEvent] = await tx.insert(strategyTradeReconciliationEvents)
        .values({ ...event, id: randomUUID() })
        .returning();
      return { trade, event: createdEvent };
    });
  }

  async finalizeUnresolvedKotakBasket(items: Array<{
    tradeId: string;
    tradePatch: Partial<InsertStrategyTrade>;
    actionTaken: string;
  }>): Promise<StrategyTrade[]> {
    return db.transaction(async (tx) => {
      const finalized: StrategyTrade[] = [];
      for (const item of items) {
        const [row] = await tx.update(strategyTrades)
          .set(withTradeEpisodeTimestamp(item.tradePatch))
          .where(and(
            eq(strategyTrades.id, item.tradeId),
            inArray(strategyTrades.status, ["unresolved", "pending_basket"]),
          ))
          .returning();
        if (!row) throw new Error("Unresolved Kotak basket changed during finalization");
        await tx.update(brokerErrorEvents)
          .set({ reconciliationStatus: "resolved", actionTaken: item.actionTaken })
          .where(eq(brokerErrorEvents.tradeId, item.tradeId));
        finalized.push(row);
      }
      return finalized;
    });
  }

  async updateStrategyTrade(id: string, trade: Partial<InsertStrategyTrade>): Promise<StrategyTrade | undefined> {
    const where = trade.status && trade.status !== "closed"
      ? and(eq(strategyTrades.id, id), ne(strategyTrades.status, "closed"))
      : eq(strategyTrades.id, id);
    const [result] = await db.update(strategyTrades).set(withTradeEpisodeTimestamp(trade)).where(where).returning();
    return result;
  }

  async deleteStrategyTradesByPlan(planId: string, olderThanDays?: number): Promise<number> {
    if (olderThanDays) {
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
      const result = await db.delete(strategyTrades)
        .where(and(
          eq(strategyTrades.planId, planId),
          lt(strategyTrades.createdAt, cutoff.toISOString()),
          ne(strategyTrades.status, "unresolved"),
          ne(strategyTrades.status, "pending_basket"),
        ))
        .returning();
      return result.length;
    }
    return this.deleteAllStrategyTradesByPlan(planId);
  }

  async deleteAllStrategyTradesByPlan(planId: string): Promise<number> {
    const result = await db.delete(strategyTrades)
      .where(and(
        eq(strategyTrades.planId, planId),
        ne(strategyTrades.status, "unresolved"),
        ne(strategyTrades.status, "pending_basket"),
      ))
      .returning();
    return result.length;
  }

  async deleteStrategyTradesOlderThan(days: number): Promise<number> {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const result = await db.delete(strategyTrades)
      .where(and(
        lt(strategyTrades.createdAt, cutoff.toISOString()),
        ne(strategyTrades.status, "unresolved"),
        ne(strategyTrades.status, "pending_basket"),
      ))
      .returning();
    return result.length;
  }

  async getStrategyDailyPnl(planId: string): Promise<StrategyDailyPnl[]> {
    return await db.select().from(strategyDailyPnl).where(eq(strategyDailyPnl.planId, planId)).orderBy(desc(strategyDailyPnl.date));
  }

  async createStrategyDailyPnl(entry: InsertStrategyDailyPnl): Promise<StrategyDailyPnl> {
    const id = randomUUID();
    const [result] = await db.insert(strategyDailyPnl).values({ ...entry, id }).returning();
    return result;
  }

  async updateStrategyDailyPnl(id: string, entry: Partial<InsertStrategyDailyPnl>): Promise<StrategyDailyPnl | undefined> {
    const [result] = await db.update(strategyDailyPnl).set(entry).where(eq(strategyDailyPnl.id, id)).returning();
    return result;
  }

  async deleteStrategyDailyPnlByPlan(planId: string, olderThanDays?: number): Promise<number> {
    if (olderThanDays !== undefined) {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - olderThanDays);
      const cutoffStr = cutoff.toISOString().split("T")[0];
      const result = await db.delete(strategyDailyPnl).where(and(eq(strategyDailyPnl.planId, planId), lt(strategyDailyPnl.date, cutoffStr))).returning();
      return result.length;
    }
    return this.deleteAllStrategyDailyPnlByPlan(planId);
  }

  async deleteAllStrategyDailyPnlByPlan(planId: string): Promise<number> {
    const result = await db.delete(strategyDailyPnl).where(eq(strategyDailyPnl.planId, planId)).returning();
    return result.length;
  }

  // Trading Data (mock data for demonstration - will be replaced by live data)
  async getPositions(): Promise<Position[]> {
    return [
      {
        trading_symbol: "COFORGE",
        exchange: "NSE",
        quantity: 375,
        buy_avg: 2.40,
        sell_avg: 0,
        pnl: 75.90,
        ltp: 2.30,
        product_type: "NRML",
        option_type: "CALL",
        strike_price: 1900,
        expiry: "27 JAN",
        realised_pnl: 0,
        unrealised_pnl: 75.90,
      },
      {
        trading_symbol: "ENGINERSIN",
        exchange: "NSE",
        quantity: 25,
        buy_avg: 248.00,
        sell_avg: 0,
        pnl: -1791.50,
        ltp: 176.34,
        product_type: "PAY LATER",
        realised_pnl: 0,
        unrealised_pnl: -1791.50,
      },
      {
        trading_symbol: "GOLDBEES",
        exchange: "NSE",
        quantity: 250,
        buy_avg: 127.18,
        sell_avg: 0,
        pnl: -711.00,
        ltp: 124.34,
        product_type: "PAY LATER",
        realised_pnl: 0,
        unrealised_pnl: -711.00,
      },
      {
        trading_symbol: "HINDZINC",
        exchange: "NSE",
        quantity: 28,
        buy_avg: 622.14,
        sell_avg: 0,
        pnl: 1291.00,
        ltp: 668.25,
        product_type: "PAY LATER",
        realised_pnl: 0,
        unrealised_pnl: 1291.00,
      },
      {
        trading_symbol: "JWL",
        exchange: "NSE",
        quantity: 25,
        buy_avg: 326.55,
        sell_avg: 0,
        pnl: -275.00,
        ltp: 315.55,
        product_type: "PAY LATER",
        realised_pnl: 0,
        unrealised_pnl: -275.00,
      },
      {
        trading_symbol: "KPITTECH",
        exchange: "NSE",
        quantity: 850,
        buy_avg: 1.96,
        sell_avg: 0,
        pnl: -2119.05,
        ltp: 0.30,
        product_type: "NRML",
        option_type: "CALL",
        strike_price: 1300,
        expiry: "27 JAN",
        realised_pnl: 0,
        unrealised_pnl: -2119.05,
      },
      {
        trading_symbol: "NHPC",
        exchange: "NSE",
        quantity: 200,
        buy_avg: 78.80,
        sell_avg: 0,
        pnl: -270.00,
        ltp: 77.45,
        product_type: "PAY LATER",
        realised_pnl: 0,
        unrealised_pnl: -270.00,
      },
      {
        trading_symbol: "OIL",
        exchange: "NSE",
        quantity: 15,
        buy_avg: 428.10,
        sell_avg: 0,
        pnl: 208.75,
        ltp: 436.45,
        product_type: "PAY LATER",
        realised_pnl: 0,
        unrealised_pnl: 208.75,
      },
    ];
  }

  async getOrders(): Promise<Order[]> {
    return [
      {
        order_id: "ORD001",
        trading_symbol: "RELIANCE",
        transaction_type: "B",
        quantity: 10,
        price: 2450.50,
        status: "COMPLETE",
        order_type: "L",
        exchange: "NSE",
        timestamp: "2026-01-22 09:30:15",
      },
      {
        order_id: "ORD002",
        trading_symbol: "HDFCBANK",
        transaction_type: "B",
        quantity: 20,
        price: 1680.00,
        status: "PENDING",
        order_type: "L",
        exchange: "NSE",
        timestamp: "2026-01-22 10:15:00",
      },
      {
        order_id: "ORD003",
        trading_symbol: "INFY",
        transaction_type: "S",
        quantity: 15,
        price: 1550.00,
        status: "CANCELLED",
        order_type: "L",
        exchange: "NSE",
        timestamp: "2026-01-22 11:00:30",
      },
    ];
  }

  async getHoldings(): Promise<Holding[]> {
    return [
      {
        trading_symbol: "TATASTEEL",
        quantity: 100,
        average_price: 125.50,
        current_price: 142.75,
        invested_value: 12550.00,
        current_value: 14275.00,
        pnl: 1725.00,
        pnl_percent: 13.75,
        today_pnl: 150.00,
        today_pnl_percent: 1.06,
        prev_close: 141.25,
      },
      {
        trading_symbol: "WIPRO",
        quantity: 50,
        average_price: 420.00,
        current_price: 455.50,
        invested_value: 21000.00,
        current_value: 22775.00,
        pnl: 1775.00,
        pnl_percent: 8.45,
        today_pnl: 125.00,
        today_pnl_percent: 0.55,
        prev_close: 453.00,
      },
      {
        trading_symbol: "ICICIBANK",
        quantity: 30,
        average_price: 980.00,
        current_price: 1050.25,
        invested_value: 29400.00,
        current_value: 31507.50,
        pnl: 2107.50,
        pnl_percent: 7.17,
        today_pnl: -75.00,
        today_pnl_percent: -0.24,
        prev_close: 1052.75,
      },
      {
        trading_symbol: "SBIN",
        quantity: 75,
        average_price: 650.00,
        current_price: 625.00,
        invested_value: 48750.00,
        current_value: 46875.00,
        pnl: -1875.00,
        pnl_percent: -3.85,
        today_pnl: 562.50,
        today_pnl_percent: 1.21,
        prev_close: 617.50,
      },
    ];
  }

  async getPortfolioSummary(): Promise<PortfolioSummary> {
    return {
      totalValue: 2850000,
      dayPnL: 12500,
      totalPnL: 185000,
      availableMargin: 450000,
    };
  }

  // Broker Field Mappings - PERSISTENT in PostgreSQL
  async getBrokerFieldMappings(brokerName: string, category?: string): Promise<BrokerFieldMapping[]> {
    if (category) {
      return db.select().from(broker_field_mappings)
        .where(and(eq(broker_field_mappings.brokerName, brokerName), eq(broker_field_mappings.category, category)))
        .orderBy(broker_field_mappings.sortOrder);
    }
    return db.select().from(broker_field_mappings)
      .where(eq(broker_field_mappings.brokerName, brokerName))
      .orderBy(broker_field_mappings.sortOrder);
  }

  async getBrokerFieldMappingById(id: number): Promise<BrokerFieldMapping | undefined> {
    const [row] = await db.select().from(broker_field_mappings).where(eq(broker_field_mappings.id, id));
    return row;
  }

  async getBrokerFieldMappingStats(brokerName: string): Promise<{ matched: number; pending: number; gap: number; not_applicable: number; total: number }> {
    const rows = await db.select({
      status: broker_field_mappings.matchStatus,
      count: sql<number>`count(*)::int`,
    }).from(broker_field_mappings)
      .where(eq(broker_field_mappings.brokerName, brokerName))
      .groupBy(broker_field_mappings.matchStatus);
    const stats = { matched: 0, pending: 0, gap: 0, not_applicable: 0, total: 0 };
    for (const r of rows) {
      const key = r.status as keyof typeof stats;
      if (key in stats) stats[key] = r.count;
      stats.total += r.count;
    }
    return stats;
  }

  async upsertBrokerFieldMappings(fields: InsertBrokerFieldMapping[]): Promise<BrokerFieldMapping[]> {
    const results: BrokerFieldMapping[] = [];
    for (const field of fields) {
      const existing = await db.select().from(broker_field_mappings)
        .where(and(
          eq(broker_field_mappings.brokerName, field.brokerName),
          eq(broker_field_mappings.category, field.category),
          eq(broker_field_mappings.fieldCode, field.fieldCode),
          eq(broker_field_mappings.endpoint, field.endpoint || ""),
        ))
        .limit(1);
      if (existing.length > 0) {
        const [updated] = await db.update(broker_field_mappings)
          .set({
            fieldName: field.fieldName,
            fieldType: field.fieldType,
            fieldDescription: field.fieldDescription,
            direction: field.direction,
            universalFieldName: field.universalFieldName,
            matchStatus: field.matchStatus,
            allowedValues: field.allowedValues,
            defaultValue: field.defaultValue,
            isRequired: field.isRequired,
            sortOrder: field.sortOrder,
            notes: field.notes,
          })
          .where(eq(broker_field_mappings.id, existing[0].id))
          .returning();
        results.push(updated);
      } else {
        const [inserted] = await db.insert(broker_field_mappings).values(field).returning();
        results.push(inserted);
      }
    }
    return results;
  }

  async updateBrokerFieldMapping(id: number, data: Partial<InsertBrokerFieldMapping>): Promise<BrokerFieldMapping | undefined> {
    const [updated] = await db.update(broker_field_mappings).set(data).where(eq(broker_field_mappings.id, id)).returning();
    return updated;
  }

  async deleteBrokerFieldMappings(brokerName: string): Promise<number> {
    const deleted = await db.delete(broker_field_mappings).where(eq(broker_field_mappings.brokerName, brokerName)).returning();
    return deleted.length;
  }

  // Universal Fields - PERSISTENT in PostgreSQL
  async getUniversalFields(category?: string): Promise<UniversalField[]> {
    if (category) {
      return db.select().from(universal_fields)
        .where(eq(universal_fields.category, category))
        .orderBy(universal_fields.category, universal_fields.fieldName);
    }
    return db.select().from(universal_fields)
      .orderBy(universal_fields.category, universal_fields.fieldName);
  }

  async getUniversalField(id: number): Promise<UniversalField | undefined> {
    const [field] = await db.select().from(universal_fields).where(eq(universal_fields.id, id)).limit(1);
    return field;
  }

  async createUniversalField(field: InsertUniversalField): Promise<UniversalField> {
    const [created] = await db.insert(universal_fields).values(field).returning();
    return created;
  }

  async updateUniversalField(id: number, data: Partial<InsertUniversalField>): Promise<UniversalField | undefined> {
    const [updated] = await db.update(universal_fields).set(data).where(eq(universal_fields.id, id)).returning();
    return updated;
  }

  async deleteUniversalField(id: number): Promise<boolean> {
    const deleted = await db.delete(universal_fields).where(eq(universal_fields.id, id)).returning();
    return deleted.length > 0;
  }

  async ensureUniversalFields(): Promise<{ inserted: number; existing: number }> {
    const existing = await db.select().from(universal_fields);
    if (existing.length > 0) {
      return { inserted: 0, existing: existing.length };
    }

    const UNIVERSAL_FIELDS_DATA: InsertUniversalField[] = [
      { fieldName: "mobileNumber", displayName: "Mobile Number", category: "auth", dataType: "string" },
      { fieldName: "mpin", displayName: "Mpin", category: "auth", dataType: "string" },
      { fieldName: "totp", displayName: "Totp", category: "auth", dataType: "string" },
      { fieldName: "ucc", displayName: "Ucc", category: "auth", dataType: "string" },
      { fieldName: "accountId", displayName: "Account Id", category: "data", dataType: "string" },
      { fieldName: "algoCategory", displayName: "Algo Category", category: "data", dataType: "string" },
      { fieldName: "algoId", displayName: "Algo Id", category: "data", dataType: "string" },
      { fieldName: "algoSeqNo", displayName: "Algo Seq No", category: "data", dataType: "string" },
      { fieldName: "appInstallId", displayName: "App Install Id", category: "data", dataType: "string" },
      { fieldName: "averagePrice", displayName: "Average Price", category: "data", dataType: "string" },
      { fieldName: "boardLotQty", displayName: "Board Lot Qty", category: "data", dataType: "string" },
      { fieldName: "boeSeconds", displayName: "Boe Seconds", category: "data", dataType: "string" },
      { fieldName: "brokerClient", displayName: "Broker Client", category: "data", dataType: "string" },
      { fieldName: "cancelledQuantity", displayName: "Cancelled Quantity", category: "data", dataType: "string" },
      { fieldName: "classification", displayName: "Classification", category: "data", dataType: "string" },
      { fieldName: "coverOrderPct", displayName: "Cover Order Pct", category: "data", dataType: "string" },
      { fieldName: "defaultMktProtectionValue", displayName: "Default Mkt Protection Value", category: "data", dataType: "string" },
      { fieldName: "disclosedQtyPct", displayName: "Disclosed Qty Pct", category: "data", dataType: "string" },
      { fieldName: "disclosedQuantity", displayName: "Disclosed Quantity", category: "data", dataType: "string" },
      { fieldName: "exchange", displayName: "Exchange", category: "data", dataType: "string" },
      { fieldName: "exchangeConfirmTime", displayName: "Exchange Confirm Time", category: "data", dataType: "string" },
      { fieldName: "exchangeOrderId", displayName: "Exchange Order Id", category: "data", dataType: "string" },
      { fieldName: "exchangeUserInfo", displayName: "Exchange User Info", category: "data", dataType: "string" },
      { fieldName: "expiryDate", displayName: "Expiry Date", category: "data", dataType: "string" },
      { fieldName: "expiryDateSsb", displayName: "Expiry Date Ssb", category: "data", dataType: "string" },
      { fieldName: "filledQuantity", displayName: "Filled Quantity", category: "data", dataType: "string" },
      { fieldName: "genDenominator", displayName: "Gen Denominator", category: "data", dataType: "string" },
      { fieldName: "genNumerator", displayName: "Gen Numerator", category: "data", dataType: "string" },
      { fieldName: "guiOrderId", displayName: "Gui Order Id", category: "data", dataType: "string" },
      { fieldName: "instrumentType", displayName: "Instrument Type", category: "data", dataType: "string" },
      { fieldName: "lastUpdateTime", displayName: "Last Update Time", category: "data", dataType: "string" },
      { fieldName: "locationId", displayName: "Location Id", category: "data", dataType: "string" },
      { fieldName: "lotSize", displayName: "Lot Size", category: "data", dataType: "string" },
      { fieldName: "minQuantity", displayName: "Min Quantity", category: "data", dataType: "string" },
      { fieldName: "mktProtection", displayName: "Mkt Protection", category: "data", dataType: "string" },
      { fieldName: "mktProtectionFlag", displayName: "Mkt Protection Flag", category: "data", dataType: "string" },
      { fieldName: "mktProtectionPct", displayName: "Mkt Protection Pct", category: "data", dataType: "string" },
      { fieldName: "modifiedBy", displayName: "Modified By", category: "data", dataType: "string" },
      { fieldName: "multiplier", displayName: "Multiplier", category: "data", dataType: "string" },
      { fieldName: "noMktProtectionFlag", displayName: "No Mkt Protection Flag", category: "data", dataType: "string" },
      { fieldName: "optionType", displayName: "Option Type", category: "data", dataType: "string" },
      { fieldName: "orderAutoStatus", displayName: "Order Auto Status", category: "data", dataType: "string" },
      { fieldName: "orderCreate", displayName: "Order Create", category: "data", dataType: "string" },
      { fieldName: "orderEntryTime", displayName: "Order Entry Time", category: "data", dataType: "string" },
      { fieldName: "orderGenType", displayName: "Order Gen Type", category: "data", dataType: "string" },
      { fieldName: "orderModificationNo", displayName: "Order Modification No", category: "data", dataType: "string" },
      { fieldName: "orderNo", displayName: "Order No", category: "data", dataType: "string" },
      { fieldName: "orderSource", displayName: "Order Source", category: "data", dataType: "string" },
      { fieldName: "orderStatus", displayName: "Order Status", category: "data", dataType: "string" },
      { fieldName: "orderTimestamp", displayName: "Order Timestamp", category: "data", dataType: "string" },
      { fieldName: "orderValidityDate", displayName: "Order Validity Date", category: "data", dataType: "string" },
      { fieldName: "precision", displayName: "Precision", category: "data", dataType: "string" },
      { fieldName: "price", displayName: "Price", category: "data", dataType: "string" },
      { fieldName: "priceDenominator", displayName: "Price Denominator", category: "data", dataType: "string" },
      { fieldName: "priceNumerator", displayName: "Price Numerator", category: "data", dataType: "string" },
      { fieldName: "priceType", displayName: "Price Type", category: "data", dataType: "string" },
      { fieldName: "productType", displayName: "Product Type", category: "data", dataType: "string" },
      { fieldName: "quantity", displayName: "Quantity", category: "data", dataType: "string" },
      { fieldName: "refLimitPrice", displayName: "Ref Limit Price", category: "data", dataType: "string" },
      { fieldName: "rejectionReason", displayName: "Rejection Reason", category: "data", dataType: "string" },
      { fieldName: "remarks", displayName: "Remarks", category: "data", dataType: "string" },
      { fieldName: "reportType", displayName: "Report Type", category: "data", dataType: "string" },
      { fieldName: "requestId", displayName: "Request Id", category: "data", dataType: "string" },
      { fieldName: "series", displayName: "Series", category: "data", dataType: "string" },
      { fieldName: "sipIndicator", displayName: "Sip Indicator", category: "data", dataType: "string" },
      { fieldName: "status", displayName: "Status", category: "data", dataType: "string" },
      { fieldName: "strategyCode", displayName: "Strategy Code", category: "data", dataType: "string" },
      { fieldName: "strikePrice", displayName: "Strike Price", category: "data", dataType: "string" },
      { fieldName: "symbol", displayName: "Symbol", category: "data", dataType: "string" },
      { fieldName: "symbolOrderId", displayName: "Symbol Order Id", category: "data", dataType: "string" },
      { fieldName: "tickSize", displayName: "Tick Size", category: "data", dataType: "string" },
      { fieldName: "token", displayName: "Token", category: "data", dataType: "string" },
      { fieldName: "tradingSymbol", displayName: "Trading Symbol", category: "data", dataType: "string" },
      { fieldName: "transactionType", displayName: "Transaction Type", category: "data", dataType: "string" },
      { fieldName: "triggerPrice", displayName: "Trigger Price", category: "data", dataType: "string" },
      { fieldName: "unfilledSize", displayName: "Unfilled Size", category: "data", dataType: "string" },
      { fieldName: "updateReceivedTime", displayName: "Update Received Time", category: "data", dataType: "string" },
      { fieldName: "userId", displayName: "User Id", category: "data", dataType: "string" },
      { fieldName: "userSeconds", displayName: "User Seconds", category: "data", dataType: "string" },
      { fieldName: "validity", displayName: "Validity", category: "data", dataType: "string" },
      { fieldName: "vendorCode", displayName: "Vendor Code", category: "data", dataType: "string" },
      { fieldName: "closingPrice", displayName: "Closing Price", category: "holding", dataType: "string" },
      { fieldName: "cmotCode", displayName: "Cmot Code", category: "holding", dataType: "string" },
      { fieldName: "deliveryPnl", displayName: "Delivery Pnl", category: "holding", dataType: "string" },
      { fieldName: "displaySymbol", displayName: "Display Symbol", category: "holding", dataType: "string" },
      { fieldName: "exchangeIdentifier", displayName: "Exchange Identifier", category: "holding", dataType: "string" },
      { fieldName: "instrumentName", displayName: "Instrument Name", category: "holding", dataType: "string" },
      { fieldName: "instrumentStatus", displayName: "Instrument Status", category: "holding", dataType: "string" },
      { fieldName: "instrumentToken", displayName: "Instrument Token", category: "holding", dataType: "string" },
      { fieldName: "investedValue", displayName: "Invested Value", category: "holding", dataType: "string" },
      { fieldName: "isAlternateScrip", displayName: "Is Alternate Scrip", category: "holding", dataType: "string" },
      { fieldName: "logoUrl", displayName: "Logo Url", category: "holding", dataType: "string" },
      { fieldName: "marketLot", displayName: "Market Lot", category: "holding", dataType: "string" },
      { fieldName: "marketValue", displayName: "Market Value", category: "holding", dataType: "string" },
      { fieldName: "prevDayLtp", displayName: "Prev Day Ltp", category: "holding", dataType: "string" },
      { fieldName: "scripCode", displayName: "Scrip Code", category: "holding", dataType: "string" },
      { fieldName: "scripId", displayName: "Scrip Id", category: "holding", dataType: "string" },
      { fieldName: "sector", displayName: "Sector", category: "holding", dataType: "string" },
      { fieldName: "securitySubType", displayName: "Security Sub Type", category: "holding", dataType: "string" },
      { fieldName: "securityType", displayName: "Security Type", category: "holding", dataType: "string" },
      { fieldName: "sellableQuantity", displayName: "Sellable Quantity", category: "holding", dataType: "string" },
      { fieldName: "squareOffPnl", displayName: "Square Off Pnl", category: "holding", dataType: "string" },
      { fieldName: "subTotal", displayName: "Sub Total", category: "holding", dataType: "string" },
      { fieldName: "subType", displayName: "Sub Type", category: "holding", dataType: "string" },
      { fieldName: "unrealisedPnl", displayName: "Unrealised Pnl", category: "holding", dataType: "string" },
      { fieldName: "segment", displayName: "Segment", category: "limit", dataType: "string" },
      { fieldName: "afterMarketOrder", displayName: "After Market Order", category: "order", dataType: "string" },
      { fieldName: "marketProtection", displayName: "Market Protection", category: "order", dataType: "string" },
      { fieldName: "orderType", displayName: "Order Type", category: "order", dataType: "string" },
      { fieldName: "priceFlag", displayName: "Price Flag", category: "order", dataType: "string" },
      { fieldName: "profitPercent", displayName: "Profit Percent", category: "order", dataType: "string" },
      { fieldName: "stopLossPercent", displayName: "Stop Loss Percent", category: "order", dataType: "string" },
      { fieldName: "stoplossSpread", displayName: "Stoploss Spread", category: "order", dataType: "string" },
      { fieldName: "targetSpread", displayName: "Target Spread", category: "order", dataType: "string" },
      { fieldName: "trailingStoplossSpread", displayName: "Trailing Stoploss Spread", category: "order", dataType: "string" },
      { fieldName: "buyAmount", displayName: "Buy Amount", category: "position", dataType: "string" },
      { fieldName: "buyQuantity", displayName: "Buy Quantity", category: "position", dataType: "string" },
      { fieldName: "cfBuyAmount", displayName: "Cf Buy Amount", category: "position", dataType: "string" },
      { fieldName: "cfBuyQuantity", displayName: "Cf Buy Quantity", category: "position", dataType: "string" },
      { fieldName: "cfSellAmount", displayName: "Cf Sell Amount", category: "position", dataType: "string" },
      { fieldName: "cfSellQuantity", displayName: "Cf Sell Quantity", category: "position", dataType: "string" },
      { fieldName: "expiryDisplay", displayName: "Expiry Display", category: "position", dataType: "string" },
      { fieldName: "lastTradedPrice", displayName: "Last Traded Price", category: "position", dataType: "string" },
      { fieldName: "mtmPnl", displayName: "Mtm Pnl", category: "position", dataType: "string" },
      { fieldName: "positionFlag", displayName: "Position Flag", category: "position", dataType: "string" },
      { fieldName: "positionType", displayName: "Position Type", category: "position", dataType: "string" },
      { fieldName: "sellAmount", displayName: "Sell Amount", category: "position", dataType: "string" },
      { fieldName: "sellQuantity", displayName: "Sell Quantity", category: "position", dataType: "string" },
      { fieldName: "squareOffFlag", displayName: "Square Off Flag", category: "position", dataType: "string" },
      { fieldName: "uploadPrice", displayName: "Upload Price", category: "position", dataType: "string" },
    ];

    const inserted = await db.insert(universal_fields).values(UNIVERSAL_FIELDS_DATA).onConflictDoNothing().returning();
    return { inserted: inserted.length, existing: 0 };
  }

  async getInstrumentConfigs(): Promise<InstrumentConfig[]> {
    return await db.select().from(instrumentConfigs).orderBy(instrumentConfigs.ticker);
  }

  async getInstrumentConfig(ticker: string, exchange: string): Promise<InstrumentConfig | undefined> {
    const [result] = await db.select().from(instrumentConfigs)
      .where(and(eq(instrumentConfigs.ticker, ticker), eq(instrumentConfigs.exchange, exchange)));
    return result;
  }

  async upsertInstrumentConfig(data: InsertInstrumentConfig): Promise<InstrumentConfig> {
    const existing = await this.getInstrumentConfig(data.ticker, data.exchange || "NFO");
    if (existing) {
      const [updated] = await db.update(instrumentConfigs)
        .set({ ...data, updatedAt: new Date().toISOString() })
        .where(eq(instrumentConfigs.id, existing.id))
        .returning();
      return updated;
    }
    const [created] = await db.insert(instrumentConfigs)
      .values({ ...data, updatedAt: new Date().toISOString() })
      .returning();
    return created;
  }

  async addProcessFlowLogToDB(log: InsertProcessFlowLog): Promise<ProcessFlowLog> {
    const [result] = await db.insert(processFlowLogs).values({ ...log, id: randomUUID() }).returning();
    return result;
  }

  async getProcessFlowLogsFromDB(planId?: string, limit = 100): Promise<ProcessFlowLog[]> {
    if (planId) {
      return await db.select().from(processFlowLogs)
        .where(and(
          eq(processFlowLogs.planId, planId),
          not(inArray(processFlowLogs.actionTaken, TRADE_FAILURE_AUDIT_ACTIONS)),
        ))
        .orderBy(desc(processFlowLogs.timestamp))
        .limit(limit);
    }
    return await db.select().from(processFlowLogs)
      .where(not(inArray(processFlowLogs.actionTaken, TRADE_FAILURE_AUDIT_ACTIONS)))
      .orderBy(desc(processFlowLogs.timestamp))
      .limit(limit);
  }

  async getProcessFlowPlansFromDB(): Promise<{ planId: string; planName: string; count: number }[]> {
    const rows = await db.select({
      planId: processFlowLogs.planId,
      planName: processFlowLogs.planName,
      count: sql<number>`cast(count(*) as int)`,
    }).from(processFlowLogs)
      .where(not(inArray(processFlowLogs.actionTaken, TRADE_FAILURE_AUDIT_ACTIONS)))
      .groupBy(processFlowLogs.planId, processFlowLogs.planName)
      .orderBy(desc(sql`count(*)`));
    return rows;
  }

  async getTradeFailureAuditsFromDB(limit = 50): Promise<ProcessFlowLog[]> {
    return await db.select().from(processFlowLogs)
      .where(inArray(processFlowLogs.actionTaken, TRADE_FAILURE_AUDIT_ACTIONS))
      .orderBy(desc(processFlowLogs.timestamp))
      .limit(limit);
  }

  async deleteProcessFlowLogsOlderThan(days: number): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const result = await db.delete(processFlowLogs)
      .where(lt(processFlowLogs.timestamp, cutoff.toISOString()))
      .returning();
    return result.length;
  }

  async getAllErrorRoutes(): Promise<ErrorRouting[]> {
    return db.select().from(errorRouting).orderBy(errorRouting.priority, errorRouting.id);
  }

  async getActiveErrorRoutes(): Promise<ErrorRouting[]> {
    return db.select().from(errorRouting).where(eq(errorRouting.isActive, true)).orderBy(errorRouting.priority, errorRouting.id);
  }

  async createErrorRoute(route: InsertErrorRouting): Promise<ErrorRouting> {
    const [result] = await db.insert(errorRouting).values(route).returning();
    return result;
  }

  async upsertErrorRoute(route: InsertErrorRouting): Promise<boolean> {
    const result = await db.execute(
      sql`INSERT INTO error_routing (error_pattern, action_type, description, is_active, operation_scope, source_scope, kotak_code, priority)
          SELECT ${route.errorPattern}, ${route.actionType ?? "stop_retry_unresolved"}, ${route.description ?? null},
                 ${route.isActive ?? true}, ${route.operationScope ?? "any"}, ${route.sourceScope ?? "either"},
                 ${route.kotakCode ?? null}, ${route.priority ?? 100}
          WHERE NOT EXISTS (SELECT 1 FROM error_routing WHERE error_pattern = ${route.errorPattern})
           ON CONFLICT ON CONSTRAINT error_routing_match_scope_unique DO NOTHING`
    );
    return (result.rowCount ?? 0) > 0;
  }

  async updateErrorRoute(id: number, patch: Partial<InsertErrorRouting>): Promise<ErrorRouting | undefined> {
    const [result] = await db.update(errorRouting).set(patch).where(eq(errorRouting.id, id)).returning();
    return result;
  }

  async deleteErrorRoute(id: number): Promise<boolean> {
    const result = await db.delete(errorRouting).where(eq(errorRouting.id, id)).returning();
    return result.length > 0;
  }

  async createBrokerErrorEvent(event: InsertBrokerErrorEvent): Promise<BrokerErrorEvent> {
    const [row] = await db.insert(brokerErrorEvents).values({ ...event, id: randomUUID() }).returning();
    return row;
  }

  async markTradeExitUnresolved(id: string, patch: Partial<InsertStrategyTrade>): Promise<StrategyTrade | undefined> {
    // HSI may confirm a real fill concurrently; never overwrite a completed close.
    const [row] = await db.update(strategyTrades).set(withTradeEpisodeTimestamp(patch))
      .where(and(eq(strategyTrades.id, id), inArray(strategyTrades.status, ["open", "closing", "close_failed"]))).returning();
    return row;
  }

  async updateBrokerErrorEventsByTradeId(tradeId: string, patch: Partial<InsertBrokerErrorEvent>): Promise<void> {
    await db.update(brokerErrorEvents).set(patch)
      .where(eq(brokerErrorEvents.tradeId, tradeId));
  }

  async updateBrokerErrorEvent(id: string, patch: Partial<InsertBrokerErrorEvent>): Promise<void> {
    await db.update(brokerErrorEvents).set(patch).where(eq(brokerErrorEvents.id, id));
  }

  async getBrokerErrorEvents(limit = 50): Promise<BrokerErrorEvent[]> {
    return db.select().from(brokerErrorEvents).orderBy(desc(brokerErrorEvents.occurredAt)).limit(Math.min(100, Math.max(1, limit)));
  }

  async getBrokerErrorEventsForTradeOrOrderIds(tradeIds: string[], orderIds: string[]): Promise<BrokerErrorEvent[]> {
    const conditions = [];
    if (tradeIds.length > 0) conditions.push(inArray(brokerErrorEvents.tradeId, tradeIds));
    if (orderIds.length > 0) conditions.push(inArray(brokerErrorEvents.orderId, orderIds));
    if (conditions.length === 0) return [];
    return db.select().from(brokerErrorEvents)
      .where(conditions.length === 1 ? conditions[0] : or(...conditions))
      .orderBy(desc(brokerErrorEvents.occurredAt))
      .limit(100);
  }

  async deleteBrokerErrorEventsOlderThan(days: number): Promise<number> {
    const result = await db.delete(brokerErrorEvents)
      .where(and(
        lt(brokerErrorEvents.occurredAt, new Date(Date.now() - days * 86400_000)),
        or(
          isNull(brokerErrorEvents.reconciliationStatus),
          ne(brokerErrorEvents.reconciliationStatus, "unresolved"),
        ),
      )).returning({ id: brokerErrorEvents.id });
    return result.length;
  }

  async deleteAuthAuditEventsOlderThan(days: number, subjectUserId?: string): Promise<number> {
    const result = await db.delete(authAuditEvents)
      .where(subjectUserId
        ? and(
            lt(authAuditEvents.occurredAt, new Date(Date.now() - days * 86400_000)),
            eq(authAuditEvents.subjectUserId, subjectUserId),
          )
        : lt(authAuditEvents.occurredAt, new Date(Date.now() - days * 86400_000)))
      .returning({ id: authAuditEvents.id });
    return result.length;
  }

  async deleteAuthMfaRecoveryEventsOlderThan(days: number, targetUserId?: string): Promise<number> {
    const result = await db.delete(authMfaRecoveryEvents)
      .where(targetUserId
        ? and(
            lt(authMfaRecoveryEvents.occurredAt, new Date(Date.now() - days * 86400_000)),
            eq(authMfaRecoveryEvents.targetUserId, targetUserId),
          )
        : lt(authMfaRecoveryEvents.occurredAt, new Date(Date.now() - days * 86400_000)))
      .returning({ id: authMfaRecoveryEvents.id });
    return result.length;
  }

  async clearAuthAuditIpsOlderThan(days: number, userId?: string): Promise<number> {
    const cutoff = new Date(Date.now() - days * 86400_000);
    const [auditRows, recoveryRows] = await Promise.all([
      db.update(authAuditEvents)
        .set({ ipAddress: null })
        .where(userId
          ? and(
              lt(authAuditEvents.occurredAt, cutoff),
              isNotNull(authAuditEvents.ipAddress),
              eq(authAuditEvents.subjectUserId, userId),
            )
          : and(
              lt(authAuditEvents.occurredAt, cutoff),
              isNotNull(authAuditEvents.ipAddress),
            ))
        .returning({ id: authAuditEvents.id }),
      db.update(authMfaRecoveryEvents)
        .set({ ipAddress: null })
        .where(userId
          ? and(
              lt(authMfaRecoveryEvents.occurredAt, cutoff),
              isNotNull(authMfaRecoveryEvents.ipAddress),
              eq(authMfaRecoveryEvents.targetUserId, userId),
            )
          : and(
              lt(authMfaRecoveryEvents.occurredAt, cutoff),
              isNotNull(authMfaRecoveryEvents.ipAddress),
            ))
        .returning({ id: authMfaRecoveryEvents.id }),
    ]);
    return auditRows.length + recoveryRows.length;
  }

  // ── Market Calendar ───────────────────────────────────────────────────────

  async getExchangeSettings(): Promise<ExchangeSetting[]> {
    return db.select().from(exchangeSettings).orderBy(exchangeSettings.exchange);
  }

  async getExchangeSetting(exchange: string): Promise<ExchangeSetting | undefined> {
    const [row] = await db.select().from(exchangeSettings).where(eq(exchangeSettings.exchange, exchange));
    return row;
  }

  async upsertExchangeSetting(exchange: string, data: Partial<InsertExchangeSetting>): Promise<ExchangeSetting> {
    const [existing] = await db.select().from(exchangeSettings).where(eq(exchangeSettings.exchange, exchange));
    if (existing) {
      const [updated] = await db
        .update(exchangeSettings)
        .set(data)
        .where(eq(exchangeSettings.exchange, exchange))
        .returning();
      return updated;
    } else {
      const [inserted] = await db
        .insert(exchangeSettings)
        .values({ exchange, displayName: data.displayName ?? exchange, ...data })
        .returning();
      return inserted;
    }
  }

  async getIndexExpirySettings(): Promise<IndexExpirySetting[]> {
    return db.select().from(indexExpirySettings).orderBy(indexExpirySettings.indexName);
  }

  async upsertIndexExpirySetting(indexName: string, data: Partial<InsertIndexExpirySetting>): Promise<IndexExpirySetting> {
    const [existing] = await db.select().from(indexExpirySettings).where(eq(indexExpirySettings.indexName, indexName));
    if (existing) {
      const [updated] = await db
        .update(indexExpirySettings)
        .set(data)
        .where(eq(indexExpirySettings.indexName, indexName))
        .returning();
      return updated;
    } else {
      const [inserted] = await db
        .insert(indexExpirySettings)
        .values({
          indexName,
          exchange: (data as InsertIndexExpirySetting).exchange ?? "NSE",
          defaultExpiryDay: (data as InsertIndexExpirySetting).defaultExpiryDay ?? 4,
          ...data,
        })
        .returning();
      return inserted;
    }
  }

  // ── Index Margin Settings ────────────────────────────────────────────────────
  async getAllIndexMarginSettings(): Promise<IndexMarginSetting[]> {
    return db.select().from(indexMarginSettings).orderBy(indexMarginSettings.indexName);
  }

  async getIndexMarginSetting(indexName: string): Promise<IndexMarginSetting | undefined> {
    const [row] = await db.select().from(indexMarginSettings).where(eq(indexMarginSettings.indexName, indexName));
    return row ?? undefined;
  }

  async upsertIndexMarginSetting(data: InsertIndexMarginSetting): Promise<IndexMarginSetting> {
    // Only include fields in the conflict-update SET that are actually provided.
    // This allows the scrip sync to write technical fields (lotSize/expiryDay/strikeInterval)
    // without overwriting admin-configured rate fields, and vice versa.
    const setFields: Record<string, any> = { exchange: data.exchange, updatedAt: new Date().toISOString() };
    if (data.exposureRate   !== undefined) setFields.exposureRate   = data.exposureRate;
    if (data.spanRate       !== undefined) setFields.spanRate       = data.spanRate;
    if (data.expiryMultiplier !== undefined) setFields.expiryMultiplier = data.expiryMultiplier;
    if (data.lotSize        !== undefined) setFields.lotSize        = data.lotSize;
    if (data.expiryDay      !== undefined) setFields.expiryDay      = data.expiryDay;
    if (data.strikeInterval !== undefined) setFields.strikeInterval = data.strikeInterval;
    if (data.expiryCycle    !== undefined) setFields.expiryCycle    = data.expiryCycle;
    if (data.adminEditedAt  !== undefined) setFields.adminEditedAt  = data.adminEditedAt;
    const [row] = await db
      .insert(indexMarginSettings)
      .values({ ...data, updatedAt: new Date().toISOString() })
      .onConflictDoUpdate({ target: indexMarginSettings.indexName, set: setFields })
      .returning();
    return row;
  }

  async getMarketHolidays(year?: number, exchange?: string): Promise<MarketHoliday[]> {
    let query = db.select().from(marketHolidays).$dynamic();
    const conditions = [];
    if (year !== undefined) conditions.push(eq(marketHolidays.year, year));
    if (exchange !== undefined) conditions.push(eq(marketHolidays.exchange, exchange));
    if (conditions.length > 0) query = query.where(and(...conditions));
    return query.orderBy(marketHolidays.date);
  }

  async bulkReplaceMarketHolidays(year: number, exchange: string, rows: InsertMarketHoliday[]): Promise<number> {
    await db.delete(marketHolidays).where(
      and(eq(marketHolidays.year, year), eq(marketHolidays.exchange, exchange))
    );
    if (rows.length === 0) return 0;
    // Deduplicate by (exchange, date) — last occurrence wins, matching DB unique constraint
    const seen = new Map<string, InsertMarketHoliday>();
    for (const row of rows) seen.set(`${row.exchange}|${row.date}`, row);
    const deduped = Array.from(seen.values());
    const inserted = await db.insert(marketHolidays).values(deduped).returning();
    return inserted.length;
  }

  async isTradingDay(dateStr: string, exchange: string): Promise<boolean> {
    const [row] = await db
      .select()
      .from(marketHolidays)
      .where(
        and(
          eq(marketHolidays.date, dateStr),
          eq(marketHolidays.exchange, exchange),
          eq(marketHolidays.isTradingHoliday, true),
        )
      );
    return !row;
  }

  // ── Capital Snapshots (#183) ────────────────────────────────────────────────
  async getCapitalSnapshot(ucc: string): Promise<BrokerCapitalSnapshot | undefined> {
    const [row] = await db.select().from(brokerCapitalSnapshots).where(eq(brokerCapitalSnapshots.ucc, ucc));
    return row ?? undefined;
  }

  async upsertCapitalSnapshot(data: InsertBrokerCapitalSnapshot): Promise<BrokerCapitalSnapshot> {
    const [row] = await db
      .insert(brokerCapitalSnapshots)
      .values(data)
      .onConflictDoUpdate({
        target: brokerCapitalSnapshots.ucc,
        set: {
          brokerName: data.brokerName,
          brokerConfigId: data.brokerConfigId ?? null,
          availableCapital: data.availableCapital ?? null,
          snapshotAt: data.snapshotAt ?? null,
          rawResponse: data.rawResponse ?? null,
        },
      })
      .returning();
    return row;
  }

  async getAllCapitalSnapshots(): Promise<BrokerCapitalSnapshot[]> {
    return await db.select().from(brokerCapitalSnapshots);
  }

  // ── Primary broker config (#184) ────────────────────────────────────────────
  async getPrimaryBrokerConfig(): Promise<BrokerConfig | undefined> {
    const [config] = await db
      .select()
      .from(brokerConfigs)
      .where(and(eq(brokerConfigs.isPrimary, true), eq(brokerConfigs.isArchived, false)))
      .limit(1);
    return config ?? undefined;
  }

  async setPrimaryBrokerConfig(id: string): Promise<void> {
    await db.update(brokerConfigs).set({ isPrimary: false });
    await db.update(brokerConfigs).set({ isPrimary: true }).where(and(eq(brokerConfigs.id, id), eq(brokerConfigs.isArchived, false)));
  }

  // ── Daily Strategy Fit (#247) ────────────────────────────────────────────────
  async upsertDailyStrategyFit(row: InsertDailyStrategyFit & { id: string }): Promise<DailyStrategyFit> {
    const [result] = await db
      .insert(dailyStrategyFit)
      .values(row)
      .onConflictDoUpdate({
        target: [dailyStrategyFit.date, dailyStrategyFit.planId],
        set: {
          ucc: row.ucc,
          configId: row.configId,
          rank: row.rank,
          availableCapital: row.availableCapital,
          effectiveMargin: row.effectiveMargin,
          fit: row.fit,
          deploymentStatus: row.deploymentStatus,
          reason: row.reason,
          calculatedAt: row.calculatedAt,
        },
      })
      .returning();
    return result;
  }

  async getDailyStrategyFitByDate(date: string): Promise<DailyStrategyFit[]> {
    return await db
      .select()
      .from(dailyStrategyFit)
      .where(eq(dailyStrategyFit.date, date));
  }

  async getDailyStrategyFitByUcc(ucc: string, date?: string): Promise<DailyStrategyFit[]> {
    if (date) {
      return await db
        .select()
        .from(dailyStrategyFit)
        .where(and(eq(dailyStrategyFit.ucc, ucc), eq(dailyStrategyFit.date, date)));
    }
    return await db
      .select()
      .from(dailyStrategyFit)
      .where(eq(dailyStrategyFit.ucc, ucc));
  }

  async backfillUniqueCodes(): Promise<void> {
    const configs = await this.getStrategyConfigs();
    let configsBackfilled = 0;
    for (const c of configs) {
      if (!c.uniqueCode) {
        await db.update(strategyConfigs)
          .set({ uniqueCode: generateConfigCode() })
          .where(eq(strategyConfigs.id, c.id));
        configsBackfilled++;
      }
    }

    let plansBackfilled = 0;
    for (const c of configs) {
      const plans = await this.getStrategyPlansByConfig(c.id);
      for (const p of plans) {
        if (!p.uniqueCode) {
          await db.update(strategyPlans)
            .set({ uniqueCode: generatePlanCode() })
            .where(eq(strategyPlans.id, p.id));
          plansBackfilled++;
        }
      }
    }

    if (configsBackfilled > 0 || plansBackfilled > 0) {
      console.log(`[BACKFILL] Assigned codes: ${configsBackfilled} MC(s), ${plansBackfilled} TPS(s)`);
    }
  }
}

export const storage = new DatabaseStorage();
