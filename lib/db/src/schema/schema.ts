import { pgTable, text, varchar, integer, bigint, real, boolean, timestamp, jsonb, index, uniqueIndex, unique, serial, numeric, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { users } from "./models/auth";

// ====== PREDEFINED INDICATORS ======
export const PREDEFINED_INDICATORS = [
  "RSI",
  "Supertrend",
  "Half Trend",
  "EMA",
  "SMA",
  "MACD",
  "Bollinger Bands",
  "VWAP",
  "Stochastic",
  "ADX",
  "ATR",
  "Ichimoku",
  "Pivot Points",
  "Fibonacci",
  "CCI",
  "Williams %R",
  "Parabolic SAR",
  "Donchian Channel",
  "Keltner Channel",
  "OBV",
] as const;

export type PredefinedIndicator = typeof PREDEFINED_INDICATORS[number];

// ====== STRATEGY TYPES ======

export type ActionMapperEntry = {
  signalValue: string;
  fieldKey?: string;
  uptrend: "ENTRY" | "EXIT" | "HOLD" | null;
  downtrend: "ENTRY" | "EXIT" | "HOLD" | null;
  neutral: "ENTRY" | "EXIT" | "HOLD" | null;
};

export type TradeLeg = {
  type: "CE" | "PE" | "FUT";
  action: "BUY" | "SELL";
  strike: string;
  lots: number;
};

export type ExecutionBlock = {
  legs: TradeLeg[];
};

export type PlanTradeLeg = {
  type: "CE" | "PE" | "FUT";
  action: "BUY" | "SELL";
  strike: string;
  lots: number;
  orderType?: "MIS" | "NRML" | "CNC";
  exchange?: string;
  slPercent?: number;
  profitPercent?: number;
};

export type BlockConfig = {
  productMode: "MIS" | "NRML";
  priceMode?: "LMT" | "MKT";
  bracketOrder?: {
    enabled: boolean;
    stoplossSpread?: number;
    targetSpread?: number;
    trailingSL?: number;
  };
};

export type StoplossConfig = {
  enabled: boolean;
  mode: "amount" | "percentage";
  value: number;
};

export type ProfitTargetConfig = {
  enabled: boolean;
  mode: "amount" | "percentage";
  value: number;
};

export type TrailingStoplossConfig = {
  enabled: boolean;
  tslType?: "none" | "percentage_of_capital" | "amount";
  activateAt: number;
  lockProfitAt: number;
  whenProfitIncreaseBy: number;
  increaseTslBy: number;
};

export type TimeLogicConfig = {
  exitTime: string;
  exitOnExpiry: boolean;
  exitAfterDays: number;
  expiryType?: "weekly" | "monthly" | "custom";
  weeklyStartDay?: string;
  weeklyEndDay?: string;
  monthStartDate?: number;
  monthlyExpiryDate?: string;
  expiryWeekOffset?: number;
};

export type TradeParams = {
  legs: PlanTradeLeg[];
  uptrendLegs?: PlanTradeLeg[];
  downtrendLegs?: PlanTradeLeg[];
  neutralLegs?: PlanTradeLeg[];
  uptrendConfig?: BlockConfig;
  downtrendConfig?: BlockConfig;
  neutralConfig?: BlockConfig;
  stoploss?: StoplossConfig;
  profitTarget?: ProfitTargetConfig;
  trailingSL?: TrailingStoplossConfig;
  timeLogic?: TimeLogicConfig;
};

// ====== STRATEGY MOTHER CONFIGURATOR ======
// Created by Super Admin only - defines the master template
export const strategyConfigs = pgTable("strategy_configs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  webhookId: varchar("webhook_id", { length: 36 }),
  exchange: text("exchange"),
  ticker: text("ticker"),
  indicators: text("indicators").array(),
  actionMapper: text("action_mapper"),
  uptrendBlock: text("uptrend_block"),
  downtrendBlock: text("downtrend_block"),
  neutralBlock: text("neutral_block"),
  priceField: text("price_field"),
  status: text("status").notNull().default("draft"),
  configVersion: integer("config_version").notNull().default(1),
  createdBy: varchar("created_by", { length: 36 }),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
  uniqueCode: varchar("unique_code", { length: 9 }),
  linkedConfigCode: varchar("linked_config_code", { length: 9 }),
}, (table) => [
  index("idx_strategy_configs_webhook_id").on(table.webhookId),
]);

export const insertStrategyConfigSchema = createInsertSchema(strategyConfigs).omit({ id: true, uniqueCode: true });
export type InsertStrategyConfig = z.infer<typeof insertStrategyConfigSchema>;
export type StrategyConfig = typeof strategyConfigs.$inferSelect;

// ====== STRATEGY TRADE PLANS ======
// Created by Team Members + Super Admin based on a Mother Config
export const strategyPlans = pgTable("strategy_plans", {
  id: varchar("id", { length: 36 }).primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  configId: varchar("config_id", { length: 36 }).notNull(),
  selectedIndicators: text("selected_indicators").array(),
  tradeParams: text("trade_params"),
  exchange: text("exchange"),
  ticker: text("ticker"),
  status: text("status").notNull().default("draft"),
  deploymentStatus: text("deployment_status").notNull().default("draft"),
  deployedConfigVersion: integer("deployed_config_version"),
  brokerConfigId: varchar("broker_config_id", { length: 36 }),
  lotMultiplier: integer("lot_multiplier").default(1),
  deployStoploss: real("deploy_stoploss"),
  deployProfitTarget: real("deploy_profit_target"),
  awaitingCleanEntry: boolean("awaiting_clean_entry").default(true),
  createdBy: varchar("created_by", { length: 36 }),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
  uniqueCode: varchar("unique_code", { length: 10 }),
  linkedPlanCode: varchar("linked_plan_code", { length: 10 }),
  rank: integer("rank"),
  autoResume: boolean("auto_resume").default(true).notNull(),
  estimatedMargin: numeric("estimated_margin"),
  marginCalculatedAt: text("margin_calculated_at"),
  isExpiryMargin: boolean("is_expiry_margin").default(false),
  consecutiveCapitalSkips: integer("consecutive_capital_skips").default(0).notNull(),
  autoPauseReason: text("auto_pause_reason"),
  autoPausedAt: text("auto_paused_at"),
  tradedStatus: text("traded_status").notNull().default("not_traded"),
  // #264: SL / PT / TSL promoted from trade_params JSON to schema columns
  stoplossEnabled: boolean("stoploss_enabled").default(false),
  stoplossMode: text("stoploss_mode").default("amount"),
  stoplossValue: real("stoploss_value"),
  profitTargetEnabled: boolean("profit_target_enabled").default(false),
  profitTargetMode: text("profit_target_mode").default("amount"),
  profitTargetValue: real("profit_target_value"),
  trailingSLEnabled: boolean("trailing_sl_enabled").default(false),
  trailingSLType: text("trailing_sl_type").default("none"),
  trailingSLActivateAt: real("trailing_sl_activate_at"),
  trailingSLLockProfitAt: real("trailing_sl_lock_profit_at"),
  trailingSLWhenProfitIncreaseBy: real("trailing_sl_when_profit_increase_by"),
  trailingSLIncreaseTslBy: real("trailing_sl_increase_tsl_by"),
}, (table) => [
  index("idx_strategy_plans_config_id").on(table.configId),
  index("idx_strategy_plans_broker_config_id").on(table.brokerConfigId),
  index("idx_strategy_plans_deployment_status").on(table.deploymentStatus),
]);

