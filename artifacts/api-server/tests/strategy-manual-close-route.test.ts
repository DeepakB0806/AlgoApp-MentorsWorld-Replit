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

const activePlan = {
  id: "plan-1",
  name: "NIFTY strategy",
  configId: "config-1",
  brokerConfigId: null,
  deploymentStatus: "active",
};

function registerRoute(storage: Record<string, unknown>) {
  const { app, handlers } = makeRouteApp();
  registerBrokerRoutes(app, storage as any);
  const handler = handlers.get("patch /api/strategy-plans/:id/deployment");
  assert.ok(handler);
  return handler!;
}

test("strategy close refuses to finalize local trades without external Square Off confirmation", async () => {
  let finalizeCalls = 0;
  const handler = registerRoute({
    async getStrategyPlan() { return activePlan; },
    async closeStrategyPlanAfterManualSquareOff() {
      finalizeCalls += 1;
      return { plan: { ...activePlan, deploymentStatus: "closed" }, closedTrades: [] };
    },
  });
  const response = makeResponse();
  await handler({
    params: { id: activePlan.id },
    body: { deploymentStatus: "closed" },
    teamUser: { id: "admin-1", role: "super_admin" },
  }, response);

  assert.equal(response.statusCode, 409);
  assert.equal((response.body as { code: string }).code, "EXTERNAL_SQUARE_OFF_CONFIRMATION_REQUIRED");
  assert.equal(finalizeCalls, 0);
});

test("customer cannot attest an external Square Off for a profile they do not own", async () => {
  let finalizeCalls = 0;
  const handler = registerRoute({
    async getStrategyPlan() { return { ...activePlan, brokerConfigId: "profile-1" }; },
    async getBrokerConfig() { return { id: "profile-1", ownerUserId: "another-customer" }; },
    async closeStrategyPlanAfterManualSquareOff() {
      finalizeCalls += 1;
      return { plan: { ...activePlan, deploymentStatus: "closed" }, closedTrades: [] };
    },
  });
  const response = makeResponse();
  await handler({
    params: { id: activePlan.id },
    body: { deploymentStatus: "closed", confirmExternalSquareOff: true },
    teamUser: { id: "customer-1", role: "customer" },
  }, response);

  assert.equal(response.statusCode, 403);
  assert.equal(finalizeCalls, 0);
});

test("confirmed strategy close delegates one local finalization and does not submit broker orders", async () => {
  const finalizeArgs: unknown[][] = [];
  const handler = registerRoute({
    async getStrategyPlan() { return activePlan; },
    async closeStrategyPlanAfterManualSquareOff(...args: unknown[]) {
      finalizeArgs.push(args);
      return {
        plan: { ...activePlan, deploymentStatus: "closed", tradedStatus: "not_traded", awaitingCleanEntry: true },
        closedTrades: [{ id: "trade-1", status: "closed" }],
      };
    },
  });
  const response = makeResponse();
  await handler({
    params: { id: activePlan.id },
    body: { deploymentStatus: "closed", confirmExternalSquareOff: true },
    teamUser: { id: "admin-1", role: "super_admin" },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal((response.body as { deploymentStatus: string }).deploymentStatus, "closed");
  assert.equal(finalizeArgs.length, 1);
  assert.deepEqual(finalizeArgs[0]?.slice(0, 3), [activePlan.id, "active", "admin-1"]);
});

test("strategy Resolve delegates to exact-profile reconciliation without submitting an order", async () => {
  const profile = {
    id: "profile-1",
    ownerUserId: "customer-1",
    brokerName: "kotak_neo",
    apiVersion: "v3_current",
    isArchived: false,
  };
  const plan = { ...activePlan, brokerConfigId: profile.id };
  const calls: unknown[][] = [];
  let orderSubmissions = 0;
  const storage = {
    async getBrokerConfigsByOwnerUserId(ownerUserId: string) {
      assert.equal(ownerUserId, "customer-1");
      return [profile];
    },
    async getStrategyPlan(planId: string) {
      assert.equal(planId, plan.id);
      return plan;
    },
    async placeOrder() {
      orderSubmissions++;
      throw new Error("Resolve must not place orders");
    },
  };
  const { app, handlers } = makeRouteApp();
  registerBrokerRoutes(app, storage as any, {
    reconcileProfile: async (receivedStorage: any, receivedProfile: any, trigger: any, actorUserId: any) => {
      calls.push([receivedStorage, receivedProfile, trigger, actorUserId]);
      return { checked: 2, resolved: 1, unresolved: 1, timedOut: 0 } as any;
    },
  });
  const handler = handlers.get("post /api/dashboard/trade-reconciliation/recheck");
  assert.ok(handler);
  const response = makeResponse();
  await handler!({
    body: { brokerConfigId: profile.id, planId: plan.id },
    teamUser: { id: "customer-1", role: "customer" },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal((response.body as { status: string }).status, "unresolved");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(1), [profile, "manual_recheck", "customer-1"]);
  assert.equal(orderSubmissions, 0);
});

test("strategy Resolve refuses a broker profile owned by another customer", async () => {
  let reconciliationCalls = 0;
  const { app, handlers } = makeRouteApp();
  registerBrokerRoutes(app, {
    async getBrokerConfigs() {
      return [{ id: "profile-1", ownerUserId: "another-customer", isArchived: false }];
    },
  } as any, {
    reconcileProfile: async () => {
      reconciliationCalls++;
      return { checked: 1, resolved: 1, unresolved: 0 };
    },
  });
  const handler = handlers.get("post /api/dashboard/trade-reconciliation/recheck");
  assert.ok(handler);
  const response = makeResponse();
  await handler!({
    body: { brokerConfigId: "profile-1", planId: activePlan.id },
    teamUser: { id: "team-1", role: "team_member" },
  }, response);

  assert.equal(response.statusCode, 403);
  assert.equal(reconciliationCalls, 0);
});
