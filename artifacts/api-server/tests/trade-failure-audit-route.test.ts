import assert from "node:assert/strict";
import test from "node:test";
import type { Express } from "express";
import { registerAdminRoutes } from "../src/routes/admin-routes";

function makeRouteApp() {
  const handlers = new Map<string, (req: any, res: any) => Promise<void> | void>();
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
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

test("trade failure audits require Super Admin and include sanitized matched broker evidence", async () => {
  const { app, handlers } = makeRouteApp();
  let requestedLimit = 0;
  let requestedEvidence: { tradeIds: string[]; orderIds: string[] } | undefined;
  const audit = {
    id: "audit-1",
    actionTaken: "failure_audit_failed",
    tradeId: "trade-1",
    orderId: "order-1",
  };
  const storage = {
    async getTradeFailureAuditsFromDB(limit: number) {
      requestedLimit = limit;
      return [audit];
    },
    async getBrokerErrorEventsForTradeOrOrderIds(tradeIds: string[], orderIds: string[]) {
      requestedEvidence = { tradeIds, orderIds };
      return [{
        id: "broker-error-1",
        tradeId: "trade-1",
        orderId: "order-1",
        occurredAt: new Date("2026-12-17T10:00:00Z"),
        operation: "place_order",
        source: "hsi",
        httpStatus: 400,
        kotakStatus: "rejected",
        kotakCode: "RMS",
        errorMessage: "Auth: sensitive-value",
        actionTaken: "stop_retry_unresolved",
        reconciliationStatus: "unresolved",
      }];
    },
  };
  registerAdminRoutes(app, storage as any);
  const handler = handlers.get("get /api/admin/trade-failure-audits");
  assert.ok(handler);

  const anonymousResponse = makeResponse();
  await handler!({}, anonymousResponse);
  assert.equal(anonymousResponse.statusCode, 401);

  const teamResponse = makeResponse();
  await handler!({ teamUser: { id: "team-1", role: "team_member" } }, teamResponse);
  assert.equal(teamResponse.statusCode, 403);
  assert.equal(requestedLimit, 0);

  const adminResponse = makeResponse();
  await handler!({ teamUser: { id: "admin-1", role: "super_admin" }, query: { limit: "500" } }, adminResponse);
  assert.equal(adminResponse.statusCode, 200);
  assert.equal(adminResponse.headers["cache-control"], "private, no-store");
  assert.equal(requestedLimit, 100);
  assert.deepEqual(requestedEvidence, { tradeIds: ["trade-1"], orderIds: ["order-1"] });
  const responseText = JSON.stringify(adminResponse.body);
  assert.match(responseText, /Matched broker-error evidence|broker-error-1/);
  assert.match(responseText, /Auth=\[REDACTED\]/);
  assert.doesNotMatch(responseText, /sensitive-value/);
});