export const insertStrategyPlanSchema = createInsertSchema(strategyPlans).omit({ id: true, uniqueCode: true });
export type InsertStrategyPlan = z.infer<typeof insertStrategyPlanSchema>;
export type StrategyPlan = typeof strategyPlans.$inferSelect;

// ====== STRATEGY TRADES ======
// Records every trade executed by a strategy plan - links positions to strategies
export const strategyTrades = pgTable("strategy_trades", {
  id: varchar("id", { length: 36 }).primaryKey(),
  planId: varchar("plan_id", { length: 36 }).notNull(),
  orderId: text("order_id"),
  tradingSymbol: text("trading_symbol").notNull(),
  exchange: text("exchange").notNull().default("NFO"),
  quantity: integer("quantity").notNull().default(0),
  requestedQuantity: integer("requested_quantity"),
  price: real("price").default(0),
  action: text("action").notNull().default("BUY"),
  blockType: text("block_type").notNull().default("legs"),
  legIndex: integer("leg_index").notNull().default(0),
  orderType: text("order_type"),
  productType: text("product_type"),
  // "closed" can reflect either broker-confirmed closure or a separately audited user attestation after external Square Off; the latter is not broker proof.
  // Existing lifecycle states: "pending" | "open" | "closed" | "close_failed" | "unresolved" | "auto_resolved_timeout" | "rejected_order" | "cancelled"
  // Rollback states: "pending_basket" | "rolling_back" | "rolled_back" | "rollback_failed"
  status: text("status").notNull().default("pending"),
  pnl: real("pnl").default(0),
  ltp: real("ltp").default(0),
  exitPrice: real("exit_price"),
  exitAction: text("exit_action"),
  exitedAt: text("exited_at"),
  executedAt: text("executed_at"),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
  unresolvedSince: timestamp("unresolved_since", { withTimezone: true }),
  timeUnix: bigint("time_unix", { mode: "number" }),
  ticker: text("ticker"),
  indicator: text("indicator"),
  alert: text("alert"),
  localTime: text("local_time"),
  mode: text("mode"),
  modeDesc: text("mode_desc"),
  webhookDataId: varchar("webhook_data_id", { length: 36 }),
  rejectedReason: text("rejected_reason"),
  pnlCalculated: boolean("pnl_calculated").default(false),
  initialSlPrice: real("initial_sl_price"),
  trailingStep: real("trailing_step"),
  currentSlPrice: real("current_sl_price"),
  highWaterMark: real("high_water_mark"),
  tslType: text("tsl_type"),
  tslLockProfit: real("tsl_lock_profit"),
  tslProfitStep: real("tsl_profit_step"),
  tslActivateAt: real("tsl_activate_at"),
  tslActivated: boolean("tsl_activated").default(false),
}, (table) => [
  index("idx_strategy_trades_plan_id").on(table.planId),
  index("idx_strategy_trades_status").on(table.status),
  index("idx_strategy_trades_plan_status").on(table.planId, table.status),
  uniqueIndex("uq_strategy_trades_plan_order")
    .on(table.planId, table.orderId)
    .where(sql`${table.orderId} IS NOT NULL`),
  uniqueIndex("uq_strategy_trades_unresolved_signal_leg")
    .on(table.planId, table.webhookDataId, table.legIndex)
    .where(sql`${table.orderId} IS NULL AND ${table.webhookDataId} IS NOT NULL AND ${table.status} = 'unresolved'`),
]);

export const insertStrategyTradeSchema = createInsertSchema(strategyTrades).omit({ id: true });
export type InsertStrategyTrade = z.infer<typeof insertStrategyTradeSchema>;
export type StrategyTrade = typeof strategyTrades.$inferSelect;

// ====== STRATEGY DAILY P&L LOG ======
export const strategyDailyPnl = pgTable("strategy_daily_pnl", {
  id: varchar("id", { length: 36 }).primaryKey(),
  planId: varchar("plan_id", { length: 36 }).notNull(),
  date: text("date").notNull(),
  dailyPnl: real("daily_pnl").default(0),
  cumulativePnl: real("cumulative_pnl").default(0),
  tradesCount: integer("trades_count").default(0),
  openTrades: integer("open_trades").default(0),
  closedTrades: integer("closed_trades").default(0),
  status: text("status").notNull().default("active"),
  createdAt: text("created_at"),
}, (table) => [
  index("idx_strategy_daily_pnl_plan_id").on(table.planId),
  index("idx_strategy_daily_pnl_plan_date").on(table.planId, table.date),
]);

export const insertStrategyDailyPnlSchema = createInsertSchema(strategyDailyPnl).omit({ id: true });
export type InsertStrategyDailyPnl = z.infer<typeof insertStrategyDailyPnlSchema>;
export type StrategyDailyPnl = typeof strategyDailyPnl.$inferSelect;

// Legacy strategy table kept for backward compatibility
export const strategies = pgTable("strategies", {
  id: varchar("id", { length: 36 }).primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  type: text("type").notNull(),
  status: text("status").notNull().default("inactive"),
  symbol: text("symbol").notNull(),
  exchange: text("exchange").notNull().default("NSE"),
  quantity: integer("quantity").notNull().default(1),
  entryCondition: text("entry_condition"),
  exitCondition: text("exit_condition"),
  stopLoss: real("stop_loss"),
  targetProfit: real("target_profit"),
  totalTrades: integer("total_trades").default(0),
  winningTrades: integer("winning_trades").default(0),
  profitLoss: real("profit_loss").default(0),
});

export const insertStrategySchema = createInsertSchema(strategies).omit({ id: true });
export type InsertStrategy = z.infer<typeof insertStrategySchema>;
export type Strategy = typeof strategies.$inferSelect;

