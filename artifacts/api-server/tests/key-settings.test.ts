import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Express } from "express";
import { registerAdminRoutes } from "../src/routes/admin-routes";
import {
  APP_MANAGED_KEY_NAMES,
  appManagedKeySettingName,
  decryptAppManagedKey,
  encryptAppManagedKey,
  getAppManagedKeyStatuses,
  loadAppManagedKeysIntoEnvironment,
  readAppManagedKey,
  type AppManagedKeyName,
} from "../src/key-settings";

const originalSessionSecret = process.env.SESSION_SECRET;
const originalKeyValues = Object.fromEntries(
  APP_MANAGED_KEY_NAMES.map((keyName) => [keyName, process.env[keyName]]),
);

before(() => {
  process.env.SESSION_SECRET = "test-session-secret-for-key-settings-encryption";
  for (const keyName of APP_MANAGED_KEY_NAMES) delete process.env[keyName];
});

after(() => {
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  for (const keyName of APP_MANAGED_KEY_NAMES) {
    const originalValue = originalKeyValues[keyName];
    if (originalValue === undefined) delete process.env[keyName];
    else process.env[keyName] = originalValue;
  }
});

function makeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const calls = { reads: 0, writes: [] as Array<{ key: string; value: string }> };
  const storage = {
    async getKeySetting(keyName: string) {
      calls.reads += 1;
      const encryptedValue = values.get(keyName);
      return encryptedValue === undefined ? undefined : { keyName, encryptedValue };
    },
    async setKeySetting(keyName: string, encryptedValue: string) {
      calls.writes.push({ key: keyName, value: encryptedValue });
      values.set(keyName, encryptedValue);
      return { keyName, encryptedValue };
    },
    async getSetting(key: string) {
      calls.reads += 1;
      const value = values.get(key);
      return value === undefined ? undefined : { id: key, key, value };
    },
    async setSetting(key: string, value: string) {
      calls.writes.push({ key, value });
      values.set(key, value);
      return { id: key, key, value };
    },
  };
  return { storage, values, calls };
}

