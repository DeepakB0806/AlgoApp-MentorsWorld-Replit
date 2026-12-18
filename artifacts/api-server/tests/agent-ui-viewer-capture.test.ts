import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type Express } from "express";
import test from "node:test";
import {
  AGENT_UI_CAPTURE_DIRECTORY,
  AGENT_UI_CAPTURE_MAX_AGE_MS,
  AGENT_UI_CAPTURE_PATH,
  cleanupExpiredAgentUiCaptures,
  isAllowedDevelopmentCaptureRequest,
  isValidAgentUiPng,
  registerAgentUiViewerRoutes,
} from "../src/routes/agent-ui-viewer-routes";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function makeRequestHeaders(origin: string) {
  return { origin, "content-type": "image/png" };
}

async function startCaptureServer(
  workspaceRoot: string,
  role: string | null = "super_admin",
): Promise<{ baseUrl: string; server: Server; app: Express }> {
  const app = express();
  app.use((req, _res, next) => {
    if (role) (req as any).teamUser = { id: "capture-test-user", role };
    next();
  });
  registerAgentUiViewerRoutes(app, {
    workspaceRoot,
    environment: () => process.env.NODE_ENV,
    cleanupIntervalMs: 0,
  });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    server,
    app,
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

test("accepts only an exact Development origin and blocks Production or other hosts", () => {
  const request = {
    get(name: string) {
      if (name === "origin") return "https://preview.kirk.replit.dev";
      if (name === "host") return "preview.kirk.replit.dev";
      return undefined;
    },
  } as any;

  assert.equal(isAllowedDevelopmentCaptureRequest(request, "development"), true);
  assert.equal(isAllowedDevelopmentCaptureRequest(request, "production"), false);
  assert.equal(isAllowedDevelopmentCaptureRequest({
    get(name: string) {
      if (name === "origin") return "https://attacker.replit.dev";
      if (name === "host") return "preview.kirk.replit.dev";
      return undefined;
    },
  } as any, "development"), false);
  assert.equal(isValidAgentUiPng(PNG_1X1), true);
  assert.equal(isValidAgentUiPng(Buffer.from("not a png")), false);
});

test("Development Super Admin can upload a private PNG; other roles cannot", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-ui-capture-"));
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const { baseUrl, server } = await startCaptureServer(workspaceRoot);
  try {
    const response = await fetch(`${baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
      method: "POST",
      headers: makeRequestHeaders(baseUrl),
      body: PNG_1X1,
    });
    assert.equal(response.status, 201);
    const result = await response.json() as { captureId: string };
    assert.match(result.captureId, /^capture-\d+-\d+\.png$/);
    const capturePath = join(workspaceRoot, AGENT_UI_CAPTURE_DIRECTORY, result.captureId);
    assert.deepEqual(await readFile(capturePath), PNG_1X1);
    assert.equal((await stat(capturePath)).mode & 0o777, 0o600);
    const noPublicRead = await fetch(`${baseUrl}${AGENT_UI_CAPTURE_PATH}/${result.captureId}`);
    assert.equal(noPublicRead.status, 404);

    const teamServer = await startCaptureServer(workspaceRoot, "team_member");
    try {
      const denied = await fetch(`${teamServer.baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
        method: "POST",
        headers: makeRequestHeaders(teamServer.baseUrl),
        body: PNG_1X1,
      });
      assert.equal(denied.status, 403);
    } finally {
      await closeServer(teamServer.server);
    }
  } finally {
    await closeServer(server);
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("rejects missing authentication, cross-origin requests, invalid images, and oversized uploads", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-ui-capture-reject-"));
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const { baseUrl, server } = await startCaptureServer(workspaceRoot, null);
  try {
    const noAuth = await fetch(`${baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
      method: "POST",
      headers: makeRequestHeaders(baseUrl),
      body: PNG_1X1,
    });
    assert.equal(noAuth.status, 401);

    const authenticatedServer = await startCaptureServer(workspaceRoot);
    try {
      const nonImage = await fetch(`${authenticatedServer.baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
        method: "POST",
        headers: { ...makeRequestHeaders(authenticatedServer.baseUrl), "content-type": "application/json" },
        body: JSON.stringify({ image: "not-a-png" }),
      });
      assert.equal(nonImage.status, 415);

      const crossOrigin = await fetch(`${authenticatedServer.baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
        method: "POST",
        headers: makeRequestHeaders("https://attacker.replit.dev"),
        body: PNG_1X1,
      });
      assert.equal(crossOrigin.status, 404);

      const invalidPng = await fetch(`${authenticatedServer.baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
        method: "POST",
        headers: makeRequestHeaders(authenticatedServer.baseUrl),
        body: Buffer.from("not a png"),
      });
      assert.equal(invalidPng.status, 400);

      const oversized = await fetch(`${authenticatedServer.baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
        method: "POST",
        headers: makeRequestHeaders(authenticatedServer.baseUrl),
        body: Buffer.alloc(4 * 1024 * 1024 + 1, 1),
      });
      assert.equal(oversized.status, 413);
    } finally {
      await closeServer(authenticatedServer.server);
    }
    assert.deepEqual(await readdir(join(workspaceRoot, AGENT_UI_CAPTURE_DIRECTORY)).catch(() => []), []);
  } finally {
    await closeServer(server);
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("refuses symlink capture directories without writing outside the private workspace path", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-ui-capture-symlink-"));
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const outsideDirectory = join(workspaceRoot, "outside");
  const captureDirectory = join(workspaceRoot, AGENT_UI_CAPTURE_DIRECTORY);
  await mkdir(outsideDirectory, { recursive: true });
  await mkdir(join(workspaceRoot, ".local"), { recursive: true });
  await symlink(outsideDirectory, captureDirectory);
  const { baseUrl, server } = await startCaptureServer(workspaceRoot);
  try {
    const response = await fetch(`${baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
      method: "POST",
      headers: makeRequestHeaders(baseUrl),
      body: PNG_1X1,
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await readdir(outsideDirectory), []);
  } finally {
    await closeServer(server);
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("Production requests receive no capture route and PNG captures expire after 24 hours", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-ui-capture-expiry-"));
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const { baseUrl, server } = await startCaptureServer(workspaceRoot);
  const captureDirectory = join(workspaceRoot, AGENT_UI_CAPTURE_DIRECTORY);
  try {
    const response = await fetch(`${baseUrl}${AGENT_UI_CAPTURE_PATH}`, {
      method: "POST",
      headers: makeRequestHeaders(baseUrl),
      body: PNG_1X1,
    });
    assert.equal(response.status, 404);

    const now = Date.now();
    await mkdir(captureDirectory, { recursive: true });
    await writeFile(join(captureDirectory, `capture-${now - AGENT_UI_CAPTURE_MAX_AGE_MS - 1}-1.png`), PNG_1X1);
    await writeFile(join(captureDirectory, `capture-${now - 1000}-1.png`), PNG_1X1);
    await writeFile(join(captureDirectory, "not-a-capture.png"), PNG_1X1);
    assert.equal(cleanupExpiredAgentUiCaptures(captureDirectory, now), 1);
    assert.deepEqual((await readdir(captureDirectory)).sort(), [
      `capture-${now - 1000}-1.png`,
      "not-a-capture.png",
    ].sort());
  } finally {
    await closeServer(server);
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});
