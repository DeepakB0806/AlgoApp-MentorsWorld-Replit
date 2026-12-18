import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionLayer } from "../src/el-kotak-neo-v3";

const endpoint = {
  id: 1,
  category: "data_get",
  endpointName: "get_client_ip",
  endpointPath: "/login/1.0/get-client-ip",
  httpMethod: "GET",
  baseUrlType: "login",
  contentType: "application/json",
  bodyFormat: "none",
  authType: "session",
  description: "Get Kotak-observed client IP",
};

function createExecutionLayer(
  response: Response,
  onRequest: (url: string, options: RequestInit) => void,
) {
  const layer = new ExecutionLayer() as any;
  layer.ready = true;
  layer.endpointByName = new Map([["get_client_ip", endpoint]]);
  layer.executeRelayFetch = async (url: string, options: RequestInit) => {
    onRequest(url, options);
    return response;
  };
  return layer as ExecutionLayer;
}

const config = {
  consumerKey: "test-consumer-key",
  accessToken: "test-session-token",
  sessionId: "test-session-id",
} as any;

test("Kotak IP check uses the fixed authenticated GET through the relay dispatcher", async () => {
  let capturedUrl = "";
  let capturedOptions: RequestInit | undefined;
  const layer = createExecutionLayer(
    new Response(JSON.stringify({
      data: [{ ip: "168.144.0.191", time: "2026-12-18 12:00:00.000" }],
      stCode: 1000,
      status: "success",
    }), { status: 200 }),
    (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
    },
  );

  const result = await layer.getKotakObservedIp(config);

  assert.equal(result.success, true);
  assert.deepEqual(result.data, {
    ip: "168.144.0.191",
    kotakTime: "2026-12-18 12:00:00.000",
    httpStatus: 200,
    kotakCode: "1000",
  });
  assert.equal(capturedUrl, "https://mis.kotaksecurities.com/login/1.0/get-client-ip");
  assert.equal(capturedOptions?.method, "GET");
  assert.equal(capturedOptions?.body, undefined);
  assert.deepEqual(capturedOptions?.headers, {
    Authorization: "test-consumer-key",
    Sid: "test-session-id",
    Auth: "test-session-token",
    accept: "application/json",
  });
});

test("Kotak IP check rejects invalid IP responses and redacts session values from errors", async () => {
  let dispatched = false;
  const layer = createExecutionLayer(
    new Response(JSON.stringify({
      stat: "Not_Ok",
      stCode: 1037,
      errMsg: "session mismatch for Auth=test-session-token Sid=test-session-id",
      data: [{ ip: "not-an-ip" }],
    }), { status: 401 }),
    () => {
      dispatched = true;
    },
  );

  const result = await layer.getKotakObservedIp(config);

  assert.equal(dispatched, true);
  assert.equal(result.success, false);
  assert.equal(result.data?.httpStatus, 401);
  assert.equal(result.data?.kotakCode, "1037");
  assert.equal(result.error?.includes("test-session-token"), false);
  assert.equal(result.error?.includes("test-session-id"), false);
});

test("Kotak IP check fails closed when session credentials are missing", async () => {
  let dispatched = false;
  const layer = createExecutionLayer(
    new Response(JSON.stringify({ data: [{ ip: "168.144.0.191" }] }), { status: 200 }),
    () => {
      dispatched = true;
    },
  );

  const result = await layer.getKotakObservedIp({ ...config, accessToken: null });

  assert.equal(result.success, false);
  assert.equal(dispatched, false);
});