// Field configuration type for webhook tables
export type WebhookFieldConfig = {
  name: string; // Display name (e.g., "Time Unix")
  key: string; // Database/JSON key (e.g., "time_unix")
  type: "text" | "number" | "timestamp"; // Data type
  order: number; // Display order
};

// Webhook Registry - Central table for all webhook unique codes (past and present)
// Super admin and team members can access this for tracking and lookup
export const webhookRegistry = pgTable("webhook_registry", {
  id: varchar("id", { length: 36 }).primaryKey(),
  uniqueCode: varchar("unique_code", { length: 8 }).notNull().unique(), // Globally unique code
  webhookId: varchar("webhook_id", { length: 36 }), // Null if webhook deleted
  webhookName: text("webhook_name").notNull(), // Name at time of creation
  createdBy: varchar("created_by", { length: 36 }), // User who created it
  createdAt: timestamp("created_at").defaultNow().notNull(),
  isActive: boolean("is_active").notNull().default(true), // False if webhook deleted
  deletedAt: timestamp("deleted_at"), // When webhook was deleted (if applicable)
  notes: text("notes"), // Optional notes/description
});

export const insertWebhookRegistrySchema = createInsertSchema(webhookRegistry).omit({ id: true, createdAt: true });
export type InsertWebhookRegistry = z.infer<typeof insertWebhookRegistrySchema>;
export type WebhookRegistry = typeof webhookRegistry.$inferSelect;

// Webhook Configuration
export const webhooks = pgTable("webhooks", {
  id: varchar("id", { length: 36 }).primaryKey(),
  uniqueCode: varchar("unique_code", { length: 8 }).notNull(), // Short unique code for linking (e.g., "WH-A1B2C3")
  name: text("name").notNull(),
  strategyId: varchar("strategy_id", { length: 36 }),
  webhookUrl: text("webhook_url").notNull(),
  secretKey: text("secret_key"),
  isActive: boolean("is_active").notNull().default(true),
  triggerType: text("trigger_type").notNull(), // "entry", "exit", "both"
  lastTriggered: text("last_triggered"),
  totalTriggers: integer("total_triggers").default(0),
  fieldConfig: text("field_config"), // JSON array of WebhookFieldConfig
  dataTableName: text("data_table_name"), // Dynamic table name for this webhook's data
  linkedWebhookId: varchar("linked_webhook_id", { length: 36 }), // Link to production webhook by unique_code
  linkedByWebhooks: text("linked_by_webhooks").array(), // Array of dev webhook codes that link to this production webhook
});

export const insertWebhookSchema = createInsertSchema(webhooks).omit({ id: true, uniqueCode: true });
export type InsertWebhook = z.infer<typeof insertWebhookSchema>;
export type Webhook = typeof webhooks.$inferSelect;

// Webhook Logs - TradingView alert data
export const webhookLogs = pgTable("webhook_logs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  webhookId: varchar("webhook_id", { length: 36 }).notNull(),
  timestamp: text("timestamp").notNull(),
  payload: text("payload"),
  status: text("status").notNull(), // "success", "failed", "pending"
  response: text("response"),
  executionTime: integer("execution_time"),
  
  // Request metadata
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  
  // TradingView alert fields
  timeUnix: bigint("time_unix", { mode: "number" }),
  exchange: text("exchange"),
  indices: text("indices"),
  indicator: text("indicator"),
  alert: text("alert"),
  price: real("price"),
  localTime: text("local_time"),
  mode: text("mode"),
  modeDesc: text("mode_desc"),
  firstLine: real("first_line"),
  midLine: real("mid_line"),
  slowLine: real("slow_line"),
  st: real("st"),
  ht: real("ht"),
  rsi: real("rsi"),
  rsiScaled: real("rsi_scaled"),
  alertSystem: text("alert_system"),
  actionBinary: integer("action_binary"), // 1 = BUY, 0 = SELL
  lockState: text("lock_state"),
}, (table) => [
  index("idx_webhook_logs_webhook_id").on(table.webhookId),
]);

export const insertWebhookLogSchema = createInsertSchema(webhookLogs).omit({ id: true });
export type InsertWebhookLog = z.infer<typeof insertWebhookLogSchema>;
export type WebhookLog = typeof webhookLogs.$inferSelect;

// Webhook Test/Status Logs
export const webhookStatusLogs = pgTable("webhook_status_logs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  webhookId: varchar("webhook_id", { length: 36 }).notNull(),
  testPayload: text("test_payload"),
  status: text("status").notNull(), // "success", "failed"
  statusCode: integer("status_code"),
  responseMessage: text("response_message"),
  errorMessage: text("error_message"),
  responseTime: integer("response_time"), // Response time in ms
  testedAt: text("tested_at").notNull(),
});

export const insertWebhookStatusLogSchema = createInsertSchema(webhookStatusLogs).omit({ id: true });
export type InsertWebhookStatusLog = z.infer<typeof insertWebhookStatusLogSchema>;
export type WebhookStatusLog = typeof webhookStatusLogs.$inferSelect;

// Webhook Data - stores incoming JSON data from webhooks for strategy access
export const webhookData = pgTable("webhook_data", {
  id: varchar("id", { length: 36 }).primaryKey(),
  webhookId: varchar("webhook_id", { length: 36 }).notNull(),
  strategyId: varchar("strategy_id", { length: 36 }),
  webhookName: text("webhook_name"),
  receivedAt: text("received_at").notNull(),
  
  // Raw JSON data
  rawPayload: text("raw_payload"),
  
  // Parsed TradingView signal fields
  timeUnix: bigint("time_unix", { mode: "number" }),
  exchange: text("exchange"),
  indices: text("indices"),
  indicator: text("indicator"),
  alert: text("alert"),
  price: real("price"),
  localTime: text("local_time"),
  mode: text("mode"),
  modeDesc: text("mode_desc"),
  firstLine: real("first_line"),
  midLine: real("mid_line"),
  slowLine: real("slow_line"),
  st: real("st"),
  ht: real("ht"),
  rsi: real("rsi"),
  rsiScaled: real("rsi_scaled"),
  alertSystem: text("alert_system"),
  actionBinary: integer("action_binary"), // 1 = BUY, 0 = SELL
  lockState: text("lock_state"),
  
  // Additional computed fields
  signalType: text("signal_type"), // "buy", "sell", "hold"
  isProcessed: boolean("is_processed").default(false),
  processedAt: text("processed_at"),
  processStatus: text("process_status").default("pending"), // pending|success|partial_failure|failed|unresolved|partial_unresolved|skipped|expired
}, (table) => [
  index("idx_webhook_data_webhook_id").on(table.webhookId),
  index("idx_webhook_data_strategy_id").on(table.strategyId),
]);

