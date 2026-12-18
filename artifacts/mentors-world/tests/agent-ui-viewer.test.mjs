import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  captureAuthenticatedPage,
  cleanupCaptures,
  validateStorageStatePath,
  validateViewerTarget,
} from "./agent-ui-viewer.mjs";

const browserPath = process.env.PLAYWRIGHT_BROWSER_EXECUTABLE_PATH ?? "/repl/tools/bin/chromium";
const browserAvailable = existsSync(browserPath);

test("viewer accepts only Development hosts and allowlisted read-only routes", () => {
  assert.equal(
    validateViewerTarget("https://preview.kirk.replit.dev", "/dashboard").url,
    "https://preview.kirk.replit.dev/dashboard",
  );
  assert.equal(validateViewerTarget("http://127.0.0.1:18772", "/user-home").pathname, "/user-home");
  for (const baseUrl of [
    "https://production.replit.app",
    "https://example.com",
    "http://preview.replit.dev",
    "https://user:password@preview.kirk.replit.dev",
  ]) {
    assert.throws(() => validateViewerTarget(baseUrl, "/dashboard"), /local or HTTPS Replit Development hosts/);
  }
  for (const route of ["/settings", "/broker-api", "/user-management", "/login", "//example.com", "/dashboard?x=1"]) {
    assert.throws(() => validateViewerTarget("http://127.0.0.1:18772", route));
  }
});

test("viewer rejects missing, tracked, and malformed session-state files without printing contents", async () => {
  assert.throws(() => validateStorageStatePath(undefined), /Set LAYOUT_TEST_STORAGE_STATE/);
  assert.throws(() => validateStorageStatePath(new URL("../package.json", import.meta.url).pathname), /Git-ignored/);

  const dir = await mkdtemp(join(tmpdir(), "agent-ui-state-"));
  const file = join(dir, "session.json");
  await writeFile(file, "{ not valid", { mode: 0o600 });
  try {
    await assert.rejects(
      captureAuthenticatedPage({ storageStatePath: file, baseUrl: "http://127.0.0.1:18772" }),
      /not valid JSON/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function startFixtureServer({ allowSession = true, attemptWrite = false } = {}) {
  const requests = [];
  let writes = 0;
  const server = createServer((request, response) => {
    requests.push(request.method);
    if (request.method !== "GET") writes += 1;
    if (request.url === "/dashboard" && request.method === "GET") {
      const authenticated = allowSession && request.headers.cookie?.includes("viewer_session=valid");
      if (!authenticated) {
        response.writeHead(302, { location: "/login" }).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <html><head><title>Dashboard fixture</title></head><body>
          <main data-authenticated-page-shell="true"><h1>Trading Dashboard</h1></main>
          ${attemptWrite ? `<script>fetch("/unsafe-write", { method: "POST", body: "not allowed" }).catch(() => {});</script>` : ""}
        </body></html>`);
      return;
    }
    if (request.url === "/login") {
      response.writeHead(200, { "content-type": "text/html" })
        .end('<main><button data-testid="button-login">Sign in</button></main>');
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    get writes() { return writes; },
    close: () => new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise())),
  };
}

async function writeSessionState(dir, { valid = true } = {}) {
  const file = join(dir, `session-${valid ? "valid" : "expired"}.json`);
  await writeFile(file, JSON.stringify({
    cookies: [{
      name: "viewer_session",
      value: valid ? "valid" : "expired-session-value",
      domain: "127.0.0.1",
      path: "/",
      expires: valid ? Math.floor(Date.now() / 1000) + 600 : Math.floor(Date.now() / 1000) - 600,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    }],
    origins: [],
  }), { mode: 0o600 });
  return file;
}

test("valid disposable Development session creates a private screenshot and cleanup removes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-ui-viewer-test-"));
  const outputDir = join(dir, "captures");
  const stateFile = await writeSessionState(dir);
  const server = await startFixtureServer();
  try {
    const screenshotPath = await captureAuthenticatedPage({
      baseUrl: server.baseUrl,
      route: "/dashboard",
      storageStatePath: stateFile,
      executablePath: browserPath,
      outputDir,
      settleMs: 100,
    });
    const bytes = await readFile(screenshotPath);
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(server.writes, 0, "Viewer issued a write request to the Development page");
    assert.equal(cleanupCaptures(outputDir), 1);
    assert.equal(cleanupCaptures(outputDir), 0);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, { skip: !browserAvailable ? "Chromium is unavailable" : false });

test("expired and absent sessions fail without producing a screenshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-ui-viewer-expired-test-"));
  const outputDir = join(dir, "captures");
  const expiredState = await writeSessionState(dir, { valid: false });
  const server = await startFixtureServer();
  try {
    await assert.rejects(
      captureAuthenticatedPage({
        baseUrl: server.baseUrl,
        storageStatePath: expiredState,
        executablePath: browserPath,
        outputDir,
        settleMs: 100,
      }),
      /No matching Development session cookies|absent or expired/,
    );
    assert.equal(server.writes, 0);
    assert.throws(() => validateStorageStatePath(join(dir, "missing.json")), /missing/);
    assert.equal(cleanupCaptures(outputDir), 0);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, { skip: !browserAvailable ? "Chromium is unavailable" : false });

test("viewer blocks a page load that attempts a write request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-ui-viewer-write-test-"));
  const outputDir = join(dir, "captures");
  const stateFile = await writeSessionState(dir);
  const server = await startFixtureServer({ attemptWrite: true });
  try {
    await assert.rejects(
      captureAuthenticatedPage({
        baseUrl: server.baseUrl,
        storageStatePath: stateFile,
        executablePath: browserPath,
        outputDir,
        settleMs: 250,
      }),
      /attempted a write or external navigation/,
    );
    assert.equal(server.writes, 0, "Blocked write reached the Development server");
    assert.equal(cleanupCaptures(outputDir), 0);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, { skip: !browserAvailable ? "Chromium is unavailable" : false });
