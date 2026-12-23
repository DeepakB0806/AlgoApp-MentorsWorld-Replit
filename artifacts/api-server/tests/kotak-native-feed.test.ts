import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildNativeFeedSubscriptionFrame,
  buildNativeFeedAuthFrame,
  buildSFeedRelayConnection,
  buildNativeIndexSnapshotFrame,
  buildNativeIndexSubscriptionFrame,
  clearSFeedConnectionTimers,
  clearSFeedHeartbeatTimers,
  clearSFeedIndexSpots,
  decodeNativeBatch,
  decodeNativeIndexBatch,
  getFreshSFeedIndexSpot,
  getNativeFeedStatus,
  getSFeedHeartbeatStatus,
  getSFeedIndexSpotDiagnostics,
  getSFeedSymbolQuoteDiagnostics,
  requestNativeFeedReconnect,
  resolveConfiguredIndexTicker,
  resolveKotakIndexFeedSpec,
  clearSFeedSymbolQuotes,
  setSFeedSymbolQuoteForTesting,
  setSFeedIndexSpotForTesting,
} from "../src/kotak-native-feed";

test("native feed auth uses the session ID rather than the REST access token", () => {
  const frame = buildNativeFeedAuthFrame("UCC-123", "sid-value");
  assert.equal(frame.user, "UCC-123");
  assert.equal(frame.auth, "sid-value");
  assert.equal("accessToken" in frame, false);
  assert.equal(frame.format, "native_batch");
});

test("SFeed relay converts Key Settings into the matching WS scheme and keeps headers relay-only", () => {
  const route = buildSFeedRelayConnection(
    "wss://e41.kotaksecurities.com/realtime?feed=account-session",
    "https://relay.example.test:8443",
    "relay-secret",
  );
  assert.equal(route.ok, true);
  if (!route.ok) return;
  assert.equal(route.url, "wss://relay.example.test:8443/realtime");
  assert.equal(route.headers["x-target-url"], "wss://e41.kotaksecurities.com/realtime?feed=account-session");
  assert.equal(route.headers["x-relay-secret"], "relay-secret");
});

test("SFeed preserves the shared relay's HTTP-to-WS and HTTPS-to-WSS mapping", () => {
  const route = buildSFeedRelayConnection(
    "wss://e41.kotaksecurities.com/realtime",
    "http://relay.example.test:8080",
    "relay-secret",
  );
  assert.equal(route.ok, true);
  if (!route.ok) return;
  assert.equal(route.url, "ws://relay.example.test:8080/realtime");
  assert.equal(route.headers["x-target-url"], "wss://e41.kotaksecurities.com/realtime");

  const httpsRoute = buildSFeedRelayConnection(
    "wss://e41.kotaksecurities.com/realtime",
    "https://relay.example.test:8443",
    "relay-secret",
  );
  assert.equal(httpsRoute.ok, true);
  if (!httpsRoute.ok) return;
  assert.equal(httpsRoute.url, "wss://relay.example.test:8443/realtime");
});

