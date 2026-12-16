import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Express } from "express";
import { registerAdminRoutes } from "../src/routes/admin-routes";
import {
  appManagedKeySettingName,
  decryptAppManagedKey,
  encryptAppManagedKey,
  getAppManagedKeyStatuses,
  loadAppManagedKeysIntoEnvironment,
  type AppManagedKeyName,
} from "../src/key-settings";

const originalSessionSecret = process.env.SESSION_SECRET;
const originalRelaySecret = process.env.RELAY_SECRET_KEY;
const originalMailjetApiKey = process.env.MAILJET_API_KEY;

before(() => {
  process.env.SESSION_SECRET = "test-session-secret-for-key-settings-encryption";
  delete process.env.RELAY_SECRET_KEY;
  delete process.env.MAILJET_API_KEY;
});

after(() => {
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  if (originalRelaySecret === undefined) delete process.env.RELAY_SECRET_KEY;
  else process.env.RELAY_SECRET_KEY = originalRelaySecret;
  if (originalMailjetApiKey === undefined) delete process.env.MAILJET_API_KEY;
  else process.env.MAILJET_API_KEY = originalMailjetApiKey;
});

function makeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const calls = { reads: 0, writes: [] as Array<{ key: string; value: string }> };
  const storage = {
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
  };
}

test("Key Settings encrypt and decrypt values without embedding plaintext", () => {
  const secret = "mailjet-credential-value";
  const encrypted = encryptAppManagedKey("MAILJET_API_KEY", secret);

  assert.notEqual(encrypted, secret);
  assert.equal(encrypted.includes(secret), false);
  assert.equal(decryptAppManagedKey("MAILJET_API_KEY", encrypted), secret);
  assert.throws(() => decryptAppManagedKey("MAILJET_API_KEY", `${encrypted.slice(0, -1)}x`));
});

test("saved Key Settings load into server environment only after decrypting", async () => {
  const name: AppManagedKeyName = "RELAY_SECRET_KEY";
  const encrypted = encryptAppManagedKey(name, "relay-value-for-test");
  const { storage } = makeStorage({ [appManagedKeySettingName(name)]: encrypted });

  const result = await loadAppManagedKeysIntoEnvironment(storage as any);

  assert.deepEqual(result, { loadedKeys: [name], invalidKeys: [] });
  assert.equal(process.env.RELAY_SECRET_KEY, "relay-value-for-test");
});

test("Key Settings status contains configuration metadata but never values", async () => {
  const name: AppManagedKeyName = "MAILJET_API_KEY";
  const secret = "mailjet-value-not-returned";
  const { storage } = makeStorage({
    [appManagedKeySettingName(name)]: encryptAppManagedKey(name, secret),
  });

  const statuses = await getAppManagedKeyStatuses(storage as any);
  const serialized = JSON.stringify(statuses);

  assert.deepEqual(statuses[name], { configured: true, source: "key_settings" });
  assert.equal(serialized.includes(secret), false);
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

  const stored = values.get(appManagedKeySettingName("MAILJET_SECRET_KEY"));
  assert.equal(saveResponse.statusCode, 200);
  assert.ok(stored);
  assert.notEqual(stored, submittedSecret);
  assert.equal(stored!.includes(submittedSecret), false);
  assert.equal(JSON.stringify(saveResponse.body).includes(submittedSecret), false);
  assert.equal(calls.writes.length, 1);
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
