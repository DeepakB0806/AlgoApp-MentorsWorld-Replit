import crypto from "crypto";
import type { IStorage } from "./storage";

export const APP_MANAGED_KEY_NAMES = [
  "RELAY_SECRET_KEY",
  "MAILJET_API_KEY",
  "MAILJET_SECRET_KEY",
  "RELAY_TARGET_URL",
  "RELAY_PUBLIC_IP",
] as const;

export type AppManagedKeyName = (typeof APP_MANAGED_KEY_NAMES)[number];
export type AppManagedKeySource = "key_settings" | "missing" | "invalid";
export type AppManagedKeyReadResult =
  | { source: "key_settings"; value: string }
  | { source: "missing" | "invalid" };

const STARTUP_ENV_KEY_NAMES = APP_MANAGED_KEY_NAMES.filter(
  (keyName) => keyName !== "RELAY_PUBLIC_IP",
);

export interface AppManagedKeyStatus {
  configured: boolean;
  source: AppManagedKeySource;
}

const SETTING_PREFIX = "key_settings:";
const ENVELOPE_PREFIX = "mwks:v1:";

export function appManagedKeySettingName(keyName: AppManagedKeyName): string {
  return `${SETTING_PREFIX}${keyName}`;
}

export function isAppManagedKeySettingName(key: string): boolean {
  return key.startsWith(SETTING_PREFIX);
}

function getEncryptionKey(keyName: AppManagedKeyName): Buffer {
  const sessionSecret = process.env.SESSION_SECRET;
  if (!sessionSecret) {
    throw new Error("SESSION_SECRET is required to encrypt Key Settings");
  }
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      sessionSecret,
      "mentorsworld-key-settings-v1",
      `app_settings.${keyName}`,
      32,
    ),
  );
}

export function encryptAppManagedKey(keyName: AppManagedKeyName, value: string): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(keyName), nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [
    ENVELOPE_PREFIX.slice(0, -1),
    nonce.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

export function decryptAppManagedKey(keyName: AppManagedKeyName, value: string): string {
  if (!value.startsWith(ENVELOPE_PREFIX)) {
    throw new Error("Stored Key Setting has an unsupported encrypted format");
  }

  const parts = value.slice(ENVELOPE_PREFIX.length).split(":");
  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new Error("Stored Key Setting has an invalid encrypted format");
  }

  const [noncePart, tagPart, ciphertextPart] = parts;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(keyName),
    Buffer.from(noncePart, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export async function readAppManagedKey(
  storage: IStorage,
  keyName: AppManagedKeyName,
): Promise<AppManagedKeyReadResult> {
  const stored = await storage.getKeySetting(keyName);
  if (!stored?.encryptedValue) return { source: "missing" };

  try {
    return {
      source: "key_settings",
      value: decryptAppManagedKey(keyName, stored.encryptedValue),
    };
  } catch {
    return { source: "invalid" };
  }
}

export async function saveAppManagedKeys(
  storage: IStorage,
  values: Partial<Record<AppManagedKeyName, string>>,
): Promise<void> {
  for (const keyName of APP_MANAGED_KEY_NAMES) {
    const value = values[keyName];
    if (typeof value !== "string" || value.trim() === "") continue;
    await storage.setKeySetting(keyName, encryptAppManagedKey(keyName, value.trim()));
  }
}

export async function getAppManagedKeyStatuses(
  storage: IStorage,
): Promise<Record<AppManagedKeyName, AppManagedKeyStatus>> {
  const statuses = {} as Record<AppManagedKeyName, AppManagedKeyStatus>;

  for (const keyName of APP_MANAGED_KEY_NAMES) {
    const setting = await readAppManagedKey(storage, keyName);
    statuses[keyName] = setting.source === "key_settings"
      ? { configured: true, source: "key_settings" }
      : { configured: false, source: setting.source };
  }

  return statuses;
}

export async function loadAppManagedKeysIntoEnvironment(
  storage: IStorage,
): Promise<{
  loadedKeys: AppManagedKeyName[];
  invalidKeys: AppManagedKeyName[];
  missingKeys: AppManagedKeyName[];
}> {
  const loadedKeys: AppManagedKeyName[] = [];
  const invalidKeys: AppManagedKeyName[] = [];
  const missingKeys: AppManagedKeyName[] = [];

  // Clear every same-named project secret before any database reads can fail.
  for (const keyName of APP_MANAGED_KEY_NAMES) delete process.env[keyName];

  for (const keyName of STARTUP_ENV_KEY_NAMES) {
    const setting = await readAppManagedKey(storage, keyName);
    if (setting.source !== "key_settings") {
      if (setting.source === "invalid") invalidKeys.push(keyName);
      else missingKeys.push(keyName);
      continue;
    }
    try {
      process.env[keyName] = setting.value;
      loadedKeys.push(keyName);
    } catch {
      invalidKeys.push(keyName);
    }
  }

  return { loadedKeys, invalidKeys, missingKeys };
}