function makeRouteApp() {
  const handlers = new Map<string, (req: any, res: any) => Promise<void> | void>();
  const registrations: string[] = [];
  const app = new Proxy({}, {
    get(_target, method) {
      return (path: string, ...callbacks: Array<(...args: any[]) => unknown>) => {
        registrations.push(`${String(method)} ${path}`);
        const handler = callbacks[callbacks.length - 1];
        if (typeof handler === "function") handlers.set(`${String(method)} ${path}`, handler as any);
      };
    },
  }) as Express;
  return { app, handlers, registrations };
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

test("Key Settings encrypt and decrypt values without embedding plaintext", () => {
  const secret = "mailjet-credential-value";
  const encrypted = encryptAppManagedKey("MAILJET_API_KEY", secret);

  assert.notEqual(encrypted, secret);
  assert.equal(encrypted.includes(secret), false);
  assert.equal(decryptAppManagedKey("MAILJET_API_KEY", encrypted), secret);
  const tamperedParts = encrypted.split(":");
  tamperedParts[3] = `${tamperedParts[3][0] === "A" ? "B" : "A"}${tamperedParts[3].slice(1)}`;
  assert.throws(() => decryptAppManagedKey("MAILJET_API_KEY", tamperedParts.join(":")));
});

test("saved Key Settings load into server environment only after decrypting", async () => {
  const name: AppManagedKeyName = "RELAY_SECRET_KEY";
  const encrypted = encryptAppManagedKey(name, "relay-secret-value");
  process.env.RELAY_PUBLIC_IP = "must-not-be-used-from-project-secrets";
  const { storage } = makeStorage({ [name]: encrypted });

  const result = await loadAppManagedKeysIntoEnvironment(storage as any);

  assert.deepEqual(result, {
    loadedKeys: [name],
    invalidKeys: [],
    missingKeys: APP_MANAGED_KEY_NAMES.filter(
      (keyName) => keyName !== name && keyName !== "RELAY_PUBLIC_IP",
    ),
  });
  assert.equal(process.env.RELAY_SECRET_KEY, "relay-secret-value");
  assert.equal(process.env.RELAY_PUBLIC_IP, undefined);
});

test("runtime Key Settings reads see the latest Relay Public IP without restarting", async () => {
  const name: AppManagedKeyName = "RELAY_PUBLIC_IP";
  const { storage, values, calls } = makeStorage({
    [name]: encryptAppManagedKey(name, "143.110.241.187"),
  });

  const first = await readAppManagedKey(storage as any, name);
  values.set(name, encryptAppManagedKey(name, "168.144.0.191"));
  const second = await readAppManagedKey(storage as any, name);

  assert.deepEqual(first, { source: "key_settings", value: "143.110.241.187" });
  assert.deepEqual(second, { source: "key_settings", value: "168.144.0.191" });
  assert.equal(calls.reads, 2);
  assert.equal(process.env.RELAY_PUBLIC_IP, undefined);
});

test("same-named project environment values are ignored when database rows are missing", async () => {
  for (const keyName of APP_MANAGED_KEY_NAMES) {
    process.env[keyName] = `must-not-be-used-${keyName}`;
  }
  const { storage } = makeStorage();

  const statuses = await getAppManagedKeyStatuses(storage as any);
  const result = await loadAppManagedKeysIntoEnvironment(storage as any);

  for (const keyName of APP_MANAGED_KEY_NAMES) {
    assert.deepEqual(statuses[keyName], { configured: false, source: "missing" });
    assert.equal(process.env[keyName], undefined);
  }
  assert.deepEqual(result, {
    loadedKeys: [],
    invalidKeys: [],
    missingKeys: APP_MANAGED_KEY_NAMES.filter((keyName) => keyName !== "RELAY_PUBLIC_IP"),
  });
});

test("database read failures still clear all same-named project environment values", async () => {
  for (const keyName of APP_MANAGED_KEY_NAMES) {
    process.env[keyName] = `must-not-be-used-${keyName}`;
  }
  const storage = {
    async getKeySetting() {
      throw new Error("database unavailable");
    },
  };

  await assert.rejects(loadAppManagedKeysIntoEnvironment(storage as any), /database unavailable/);
  for (const keyName of APP_MANAGED_KEY_NAMES) {
    assert.equal(process.env[keyName], undefined);
  }
});

test("Key Settings status contains configuration metadata but never values", async () => {
  const name: AppManagedKeyName = "MAILJET_API_KEY";
  const secret = "mailjet-value-not-returned";
  const { storage } = makeStorage({
    [name]: encryptAppManagedKey(name, secret),
  });

  const statuses = await getAppManagedKeyStatuses(storage as any);
  const serialized = JSON.stringify(statuses);

  assert.deepEqual(statuses[name], { configured: true, source: "key_settings" });
  assert.equal(serialized.includes(secret), false);
});

test("saved Key Settings values load only for Super Admin without caching", async () => {
  const { app, handlers } = makeRouteApp();
  const secret = "saved-relay-value-for-reveal-test";
  const { storage, calls } = makeStorage({
    RELAY_SECRET_KEY: encryptAppManagedKey("RELAY_SECRET_KEY", secret),
  });
  registerAdminRoutes(app, storage as any);

  const revealAll = handlers.get("post /api/settings/key-settings/reveal-all");
  assert.ok(revealAll);

  const deniedResponse = makeResponse();
  await revealAll!(
    {
      teamUser: { id: "team-1", role: "team_member" },
    },
    deniedResponse,
  );
  assert.equal(deniedResponse.statusCode, 403);
  assert.equal(calls.reads, 0);

  const response = makeResponse();
  await revealAll!(
    {
      teamUser: { id: "admin-1", role: "super_admin" },
    },
    response,
  );

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    values: { RELAY_SECRET_KEY: secret },
    invalidKeys: [],
  });
  assert.match(response.headers["cache-control"], /no-store/);
  assert.equal(response.headers.pragma, "no-cache");
  assert.equal(calls.reads, APP_MANAGED_KEY_NAMES.length);
});

