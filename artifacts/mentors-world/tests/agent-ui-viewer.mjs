import { spawn, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

const MODULE_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(dirname(MODULE_PATH), "../../..");
export const VIEWER_OUTPUT_DIR = join(PROJECT_ROOT, ".local", "agent-ui-viewer");
const ALLOWED_ROUTES = new Set(["/dashboard", "/user-home", "/strategies", "/webhooks"]);
const VIEWPORTS = {
  mobile: { width: 375, height: 812 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};
const DEFAULT_BASE_URL = "http://127.0.0.1:18772";
const DEFAULT_BROWSER_PATH = "/repl/tools/bin/chromium";

function isWithin(parent, candidate) {
  const path = relative(parent, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

export function validateViewerTarget(baseUrl, route = "/dashboard") {
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error("Set the viewer base URL to a local or Replit Development host.");
  }

  const hostname = base.hostname.toLowerCase();
  const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const isLoopbackHttp = base.protocol === "http:" && loopbackHosts.has(hostname);
  const isReplitDevelopment = base.protocol === "https:"
    && (hostname === "replit.dev" || hostname.endsWith(".replit.dev"));

  if (
    (!isLoopbackHttp && !isReplitDevelopment) ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash
  ) {
    throw new Error("The viewer only accepts local or HTTPS Replit Development hosts.");
  }

  if (typeof route !== "string" || !route.startsWith("/") || route.startsWith("//") || /[?#\\]/.test(route)) {
    throw new Error("Choose an approved route without a query string or fragment.");
  }

  let target;
  try {
    target = new URL(route, base.origin);
  } catch {
    throw new Error("Choose a valid approved Development route.");
  }

  if (target.origin !== base.origin || !ALLOWED_ROUTES.has(target.pathname)) {
    throw new Error("That route is not available in the Agent UI Viewer.");
  }

  return { origin: base.origin, pathname: target.pathname, url: target.href };
}

export function validateStorageStatePath(storageStatePath) {
  if (!storageStatePath || typeof storageStatePath !== "string") {
    throw new Error("Set LAYOUT_TEST_STORAGE_STATE to a local browser session-state file.");
  }

  const absolutePath = resolve(storageStatePath);
  let fileInfo;
  try {
    fileInfo = lstatSync(absolutePath);
  } catch {
    throw new Error("The local browser session-state file is missing.");
  }

  if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
    throw new Error("The browser session-state path must be a regular local file.");
  }

  const canonicalPath = realpathSync(absolutePath);
  if (isWithin(PROJECT_ROOT, canonicalPath)) {
    const relativePath = relative(PROJECT_ROOT, canonicalPath);
    try {
      execFileSync("git", ["check-ignore", "--quiet", "--", relativePath], {
        cwd: PROJECT_ROOT,
        stdio: "ignore",
      });
    } catch {
      throw new Error("Keep the browser session-state file outside the project or in a Git-ignored path.");
    }
  }

  return canonicalPath;
}

function readStorageState(storageStatePath) {
  const safePath = validateStorageStatePath(storageStatePath);
  let state;
  try {
    state = JSON.parse(readFileSync(safePath, "utf8"));
  } catch {
    throw new Error("The local browser session-state file is not valid JSON.");
  }
  if (!state || !Array.isArray(state.cookies)) {
    throw new Error("The local browser session-state file must contain a cookies array.");
  }
  return state;
}

function getScopedCookies(state, hostname, origin) {
  const nowSeconds = Date.now() / 1000;
  return state.cookies
    .filter((cookie) => {
      if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") return false;
      const domain = typeof cookie.domain === "string" ? cookie.domain.replace(/^\./, "").toLowerCase() : "";
      if (Number.isFinite(cookie.expires) && cookie.expires > 0 && cookie.expires <= nowSeconds) return false;
      return domain && (hostname === domain || hostname.endsWith(`.${domain}`));
    })
    .map((cookie) => {
      const result = {
        name: cookie.name,
        value: cookie.value,
        url: origin,
        path: cookie.path || "/",
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
      };
      if (["Strict", "Lax", "None"].includes(cookie.sameSite)) result.sameSite = cookie.sameSite;
      if (Number.isFinite(cookie.expires) && cookie.expires > 0 && cookie.expires > nowSeconds) {
        result.expires = cookie.expires;
      }
      return result;
    });
}

function getFreePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolvePromise(port));
    });
  });
}

