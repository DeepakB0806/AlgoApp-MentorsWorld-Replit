import WebSocket from "ws";
import type { BrokerConfig } from "@workspace/db";
import { brokerSymbolToTokenMap } from "./smc-kotak-neo-v3";
import { updatePrice } from "./md-kotak-neo-v3";
import { processTick, updateLastWsTick } from "./tsl-kotak-neo-v3";
import type { IStorage } from "./storage";
import { logger } from "./lib/logger";
import { readAppManagedKey } from "./key-settings";

export type KotakIndexFeedSpec = {
  ticker: string;
  exchange: string;
  indexName: string;
  aliases: string[];
};

export type SFeedIndexTick = {
  ticker: string;
  indexName: string;
  exchange: string;
  token: string;
  value: number;
};

export type SFeedIndexSpot = SFeedIndexTick & {
  brokerConfigId: string;
  receivedAt: number;
  ageMs: number;
};

export type SFeedSymbolQuote = {
  symbol: string;
  exchange: string;
  token: string;
  ltp: number;
  brokerConfigId: string;
  receivedAt: number;
  ageMs: number;
};

export const SUPPORTED_KOTAK_INDICES: Record<string, KotakIndexFeedSpec> = {
  NIFTY: {
    ticker: "NIFTY",
    exchange: "nse_cm",
    indexName: "Nifty 50",
    aliases: ["Nifty 50", "NIFTY 50"],
  },
  BANKNIFTY: {
    ticker: "BANKNIFTY",
    exchange: "nse_cm",
    indexName: "Nifty Bank",
    aliases: ["Nifty Bank", "NIFTY BANK"],
  },
  FINNIFTY: {
    ticker: "FINNIFTY",
    exchange: "nse_cm",
    indexName: "Nifty Fin Service",
    aliases: ["Nifty Fin Service", "NIFTY FIN SERVICE", "Nifty Financial Services"],
  },
  MIDCPNIFTY: {
    ticker: "MIDCPNIFTY",
    exchange: "nse_cm",
    indexName: "NIFTY MID SELECT",
    aliases: ["NIFTY MID SELECT", "Nifty Mid Select", "Nifty Midcap Select"],
  },
  SENSEX: {
    ticker: "SENSEX",
    exchange: "bse_cm",
    indexName: "SENSEX",
    aliases: ["SENSEX", "BSE SENSEX"],
  },
  BANKEX: {
    ticker: "BANKEX",
    exchange: "bse_cm",
    indexName: "BANKEX",
    aliases: ["BANKEX", "BSE BANKEX"],
  },
};

const CANONICAL_INDEX_BY_EXCHANGE_AND_NAME = new Map<string, string>();
for (const spec of Object.values(SUPPORTED_KOTAK_INDICES)) {
  for (const alias of spec.aliases) {
    CANONICAL_INDEX_BY_EXCHANGE_AND_NAME.set(
      `${spec.exchange.toLowerCase()}|${alias.trim().toLowerCase()}`,
      spec.ticker,
    );
  }
}

export const SFEED_MAX_SUBSCRIPTIONS = 3000;
export const SFEED_INDEX_STALE_MS = 60_000;

type FeedState = {
  config: BrokerConfig;
  storage: IStorage;
  ws: WebSocket | null;
  connectionMode: "relay";
  subscriptions: Map<string, { exchange: string; token: string }>;
  indexSubscriptions: Map<string, { ticker: string; exchange: string; indexName: string }>;
  confirmedSubscriptions: Set<string>;
  connectionAttempt: number;
  dividers: Map<string, number>;
  lastTickAt: number | null;
  lastMessageAt: number | null;
  lastHeartbeatAt: number | null;
  heartbeatLatencyMs: number | null;
  pendingPingAt: number | null;
  authenticatedAt: number | null;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  lastError: string | null;
  reconnects: number;
  reconnecting: boolean;
  reconnectDelayMs: number;
  manualReconnectPending: boolean;
  connectionHistory: Array<{ type: "connected" | "disconnected"; timestamp: string }>;
  recentReconnects: number[];
  failures: number;
  marketStatus?: string;
  lastCasAt?: number;
  retryTimer?: NodeJS.Timeout;
  heartbeatInterval?: NodeJS.Timeout;
  heartbeatTimeout?: NodeJS.Timeout;
  connectTimeout?: NodeJS.Timeout;
  authTimeout?: NodeJS.Timeout;
  lastHealthLogAt?: number;
};

type CachedIndexSpot = SFeedIndexTick & {
  brokerConfigId: string;
  receivedAt: number;
};

type CachedSymbolQuote = Omit<SFeedSymbolQuote, "ageMs">;

const states = new Map<string, FeedState>();
const indexSpotCache = new Map<string, CachedIndexSpot>();
const symbolQuoteCache = new Map<string, CachedSymbolQuote>();
const exchangeNames = ["none", "nse_cm", "nse_fo", "cde_fo", "nse_com", "bse_cm", "bse_fo", "bse_cd", "bse_co", "mcx_fo", "ncd_co"];
const SFEED_PING_INTERVAL_MS = 20_000;
const SFEED_PONG_TIMEOUT_MS = 10_000;
const SFEED_HEARTBEAT_STALE_MS = 45_000;
const SFEED_CONNECT_TIMEOUT_MS = 15_000;
const SFEED_AUTH_TIMEOUT_MS = 15_000;
const SFEED_STATUS_LOG_INTERVAL_MS = 60_000;
const SFEED_HISTORY_LIMIT = 25;

function recordConnectionEvent(state: FeedState, type: "connected" | "disconnected", at = Date.now()) {
  state.connectionHistory.unshift({ type, timestamp: new Date(at).toISOString() });
  state.connectionHistory = state.connectionHistory.slice(0, SFEED_HISTORY_LIMIT);
}