export const insertWebhookDataSchema = createInsertSchema(webhookData).omit({ id: true });
export type InsertWebhookData = z.infer<typeof insertWebhookDataSchema>;
export type WebhookData = typeof webhookData.$inferSelect;

// App Settings (for domain name, etc.)
export const appSettings = pgTable("app_settings", {
  id: varchar("id", { length: 36 }).primaryKey(),
  key: text("key").notNull(),
  value: text("value").notNull(),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
});

export const insertAppSettingSchema = createInsertSchema(appSettings).omit({ id: true });
export type InsertAppSetting = z.infer<typeof insertAppSettingSchema>;
export type AppSetting = typeof appSettings.$inferSelect;

// Encrypted app-managed credentials, separate from general application settings.
export const keySettings = pgTable("key_settings", {
  keyName: text("key_name").primaryKey(),
  encryptedValue: text("encrypted_value").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertKeySettingSchema = createInsertSchema(keySettings).omit({ createdAt: true, updatedAt: true });
export type InsertKeySetting = z.infer<typeof insertKeySettingSchema>;
export type KeySetting = typeof keySettings.$inferSelect;

// Broker API Configuration - stored in "algo_trading" database
export const brokerConfigs = pgTable("broker_configs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  name: text("name").default("Kotak Neo Credentials"),
  brokerName: text("broker_name").notNull(), // "kotak_neo", "binance", "zerodha", "angel"
  apiVersion: text("api_version").notNull(), // Explicit provider-specific API compatibility version
  consumerKey: text("consumer_key"),
  consumerSecret: text("consumer_secret"),
  mobileNumber: text("mobile_number"),
  ucc: text("ucc"), // Unique Client Code for Kotak Neo
  consumerId: text("consumer_id"),
  mpin: text("mpin"), // 6-digit MPIN for Kotak Neo
  environment: text("environment").default("prod"), // "uat" or "prod"
  
  // Client ID — Kotak Neo client identifier (used for HSI instance logging)
  clientId: text("client_id"),

  // Primary flag — used for exchange-level scrip master downloads (Phase A)
  isPrimary: boolean("is_primary").notNull().default(false),
  // Archived broker profiles remain linked to historical plans/trades but are excluded from active operations.
  isArchived: boolean("is_archived").notNull().default(false),
  // Dashboard ownership is explicit; null keeps legacy profiles staff-only until assigned.
  ownerUserId: varchar("owner_user_id").references(() => users.id, { onDelete: "set null" }),

  // Session data
  isConnected: boolean("is_connected").notNull().default(false),
  accessToken: text("access_token"),
  sessionId: text("session_id"),
  baseUrl: text("base_url"), // Dynamic trading API base URL from Kotak Neo
  dataCenter: text("data_center"), // Data center identifier from Kotak login (e.g. E43, E41)
  feedUrl: text("feed_url"), // Account-specific native market-feed WebSocket URL from Kotak login
  viewToken: text("view_token"), // Token from TOTP login step
  sidView: text("sid_view"), // Session ID from TOTP login step
  
  // TOTP tracking
  lastTotpUsed: text("last_totp_used"), // Last TOTP entered (for logging)
  lastTotpTime: text("last_totp_time"), // When TOTP was last used
  
  // Connection tracking
  lastConnected: text("last_connected"),
  connectionError: text("connection_error"),
  totalLogins: integer("total_logins").default(0),
  successfulLogins: integer("successful_logins").default(0),
  failedLogins: integer("failed_logins").default(0),
  
  // Test tracking
  lastTestTime: text("last_test_time"),
  lastTestResult: text("last_test_result"), // "success" or "failed"
  lastTestMessage: text("last_test_message"),
  totalTests: integer("total_tests").default(0),
  successfulTests: integer("successful_tests").default(0),
  
  // Timestamps
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
}, (table) => [
  index("idx_broker_configs_owner_user_id").on(table.ownerUserId),
]);

export const insertBrokerConfigSchema = createInsertSchema(brokerConfigs).omit({ id: true });
export type InsertBrokerConfig = z.infer<typeof insertBrokerConfigSchema>;
export type BrokerConfig = typeof brokerConfigs.$inferSelect;

// Provider-neutral trade recovery records. AlgoApp references are internal correlation
// handles; the broker's Order ID is stored separately and never replaces them.
export const strategyExecutionBaskets = pgTable("strategy_execution_baskets", {
  id: varchar("id", { length: 36 }).primaryKey(),
  basketRef: text("basket_ref").notNull().unique(),
  planId: varchar("plan_id", { length: 36 }).notNull().references(() => strategyPlans.id, { onDelete: "restrict" }),
  brokerConfigId: varchar("broker_config_id", { length: 36 }).notNull().references(() => brokerConfigs.id, { onDelete: "restrict" }),
  webhookDataId: varchar("webhook_data_id", { length: 36 }).references(() => webhookData.id, { onDelete: "set null" }),
  actorUserId: varchar("actor_user_id", { length: 36 }).references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  targetBlockCode: text("target_block_code"),
  basketState: text("basket_state").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index("idx_execution_baskets_profile_time").on(table.brokerConfigId, table.startedAt),
  index("idx_execution_baskets_plan_time").on(table.planId, table.startedAt),
  index("idx_execution_baskets_webhook").on(table.webhookDataId),
]);
export const insertStrategyExecutionBasketSchema = createInsertSchema(strategyExecutionBaskets).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertStrategyExecutionBasket = z.infer<typeof insertStrategyExecutionBasketSchema>;
export type StrategyExecutionBasket = typeof strategyExecutionBaskets.$inferSelect;

export const strategyOrderAttempts = pgTable("strategy_order_attempts", {
  id: varchar("id", { length: 36 }).primaryKey(),
  platformOrderRef: text("platform_order_ref").notNull().unique(),
  basketId: varchar("basket_id", { length: 36 }).notNull().references(() => strategyExecutionBaskets.id, { onDelete: "restrict" }),
  tradeId: varchar("trade_id", { length: 36 }).references(() => strategyTrades.id, { onDelete: "restrict" }),
  planId: varchar("plan_id", { length: 36 }).notNull().references(() => strategyPlans.id, { onDelete: "restrict" }),
  brokerConfigId: varchar("broker_config_id", { length: 36 }).notNull().references(() => brokerConfigs.id, { onDelete: "restrict" }),
  webhookDataId: varchar("webhook_data_id", { length: 36 }).references(() => webhookData.id, { onDelete: "set null" }),
  brokerName: text("broker_name").notNull(),
  brokerApiVersion: text("broker_api_version").notNull(),
  reconciliationContractVersion: text("reconciliation_contract_version").notNull(),
  tradeChainRef: text("trade_chain_ref").notNull(),
  blockCode: text("block_code").notNull(),
  legIndex: integer("leg_index").notNull(),
  optionType: text("option_type").notNull(),
  strikeKey: text("strike_key").notNull(),
  purpose: text("purpose").notNull(),
  basketAttemptSequence: integer("basket_attempt_sequence").notNull(),
  attemptSequence: integer("attempt_sequence").notNull(),
  tradingSymbol: text("trading_symbol").notNull(),
  exchange: text("exchange").notNull(),
  side: text("side").notNull(),
  requestedQuantity: integer("requested_quantity").notNull(),
  brokerOrderId: text("broker_order_id"),
  submissionState: text("submission_state").notNull(),
  brokerOrderStatus: text("broker_order_status"),
  submittedAt: timestamp("submitted_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex("uq_order_attempt_sequence")
    .on(table.basketId, table.tradeChainRef, table.blockCode, table.optionType, table.strikeKey, table.purpose, table.attemptSequence),
  uniqueIndex("uq_order_attempt_profile_broker_id")
    .on(table.brokerConfigId, table.brokerOrderId)
    .where(sql`${table.brokerOrderId} IS NOT NULL`),
  index("idx_order_attempt_basket").on(table.basketId),
  index("idx_order_attempt_profile_time").on(table.brokerConfigId, table.createdAt),
  index("idx_order_attempt_plan_trade").on(table.planId, table.tradeId),
  index("idx_order_attempt_webhook").on(table.webhookDataId),
]);
export const insertStrategyOrderAttemptSchema = createInsertSchema(strategyOrderAttempts).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertStrategyOrderAttempt = z.infer<typeof insertStrategyOrderAttemptSchema>;
export type StrategyOrderAttempt = typeof strategyOrderAttempts.$inferSelect;

export const strategyTradeReconciliationEvents = pgTable("strategy_trade_reconciliation_events", {
  id: varchar("id", { length: 36 }).primaryKey(),
  tradeId: varchar("trade_id", { length: 36 }).references(() => strategyTrades.id, { onDelete: "restrict" }),
  planId: varchar("plan_id", { length: 36 }).notNull().references(() => strategyPlans.id, { onDelete: "restrict" }),
  strategyConfigId: varchar("strategy_config_id", { length: 36 }).notNull().references(() => strategyConfigs.id, { onDelete: "restrict" }),
  brokerConfigId: varchar("broker_config_id", { length: 36 }).notNull().references(() => brokerConfigs.id, { onDelete: "restrict" }),
  brokerName: text("broker_name").notNull(),
  brokerApiVersion: text("broker_api_version").notNull(),
  reconciliationContractVersion: text("reconciliation_contract_version").notNull(),
  executionBasketId: varchar("execution_basket_id", { length: 36 }).references(() => strategyExecutionBaskets.id, { onDelete: "restrict" }),
  ownerUserId: varchar("owner_user_id", { length: 36 }).references(() => users.id, { onDelete: "set null" }),
  actorUserId: varchar("actor_user_id", { length: 36 }).references(() => users.id, { onDelete: "set null" }),
  triggerSource: text("trigger_source").notNull(),
  platformOrderRef: text("platform_order_ref").references(() => strategyOrderAttempts.platformOrderRef, { onDelete: "set null" }),
  brokerOrderId: text("broker_order_id"),
  resolution: text("resolution").notNull(),
  reasonCode: text("reason_code").notNull(),
  tradingSymbol: text("trading_symbol"),
  exchange: text("exchange"),
  productType: text("product_type"),
  netPositionQuantity: numeric("net_position_quantity"),
  matchingWorkingOrderCount: integer("matching_working_order_count"),
  orderReportStatus: text("order_report_status"),
  positionReportStatus: text("position_report_status"),
  manualEvidenceSource: text("manual_evidence_source"),
  manualEvidenceObservedAt: timestamp("manual_evidence_observed_at", { withTimezone: true }),
  manualEvidenceSummary: text("manual_evidence_summary"),
  retryAttempt: integer("retry_attempt").notNull().default(0),
  notificationStatus: text("notification_status").notNull().default("not_required"),
  notificationDedupKey: text("notification_dedup_key").unique(),
  notificationError: text("notification_error"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_reconcile_profile_time").on(table.brokerConfigId, table.createdAt),
  index("idx_reconcile_strategy_profile_state_time").on(table.strategyConfigId, table.brokerConfigId, table.resolution, table.createdAt),
  index("idx_reconcile_plan_trade_time").on(table.planId, table.tradeId, table.createdAt),
  check("ck_reconcile_resolution", sql`${table.resolution} IN ('open', 'closed', 'broker_flat', 'rejected_order', 'cancelled', 'unresolved', 'auto_resolved_timeout')`),
  check("ck_reconcile_manual_evidence_required", sql`
    ${table.triggerSource} <> 'manual_review'
    OR (
      ${table.actorUserId} IS NOT NULL
      AND ${table.manualEvidenceSource} IS NOT NULL
      AND ${table.manualEvidenceObservedAt} IS NOT NULL
      AND ${table.manualEvidenceSummary} IS NOT NULL
    )
  `),
]);
export const insertStrategyTradeReconciliationEventSchema = createInsertSchema(strategyTradeReconciliationEvents).omit({
  id: true,
  createdAt: true,
});
export type InsertStrategyTradeReconciliationEvent = z.infer<typeof insertStrategyTradeReconciliationEventSchema>;
export type StrategyTradeReconciliationEvent = typeof strategyTradeReconciliationEvents.$inferSelect;

// Process Flow Logs - persisted to DB for post-restart audit
export const processFlowLogs = pgTable("process_flow_logs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  planId: text("plan_id").notNull(),
  planName: text("plan_name").notNull(),
  signalType: text("signal_type").notNull(),
  alert: text("alert").notNull(),
  resolvedAction: text("resolved_action").notNull(),
  blockType: text("block_type").notNull(),
  actionTaken: text("action_taken").notNull(),
  message: text("message").notNull(),
  broker: text("broker").notNull(),
  ticker: text("ticker"),
  exchange: text("exchange"),
  price: real("price"),
  orderId: text("order_id"),
  webhookDataId: varchar("webhook_data_id", { length: 36 }).references(() => webhookData.id, { onDelete: "set null" }),
  tradeId: varchar("trade_id", { length: 36 }).references(() => strategyTrades.id, { onDelete: "set null" }),
  failureStage: text("failure_stage"),
  executionTimeMs: integer("execution_time_ms"),
  timestamp: text("timestamp").notNull(),
}, (t) => [
  index("pfl_plan_id_idx").on(t.planId),
  index("pfl_timestamp_idx").on(t.timestamp),
  index("pfl_webhook_timestamp_idx").on(t.webhookDataId, t.timestamp),
  index("pfl_trade_timestamp_idx").on(t.tradeId, t.timestamp),
]);

export const insertProcessFlowLogSchema = createInsertSchema(processFlowLogs).omit({ id: true });
export type InsertProcessFlowLog = z.infer<typeof insertProcessFlowLogSchema>;
export type ProcessFlowLog = typeof processFlowLogs.$inferSelect;

// Broker Test Connection Logs
export const brokerTestLogs = pgTable("broker_test_logs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  brokerConfigId: varchar("broker_config_id", { length: 36 }).notNull(),
  status: text("status").notNull(), // "success", "failed"
  message: text("message"),
  errorMessage: text("error_message"),
  responseTime: integer("response_time"), // ms
  testedAt: text("tested_at").notNull(),
});

export const insertBrokerTestLogSchema = createInsertSchema(brokerTestLogs).omit({ id: true });
export type InsertBrokerTestLog = z.infer<typeof insertBrokerTestLogSchema>;
export type BrokerTestLog = typeof brokerTestLogs.$inferSelect;

// Broker Session Logs - one entry per TOTP login
export const brokerSessionLogs = pgTable("broker_session_logs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  brokerConfigId: varchar("broker_config_id", { length: 36 }).notNull(),
  status: text("status").notNull(), // "success", "failed"
  message: text("message"),
  errorMessage: text("error_message"),
  totpUsed: text("totp_used"),
  accessToken: text("access_token"),
  sessionId: text("session_id"),
  baseUrl: text("base_url"),
  sessionExpiry: text("session_expiry"), // ISO datetime when session expires (from JWT exp)
  loginAt: text("login_at").notNull(),
});

