import express, { type Express, type Request, type RequestHandler } from "express";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { requireSuperAdmin } from "./helpers";

export const AGENT_UI_CAPTURE_PATH = "/api/agent-ui-viewer/captures";
export const AGENT_UI_CAPTURE_DIRECTORY = ".local/agent-ui-viewer";
export const AGENT_UI_CAPTURE_MAX_BYTES = 4 * 1024 * 1024;
export const AGENT_UI_CAPTURE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const MAX_IMAGE_DIMENSION = 6000;
const MAX_IMAGE_PIXELS = 20_000_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from("IEND");
const CAPTURE_NAME = /^capture-(\d+)-(\d+)\.png$/;

interface AgentUiCaptureRequest extends Request {
  teamUser?: { id: string; role: string };
}

interface AgentUiCaptureOptions {
  workspaceRoot?: string;
  environment?: () => string | undefined;
  now?: () => number;
  cleanupIntervalMs?: number;
}

function findWorkspaceRoot(startDirectory = process.cwd()): string {
  let current = resolve(startDirectory);
  while (true) {
    if (existsSync(join(current, "pnpm-workspace.yaml"))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error("Could not locate the workspace root.");
    current = parent;
  }
}

function getRequestHost(req: Request): string {
  const forwardedHost = req.get("x-forwarded-host")?.split(",")[0]?.trim();
  return (forwardedHost || req.get("host") || "").toLowerCase();
}

function isAllowedDevelopmentHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "[::1]"
    || normalized === "replit.dev"
    || normalized.endsWith(".replit.dev");
}

export function isAllowedDevelopmentCaptureRequest(
  req: Request,
  environment = process.env.NODE_ENV,
): boolean {
  if (environment !== "development") return false;
  const originHeader = req.get("origin");
  const requestHost = getRequestHost(req);
  if (!originHeader || !requestHost) return false;

  try {
    const origin = new URL(originHeader);
    if (origin.origin !== originHeader || origin.host.toLowerCase() !== requestHost) return false;
    if (!isAllowedDevelopmentHostname(origin.hostname)) return false;
    if (origin.protocol === "https:") return origin.hostname === "replit.dev" || origin.hostname.endsWith(".replit.dev");
    return origin.protocol === "http:"
      && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  } catch {
    return false;
  }
}

export function isValidAgentUiPng(image: Buffer): boolean {
  if (!Buffer.isBuffer(image) || image.length < 45 || image.length > AGENT_UI_CAPTURE_MAX_BYTES) return false;
  if (!image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  if (image.readUInt32BE(8) !== 13 || image.subarray(12, 16).toString("ascii") !== "IHDR") return false;
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (
    width < 1 || height < 1 ||
    width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  ) return false;
  return image.subarray(image.length - 8, image.length - 4).equals(PNG_IEND);
}

function ensurePrivateCaptureDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("The private screenshot directory must be a real directory.");
  }
  chmodSync(directory, 0o700);
}

export function cleanupExpiredAgentUiCaptures(
  directory: string,
  now = Date.now(),
): number {
  if (!existsSync(directory)) return 0;
  const directoryInfo = lstatSync(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new Error("The private screenshot directory must be a real directory.");
  }

  let removed = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const match = CAPTURE_NAME.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const capturedAt = Number(match[1]);
    if (!Number.isSafeInteger(capturedAt) || now - capturedAt < AGENT_UI_CAPTURE_MAX_AGE_MS) continue;
    unlinkSync(join(directory, entry.name));
    removed += 1;
  }
  return removed;
}

function createCaptureName(directory: string, now: number): string {
  let timestamp = now;
  let candidate = `capture-${timestamp}-${process.pid}.png`;
  while (existsSync(join(directory, candidate))) {
    timestamp += 1;
    candidate = `capture-${timestamp}-${process.pid}.png`;
  }
  return candidate;
}

const requireSuperAdminRoute: RequestHandler = (req, res, next) => {
  if (!requireSuperAdmin(req, res)) return;
  next();
};

export function registerAgentUiViewerRoutes(
  app: Express,
  options: AgentUiCaptureOptions = {},
): void {
  const workspaceRoot = options.workspaceRoot ?? findWorkspaceRoot();
  const captureDirectory = join(workspaceRoot, AGENT_UI_CAPTURE_DIRECTORY);
  const environment = options.environment ?? (() => process.env.NODE_ENV);
  const now = options.now ?? Date.now;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS;
  const parsePng = express.raw({ type: "image/png", limit: AGENT_UI_CAPTURE_MAX_BYTES });

  const developmentOnly: RequestHandler = (req, res, next) => {
    if (!isAllowedDevelopmentCaptureRequest(req, environment())) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  };

  const parseImage: RequestHandler = (req, res, next) => {
    parsePng(req, res, (error?: unknown) => {
      if (!error) {
        next();
        return;
      }
      const status = Number((error as { status?: unknown }).status);
      if (status === 413) {
        res.status(413).json({ error: "Screenshot exceeds the 4 MB limit." });
        return;
      }
      res.status(400).json({ error: "Screenshot upload was not valid." });
    });
  };

  app.post(
    AGENT_UI_CAPTURE_PATH,
    developmentOnly,
    requireSuperAdminRoute,
    parseImage,
    (req: AgentUiCaptureRequest, res) => {
      if (req.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/png") {
        res.status(415).json({ error: "Only PNG screenshots are accepted." });
        return;
      }
      const image = req.body;
      if (!Buffer.isBuffer(image) || !isValidAgentUiPng(image)) {
        res.status(400).json({ error: "Screenshot is not a valid PNG image." });
        return;
      }

      try {
        cleanupExpiredAgentUiCaptures(captureDirectory, now());
        ensurePrivateCaptureDirectory(captureDirectory);
        const captureId = createCaptureName(captureDirectory, now());
        const filePath = join(captureDirectory, captureId);
        writeFileSync(filePath, image, { mode: 0o600, flag: "wx" });
        res.status(201).json({ captureId, message: "Dashboard screenshot saved privately for the Agent." });
      } catch {
        res.status(500).json({ error: "The private screenshot could not be saved." });
      }
    },
  );

  try {
    cleanupExpiredAgentUiCaptures(captureDirectory, now());
  } catch {
    console.error("[Agent UI Viewer] Private capture cleanup could not run.");
  }

  if (cleanupIntervalMs > 0) {
    const cleanupTimer = setInterval(() => {
      try {
        cleanupExpiredAgentUiCaptures(captureDirectory, now());
      } catch {
        console.error("[Agent UI Viewer] Private capture cleanup could not run.");
      }
    }, cleanupIntervalMs);
    cleanupTimer.unref?.();
  }
}