export function getSFeedHeartbeatStatus(
  connected: boolean,
  authenticated: boolean,
  lastHeartbeatAt: number | null,
  now = Date.now(),
): "disconnected" | "awaiting_auth" | "awaiting_heartbeat" | "healthy" | "stale" {
  if (!connected) return "disconnected";
  if (!authenticated) return "awaiting_auth";
  if (lastHeartbeatAt === null) return "awaiting_heartbeat";
  return now - lastHeartbeatAt <= SFEED_HEARTBEAT_STALE_MS ? "healthy" : "stale";
}

export function clearSFeedHeartbeatTimers(
  state: Pick<FeedState, "heartbeatInterval" | "heartbeatTimeout" | "pendingPingAt">,
) {
  if (state.heartbeatInterval) clearInterval(state.heartbeatInterval);
  if (state.heartbeatTimeout) clearTimeout(state.heartbeatTimeout);
  state.heartbeatInterval = undefined;
  state.heartbeatTimeout = undefined;
  state.pendingPingAt = null;
}

export function clearSFeedConnectionTimers(
  state: Pick<FeedState, "connectTimeout" | "authTimeout">,
) {
  if (state.connectTimeout) clearTimeout(state.connectTimeout);
  if (state.authTimeout) clearTimeout(state.authTimeout);
  state.connectTimeout = undefined;
  state.authTimeout = undefined;
}

function sanitizeFeedError(message: string, config: BrokerConfig, extraSecrets: string[] = []): string {
  return [config.feedUrl, config.sessionId, config.accessToken, config.ucc, ...extraSecrets]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .reduce((safeMessage, secret) => safeMessage.split(secret).join("[redacted]"), message);
}

export function buildNativeFeedAuthFrame(ucc: string, sessionId: string) {
  // Kotak's native market-feed auth uses the login `sid`, not the REST JWT token.
  return {
    user: ucc,
    auth: sessionId,
    format: "native_batch",
    source: "NEOTRADEAPI",
    sdk_version: 1.1,
    sdk_date: "2026-10-12",
  };
}

export function decodeNativeBatch(frame: Buffer, dividers: Map<string, number>, tokenSymbols: Map<string, string>) {
  const ticks: Array<{ symbol: string; ltp: number; exchange: string; token: string }> = [];
  let offset = 0;
  while (offset + 2 <= frame.length) {
    const size = frame.readUInt16LE(offset);
    if (size < 9 || offset + size > frame.length) break;
    const p = frame.subarray(offset, offset + size);
    const code = p.readUInt16LE(2);
    const exchange = exchangeNames[p.readInt8(4)] || "none";
    const level = p[5];
    const divider = dividers.get(exchange) || 100;
    let token: string | undefined;
    let raw: number | undefined;
    if (code === 7207 && p.length >= 87) {
      token = String(p.readUInt32LE(9));
      raw = p.readInt32LE(29);
    } else if (code === 7208 && level === 1 && p.length >= 54) {
      token = String(p.readUInt32LE(9));
      raw = p.readUInt32LE(21);
    } else if (code === 7208 && [2, 4, 8].includes(level) && p.length >= 144) {
      token = String(p.readUInt32LE(9));
      raw = p.readUInt32LE(69);
      const bids = level === 4 ? 1 : p.readUInt32LE(89);
      const asks = level === 4 ? 1 : p.readUInt32LE(93);
      const availableDepthRows = Math.floor((p.length - 144) / 16);
      // Validate the packed 16-byte depth row boundaries without reading beyond the declared packet.
      for (let row = 0; row < Math.min(bids + asks, availableDepthRows); row++) {
        const depthOffset = 144 + row * 16;
        p.readBigInt64LE(depthOffset);
        p.readInt32LE(depthOffset + 8);
        p.readInt32LE(depthOffset + 12);
      }
    }
    if (token && raw !== undefined) {
      const symbol = tokenSymbols.get(`${exchange}|${token}`) || tokenSymbols.get(token);
      const ltp = raw / divider;
      if (symbol && Number.isFinite(ltp) && ltp > 0) ticks.push({ symbol, ltp, exchange, token });
    }
    offset += size;
  }
  return ticks;
}

function symbolIndex(): Map<string, string> {
  const result = new Map<string, string>();
  brokerSymbolToTokenMap.forEach((token, symbol) => {
    result.set(token, symbol);
    result.set(`nse_fo|${token}`, symbol);
    result.set(`nse_cm|${token}`, symbol);
  });
  return result;
}

export function resolveKotakIndexFeedSpec(ticker: string): KotakIndexFeedSpec | null {
  const key = ticker.trim().toUpperCase();
  return SUPPORTED_KOTAK_INDICES[key] ?? null;
}

export function resolveConfiguredIndexTicker(exchange: string, indexName: string): string | null {
  const normalizedExchange = exchange.trim().toLowerCase();
  const normalizedName = indexName.trim().toLowerCase();
  if (!normalizedExchange || !normalizedName) return null;
  return CANONICAL_INDEX_BY_EXCHANGE_AND_NAME.get(`${normalizedExchange}|${normalizedName}`) ?? null;
}

function decodeNullPaddedUtf8(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, Math.min(buf.length, start + length));
  const nulIndex = slice.indexOf(0);
  const raw = nulIndex >= 0 ? slice.subarray(0, nulIndex) : slice;
  return raw.toString("utf8").trim();
}