export const insertBrokerSessionLogSchema = createInsertSchema(brokerSessionLogs).omit({ id: true });
export type InsertBrokerSessionLog = z.infer<typeof insertBrokerSessionLogSchema>;
export type BrokerSessionLog = typeof brokerSessionLogs.$inferSelect;

// Position
export interface Position {
  trading_symbol: string;
  exchange: string;
  quantity: number;
  buy_avg: number;
  sell_avg: number;
  pnl: number | null;
  ltp: number | null;
  product_type?: string; // NRML, MIS, CNC, PAY LATER
  option_type?: string; // CALL, PUT
  strike_price?: number;
  expiry?: string;
  realised_pnl?: number | null;
  unrealised_pnl?: number | null;
  instrument_type?: string;
  token?: string;
  timestamp?: string;
}

// Order
export interface Order {
  order_id: string;
  trading_symbol: string;
  transaction_type: string; // "B", "S"
  quantity: number;
  price: number;
  status: string; // "PENDING", "COMPLETE", "REJECTED", "CANCELLED"
  order_type: string;
  exchange: string;
  timestamp: string;
  rejection_reason?: string;
  product?: string;
}

// Holding - matches Kotak Neo INVESTMENTS layout
export interface Holding {
  trading_symbol: string;
  quantity: number;
  average_price: number;   // Avg cost
  current_price: number | null;   // LTP (Last Traded Price)
  invested_value: number | null;  // quantity * average_price
  current_value: number | null;   // quantity * current_price (market value)
  pnl: number | null;             // Profit/Loss amount
  pnl_percent: number | null;     // Profit/Loss percentage
  today_pnl: number | null;       // Derived from current price and documented previous-day LTP
  today_pnl_percent: number | null; // Derived from documented previous-day LTP
  prev_close?: number | null;     // Previous day closing price
}

