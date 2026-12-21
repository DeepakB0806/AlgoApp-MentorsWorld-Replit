import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { Express } from "express";
import type { BrokerTestLog } from "@workspace/db";
import EL from "../src/kotak-api-adapter";
import {
  KOTAK_IP_HISTORY_MARKER,
  compareKotakObservedIp,
  decodeKotakIpHistoryLog,
  encodeKotakIpHistoryMetadata,
} from "../src/kotak-ip-history";
import { encryptAppManagedKey } from "../src/key-settings";
import { registerBrokerRoutes } from "../src/routes/broker-routes";

const now = "2026-12-18T13:00:00.000Z";
const config = {
  id: "profile-1",
  ownerUserId: "customer-1",
  name: "Production",
  brokerName: "kotak_neo",
  apiVersion: "v3_current",
  environment: "prod",
  isConnected: true,
  isArchived: false,
  consumerKey: "consumer-secret",
  accessToken: "session-token-secret",
  sessionId: "sid-secret",
} as any;

function createRouteApp() {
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

function createResponse() {
  return {
    statusCode: 200,
    body: undefined as any,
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

function createLog(overrides: Partial<BrokerTestLog> = {}): BrokerTestLog {
  return {
    id: "ip-log-1",
    brokerConfigId: config.id,
    status: "success",
    message: encodeKotakIpHistoryMetadata({
      ip: "168.144.0.191",
      kotakTime: "2026-12-18 18:30:00.000",
      httpStatus: 200,
      kotakCode: "1000",
      comparisonStatus: "mismatch",
    }),
    errorMessage: null,
    responseTime: 34,
    testedAt: now,
    ...overrides,
  } as BrokerTestLog;
}

test("IP history metadata is namespaced, validated, and credential-redacted", () => {
  const log = createLog({
    errorMessage: "Authorization=session-token-secret Sid=sid-secret",
  });
  const entry = decodeKotakIpHistoryLog(log, [
    config.consumerKey,
    config.accessToken,
    config.sessionId,
  ]);

  assert.ok(entry);
  assert.equal(entry.ip, "168.144.0.191");
  assert.equal(entry.comparisonStatus, "mismatch");
  assert.equal(entry.checkedAt, new Date(now).toISOString());
  assert.doesNotMatch(JSON.stringify(entry), /consumer-secret|session-token-secret|sid-secret/);
  const unsafeTimestampEntry = decodeKotakIpHistoryLog({
    ...log,
    message: `${KOTAK_IP_HISTORY_MARKER}${JSON.stringify({
      ip: "168.144.0.191",
      kotakTime: "Sid=sid-secret",
      httpStatus: 200,
      kotakCode: "1000",
    })}`,
  }, [config.consumerKey, config.accessToken, config.sessionId]);
  assert.equal(unsafeTimestampEntry?.kotakTime, null);
  const legacyEntry = decodeKotakIpHistoryLog({
    ...log,
    message: `${KOTAK_IP_HISTORY_MARKER}${JSON.stringify({
      ip: "168.144.0.191",
      kotakTime: "2026-12-18 18:30:00.000",
      httpStatus: 200,
      kotakCode: "1000",
    })}`,
  }, [config.consumerKey, config.accessToken, config.sessionId]);
  assert.equal(legacyEntry?.comparisonStatus, null);
  assert.equal(decodeKotakIpHistoryLog({ ...log, message: "unrelated connectivity test" }), null);
  assert.equal(
    decodeKotakIpHistoryLog({
      ...log,
      message: encodeKotakIpHistoryMetadata({
        ip: "not-an-ip",
        kotakTime: null,
        httpStatus: 200,
        kotakCode: null,
        comparisonStatus: null,
      }),
    }),
    null,
  );
});

test("Kotak observed IP comparison distinguishes matches, mismatches, and configuration gaps", () => {
  assert.equal(compareKotakObservedIp("143.110.241.187", "143.110.241.187", true), "matched");
  assert.equal(compareKotakObservedIp("168.144.0.191", "143.110.241.187", true), "mismatch");
  assert.equal(compareKotakObservedIp("143.110.241.187", undefined, true), "not_configured");
  assert.equal(compareKotakObservedIp("143.110.241.187", "not-an-ip", true), "invalid_configuration");
  assert.equal(compareKotakObservedIp("143.110.241.187", "143.110.241.187", false), "check_failed");
  assert.equal(compareKotakObservedIp("not-an-ip", "143.110.241.187", true), "check_failed");
});

test("manual IP checks persist only safe results and return a visible save failure", async () => {
  const { app, handlers } = createRouteApp();
  const stored: any[] = [];
  const originalSessionSecret = process.env.SESSION_SECRET;
  const originalRelayPublicIp = process.env.RELAY_PUBLIC_IP;
  process.env.SESSION_SECRET = "test-session-secret-for-kotak-ip-history";
  process.env.RELAY_PUBLIC_IP = "stale-process-environment-value";
  const keySettings = new Map<string, string>([
    ["RELAY_PUBLIC_IP", encryptAppManagedKey("RELAY_PUBLIC_IP", "143.110.241.187")],
  ]);
  let nextResult: any = {
    success: true,
    data: { ip: "143.110.241.187", kotakTime: "2026-12-18 18:30:00.000", httpStatus: 200, kotakCode: "1000" },
  };
  let failStorage = false;
  const storage = {
    getBrokerConfigs: async () => [config],
    async getKeySetting(keyName: string) {
      const encryptedValue = keySettings.get(keyName);
      return encryptedValue === undefined ? undefined : { keyName, encryptedValue };
    },
    async createBrokerTestLog(log: unknown) {
      if (failStorage) throw new Error("database unavailable");
      stored.push(log);
      return log;
    },
  };
  const originalGetKotakObservedIp = (EL as any).getKotakObservedIp;
  (EL as any).getKotakObservedIp = async () => nextResult;
  try {
    registerBrokerRoutes(app, storage as any);
    const handler = handlers.get("post /api/kotak-diagnostics/client-ip");
    assert.ok(handler);

    const successResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, successResponse);

    assert.equal(successResponse.statusCode, 200);
    assert.equal(successResponse.body.historySaved, true);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].brokerConfigId, config.id);
    assert.equal(stored[0].status, "success");
    assert.equal(stored[0].responseTime >= 0, true);
    assert.doesNotMatch(stored[0].message, /consumer-secret|session-token-secret|sid-secret/);
    assert.equal(successResponse.body.comparisonStatus, "matched");
    assert.equal(decodeKotakIpHistoryLog(stored[0])?.ip, "143.110.241.187");
    assert.equal(decodeKotakIpHistoryLog(stored[0])?.comparisonStatus, "matched");

    keySettings.set("RELAY_PUBLIC_IP", encryptAppManagedKey("RELAY_PUBLIC_IP", "168.144.0.191"));
    nextResult = {
      success: true,
      data: { ip: "168.144.0.191", kotakTime: "2026-12-18 18:30:01.000", httpStatus: 200, kotakCode: "1000" },
    };
    const updatedSettingResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, updatedSettingResponse);
    assert.equal(updatedSettingResponse.body.comparisonStatus, "matched");
    assert.equal(decodeKotakIpHistoryLog(stored[1])?.comparisonStatus, "matched");

    keySettings.set("RELAY_PUBLIC_IP", encryptAppManagedKey("RELAY_PUBLIC_IP", "143.110.241.187"));
    nextResult = {
      success: true,
      data: { ip: "168.144.0.191", kotakTime: "2026-12-18 18:30:02.000", httpStatus: 200, kotakCode: "1000" },
    };
    const mismatchResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, mismatchResponse);
    assert.equal(mismatchResponse.body.comparisonStatus, "mismatch");
    assert.equal(decodeKotakIpHistoryLog(stored[2])?.comparisonStatus, "mismatch");
    assert.doesNotMatch(stored[2].message, /143\.110\.241\.187/);

    nextResult = {
      success: false,
      error: "Auth=session-token-secret Sid=sid-secret",
      data: { httpStatus: 401, kotakCode: "1037" },
    };
    const failureResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, failureResponse);

    assert.equal(failureResponse.body.historySaved, true);
    assert.equal(failureResponse.body.comparisonStatus, "check_failed");
    assert.equal(stored[3].status, "failed");
    assert.doesNotMatch(stored[3].errorMessage, /consumer-secret|session-token-secret|sid-secret/);
    assert.equal(decodeKotakIpHistoryLog(stored[3])?.status, "failed");
    assert.equal(decodeKotakIpHistoryLog(stored[3])?.comparisonStatus, "check_failed");

    keySettings.set("RELAY_PUBLIC_IP", "invalid-encrypted-value");
    nextResult = {
      success: true,
      data: { ip: "143.110.241.187", kotakTime: "2026-12-18 18:30:03.000", httpStatus: 200, kotakCode: "1000" },
    };
    const invalidConfigurationResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, invalidConfigurationResponse);
    assert.equal(invalidConfigurationResponse.body.comparisonStatus, "invalid_configuration");

    keySettings.delete("RELAY_PUBLIC_IP");
    nextResult = {
      success: true,
      data: { ip: "143.110.241.187", kotakTime: "2026-12-18 18:30:04.000", httpStatus: 200, kotakCode: "1000" },
    };
    const unconfiguredResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, unconfiguredResponse);
    assert.equal(unconfiguredResponse.body.comparisonStatus, "not_configured");
    assert.equal(decodeKotakIpHistoryLog(stored[5])?.comparisonStatus, "not_configured");

    nextResult = {
      success: false,
      error: "Auth=session-token-secret Sid=sid-secret",
      data: { httpStatus: 401, kotakCode: "1037" },
    };
    failStorage = true;
    const unsavedResponse = createResponse();
    await handler!({
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { brokerConfigId: config.id },
    }, unsavedResponse);
    assert.equal(unsavedResponse.body.success, false);
    assert.equal(unsavedResponse.body.historySaved, false);
    assert.match(unsavedResponse.body.historySaveError, /could not be saved/i);
  } finally {
    if (originalRelayPublicIp === undefined) delete process.env.RELAY_PUBLIC_IP;
    else process.env.RELAY_PUBLIC_IP = originalRelayPublicIp;
    if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = originalSessionSecret;
    (EL as any).getKotakObservedIp = originalGetKotakObservedIp;
  }
});

