import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import type { BrokerConfig } from "@workspace/db";
import type { IStorage } from "../src/storage";
import { startHsiGateway as startLegacyHsi, stopConfig as stopLegacyHsi } from "../src/hsi-kotak-neo-v3";
import { startHsiGateway as startCurrentHsi, stopConfig as stopCurrentHsi } from "../src/hsi-kotak-neo-v4";
import { getFillPrice } from "../src/te-kotak-neo-v3";

function makeConfig(apiVersion: "v2_legacy" | "v3_current", id: string): BrokerConfig {
  return {
    id,
    brokerName: "kotak_neo",
    apiVersion,
    isConnected: true,
    accessToken: `test-access-${id}`,
    sessionId: `test-session-${id}`,
    dataCenter: "e41",
  } as BrokerConfig;
}

function makeStorage(config: BrokerConfig): IStorage {
  return {
    async getBrokerConfigs() {
      return [config];
    },
    async getActiveErrorRoutes() {
      return [];
    },
    async createBrokerErrorEvent(event: Record<string, unknown>) {
      return { ...event, id: `test-event-${config.id}` } as any;
    },
  } as unknown as IStorage;
}

test("HSI rejection events resolve fill-price lookups for both API versions", { timeout: 5_000 }, async () => {
  const legacyConfig = makeConfig("v2_legacy", "test-legacy-reject");
  const currentConfig = makeConfig("v3_current", "test-current-reject");
  const legacyOrderId = "TEST-LEGACY-REJECT";
  const currentOrderId = "TEST-CURRENT-REJECT";
  const configs = [legacyConfig, currentConfig];
  const orderIds = [legacyOrderId, currentOrderId];
  const storages = configs.map(makeStorage);
  const originalRelayUrl = process.env.RELAY_TARGET_URL;
  const originalRelaySecret = process.env.RELAY_SECRET_KEY;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });

  let connectionCount = 0;
  let resolveConnections!: () => void;
  const connectionsReady = new Promise<void>((resolve) => {
    resolveConnections = resolve;
  });

  try {
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    process.env.RELAY_TARGET_URL = `http://127.0.0.1:${address.port}`;
    process.env.RELAY_SECRET_KEY = "local-test-relay-secret";

    server.on("connection", (socket) => {
      connectionCount += 1;
      socket.on("message", () => {
        socket.send(JSON.stringify({ type: "cn", ak: "ok" }));
        for (const orderId of orderIds) {
          socket.send(JSON.stringify({
            type: "order",
            data: { nOrdNo: orderId, ordSt: "rejected", rejRsn: "RMS margin rejection" },
          }));
        }
      });
      if (connectionCount === configs.length) resolveConnections();
    });

    const fillLookups = configs.map((config, index) =>
      getFillPrice(storages[index], config, orderIds[index], 0, 25),
    );

    await startLegacyHsi(storages[0]);
    await startCurrentHsi(storages[1]);
    await connectionsReady;

    const results = await Promise.all(fillLookups);
    for (const result of results) {
      assert.deepEqual(result, {
        fillPrice: 0,
        status: "REJECTED",
        reason: "rms margin rejection",
        filledQty: 0,
      });
    }
  } finally {
    stopLegacyHsi(legacyConfig.id);
    stopCurrentHsi(currentConfig.id);
    if (originalRelayUrl === undefined) delete process.env.RELAY_TARGET_URL;
    else process.env.RELAY_TARGET_URL = originalRelayUrl;
    if (originalRelaySecret === undefined) delete process.env.RELAY_SECRET_KEY;
    else process.env.RELAY_SECRET_KEY = originalRelaySecret;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