// Portfolio Summary
export interface PortfolioSummary {
  totalValue: number | null;
  dayPnL: number | null;
  totalPnL: number | null;
  availableMargin: number | null;
}

// Login Credentials for Kotak Neo
export interface LoginCredentials {
  consumer_key: string;
  mobile_number: string;
  ucc: string;
  mpin: string;
  totp: string; // 6-digit TOTP from authenticator app
}

// Kotak Neo API Response
export interface KotakNeoAuthResponse {
  success: boolean;
  message: string;
  accessToken?: string;
  sessionId?: string;
  baseUrl?: string;
  error?: string;
}

// Order Params
export interface OrderParams {
  exchange_segment: string;
  product: string;
  price: string;
  order_type: string;
  quantity: string;
  validity: string;
  trading_symbol: string;
  transaction_type: string;
  amo?: string;
  disclosed_quantity?: string;
  market_protection?: string;
  pf?: string;
  trigger_price?: string;
}

// ====== BROKER FIELD MAPPINGS TABLE ======
export const broker_field_mappings = pgTable("broker_field_mappings", {
  id: serial("id").primaryKey(),
  brokerName: text("broker_name").notNull(),
  category: text("category").notNull(),
  fieldCode: text("field_code").notNull(),
  fieldName: text("field_name").notNull(),
  fieldType: text("field_type").notNull(),
  fieldDescription: text("field_description"),
  direction: text("direction").notNull(),
  endpoint: text("endpoint"),
  universalFieldName: text("universal_field_name"),
  matchStatus: text("match_status").notNull().default("pending"),
  allowedValues: text("allowed_values"),
  defaultValue: text("default_value"),
  isRequired: boolean("is_required").default(false),
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  notes: text("notes"),
}, (table) => [
  index("idx_bfm_broker_name").on(table.brokerName),
  index("idx_bfm_broker_category").on(table.brokerName, table.category),
]);

export const insertBrokerFieldMappingSchema = createInsertSchema(broker_field_mappings).omit({ id: true });
export type InsertBrokerFieldMapping = z.infer<typeof insertBrokerFieldMappingSchema>;
export type BrokerFieldMapping = typeof broker_field_mappings.$inferSelect;

// ====== UNIVERSAL FIELDS TABLE ======
export const universal_fields = pgTable("universal_fields", {
  id: serial("id").primaryKey(),
  fieldName: text("field_name").notNull().unique(),
  displayName: text("display_name").notNull(),
  category: text("category").notNull(),
  dataType: text("data_type").notNull(),
  description: text("description"),
  isActive: boolean("is_active").default(true),
}, (table) => [
  index("idx_uf_category").on(table.category),
]);

export const insertUniversalFieldSchema = createInsertSchema(universal_fields).omit({ id: true });
export type InsertUniversalField = z.infer<typeof insertUniversalFieldSchema>;
export type UniversalField = typeof universal_fields.$inferSelect;