export function decodeNativeIndexBatch(frame: Buffer, dividers: Map<string, number>): SFeedIndexTick[] {
  const ticks: SFeedIndexTick[] = [];
  let offset = 0;
  while (offset + 2 <= frame.length) {
    const size = frame.readUInt16LE(offset);
    if (size < 9 || offset + size > frame.length) break;
    const p = frame.subarray(offset, offset + size);
    const code = p.readUInt16LE(2);
    if (code === 7207 && p.length >= 87) {
      const exchange = exchangeNames[p.readInt8(4)] || "none";
      const divider = dividers.get(exchange) || 100;
      const token = String(p.readUInt32LE(9));
      const rawValue = p.readInt32LE(29);
      const indexName = decodeNullPaddedUtf8(p, 66, 21);
      const ticker = resolveConfiguredIndexTicker(exchange, indexName);
      const value = rawValue / divider;
      if (ticker && Number.isFinite(value) && value > 0) {
        ticks.push({ ticker, indexName, exchange, token, value });
      }
    }
    offset += size;
  }
  return ticks;
}

function recordSFeedIndexTick(brokerConfigId: string, tick: SFeedIndexTick, now = Date.now()) {
  const key = `${brokerConfigId}:${tick.ticker}`;
  indexSpotCache.set(key, {
    ...tick,
    brokerConfigId,
    receivedAt: now,
  });
}

function sfeedSymbolQuoteKey(brokerConfigId: string, exchange: string, token: string): string {
  return `${brokerConfigId}:${exchange.trim().toLowerCase()}|${token.trim()}`;
}

function recordSFeedSymbolTick(
  brokerConfigId: string,
  tick: { symbol: string; exchange: string; token: string; ltp: number },
  now = Date.now(),
) {
  if (!brokerConfigId || !tick.symbol || !tick.token || !Number.isFinite(tick.ltp) || tick.ltp <= 0) return;
  symbolQuoteCache.set(sfeedSymbolQuoteKey(brokerConfigId, tick.exchange, tick.token), {
    symbol: tick.symbol,
    exchange: tick.exchange,
    token: tick.token,
    ltp: tick.ltp,
    brokerConfigId,
    receivedAt: now,
  });
}

export function setSFeedSymbolQuoteForTesting(
  symbol: string,
  ltp: number,
  options: { brokerConfigId: string; exchange?: string; token: string; receivedAt?: number },
) {
  recordSFeedSymbolTick(
    options.brokerConfigId,
    {
      symbol,
      exchange: options.exchange ?? "nse_fo",
      token: options.token,
      ltp,
    },
    options.receivedAt ?? Date.now(),
  );
}

export function clearSFeedSymbolQuotes(brokerConfigId?: string) {
  if (!brokerConfigId) {
    symbolQuoteCache.clear();
    return;
  }
  for (const key of symbolQuoteCache.keys()) {
    if (key.startsWith(`${brokerConfigId}:`)) symbolQuoteCache.delete(key);
  }
}

export function getSFeedSymbolQuoteDiagnostics(
  symbol: string,
  exchange: string,
  token: string,
  options: { brokerConfigId: string; maxAgeMs?: number; now?: number },
): { quote: SFeedSymbolQuote | null; status: "fresh" | "stale" | "absent"; ageMs: number | null } {
  const cached = symbolQuoteCache.get(sfeedSymbolQuoteKey(options.brokerConfigId, exchange, token));
  if (!cached || cached.symbol.trim().toUpperCase() !== symbol.trim().toUpperCase()) {
    return { quote: null, status: "absent", ageMs: null };
  }
  const now = options.now ?? Date.now();
  const ageMs = Math.max(0, now - cached.receivedAt);
  const quote = { ...cached, ageMs };
  return {
    quote,
    status: ageMs <= (options.maxAgeMs ?? 3_000) ? "fresh" : "stale",
    ageMs,
  };
}

export function setSFeedIndexSpotForTesting(
  ticker: string,
  value: number,
  options: { brokerConfigId?: string; receivedAt?: number; exchange?: string; indexName?: string; token?: string } = {},
) {
  const spec = resolveKotakIndexFeedSpec(ticker);
  const canonicalTicker = spec?.ticker ?? ticker.trim().toUpperCase();
  const brokerConfigId = options.brokerConfigId ?? "test-broker";
  recordSFeedIndexTick(
    brokerConfigId,
    {
      ticker: canonicalTicker,
      indexName: options.indexName ?? spec?.indexName ?? canonicalTicker,
      exchange: options.exchange ?? spec?.exchange ?? "nse_cm",
      token: options.token ?? "0",
      value,
    },
    options.receivedAt ?? Date.now(),
  );
}

export function clearSFeedIndexSpots(brokerConfigId?: string) {
  if (!brokerConfigId) {
    indexSpotCache.clear();
    return;
  }
  for (const key of indexSpotCache.keys()) {
    if (key.startsWith(`${brokerConfigId}:`)) indexSpotCache.delete(key);
  }
}

export function getSFeedIndexSpotDiagnostics(
  ticker: string,
  options: { brokerConfigId?: string; maxAgeMs?: number; now?: number } = {},
): { spot: SFeedIndexSpot | null; status: "fresh" | "stale" | "absent"; ageMs: number | null } {
  const canonicalTicker = ticker.trim().toUpperCase();
  const maxAgeMs = options.maxAgeMs ?? SFEED_INDEX_STALE_MS;
  const now = options.now ?? Date.now();

  let candidate: CachedIndexSpot | undefined;
  if (options.brokerConfigId) {
    candidate = indexSpotCache.get(`${options.brokerConfigId}:${canonicalTicker}`);
  } else {
    for (const entry of indexSpotCache.values()) {
      if (entry.ticker === canonicalTicker && (!candidate || entry.receivedAt > candidate.receivedAt)) {
        candidate = entry;
      }
    }
  }

  if (!candidate || !Number.isFinite(candidate.value) || candidate.value <= 0) {
    return { spot: null, status: "absent", ageMs: null };
  }

  const ageMs = now - candidate.receivedAt;
  if (ageMs < -5_000 || ageMs > maxAgeMs) {
    return { spot: null, status: "stale", ageMs };
  }

  return {
    spot: {
      ...candidate,
      ageMs: Math.max(0, ageMs),
    },
    status: "fresh",
    ageMs: Math.max(0, ageMs),
  };
}