function wait(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForDevTools(port) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return response.json();
    } catch {
      // Chromium is still starting.
    }
    await wait(100);
  }
  throw new Error("Chromium did not expose its DevTools endpoint.");
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.events = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      for (const listener of this.events.get(message.method) ?? []) listener(message.params);
    });
    await new Promise((resolvePromise, reject) => {
      this.socket.addEventListener("open", resolvePromise, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
  }

  on(method, listener) {
    const listeners = this.events.get(method) ?? [];
    listeners.push(listener);
    this.events.set(method, listeners);
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async close() {
    this.socket?.close();
  }
}

async function evaluate(page, expression) {
  const result = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error("The Development page could not be inspected safely.");
  }
  return result.result.value;
}

async function stopBrowser(browser) {
  if (!browser || browser.exitCode !== null) return;
  browser.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => browser.once("close", resolvePromise)),
    wait(2000),
  ]);
  if (browser.exitCode === null) browser.kill("SIGKILL");
}

function assertPrivateOutputDirectory(outputDir) {
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const info = lstatSync(outputDir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("The private screenshot directory must be a real directory.");
  }
  chmodSync(outputDir, 0o700);
}

export async function captureAuthenticatedPage({
  baseUrl = process.env.AGENT_UI_VIEWER_BASE_URL
    ?? process.env.LAYOUT_TEST_BASE_URL
    ?? DEFAULT_BASE_URL,
  route = "/dashboard",
  viewport = "desktop",
  storageStatePath = process.env.AGENT_UI_VIEWER_STORAGE_STATE
    ?? process.env.LAYOUT_TEST_STORAGE_STATE,
  executablePath = process.env.PLAYWRIGHT_BROWSER_EXECUTABLE_PATH ?? DEFAULT_BROWSER_PATH,
  outputDir = VIEWER_OUTPUT_DIR,
  settleMs = 900,
} = {}) {
  const target = validateViewerTarget(baseUrl, route);
  const viewportSize = VIEWPORTS[viewport];
  if (!viewportSize) throw new Error("Choose a supported viewport: mobile, tablet, or desktop.");
  const state = readStorageState(storageStatePath);
  const targetHostname = new URL(target.origin).hostname.toLowerCase();
  const cookies = getScopedCookies(state, targetHostname, target.origin);
  if (cookies.length === 0) {
    throw new Error("No matching Development session cookies were found; no authentication bypass was attempted.");
  }
  if (!existsSync(executablePath)) throw new Error("The configured Chromium browser executable is unavailable.");

  const profileDir = mkdtempSync(join(tmpdir(), "agent-ui-viewer-"));
  let browser;
  let browserCdp;
  let page;
  const blockedRequests = [];
  try {
    const port = await getFreePort();
    browser = spawn(executablePath, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${join(profileDir, "profile")}`,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    browser.stderr.on("data", () => {});

    const version = await waitForDevTools(port);
    browserCdp = new CdpClient(version.webSocketDebuggerUrl);
    await browserCdp.connect();
    const { targetId } = await browserCdp.send("Target.createTarget", { url: "about:blank" });
    const browserTarget = await (async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const found = targets.find((candidate) => candidate.id === targetId);
        if (found?.webSocketDebuggerUrl) return found;
        await wait(100);
      }
      throw new Error("Chromium did not create a viewer page.");
    })();

    page = new CdpClient(browserTarget.webSocketDebuggerUrl);
    await page.connect();
    await page.send("Network.enable");
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: viewportSize.width,
      height: viewportSize.height,
      deviceScaleFactor: 1,
      mobile: viewport === "mobile",
    });
    await page.send("Network.setCookies", { cookies });

    page.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
      let blockReason = "";
      const method = String(request.method || "").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        blockedRequests.push("write");
        blockReason = "BlockedByClient";
      } else if (resourceType === "Document" && new URL(request.url).origin !== target.origin) {
        blockedRequests.push("external-navigation");
        blockReason = "BlockedByClient";
      }
      const action = blockReason
        ? page.send("Fetch.failRequest", { requestId, errorReason: blockReason })
        : page.send("Fetch.continueRequest", { requestId });
      void action.catch(() => {});
    });
    await page.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await page.send("Page.navigate", { url: target.url });

    let pageState;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      pageState = await evaluate(page, `(() => ({
        pathname: location.pathname,
        origin: location.origin,
        ready: document.readyState === "complete",
        authenticated: Boolean(document.querySelector('[data-authenticated-page-shell="true"]')),
        login: location.pathname === "/login" || Boolean(document.querySelector('[data-testid="button-login"]')),
      }))()`);
      if (pageState.login || (pageState.ready && pageState.authenticated)) break;
      await wait(200);
    }

    if (
      !pageState ||
      pageState.origin !== target.origin ||
      pageState.pathname !== target.pathname ||
      pageState.login ||
      !pageState.authenticated
    ) {
      throw new Error("The local session is absent or expired, or the page did not stay on the approved Development route.");
    }
    await wait(settleMs);
    if (blockedRequests.length > 0) {
      throw new Error("The page attempted a write or external navigation; capture was stopped before saving an image.");
    }

    const screenshot = await page.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    });
    assertPrivateOutputDirectory(outputDir);
    const filePath = join(outputDir, `capture-${Date.now()}-${process.pid}.png`);
    writeFileSync(filePath, Buffer.from(screenshot.data, "base64"), { mode: 0o600, flag: "wx" });
    return filePath;
  } finally {
    await page?.close();
    await browserCdp?.close();
    await stopBrowser(browser);
    rmSync(profileDir, { recursive: true, force: true });
  }
}

export function cleanupCaptures(outputDir = VIEWER_OUTPUT_DIR) {
  if (!existsSync(outputDir)) return 0;
  const info = lstatSync(outputDir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("The private screenshot directory must be a real directory.");
  }
  let removed = 0;
  for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
    if (!/^capture-\d+-\d+\.png$/.test(entry.name) || !entry.isFile()) continue;
    unlinkSync(join(outputDir, entry.name));
    removed += 1;
  }
  if (readdirSync(outputDir).length === 0) rmdirSync(outputDir);
  return removed;
}

function parseArguments(args) {
  const options = { route: "/dashboard", viewport: "desktop", cleanup: false };
  const forwardedArgs = args[0] === "--" ? args.slice(1) : args;
  for (let index = 0; index < forwardedArgs.length; index += 1) {
    const arg = forwardedArgs[index];
    if (arg === "--cleanup") options.cleanup = true;
    else if (arg === "--path" && forwardedArgs[index + 1]) options.route = forwardedArgs[++index];
    else if (arg === "--viewport" && forwardedArgs[index + 1]) options.viewport = forwardedArgs[++index];
    else throw new Error("Use --path /dashboard --viewport desktop, or --cleanup.");
  }
  return options;
}

export async function runViewerCli(args = process.argv.slice(2)) {
  try {
    const options = parseArguments(args);
    if (options.cleanup) {
      const removed = cleanupCaptures();
      console.log(`Removed ${removed} temporary screenshot(s).`);
      return;
    }
    const filePath = await captureAuthenticatedPage(options);
    console.log(`Temporary screenshot ready: ${relative(PROJECT_ROOT, filePath)}`);
  } catch (error) {
    console.error(`Agent UI Viewer: ${error instanceof Error ? error.message : "Capture failed."}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  await runViewerCli();
}