test("history route enforces profile access and returns only safe diagnostic rows", async () => {
  const { app, handlers } = createRouteApp();
  let requestedProfileId = "";
  let requestedLimit = 0;
  const storage = {
    getBrokerConfigs: async () => [config],
    getBrokerConfigsByOwnerUserId: async (ownerUserId: string) =>
      ownerUserId === config.ownerUserId ? [config] : [],
    async getKotakIpDiagnosticLogs(profileId: string, limit: number) {
      requestedProfileId = profileId;
      requestedLimit = limit;
      return [
        createLog(),
        createLog({
          id: "other-test",
          message: "General connectivity test",
          errorMessage: "consumer-secret must not be returned",
        }),
      ];
    },
  };
  registerBrokerRoutes(app, storage as any);
  const handler = handlers.get("get /api/kotak-diagnostics/client-ip/history");
  assert.ok(handler);

  const anonymousResponse = createResponse();
  await handler!({ query: { brokerConfigId: config.id } }, anonymousResponse);
  assert.equal(anonymousResponse.statusCode, 401);
  assert.equal(requestedProfileId, "");

  const wrongOwnerResponse = createResponse();
  await handler!({
    teamUser: { id: "customer-other", role: "customer" },
    query: { brokerConfigId: config.id },
  }, wrongOwnerResponse);
  assert.equal(wrongOwnerResponse.statusCode, 404);
  assert.equal(requestedProfileId, "");

  const authorizedResponse = createResponse();
  await handler!({
    teamUser: { id: "admin-1", role: "super_admin" },
    query: { brokerConfigId: config.id },
  }, authorizedResponse);
  assert.equal(authorizedResponse.statusCode, 200);
  assert.equal(authorizedResponse.headers["cache-control"], "private, no-store");
  assert.equal(requestedProfileId, config.id);
  assert.equal(requestedLimit, 100);
  assert.equal(authorizedResponse.body.total, 1);
  assert.equal(authorizedResponse.body.logs[0].ip, "168.144.0.191");
  assert.equal(authorizedResponse.body.logs[0].comparisonStatus, "mismatch");
  const responseText = JSON.stringify(authorizedResponse.body);
  assert.doesNotMatch(responseText, /General connectivity test|consumer-secret|session-token-secret|sid-secret/);
  assert.doesNotMatch(responseText, /KOTAK-IP-CHECK:v1:/);
});

test("Kotak IP history remains covered by the existing broker-test-log retention job", async () => {
  const source = await readFile(new URL("../src/data-retention.ts", import.meta.url), "utf8");
  assert.match(source, /retention_broker_test_logs_days:\s+7/);
  assert.match(source, /deleteBrokerTestLogsOlderThan\(s\.retention_broker_test_logs_days\)/);
});