// ====== BROKER API ENDPOINTS TABLE ======
export const broker_api_endpoints = pgTable("broker_api_endpoints", {
  id: serial("id").primaryKey(),
  brokerName: text("broker_name").notNull(),
  category: text("category").notNull(),
  endpointName: text("endpoint_name").notNull(),
  endpointPath: text("endpoint_path").notNull(),
  httpMethod: text("http_method").notNull(),
  baseUrlType: text("base_url_type").notNull(),
  contentType: text("content_type").notNull(),
  bodyFormat: text("body_format").notNull(),
  authType: text("auth_type").notNull(),
  description: text("description"),
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
}, (table) => [
  index("idx_bae_broker_name").on(table.brokerName),
  index("idx_bae_broker_category").on(table.brokerName, table.category),
]);

export const insertBrokerApiEndpointSchema = createInsertSchema(broker_api_endpoints).omit({ id: true });
export type InsertBrokerApiEndpoint = z.infer<typeof insertBrokerApiEndpointSchema>;
export type BrokerApiEndpoint = typeof broker_api_endpoints.$inferSelect;

// ====== BROKER EXCHANGE MAPS TABLE ======
export const broker_exchange_maps = pgTable("broker_exchange_maps", {
  id: serial("id").primaryKey(),
  brokerName: text("broker_name").notNull(),
  universalCode: text("universal_code").notNull(),
  brokerCode: text("broker_code").notNull(),
  description: text("description"),
  isActive: boolean("is_active").default(true),
}, (table) => [
  index("idx_bem_broker_name").on(table.brokerName),
]);

export const insertBrokerExchangeMapSchema = createInsertSchema(broker_exchange_maps).omit({ id: true });
export type InsertBrokerExchangeMap = z.infer<typeof insertBrokerExchangeMapSchema>;
export type BrokerExchangeMap = typeof broker_exchange_maps.$inferSelect;

// ====== BROKER HEADERS TABLE ======
export const broker_headers = pgTable("broker_headers", {
  id: serial("id").primaryKey(),
  brokerName: text("broker_name").notNull(),
  authType: text("auth_type").notNull(),
  headerName: text("header_name").notNull(),
  headerSource: text("header_source").notNull(),
  headerValue: text("header_value").notNull(),
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
}, (table) => [
  index("idx_bh_broker_name").on(table.brokerName),
]);

export const insertBrokerHeaderSchema = createInsertSchema(broker_headers).omit({ id: true });
export type InsertBrokerHeader = z.infer<typeof insertBrokerHeaderSchema>;
export type BrokerHeader = typeof broker_headers.$inferSelect;

// ====== INSTRUMENT CONFIGS ======
export const instrumentConfigs = pgTable("instrument_configs", {
  id: serial("id").primaryKey(),
  ticker: text("ticker").notNull(),
  exchange: text("exchange").notNull().default("NFO"),
  lotSize: integer("lot_size").notNull().default(1),
  strikeInterval: integer("strike_interval").default(50),
  expiryDay: text("expiry_day").default("Thursday"),
  expiryType: text("expiry_type").default("weekly"),
  token: text("token"),
  instrumentType: text("instrument_type"),
  updatedAt: text("updated_at"),
  source: text("source").default("manual"),
}, (table) => [
  index("idx_ic_ticker_exchange").on(table.ticker, table.exchange),
]);

export const insertInstrumentConfigSchema = createInsertSchema(instrumentConfigs).omit({ id: true });
export type InsertInstrumentConfig = z.infer<typeof insertInstrumentConfigSchema>;
export type InstrumentConfig = typeof instrumentConfigs.$inferSelect;

// ====== ERROR ROUTING ======
export const errorRouting = pgTable("error_routing", {
  id: serial("id").primaryKey(),
  errorPattern: text("error_pattern").notNull(),
  actionType: text("action_type").notNull().default("stop_retry_unresolved"),
  isActive: boolean("is_active").notNull().default(true),
  description: text("description"),
  operationScope: text("operation_scope").notNull().default("any"),
  sourceScope: text("source_scope").notNull().default("either"),
  kotakCode: text("kotak_code"),
  priority: integer("priority").notNull().default(100),
}, (table) => [
  index("idx_error_routing_active_priority").on(table.isActive, table.priority, table.id),
  unique("error_routing_match_scope_unique").on(table.operationScope, table.sourceScope, table.kotakCode, table.errorPattern).nullsNotDistinct(),
]);

export const insertErrorRoutingSchema = createInsertSchema(errorRouting).omit({ id: true });
export type InsertErrorRouting = z.infer<typeof insertErrorRoutingSchema>;
export type ErrorRouting = typeof errorRouting.$inferSelect;