test("SFeed socket always dials the relay and never falls back to the account feed", () => {
  const source = readFileSync(new URL("../src/kotak-native-feed.ts", import.meta.url), "utf8");
  assert.match(source, /new WebSocket\(relayConnection\.url/);
  assert.doesNotMatch(source, /new WebSocket\(\s*feedUrl/);
});

test("SFeed reconnects through the relay, re-authenticates, and restores subscriptions", () => {
  const source = readFileSync(new URL("../src/kotak-native-feed.ts", import.meta.url), "utf8");
  assert.match(source, /new WebSocket\(relayConnection\.url/);
  assert.match(source, /ws\.send\(JSON\.stringify\(buildNativeFeedAuthFrame\(ucc, sessionId\)\)\)/);
  assert.match(source, /for \(const sub of state\.subscriptions\.values\(\)\)\s*\{\s*sendNativeSubscription\(state, sub\.exchange, sub\.token\)/);
  assert.match(source, /for \(const idx of state\.indexSubscriptions\.values\(\)\)\s*\{\s*sendNativeIndexSubscription\(state, idx\.exchange, idx\.indexName\)/);
  assert.match(source, /state\.retryTimer = setTimeout\(\(\) => \{\s*state\.retryTimer = undefined;\s*void connect\(state\)/);
});

test("SFeed socket errors log the already-sanitized failure reason", () => {
  const source = readFileSync(new URL("../src/kotak-native-feed.ts", import.meta.url), "utf8");
  assert.match(source, /state\.lastError = sanitizeFeedError\(error\.message, state\.config, \[relayTargetUrl, relaySecret\]\)/);
  assert.match(source, /reason:\s*state\.lastError/);
});

test("SFeed relay rejects non-Kotak targets and missing relay secrets", () => {
  assert.equal(
    buildSFeedRelayConnection("wss://feed.example.test/realtime", "https://relay.example.test", "secret").ok,
    false,
  );
  const missingSecret = buildSFeedRelayConnection(
    "wss://e41.kotaksecurities.com/realtime",
    "https://relay.example.test",
    " ",
  );
  assert.equal(missingSecret.ok, false);
  if (!missingSecret.ok) assert.equal(missingSecret.error, "SFeed relay secret is not configured");
});

test("native feed subscriptions request Kotak's documented acknowledgement", () => {
  assert.deepEqual(buildNativeFeedSubscriptionFrame("nse_fo", "12345"), {
    event: "subscribeScripsLite",
    inputtoken: "nse_fo|12345",
    ack_symbol: true,
  });
});

test("SFeed heartbeat status is independent from market tick activity", () => {
  const now = 100_000;
  assert.equal(getSFeedHeartbeatStatus(false, false, null, now), "disconnected");
  assert.equal(getSFeedHeartbeatStatus(true, false, null, now), "awaiting_auth");
  assert.equal(getSFeedHeartbeatStatus(true, true, null, now), "awaiting_heartbeat");
  assert.equal(getSFeedHeartbeatStatus(true, true, now - 20_000, now), "healthy");
  assert.equal(getSFeedHeartbeatStatus(true, true, now - 46_000, now), "stale");
  // No tick timestamp is consulted: a quiet market can still have a healthy connection.
});

test("SFeed heartbeat recovery returns to healthy after a fresh pong", () => {
  const now = 100_000;
  assert.equal(getSFeedHeartbeatStatus(true, true, now - 46_000, now), "stale");
  assert.equal(getSFeedHeartbeatStatus(true, true, now, now), "healthy");
});

test("SFeed exact option quote cache is profile-scoped and enforces freshness", () => {
  clearSFeedSymbolQuotes();
  setSFeedSymbolQuoteForTesting("NIFTY27JAN22750PE", 3.8, {
    brokerConfigId: "bc-production",
    exchange: "nse_fo",
    token: "59698",
    receivedAt: 10_000,
  });

  const fresh = getSFeedSymbolQuoteDiagnostics("NIFTY27JAN22750PE", "nse_fo", "59698", {
    brokerConfigId: "bc-production",
    maxAgeMs: 3_000,
    now: 12_000,
  });
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.quote?.ltp, 3.8);
  assert.equal(fresh.ageMs, 2_000);

  const stale = getSFeedSymbolQuoteDiagnostics("NIFTY27JAN22750PE", "nse_fo", "59698", {
    brokerConfigId: "bc-production",
    maxAgeMs: 3_000,
    now: 14_000,
  });
  assert.equal(stale.status, "stale");

  const otherProfile = getSFeedSymbolQuoteDiagnostics("NIFTY27JAN22750PE", "nse_fo", "59698", {
    brokerConfigId: "bc-sandbox",
    maxAgeMs: 3_000,
    now: 12_000,
  });
  assert.equal(otherProfile.status, "absent");

  const otherContract = getSFeedSymbolQuoteDiagnostics("NIFTY27JAN22750CE", "nse_fo", "59698", {
    brokerConfigId: "bc-production",
    maxAgeMs: 3_000,
    now: 12_000,
  });
  assert.equal(otherContract.status, "absent");
  clearSFeedSymbolQuotes("bc-production");
});

test("SFeed status exposes HSI-parity connection details without leaking credentials", () => {
  const config = {
    id: "broker-config-1",
    name: "Kotak Neo – Production",
    brokerName: "kotak_neo",
    apiVersion: "v3_current",
    isConnected: true,
    feedUrl: "wss://feed-user:feed-password@feed.example.test:9443/private-path?token=private-feed-token",
    sessionId: "private-session",
    accessToken: "private-token",
    ucc: "private-ucc",
  };
  const status = getNativeFeedStatus([config as any]);
  const feed = status.feeds[0];

  assert.equal(status.configuredCount, 1);
  assert.equal(status.runningInstanceCount, 0);
  assert.equal(feed.lifecycle, "not_running");
  assert.equal(feed.apiVersion, "v3_current");
  assert.equal(feed.brokerProfileName, config.name);
  assert.equal(feed.lastConnectedAt, null);
  assert.equal(feed.lastDisconnectedAt, null);
  assert.equal(feed.reconnectDelayMs, 0);
  assert.equal(feed.endpointConfigured, true);
  assert.equal(feed.feedServer, "wss://feed.example.test:9443");
  assert.deepEqual(feed.connectionHistory, []);
  assert.equal(feed.heartbeatStatus, "disconnected");
  assert.equal(feed.lastTickAt, null);

  const serialized = JSON.stringify(status);
  for (const secret of [
    config.feedUrl,
    "feed-user",
    "feed-password",
    "private-path",
    "private-feed-token",
    config.sessionId,
    config.accessToken,
    config.ucc,
  ]) {
    assert.equal(serialized.includes(secret), false);
  }
});

test("SFeed status shows the public realtime endpoint without URL credentials or query values", () => {
  const config = {
    id: "broker-config-realtime-test",
    brokerName: "kotak_neo",
    isConnected: false,
    feedUrl: "wss://user:password@feed.kotaksecurities.com:9443/realtime?sid=private-session",
  };
  const feed = getNativeFeedStatus([config as any]).feeds[0];

  assert.equal(feed.feedServer, "wss://feed.kotaksecurities.com:9443/realtime");
});

test("SFeed distinguishes saved profile names even when API versions match", () => {
  const configs = [
    { id: "sandbox", name: "Kotak Neo – Sandbox" },
    { id: "production", name: "Kotak Neo – Production" },
    { id: "custom", name: "Desk B <Primary>" },
  ].map(config => ({
    ...config,
    brokerName: "kotak_neo",
    apiVersion: "v3_current",
    isConnected: false,
  }));
  const status = getNativeFeedStatus(configs as any);
  assert.equal(status.configuredCount, 3);
  assert.deepEqual(status.feeds.map(feed => [feed.brokerConfigId, feed.brokerProfileName, feed.apiVersion]),
    configs.map(config => [config.id, config.name, config.apiVersion]));

  // Labels follow the latest database record, including renames and a single remaining profile.
  const renamed = { ...configs[1], name: "Kotak Neo – Live" };
  assert.equal(getNativeFeedStatus([renamed] as any).feeds[0].brokerProfileName, renamed.name);
  assert.equal(getNativeFeedStatus([{ ...renamed, name: null }] as any).feeds[0].brokerProfileName, null);
  assert.deepEqual(getNativeFeedStatus([]).feeds, []);
});

test("SFeed server is unavailable for missing or malformed feed URLs", () => {
  const base = {
    id: "broker-config-server-test",
    brokerName: "kotak_neo",
    isConnected: false,
  };
  assert.equal(getNativeFeedStatus([{ ...base, feedUrl: null }] as any).feeds[0].feedServer, null);
  assert.equal(getNativeFeedStatus([{ ...base, feedUrl: "not-a-websocket-url" }] as any).feeds[0].feedServer, null);
});

test("manual SFeed reconnect refuses an unconfigured feed", () => {
  const config = {
    id: "broker-config-2",
    brokerName: "kotak_neo",
    isConnected: true,
    feedUrl: null,
    sessionId: null,
    ucc: null,
  };
  assert.equal(requestNativeFeedReconnect(config as any), false);
});

test("archived broker profiles are excluded from SFeed status and reconnect", () => {
  const archivedConfig = {
    id: "sandbox-profile",
    brokerName: "kotak_neo",
    apiVersion: "v3_current",
    isConnected: true,
    isArchived: true,
    feedUrl: "wss://feed.example.test",
    sessionId: "session",
    ucc: "sandbox-ucc",
  };
  const status = getNativeFeedStatus([archivedConfig as any]);
  assert.equal(status.configuredCount, 0);
  assert.equal(status.feeds.length, 0);
  assert.equal(requestNativeFeedReconnect(archivedConfig as any), false);
});

test("SFeed heartbeat timers are cleared when the socket closes", async () => {
  let fired = false;
  const timers = {
    heartbeatInterval: setInterval(() => { fired = true; }, 5),
    heartbeatTimeout: setTimeout(() => { fired = true; }, 5),
    pendingPingAt: Date.now(),
  };

  clearSFeedHeartbeatTimers(timers);
  assert.equal(timers.heartbeatInterval, undefined);
  assert.equal(timers.heartbeatTimeout, undefined);
  assert.equal(timers.pendingPingAt, null);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(fired, false);
});

test("SFeed connection and auth watchdog timers are cleared on cleanup", async () => {
  let fired = false;
  const timers = {
    connectTimeout: setTimeout(() => { fired = true; }, 5),
    authTimeout: setTimeout(() => { fired = true; }, 5),
  };

  clearSFeedConnectionTimers(timers);
  assert.equal(timers.connectTimeout, undefined);
  assert.equal(timers.authTimeout, undefined);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(fired, false);
});

function miniTouchLine(): Buffer {
  const packet = Buffer.alloc(54);
  packet.writeUInt16LE(54, 0);
  packet.writeUInt16LE(7208, 2);
  packet.writeInt8(1, 4); // nse_cm
  packet.writeUInt8(1, 5); // mini touchline
  packet.writeUInt32LE(11536, 9);
  packet.writeUInt32LE(123456, 21);
  return packet;
}

test("decodes Kotak's worked mini-touchline example with exchange divider", () => {
  const dividers = new Map([["nse_cm", 100]]);
  const symbols = new Map([["nse_cm|11536", "SAMPLE"]]);
  const result = decodeNativeBatch(miniTouchLine(), dividers, symbols);
  assert.deepEqual(result, [{ symbol: "SAMPLE", ltp: 1234.56, exchange: "nse_cm", token: "11536" }]);
});

test("skips a truncated batch packet rather than reading beyond its declared length", () => {
  const packet = miniTouchLine().subarray(0, 30);
  const result = decodeNativeBatch(packet, new Map([["nse_cm", 100]]), new Map([["nse_cm|11536", "SAMPLE"]]));
  assert.deepEqual(result, []);
});

test("decodes adjacent packets in one native batch frame", () => {
  const first = miniTouchLine();
  const second = miniTouchLine();
  second.writeUInt32LE(222, 9);
  const result = decodeNativeBatch(Buffer.concat([first, second]), new Map([["nse_cm", 100]]), new Map([
    ["nse_cm|11536", "FIRST"],
    ["nse_cm|222", "SECOND"],
  ]));
  assert.deepEqual(result.map((tick) => tick.symbol), ["FIRST", "SECOND"]);
});

function buildIndexPacket(options: {
  exchangeId: number;
  token: number;
  rawValue: number;
  name: string;
}): Buffer {
  const packet = Buffer.alloc(87);
  packet.writeUInt16LE(87, 0);
  packet.writeUInt16LE(7207, 2);
  packet.writeInt8(options.exchangeId, 4);
  packet.writeUInt8(0, 5);
  packet.writeUInt32LE(options.token, 9);
  packet.writeInt32LE(options.rawValue, 29);
  packet.write(options.name.slice(0, 21), 66, "utf8");
  return packet;
}

test("index subscription and snapshot frames follow Kotak's verified subscribeIndices wire format", () => {
  assert.deepEqual(buildNativeIndexSubscriptionFrame("nse_cm", "Nifty 50"), {
    event: "subscribeIndices",
    inputtoken: "nse_cm|Nifty 50",
    ack_symbol: true,
    auction: false,
  });
  assert.deepEqual(buildNativeIndexSnapshotFrame("bse_cm", "SENSEX"), {
    event: "snapshotIndices",
    inputtoken: "bse_cm|SENSEX",
    ack_symbol: true,
    auction: false,
  });
});

test("decodes 7207 index packets with exchange dividers and routes all 6 configured indices strictly", () => {
  const dividers = new Map([
    ["nse_cm", 100],
    ["bse_cm", 100],
  ]);
  const packets = Buffer.concat([
    buildIndexPacket({ exchangeId: 1, token: 26000, rawValue: 2601255, name: "Nifty 50" }),
    buildIndexPacket({ exchangeId: 1, token: 26009, rawValue: 5342500, name: "Nifty Bank" }),
    buildIndexPacket({ exchangeId: 1, token: 26037, rawValue: 2451025, name: "Nifty Fin Service" }),
    buildIndexPacket({ exchangeId: 1, token: 26074, rawValue: 1284550, name: "NIFTY MID SELECT" }),
    buildIndexPacket({ exchangeId: 5, token: 1, rawValue: 8145075, name: "SENSEX" }),
    buildIndexPacket({ exchangeId: 5, token: 12, rawValue: 6123000, name: "BANKEX" }),
    // Unrelated or mismatched packets must never route to NIFTY or any other index:
    buildIndexPacket({ exchangeId: 1, token: 26013, rawValue: 7123400, name: "Nifty Next 50" }),
    buildIndexPacket({ exchangeId: 1, token: 26018, rawValue: 95000, name: "Nifty Realty" }),
    buildIndexPacket({ exchangeId: 5, token: 99999, rawValue: 9999900, name: "Nifty 50" }),
  ]);

  const decoded = decodeNativeIndexBatch(packets, dividers);
  assert.deepEqual(
    decoded.map((t) => [t.ticker, t.exchange, t.value]),
    [
      ["NIFTY", "nse_cm", 26012.55],
      ["BANKNIFTY", "nse_cm", 53425],
      ["FINNIFTY", "nse_cm", 24510.25],
      ["MIDCPNIFTY", "nse_cm", 12845.5],
      ["SENSEX", "bse_cm", 81450.75],
      ["BANKEX", "bse_cm", 61230],
    ],
  );
  assert.equal(resolveConfiguredIndexTicker("nse_cm", "Nifty Next 50"), null);
  assert.equal(resolveKotakIndexFeedSpec("NIFTYNXT50"), null);
});

test("ignores truncated or non-positive 7207 index packets", () => {
  const valid = buildIndexPacket({ exchangeId: 1, token: 26000, rawValue: 2600000, name: "Nifty 50" });
  const truncated = valid.subarray(0, 50);
  const nonPositive = buildIndexPacket({ exchangeId: 1, token: 26000, rawValue: 0, name: "Nifty 50" });
  assert.deepEqual(decodeNativeIndexBatch(truncated, new Map([["nse_cm", 100]])), []);
  assert.deepEqual(decodeNativeIndexBatch(nonPositive, new Map([["nse_cm", 100]])), []);
});

test("SFeed index spot freshness check separates fresh, stale, and absent ticks", () => {
  clearSFeedIndexSpots();
  const baseNow = 1_700_000_000_000;
  assert.equal(getSFeedIndexSpotDiagnostics("NIFTY", { brokerConfigId: "bc-1", now: baseNow }).status, "absent");
  assert.equal(getFreshSFeedIndexSpot("NIFTY", { brokerConfigId: "bc-1", now: baseNow }), null);

  setSFeedIndexSpotForTesting("NIFTY", 26012.5, { brokerConfigId: "bc-1", receivedAt: baseNow - 5_000 });
  const fresh = getSFeedIndexSpotDiagnostics("NIFTY", { brokerConfigId: "bc-1", now: baseNow, maxAgeMs: 60_000 });
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.spot?.value, 26012.5);
  assert.equal(fresh.ageMs, 5_000);

  const stale = getSFeedIndexSpotDiagnostics("NIFTY", { brokerConfigId: "bc-1", now: baseNow + 70_000, maxAgeMs: 60_000 });
  assert.equal(stale.status, "stale");
  assert.equal(stale.spot, null);
  clearSFeedIndexSpots();
});
