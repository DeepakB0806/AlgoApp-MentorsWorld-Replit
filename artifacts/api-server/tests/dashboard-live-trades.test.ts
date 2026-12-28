import assert from "node:assert/strict";
import test from "node:test";
import type { Express } from "express";
import { registerBrokerRoutes } from "../src/routes/broker-routes";

function makeRouteApp() {
  const handlers = new Map<string, (req: any, res: any) => Promise<unknown> | unknown>();
  const app = new Proxy({}, {
    get(_target, method) {
      return (path: string, ...callbacks: Array<(...args: any[]) => unknown>) => {
        const handler = callbacks[callbacks.length - 1];
        if (typeof handler === "function") handlers.set(`${String(method)} ${path}`, handler as any);
      };
    },
  }) as Express;
  return { app, handlers };
}

function makeResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader() {
      return this;
    },
  };
}

const profileA = {
  id: "profile-a",
  ownerUserId: "owner-a",
  name: "Owner A Live",
  brokerName: "kotak_neo",
  apiVersion: "v3_current",
  environment: "prod",
  isConnected: false,
  isArchived: false,
} as any;
const planA = {
  id: "plan-a",
  name: "Profile A strategy",
  configId: "config-a",
  brokerConfigId: profileA.id,
} as any;
const episodeStartedAt = new Date("2026-12-28T00:00:00.000Z");
const unresolvedTrade = {
  id: "unresolved-a",
  planId: planA.id,
  status: "unresolved",
  unresolvedSince: null,
  createdAt: "2026-12-28T00:00:00.000Z",
  executedAt: null,
  tradingSymbol: "NIFTY26D2225200PE",
} as any;

function registerLiveTradesHandler({ failTimeoutSetting = false } = {}) {
  const { app, handlers } = makeRouteApp();
  const storage = {
    getBrokerConfigsByOwnerUserId: async (ownerUserId: string) =>
      ownerUserId === "owner-a" ? [profileA] : [],
    getStrategyPlansByBrokerConfigId: async (brokerConfigId: string) =>
      brokerConfigId === profileA.id ? [planA] : [],
    getStrategyTradesByPlan: async (planId: string) =>
      planId === planA.id ? [unresolvedTrade, { id: "open-a", status: "open" }] : [],
    getUnresolvedEpisodeStart: async () => episodeStartedAt,
    updateUnresolvedStrategyTrade: async (_tradeId: string, patch: Record<string, unknown>) =>
      Object.assign(unresolvedTrade, patch),
    getOrderAttemptsByPlan: async () => [],
    getReconciliationEventsByPlan: async () => [],
    getSetting: async (key: string) => {
      if (failTimeoutSetting && key === "broker_trade_unresolved_auto_resolve_timeout_hours") {
        throw new Error("temporary setting read failure");
      }
      return key === "broker_trade_unresolved_auto_resolve_timeout_hours"
        ? { key, value: "36" }
        : undefined;
    },
  } as any;
  registerBrokerRoutes(app, storage);
  const handler = handlers.get("get /api/dashboard/live-trades");
  assert.ok(handler);
  return handler!;
}

test("live-trades response supplies the same profile-scoped timeout window used by reconciliation", async () => {
  const handler = registerLiveTradesHandler();
  const response = makeResponse();

  await handler({
    query: { brokerConfigId: profileA.id },
    teamUser: { id: "owner-a", role: "customer" },
  }, response);

  assert.equal(response.statusCode, 200);
  const payload = response.body as {
    tradesByPlanId: Record<string, Array<{ id: string; unresolvedSince?: string | Date | null }>>;
    unresolvedTimeoutsByTradeId: Record<string, {
      episodeStartedAt: string;
      timeoutHours: number;
      deadlineAt: string;
      serverNow: string;
    }>;
  };
  assert.deepEqual(Object.keys(payload.unresolvedTimeoutsByTradeId), ["unresolved-a"]);
  const timeout = payload.unresolvedTimeoutsByTradeId["unresolved-a"];
  assert.equal(timeout.episodeStartedAt, episodeStartedAt.toISOString());
  assert.equal(timeout.timeoutHours, 36);
  assert.equal(timeout.deadlineAt, "2026-12-29T12:00:00.000Z");
  assert.ok(Date.parse(timeout.serverNow) > 0);
  assert.equal(
    payload.tradesByPlanId["plan-a"].find((trade) => trade.id === "unresolved-a")?.unresolvedSince,
    null,
    "a dashboard read must not start or persist a missing episode timer",
  );
});

test("customer cannot receive another profile's live-trade timeout data", async () => {
  const handler = registerLiveTradesHandler();
  const response = makeResponse();

  await handler({
    query: { brokerConfigId: "profile-b" },
    teamUser: { id: "owner-a", role: "customer" },
  }, response);

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.body, { error: "Broker profile not found" });
});

test("timeout metadata failures do not hide Live Trades or fabricate a default deadline", async () => {
  const handler = registerLiveTradesHandler({ failTimeoutSetting: true });
  const response = makeResponse();

  await handler({
    query: { brokerConfigId: profileA.id },
    teamUser: { id: "owner-a", role: "customer" },
  }, response);

  assert.equal(response.statusCode, 200);
  const payload = response.body as {
    plans: unknown[];
    unresolvedTimeoutsByTradeId: Record<string, unknown>;
  };
  assert.equal(payload.plans.length, 1);
  assert.deepEqual(payload.unresolvedTimeoutsByTradeId, {});
});