export function getFreshSFeedIndexSpot(
  ticker: string,
  options: { brokerConfigId?: string; maxAgeMs?: number; now?: number } = {},
): SFeedIndexSpot | null {
  return getSFeedIndexSpotDiagnostics(ticker, options).spot;
}

export function buildNativeFeedSubscriptionFrame(exchange: string, token: string) {
  return {
    event: "subscribeScripsLite",
    inputtoken: `${exchange}|${token}`,
    ack_symbol: true,
  };
}

export function buildNativeIndexSubscriptionFrame(exchange: string, indexName: string) {
  // Confirmed against Kotak-Neo/kotak-neo-python (SFeedWebSocket.subscribe_index):
  // subscribeIndices requires `"auction": false` alongside `ack_symbol: true`.
  return {
    event: "subscribeIndices",
    inputtoken: `${exchange}|${indexName}`,
    ack_symbol: true,
    auction: false,
  };
}

export function buildNativeIndexSnapshotFrame(exchange: string, indexName: string) {
  return {
    event: "snapshotIndices",
    inputtoken: `${exchange}|${indexName}`,
    ack_symbol: true,
    auction: false,
  };
}

export function buildSFeedRelayConnection(
  feedUrl: string,
  relayTargetUrl: string,
  relaySecret: string,
): { ok: true; url: string; headers: Record<string, string> } | { ok: false; error: string } {
  let feed: URL;
  let relay: URL;
  try {
    feed = new URL(feedUrl);
    relay = new URL(relayTargetUrl);
  } catch {
    return { ok: false, error: "Kotak SFeed or relay URL is invalid" };
  }

  if (!["http:", "https:"].includes(relay.protocol) || relay.username || relay.password || relay.search || relay.hash || !["", "/"].includes(relay.pathname)) {
    return { ok: false, error: "SFeed relay requires a root HTTP(S) URL without embedded credentials" };
  }
  if (!relaySecret.trim()) {
    return { ok: false, error: "SFeed relay secret is not configured" };
  }
  if (feed.protocol === "https:") feed.protocol = "wss:";
  if (feed.protocol !== "wss:" || feed.username || feed.password || !/(^|\.)kotaksecurities\.com$/i.test(feed.hostname)) {
    return { ok: false, error: "Kotak SFeed target must be a credential-free WSS endpoint on a Kotak domain" };
  }

  relay.protocol = relay.protocol === "https:" ? "wss:" : "ws:";
  relay.pathname = "/realtime";
  relay.search = "";
  relay.hash = "";
  return {
    ok: true,
    url: relay.toString(),
    headers: {
      "x-target-url": feed.toString(),
      "x-relay-secret": relaySecret,
    },
  };
}

function send(state: FeedState, event: string, inputtoken: string) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify({ event, inputtoken }));
}

function sendNativeSubscription(state: FeedState, exchange: string, token: string) {
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(buildNativeFeedSubscriptionFrame(exchange, token)));
  }
}

function sendNativeIndexSubscription(state: FeedState, exchange: string, indexName: string) {
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(buildNativeIndexSubscriptionFrame(exchange, indexName)));
  }
}

function totalSubscriptionCount(state: Pick<FeedState, "subscriptions" | "indexSubscriptions">): number {
  return state.subscriptions.size + state.indexSubscriptions.size;
}

function subscribeToken(state: FeedState, exchange: string, token: string) {
  const key = `${exchange}|${token}`;
  if (state.subscriptions.has(key) || totalSubscriptionCount(state) >= SFEED_MAX_SUBSCRIPTIONS) return;
  state.subscriptions.set(key, { exchange, token });
  sendNativeSubscription(state, exchange, token);
}

function subscribeIndex(state: FeedState, spec: KotakIndexFeedSpec): boolean {
  const key = `${spec.exchange}|${spec.indexName}`;
  if (state.indexSubscriptions.has(key) || totalSubscriptionCount(state) >= SFEED_MAX_SUBSCRIPTIONS) return false;
  state.indexSubscriptions.set(key, { ticker: spec.ticker, exchange: spec.exchange, indexName: spec.indexName });
  sendNativeIndexSubscription(state, spec.exchange, spec.indexName);
  return true;
}

function subscribeInitialSymbols(state: FeedState, initialSymbols: string[]) {
  for (const symbol of initialSymbols) {
    const indexSpec = resolveKotakIndexFeedSpec(symbol);
    if (indexSpec) {
      subscribeIndex(state, indexSpec);
      continue;
    }
    const token = brokerSymbolToTokenMap.get(symbol);
    if (token) subscribeToken(state, "nse_fo", token);
  }
}