test("Key Settings endpoints require Super Admin and save ciphertext only", async () => {
  const { app, handlers } = makeRouteApp();
  const { storage, values, calls } = makeStorage();
  registerAdminRoutes(app, storage as any);

  const getStatus = handlers.get("get /api/settings/key-settings");
  const save = handlers.get("post /api/settings/key-settings");
  assert.ok(getStatus);
  assert.ok(save);

  const deniedResponse = makeResponse();
  await getStatus!({ teamUser: { id: "team-1", role: "team_member" } }, deniedResponse);
  assert.equal(deniedResponse.statusCode, 403);

  const submittedSecret = "user-entered-secret-123";
  const deniedSaveResponse = makeResponse();
  await save!(
    {
      teamUser: { id: "team-1", role: "team_member" },
      body: { MAILJET_SECRET_KEY: submittedSecret },
    },
    deniedSaveResponse,
  );
  assert.equal(deniedSaveResponse.statusCode, 403);
  assert.equal(calls.writes.length, 0);

  const saveResponse = makeResponse();
  await save!(
    {
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { MAILJET_SECRET_KEY: submittedSecret },
    },
    saveResponse,
  );

  const stored = values.get("MAILJET_SECRET_KEY");
  assert.equal(saveResponse.statusCode, 200);
  assert.ok(stored);
  assert.notEqual(stored, submittedSecret);
  assert.equal(stored!.includes(submittedSecret), false);
  assert.equal(JSON.stringify(saveResponse.body).includes(submittedSecret), false);
  assert.equal(calls.writes.length, 1);
  assert.equal((saveResponse.body as any).restartRequired, true);

  const ipSaveResponse = makeResponse();
  await save!(
    {
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { RELAY_PUBLIC_IP: "143.110.241.187" },
    },
    ipSaveResponse,
  );
  assert.equal(ipSaveResponse.statusCode, 200);
  assert.equal((ipSaveResponse.body as any).restartRequired, false);
});

test("generic settings endpoint cannot read managed Key Settings ciphertext", async () => {
  const { app, handlers } = makeRouteApp();
  const { storage, calls } = makeStorage();
  registerAdminRoutes(app, storage as any);

  const getGenericSetting = handlers.get("get /api/settings/:key");
  const postGenericSetting = handlers.get("post /api/settings/:key");
  assert.ok(getGenericSetting);
  assert.ok(postGenericSetting);
  const getResponse = makeResponse();
  const postResponse = makeResponse();

  await getGenericSetting!(
    { params: { key: appManagedKeySettingName("RELAY_SECRET_KEY") } },
    getResponse,
  );
  await postGenericSetting!(
    { params: { key: appManagedKeySettingName("RELAY_SECRET_KEY") } },
    postResponse,
  );

  assert.equal(getResponse.statusCode, 404);
  assert.equal(postResponse.statusCode, 404);
  assert.equal(calls.reads, 0);
});