export const brokerErrorEvents = pgTable("broker_error_events", {
  id: varchar("id", { length: 36 }).primaryKey(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  brokerConfigId: varchar("broker_config_id", { length: 36 }).references(() => brokerConfigs.id, { onDelete: "set null" }),
  planId: varchar("plan_id", { length: 36 }).references(() => strategyPlans.id, { onDelete: "set null" }),
  tradeId: varchar("trade_id", { length: 36 }).references(() => strategyTrades.id, { onDelete: "set null" }),
  orderId: text("order_id"),
  operation: text("operation").notNull().default("unknown"),
  source: text("source").notNull().default("unknown"),
  httpStatus: integer("http_status"),
  kotakStatus: text("kotak_status"),
  kotakCode: text("kotak_code"),
  errorMessage: text("error_message"),
  matchedRuleId: integer("matched_rule_id").references(() => errorRouting.id, { onDelete: "set null" }),
  actionTaken: text("action_taken"),
  reconciliationStatus: text("reconciliation_status").notNull().default("not_applicable"),
}, (table) => [
  index("broker_error_events_occurred_at_idx").on(table.occurredAt),
  index("broker_error_events_broker_time_idx").on(table.brokerConfigId, table.occurredAt),
  index("broker_error_events_order_id_idx").on(table.orderId),
  index("broker_error_events_trade_id_idx").on(table.tradeId),
  index("broker_error_events_rule_id_idx").on(table.matchedRuleId),
  index("broker_error_events_reconcile_time_idx").on(table.reconciliationStatus, table.occurredAt),
]);

export const insertBrokerErrorEventSchema = createInsertSchema(brokerErrorEvents).omit({ id: true });
export type InsertBrokerErrorEvent = z.infer<typeof insertBrokerErrorEventSchema>;
export type BrokerErrorEvent = typeof brokerErrorEvents.$inferSelect;

// ====== HELPER FUNCTIONS ======
export function buildTradingSymbol(ticker: string, legType: string, strike: string): string {
  if (!ticker) return "";
  if (legType === "FUT") return `${ticker}-FUT`;
  const strikeLabel = strike || "ATM";
  return `${ticker}-${strikeLabel}-${legType}`;
}

export function buildBrokerOrderParams(leg: PlanTradeLeg, config: { exchange?: string | null; ticker?: string | null; productMode?: "MIS" | "NRML"; priceMode?: "LMT" | "MKT" }): Partial<OrderParams> {
  const exchangeMap: Record<string, string> = { NSE: "nse_cm", BSE: "bse_cm", NFO: "nse_fo", BFO: "bse_fo", MCX: "mcx_fo", CDS: "cde_fo" };
  const txMap: Record<string, string> = { BUY: "B", SELL: "S" };
  const exchange = leg.exchange || config.exchange || "NFO";
  const ticker = config.ticker || "";
  const ts = buildTradingSymbol(ticker, leg.type, leg.strike);
  const product = config.productMode;
  if (!product) throw new Error("Product Type (NRML/MIS) is missing from database configuration.");
  const priceMode = config.priceMode;
  if (!priceMode) throw new Error("Price Type (LMT/MKT) is missing from database configuration.");
  return {
    transaction_type: txMap[leg.action] || "B",
    product: product,
    exchange_segment: exchangeMap[exchange as string] || "nse_fo",
    quantity: String(leg.lots),
    order_type: priceMode,
    validity: "DAY",
    price: "0",
    trading_symbol: ts,
  };
}

// ====== MARKET CALENDAR ======

export const exchangeSettings = pgTable("exchange_settings", {
  id: serial("id").primaryKey(),
  exchange: text("exchange").notNull().unique(),
  displayName: text("display_name").notNull(),
  marketOpenTime: text("market_open_time").notNull().default("09:15"),
  marketCloseTime: text("market_close_time").notNull().default("15:30"),
  isActive: boolean("is_active").notNull().default(true),
});

export const insertExchangeSettingSchema = createInsertSchema(exchangeSettings).omit({ id: true });
export type InsertExchangeSetting = z.infer<typeof insertExchangeSettingSchema>;
export type ExchangeSetting = typeof exchangeSettings.$inferSelect;

export const indexExpirySettings = pgTable("index_expiry_settings", {
  id: serial("id").primaryKey(),
  indexName: text("index_name").notNull().unique(),
  exchange: text("exchange").notNull(),
  defaultExpiryDay: integer("default_expiry_day").notNull(),
  isActive: boolean("is_active").notNull().default(true),
});

export const insertIndexExpirySettingSchema = createInsertSchema(indexExpirySettings).omit({ id: true });
export type InsertIndexExpirySetting = z.infer<typeof insertIndexExpirySettingSchema>;
export type IndexExpirySetting = typeof indexExpirySettings.$inferSelect;

// Per-index margin parameters — single source of truth for all index-level config (Task #220)
// Rate fields (spanRate, exposureRate, expiryMultiplier) are admin-editable via Indices Settings UI.
// Technical fields (lotSize, expiryDay, strikeInterval) are written automatically by Scrip Master sync.
export const indexMarginSettings = pgTable("index_margin_settings", {
  id: serial("id").primaryKey(),
  indexName: text("index_name").notNull().unique(),
  exchange: text("exchange").notNull(),
  exposureRate: text("exposure_rate").notNull().default("2.0"),
  spanRate: text("span_rate").notNull().default("10.0"),
  expiryMultiplier: text("expiry_multiplier").notNull().default("1.25"),
  lotSize: integer("lot_size").default(1),
  expiryDay: text("expiry_day").default("Thursday"),
  strikeInterval: integer("strike_interval").default(50),
  expiryCycle: text("expiry_cycle").notNull().default("Monthly ONLY"),
  updatedAt: text("updated_at"),
  adminEditedAt: text("admin_edited_at"),
});

export const insertIndexMarginSettingSchema = createInsertSchema(indexMarginSettings).omit({ id: true });
export type InsertIndexMarginSetting = z.infer<typeof insertIndexMarginSettingSchema>;
export type IndexMarginSetting = typeof indexMarginSettings.$inferSelect;

export const marketHolidays = pgTable("market_holidays", {
  id: serial("id").primaryKey(),
  date: text("date").notNull(),
  description: text("description").notNull(),
  year: integer("year").notNull(),
  exchange: text("exchange").notNull().default("NSE"),
  isTradingHoliday: boolean("is_trading_holiday").notNull().default(true),
}, (table) => [
  index("idx_market_holidays_exchange_year").on(table.exchange, table.year),
  uniqueIndex("uq_market_holidays_exchange_date").on(table.exchange, table.date),
]);

export const insertMarketHolidaySchema = createInsertSchema(marketHolidays).omit({ id: true });
export type InsertMarketHoliday = z.infer<typeof insertMarketHolidaySchema>;
export type MarketHoliday = typeof marketHolidays.$inferSelect;

// Daily Strategy Fit — one row per (date, planId), written at fit_check_time IST each trading day
export const dailyStrategyFit = pgTable("daily_strategy_fit", {
  id: varchar("id", { length: 36 }).primaryKey(),
  date: text("date").notNull(),
  ucc: text("ucc").notNull(),
  planId: varchar("plan_id", { length: 36 }).notNull(),
  configId: varchar("config_id", { length: 36 }),
  rank: integer("rank"),
  availableCapital: numeric("available_capital"),
  effectiveMargin: numeric("effective_margin"),
  fit: boolean("fit").notNull(),
  deploymentStatus: text("deployment_status"),
  reason: text("reason"),
  calculatedAt: text("calculated_at"),
}, (table) => [
  uniqueIndex("uq_daily_strategy_fit_date_plan").on(table.date, table.planId),
  index("idx_daily_strategy_fit_date").on(table.date),
  index("idx_daily_strategy_fit_ucc").on(table.ucc),
]);

export const insertDailyStrategyFitSchema = createInsertSchema(dailyStrategyFit).omit({ id: true });
export type InsertDailyStrategyFit = z.infer<typeof insertDailyStrategyFitSchema>;
export type DailyStrategyFit = typeof dailyStrategyFit.$inferSelect;

// Capital snapshots — one row per UCC, updated by Capital Manager after each scrip sync
export const brokerCapitalSnapshots = pgTable("broker_capital_snapshots", {
  ucc: text("ucc").primaryKey(),
  brokerName: text("broker_name").notNull(),
  brokerConfigId: varchar("broker_config_id", { length: 36 }),
  availableCapital: numeric("available_capital"),
  snapshotAt: bigint("snapshot_at", { mode: "number" }),
  rawResponse: text("raw_response"),
});

export const insertBrokerCapitalSnapshotSchema = createInsertSchema(brokerCapitalSnapshots);
export type InsertBrokerCapitalSnapshot = z.infer<typeof insertBrokerCapitalSnapshotSchema>;
export type BrokerCapitalSnapshot = typeof brokerCapitalSnapshots.$inferSelect;

// Export auth models (users, sessions, invitations)
export * from "./models/auth";