async function connect(state: FeedState) {
  const feedUrl = state.config.feedUrl?.trim();
  const sessionId = state.config.sessionId;
  const ucc = state.config.ucc;
  if (!feedUrl || !sessionId || !ucc) {
    state.lastError = "Kotak login is missing feed URL, session ID, or UCC";
    return;
  }
  const connectionAttempt = ++state.connectionAttempt;
  let relayTargetUrl = "";
  let relaySecret = "";
  try {
    const [relayTargetSetting, relaySecretSetting] = await Promise.all([
      readAppManagedKey(state.storage, "RELAY_TARGET_URL"),
      readAppManagedKey(state.storage, "RELAY_SECRET_KEY"),
    ]);
    if (states.get(state.config.id) !== state || state.connectionAttempt !== connectionAttempt) return;
    if (relayTargetSetting.source !== "key_settings" || relaySecretSetting.source !== "key_settings") {
      state.lastError = "Secure SFeed relay settings are missing or invalid in Key Settings";
      state.failures++;
      state.reconnecting = false;
      state.reconnectDelayMs = 0;
      logger.warn({
        profileName: state.config.name || "Unnamed Kotak profile",
        connectionAttempt,
      }, "Kotak SFeed relay configuration is unavailable");
      return;
    }
    relayTargetUrl = relayTargetSetting.value;
    relaySecret = relaySecretSetting.value;
  } catch {
    state.lastError = "Unable to read secure SFeed relay settings from Key Settings";
    state.failures++;
    state.reconnecting = false;
    state.reconnectDelayMs = 0;
    logger.warn({
      profileName: state.config.name || "Unnamed Kotak profile",
      connectionAttempt,
    }, "Kotak SFeed relay configuration could not be loaded");
    return;
  }

  const relayConnection = buildSFeedRelayConnection(feedUrl, relayTargetUrl, relaySecret);
  if (!relayConnection.ok) {
    state.lastError = relayConnection.error;
    state.failures++;
    state.reconnecting = false;
    state.reconnectDelayMs = 0;
    logger.warn({
      profileName: state.config.name || "Unnamed Kotak profile",
      connectionAttempt,
      reason: relayConnection.error,
    }, "Kotak SFeed relay configuration failed validation");
    return;
  }

  let ws: WebSocket;
  try {
    ws = new WebSocket(relayConnection.url, {
      headers: relayConnection.headers,
      rejectUnauthorized: true,
    });
  } catch (error) {
    state.lastError = sanitizeFeedError(
      error instanceof Error ? error.message : "Invalid SFeed relay connection",
      state.config,
      [relayTargetUrl, relaySecret],
    );
    state.failures++;
    return;
  }
  state.ws = ws;
  state.connectionMode = "relay";
  state.reconnecting = false;
  state.connectTimeout = setTimeout(() => {
    if (state.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return;
    state.lastError = "Kotak SFeed connection timed out before opening";
    state.failures++;
    logger.warn({
      profileName: state.config.name || "Unnamed Kotak profile",
      connectionAttempt,
      failures: state.failures,
    }, "Kotak SFeed connection timed out");
    ws.terminate();
  }, SFEED_CONNECT_TIMEOUT_MS);
  ws.on("open", () => {
    if (state.ws !== ws) {
      ws.close();
      return;
    }
    if (state.connectTimeout) clearTimeout(state.connectTimeout);
    state.connectTimeout = undefined;
    state.confirmedSubscriptions.clear();
    state.lastConnectedAt = Date.now();
    recordConnectionEvent(state, "connected", state.lastConnectedAt);
    state.reconnecting = false;
    state.reconnectDelayMs = 0;
    state.manualReconnectPending = false;
    state.authenticatedAt = null;
    state.lastHeartbeatAt = null;
    state.heartbeatLatencyMs = null;
    state.lastMessageAt = Date.now();
    logger.info({
      profileName: state.config.name || "Unnamed Kotak profile",
      connectionAttempt,
      connectionMode: "relay",
    }, "Kotak SFeed relay socket opened; awaiting authentication");
    ws.send(JSON.stringify(buildNativeFeedAuthFrame(ucc, sessionId)));
    state.authTimeout = setTimeout(() => {
      if (state.ws !== ws || state.authenticatedAt !== null) return;
      state.lastError = "Kotak SFeed authentication acknowledgement timed out";
      state.failures++;
      logger.warn({
        profileName: state.config.name || "Unnamed Kotak profile",
        connectionAttempt,
        failures: state.failures,
      }, "Kotak SFeed authentication acknowledgement timed out");
      ws.terminate();
    }, SFEED_AUTH_TIMEOUT_MS);
    clearSFeedHeartbeatTimers(state);
    state.heartbeatInterval = setInterval(() => {
      if (state.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const pingAt = now;
      if (now - (state.lastHealthLogAt ?? 0) >= SFEED_STATUS_LOG_INTERVAL_MS) {
        state.lastHealthLogAt = now;
        logger.info({
          profileName: state.config.name || "Unnamed Kotak profile",
          connected: true,
          authenticated: state.authenticatedAt !== null,
          heartbeatAgeMs: state.lastHeartbeatAt === null ? null : now - state.lastHeartbeatAt,
          lastTickAgeMs: state.lastTickAt === null ? null : now - state.lastTickAt,
          subscriptionRequests: totalSubscriptionCount(state),
          reconnects: state.reconnects,
        }, "Kotak SFeed status snapshot");
      }
      state.pendingPingAt = pingAt;
      try {
        ws.ping();
        if (state.heartbeatTimeout) clearTimeout(state.heartbeatTimeout);
        state.heartbeatTimeout = setTimeout(() => {
          if (state.ws !== ws || state.pendingPingAt !== pingAt) return;
          state.lastError = "Kotak SFeed heartbeat timed out waiting for pong";
          state.failures++;
          ws.terminate();
        }, SFEED_PONG_TIMEOUT_MS);
      } catch (error) {
        state.lastError = sanitizeFeedError(
          error instanceof Error ? error.message : "Failed to send Kotak SFeed heartbeat",
          state.config,
          [relayTargetUrl, relaySecret],
        );
        state.failures++;
        ws.terminate();
      }
    }, SFEED_PING_INTERVAL_MS);
  });
  ws.on("pong", () => {
    if (state.ws !== ws) return;
    const now = Date.now();
    state.lastHeartbeatAt = now;
    state.heartbeatLatencyMs = state.pendingPingAt === null ? null : now - state.pendingPingAt;
    state.pendingPingAt = null;
    if (state.heartbeatTimeout) clearTimeout(state.heartbeatTimeout);
    state.heartbeatTimeout = undefined;
  });
  ws.on("message", (data, isBinary) => {
    if (state.ws !== ws) return;
    state.lastMessageAt = Date.now();
    try {
      if (isBinary) {
        const frame = Buffer.from(data as Buffer);
        for (let pos = 0; pos + 9 <= frame.length;) {
          const packetSize = frame.readUInt16LE(pos);
          if (packetSize < 9 || pos + packetSize > frame.length) break;
          const packet = frame.subarray(pos, pos + packetSize);
          const code = packet.readUInt16LE(2);
          if (code === 105 && packet.length >= 16) {
            state.marketStatus = `${packet.readUInt16LE(9)}:${packet.toString("utf8", 11, 16).replace(/\0/g, "").trim()}`;
          } else if (code === 104 && packet.length >= 48) {
            state.lastCasAt = Date.now();
          }
          pos += packetSize;
        }
        for (const indexTick of decodeNativeIndexBatch(frame, state.dividers)) {
          recordSFeedIndexTick(state.config.id, indexTick, Date.now());
          state.lastTickAt = Date.now();
          state.failures = 0;
          updateLastWsTick();
        }
        for (const tick of decodeNativeBatch(frame, state.dividers, symbolIndex())) {
          recordSFeedSymbolTick(state.config.id, tick);
          updatePrice(tick.symbol, tick.ltp, state.config.id);
          processTick(tick.symbol, tick.ltp);
          state.lastTickAt = Date.now();
          state.failures = 0;
          updateLastWsTick();
        }
        return;
      }
      const msg = JSON.parse(data.toString());
      if (msg.message_code === 1119 || msg.message_code === 1117) {
        if (msg.format && msg.format !== "native_batch") {
          state.lastError = `Kotak downgraded feed format to ${msg.format}; refusing incompatible payloads`;
          state.failures++;
          ws.close();
          return;
        }
        state.dividers.clear();
        for (const [exchange, item] of Object.entries(msg.exchanges || {}) as Array<[string, any]>) {
          state.dividers.set(exchange, Number(item?.divider) || 100);
        }
        if (msg.message_code === 1117) {
          if (state.authTimeout) clearTimeout(state.authTimeout);
          state.authTimeout = undefined;
          state.authenticatedAt = Date.now();
          state.lastError = null;
          state.failures = 0;
          logger.info({
            profileName: state.config.name || "Unnamed Kotak profile",
            connectionAttempt,
            subscriptionRequests: totalSubscriptionCount(state),
          }, "Kotak SFeed authentication confirmed");
          for (const sub of state.subscriptions.values()) {
            sendNativeSubscription(state, sub.exchange, sub.token);
          }
          for (const idx of state.indexSubscriptions.values()) {
            sendNativeIndexSubscription(state, idx.exchange, idx.indexName);
          }
        }
      } else if (msg.message_code === 1120) {
        state.authenticatedAt = null;
        state.lastError = "Kotak market-feed authentication was rejected by the server";
        state.failures++;
        logger.warn({
          profileName: state.config.name || "Unnamed Kotak profile",
          connectionAttempt,
          failures: state.failures,
        }, "Kotak SFeed authentication rejected");
        ws.close();
      } else if (msg.message_code === 1109) {
        const errorCode = Number(msg.error_code);
        const description = typeof msg.description === "string" ? msg.description : "";
        if (errorCode === 0 && /subscribed/i.test(description)) {
          const acknowledged = Object.keys(msg.data ?? {});
          for (const key of acknowledged) state.confirmedSubscriptions.add(key);
          logger.info({
            profileName: state.config.name || "Unnamed Kotak profile",
            connectionAttempt,
            acknowledgementCount: acknowledged.length,
            confirmedSubscriptions: state.confirmedSubscriptions.size,
          }, "Kotak SFeed subscription acknowledgement received");
        } else if (msg.error_code !== undefined && errorCode !== 0) {
          state.lastError = "Kotak SFeed rejected a subscription request";
          state.failures++;
          logger.warn({
            profileName: state.config.name || "Unnamed Kotak profile",
            connectionAttempt,
            failures: state.failures,
            subscriptionRequests: state.subscriptions.size,
          }, "Kotak SFeed subscription request rejected");
        }
      }
    } catch {
      state.lastError = "Kotak feed sent an invalid control frame";
      state.failures++;
    }
  });
  ws.on("error", (error) => {
    if (state.ws !== ws) return;
    state.lastError = sanitizeFeedError(error.message, state.config, [relayTargetUrl, relaySecret]);
    state.failures++;
    logger.warn({
      profileName: state.config.name || "Unnamed Kotak profile",
      connectionAttempt,
      failures: state.failures,
      reason: state.lastError,
    }, "Kotak SFeed socket error");
  });
  ws.on("close", (code) => {
    const isCurrentSocket = state.ws === ws;
    logger.warn({
      profileName: state.config.name || "Unnamed Kotak profile",
      connectionAttempt,
      closeCode: code,
      currentSocket: isCurrentSocket,
      reconnects: isCurrentSocket ? state.reconnects + 1 : state.reconnects,
    }, "Kotak SFeed socket closed");
    if (!isCurrentSocket) return;
    clearSFeedConnectionTimers(state);
    clearSFeedHeartbeatTimers(state);
    const disconnectedAt = Date.now();
    state.lastDisconnectedAt = disconnectedAt;
    recordConnectionEvent(state, "disconnected", disconnectedAt);
    state.authenticatedAt = null;
    if (state.ws === ws) state.ws = null;
    state.reconnects++;
    state.recentReconnects = state.recentReconnects.filter((at) => Date.now() - at < 300_000);
    state.recentReconnects.push(disconnectedAt);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    if (state.config.isConnected) {
      state.reconnecting = true;
      state.reconnectDelayMs = state.manualReconnectPending
        ? 0
        : Math.min(30_000, 1000 * 2 ** Math.min(state.reconnects, 5));
      state.manualReconnectPending = false;
      state.retryTimer = setTimeout(() => {
        state.retryTimer = undefined;
        void connect(state);
      }, state.reconnectDelayMs);
    } else {
      state.reconnecting = false;
      state.reconnectDelayMs = 0;
    }
  });
}

export async function startNativeFeed(storage: IStorage) {
  const configs = (await storage.getBrokerConfigs()).filter((c) => c.brokerName === "kotak_neo" && !c.isArchived && c.isConnected);
  const allPlans = await storage.getStrategyPlans().catch(() => []);
  const allRequiredIndexTickers = Array.from(
    new Set(
      allPlans
        .filter((plan) => plan.deploymentStatus === "active" || plan.deploymentStatus === "deployed" || plan.deploymentStatus === "paused")
        .map((plan) => plan.ticker)
        .filter((ticker): ticker is string => Boolean(ticker && resolveKotakIndexFeedSpec(ticker))),
    ),
  );
  for (const config of configs) {
    const plans = await storage.getStrategyPlansByConfig(config.id);
    const planTickers = plans
      .filter((plan) => plan.deploymentStatus === "active" || plan.deploymentStatus === "deployed" || plan.deploymentStatus === "paused")
      .map((plan) => plan.ticker)
      .filter((ticker): ticker is string => !!ticker);
    const initialSymbols = config.isPrimary
      ? Array.from(new Set([...planTickers, ...allRequiredIndexTickers]))
      : Array.from(new Set(planTickers));
    configureNativeFeed(config, storage, initialSymbols);
  }
}

export function configureNativeFeed(config: BrokerConfig, storage: IStorage, initialSymbols: string[] = []) {
  if (config.isArchived || !config.isConnected) {
    stopNativeFeed(config.id);
    return;
  }
  let state = states.get(config.id);
  if (state) {
    state.config = config;
    state.storage = storage;
    subscribeInitialSymbols(state, initialSymbols);
    if (state.ws) state.ws.close();
    else void connect(state);
    return;
  }
  state = {
    config,
    storage,
    ws: null,
    connectionMode: "relay",
    subscriptions: new Map(),
    indexSubscriptions: new Map(),
    confirmedSubscriptions: new Set(),
    connectionAttempt: 0,
    dividers: new Map(),
    lastTickAt: null,
    lastMessageAt: null,
    lastHeartbeatAt: null,
    heartbeatLatencyMs: null,
    pendingPingAt: null,
    authenticatedAt: null,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastError: null,
    reconnects: 0,
    reconnecting: false,
    reconnectDelayMs: 0,
    manualReconnectPending: false,
    connectionHistory: [],
    recentReconnects: [],
    failures: 0,
  };
  states.set(config.id, state);
  subscribeInitialSymbols(state, initialSymbols);
  void connect(state);
}

export function stopNativeFeed(brokerConfigId: string) {
  const state = states.get(brokerConfigId);
  clearSFeedIndexSpots(brokerConfigId);
  clearSFeedSymbolQuotes(brokerConfigId);
  if (!state) return;
  state.config = { ...state.config, isConnected: false };
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = undefined;
  clearSFeedConnectionTimers(state);
  clearSFeedHeartbeatTimers(state);
  state.ws?.close();
  states.delete(brokerConfigId);
}

export function requestNativeFeedReconnect(config: BrokerConfig, storage?: IStorage, initialSymbols: string[] = []) {
  if (config.isArchived || !config.isConnected || !config.feedUrl || !config.sessionId || !config.ucc) return false;
  if (!storage) return false;
  const state = states.get(config.id);
  if (!state) {
    configureNativeFeed(config, storage, initialSymbols);
    return true;
  }

  state.config = config;
  state.storage = storage;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = undefined;
  state.manualReconnectPending = true;
  state.reconnecting = true;
  state.reconnectDelayMs = 0;
  subscribeInitialSymbols(state, initialSymbols);
  if (!state.ws || state.ws.readyState === WebSocket.CLOSED) {
    state.ws = null;
    state.reconnecting = false;
    state.manualReconnectPending = false;
    void connect(state);
  } else {
    state.ws.close();
  }
  return true;
}

export function subscribeNativeIndex(ticker: string, brokerConfigId?: string): boolean {
  const spec = resolveKotakIndexFeedSpec(ticker);
  if (!spec) return false;
  const targets = brokerConfigId
    ? [states.get(brokerConfigId)].filter((state): state is FeedState => Boolean(state))
    : [...states.values()];
  let subscribedAny = false;
  for (const state of targets) {
    if (subscribeIndex(state, spec)) subscribedAny = true;
  }
  return subscribedAny;
}

export function subscribeNativeSymbol(symbol: string, exchange = "NFO", brokerConfigId?: string) {
  const token = brokerSymbolToTokenMap.get(symbol);
  if (!token) return;
  const nativeExchange = ["BFO", "BSE_FO", "BSEFO"].includes(exchange.toUpperCase()) ? "bse_fo" : "nse_fo";
  const targets = brokerConfigId
    ? [states.get(brokerConfigId)].filter((state): state is FeedState => Boolean(state))
    : [...states.values()];
  for (const state of targets) subscribeToken(state, nativeExchange, token);
}

export function snapshotNativeSymbol(symbol: string) {
  const token = brokerSymbolToTokenMap.get(symbol);
  if (!token) return;
  for (const state of states.values()) send(state, "snapshotScripsLite", `nse_fo|${token}`);
}

function getNativeFeedServer(feedUrl?: string | null): string | null {
  if (!feedUrl?.trim()) return null;
  try {
    const endpoint = new URL(feedUrl);
    if (endpoint.protocol !== "ws:" && endpoint.protocol !== "wss:") return null;
    if (!endpoint.host) return null;

    // Show the public endpoint used for SFeed diagnostics, but never expose
    // account-specific URL paths, embedded credentials, or query parameters.
    // Kotak's standard /realtime path is safe and useful to identify.
    const safePath = endpoint.pathname.toLowerCase() === "/realtime" ? "/realtime" : "";
    return `${endpoint.protocol}//${endpoint.host}${safePath}`;
  } catch {
    return null;
  }
}

export function getNativeFeedStatus(configs?: BrokerConfig[]) {
  const now = Date.now();
  const sourceConfigs = configs?.filter((config) => config.brokerName === "kotak_neo" && !config.isArchived)
    ?? [...states.values()].map((state) => state.config);
  const rows = sourceConfigs.map((config) => {
    const s = states.get(config.id);
    const ageMs = s?.lastTickAt == null ? null : now - s.lastTickAt;
    if (s) s.recentReconnects = s.recentReconnects.filter((at) => now - at < 300_000);
    const connected = s?.ws?.readyState === WebSocket.OPEN;
    const connecting = s?.ws?.readyState === WebSocket.CONNECTING;
    const authenticated = connected && s?.authenticatedAt !== null;
    const endpointConfigured = Boolean(config.feedUrl?.trim());
    const credentialsReady = Boolean(endpointConfigured && config.sessionId && config.ucc);
    const running = Boolean(config.isConnected && s);
    const lifecycle = !credentialsReady ? "not_configured" : running ? "running" : "not_running";
    const heartbeatStatus = getSFeedHeartbeatStatus(connected, authenticated, s?.lastHeartbeatAt ?? null, now);
    const reasons: string[] = [];
    if (!connected) reasons.push("WebSocket is disconnected");
    else if (!authenticated) reasons.push("Kotak feed authentication not confirmed");
    if (ageMs === null) reasons.push("No valid market tick received yet");
    else if (ageMs > 10_000) reasons.push(`Last valid tick is ${Math.round(ageMs / 1000)}s old`);
    else if (ageMs > 3_000) reasons.push(`Tick age is elevated (${Math.round(ageMs / 1000)}s)`);
    if (s?.failures) reasons.push(`${s.failures} recent transport/auth/decode failure(s)`);
    if (s?.recentReconnects.length) reasons.push(`${s.recentReconnects.length} reconnect(s) in the last 5 minutes`);
    const score = Math.min(100, (connected ? 0 : 30) + (s?.failures ?? 0) * 20 + (s?.recentReconnects.length ?? 0) * 15 + (ageMs === null ? 65 : ageMs > 10_000 ? 40 : ageMs > 3_000 ? 20 : 0));
    return {
      brokerConfigId: config.id,
      brokerProfileName: config.name,
      feedServer: getNativeFeedServer(config.feedUrl),
      apiVersion: config.apiVersion ?? null,
      lifecycle,
      configuredCount: 1,
      runningInstanceCount: running ? 1 : 0,
      connectedInstanceCount: connected ? 1 : 0,
      authenticatedInstanceCount: authenticated ? 1 : 0,
      connectionMode: s?.connectionMode ?? null,
      connecting,
      reconnecting: s?.reconnecting ?? false,
      reconnectDelayMs: s?.reconnectDelayMs ?? 0,
      connected,
      authenticated,
      authenticatedAt: s?.authenticatedAt ? new Date(s.authenticatedAt).toISOString() : null,
      status: score >= 60 ? "critical" : score >= 25 ? "degraded" : "healthy",
      riskScore: score,
      riskReasons: reasons,
      heartbeatStatus,
      lastHeartbeatAt: s?.lastHeartbeatAt ? new Date(s.lastHeartbeatAt).toISOString() : null,
      heartbeatLatencyMs: s?.heartbeatLatencyMs ?? null,
      lastMessageAt: s?.lastMessageAt ? new Date(s.lastMessageAt).toISOString() : null,
      lastTickAt: s?.lastTickAt ? new Date(s.lastTickAt).toISOString() : null,
      lastConnectedAt: s?.lastConnectedAt ? new Date(s.lastConnectedAt).toISOString() : null,
      lastDisconnectedAt: s?.lastDisconnectedAt ? new Date(s.lastDisconnectedAt).toISOString() : null,
      lastError: s?.lastError ? sanitizeFeedError(s.lastError, config) : (!credentialsReady ? "Feed URL or login session is not configured" : null),
      reconnects: s?.reconnects ?? 0,
      recentReconnects: s?.recentReconnects.length ?? 0,
      subscriptions: s ? totalSubscriptionCount(s) : 0,
      confirmedSubscriptions: s?.confirmedSubscriptions.size ?? 0,
      marketStatus: s?.marketStatus ?? null,
      lastCasAt: s?.lastCasAt ? new Date(s.lastCasAt).toISOString() : null,
      endpointConfigured,
      connectionHistory: s?.connectionHistory.slice(0, 6) ?? [],
    };
  });
  const connectedInstanceCount = rows.filter((row) => row.connected).length;
  const authenticatedInstanceCount = rows.filter((row) => row.authenticated).length;
  return {
    status: rows.some((r) => r.status === "critical") || rows.length === 0 ? "critical" : rows.some((r) => r.status === "degraded") ? "degraded" : "healthy",
    configuredCount: sourceConfigs.length,
    runningInstanceCount: rows.filter((row) => row.lifecycle === "running").length,
    connectedInstanceCount,
    authenticatedInstanceCount,
    feeds: rows,
  };
}