test("unresolved trade timeout setting is SuperAdmin-only and accepts only supported hours", async () => {
  const { app, handlers } = makeRouteApp();
  const { storage, values, calls } = makeStorage();
  registerAdminRoutes(app, storage as any);

  const getSetting = handlers.get("get /api/settings/:key");
  const saveSetting = handlers.get("post /api/settings/:key");
  assert.ok(getSetting);
  assert.ok(saveSetting);
  const key = "broker_trade_unresolved_auto_resolve_timeout_hours";

  const deniedGet = makeResponse();
  await getSetting!({ params: { key }, teamUser: { id: "team-1", role: "team_member" } }, deniedGet);
  assert.equal(deniedGet.statusCode, 403);

  const deniedSave = makeResponse();
  await saveSetting!(
    { params: { key }, body: { value: "48" }, teamUser: { id: "team-1", role: "team_member" } },
    deniedSave,
  );
  assert.equal(deniedSave.statusCode, 403);
  assert.equal(calls.writes.length, 0);

  const invalidSave = makeResponse();
  await saveSetting!(
    { params: { key }, body: { value: "12" }, teamUser: { id: "admin-1", role: "super_admin" } },
    invalidSave,
  );
  assert.equal(invalidSave.statusCode, 400);
  assert.equal(calls.writes.length, 0);

  const validSave = makeResponse();
  await saveSetting!(
    { params: { key }, body: { value: "48" }, teamUser: { id: "admin-1", role: "super_admin" } },
    validSave,
  );
  assert.equal(validSave.statusCode, 200);
  assert.equal(values.get(key), "48");
  assert.deepEqual(calls.writes, [{ key, value: "48" }]);
});

test("bodyless Resume Trading route precedes the generic settings POST route", async () => {
  const { app, handlers, registrations } = makeRouteApp();
  const { storage, values, calls } = makeStorage({ trading_halted: "true" });
  registerAdminRoutes(app, storage as any);

  const resumeRoute = "post /api/settings/resume-trading";
  const genericRoute = "post /api/settings/:key";
  const resumeIndex = registrations.indexOf(resumeRoute);
  const genericIndex = registrations.indexOf(genericRoute);
  assert.notEqual(resumeIndex, -1);
  assert.notEqual(genericIndex, -1);
  assert.ok(resumeIndex < genericIndex);

  const resume = handlers.get(resumeRoute);
  assert.ok(resume);
  const response = makeResponse();
  await resume!({ body: undefined }, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true, message: "Trading Resumed" });
  assert.equal(values.get("trading_halted"), "false");
  assert.deepEqual(calls.writes, [{ key: "trading_halted", value: "false" }]);
});

test("Key Settings rejects an invalid relay URL without saving", async () => {
  const { app, handlers } = makeRouteApp();
  const { storage, calls } = makeStorage();
  registerAdminRoutes(app, storage as any);

  const save = handlers.get("post /api/settings/key-settings");
  assert.ok(save);
  const response = makeResponse();

  await save!(
    {
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { RELAY_TARGET_URL: "javascript:alert(1)" },
    },
    response,
  );

  assert.equal(response.statusCode, 400);
  assert.equal(calls.writes.length, 0);
});

test("Key Settings stores a valid Relay Public IP encrypted and rejects non-IPv4 values", async () => {
  const { app, handlers } = makeRouteApp();
  const { storage, values, calls } = makeStorage();
  registerAdminRoutes(app, storage as any);
  const save = handlers.get("post /api/settings/key-settings");
  assert.ok(save);

  const validResponse = makeResponse();
  await save!(
    {
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { RELAY_PUBLIC_IP: "143.110.241.187" },
    },
    validResponse,
  );

  const stored = values.get("RELAY_PUBLIC_IP");
  assert.equal(validResponse.statusCode, 200);
  assert.ok(stored);
  assert.notEqual(stored, "143.110.241.187");
  assert.equal(stored!.includes("143.110.241.187"), false);
  assert.equal(JSON.stringify(validResponse.body).includes("143.110.241.187"), false);
  assert.deepEqual(calls.writes.map(({ key }) => key), ["RELAY_PUBLIC_IP"]);

  const invalidResponse = makeResponse();
  await save!(
    {
      teamUser: { id: "admin-1", role: "super_admin" },
      body: { RELAY_PUBLIC_IP: "168.144.0.191:8080" },
    },
    invalidResponse,
  );
  assert.equal(invalidResponse.statusCode, 400);
  assert.equal(calls.writes.length, 1);
});
