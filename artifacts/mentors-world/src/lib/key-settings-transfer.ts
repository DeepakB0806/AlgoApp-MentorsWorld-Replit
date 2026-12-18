import {
  APP_KEY_SETTING_NAMES,
  EMPTY_APP_KEY_SETTINGS,
  type AppKeySettingFormValues,
} from "./key-settings";

export const KEY_SETTINGS_TRANSFER_FORMAT = "mentorsworld-key-settings";
export const KEY_SETTINGS_TRANSFER_VERSION = 2;
const LEGACY_KEY_SETTINGS_TRANSFER_VERSION = 1;
export const KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH = 12;
export const KEY_SETTINGS_TRANSFER_MAX_FILE_LENGTH = 32 * 1024;

const PBKDF2_ITERATIONS = 310_000;
const TRANSFER_CIPHER = "AES-256-GCM";
const TRANSFER_KDF = "PBKDF2-SHA-256";
const TRANSFER_CONTEXT = "mentorsworld-key-settings-transfer-v1";
const encoder = new TextEncoder();

export interface EncryptedKeySettingsTransfer {
  format: typeof KEY_SETTINGS_TRANSFER_FORMAT;
  version: typeof KEY_SETTINGS_TRANSFER_VERSION;
  cipher: typeof TRANSFER_CIPHER;
  kdf: typeof TRANSFER_KDF;
  iterations: typeof PBKDF2_ITERATIONS;
  salt: string;
  iv: string;
  ciphertext: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateKeySettingsValues(
  value: unknown,
  allowLegacyWithoutRelayPublicIp = false,
): AppKeySettingFormValues {
  if (!isRecord(value)) {
    throw new Error("Transfer file does not contain a Key Settings object.");
  }

  const keys = Object.keys(value);
  const allowedKeys = new Set<string>(APP_KEY_SETTING_NAMES);
  const legacyNames = APP_KEY_SETTING_NAMES.filter((name) => name !== "RELAY_PUBLIC_IP");
  const currentShape = keys.length === APP_KEY_SETTING_NAMES.length &&
    keys.every((key) => allowedKeys.has(key));
  const legacyShape = allowLegacyWithoutRelayPublicIp &&
    keys.length === legacyNames.length &&
    keys.every((key) => legacyNames.includes(key as typeof legacyNames[number]));
  if (!currentShape && !legacyShape) {
    throw new Error("Transfer file must contain exactly all supported Key Settings.");
  }

  const normalized: AppKeySettingFormValues = { ...EMPTY_APP_KEY_SETTINGS };
  for (const name of APP_KEY_SETTING_NAMES) {
    const settingValue = value[name];
    if (name === "RELAY_PUBLIC_IP" && settingValue === undefined && legacyShape) continue;
    if (typeof settingValue !== "string" || settingValue.trim() === "" || settingValue.length > 4096) {
      throw new Error(`Transfer file contains an invalid value for ${name}.`);
    }
    normalized[name] = settingValue;
  }
  return normalized;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer as ArrayBuffer;
}

async function deriveTransferKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure browser encryption is unavailable in this browser.");
  }
  const material = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: toArrayBuffer(salt),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function validatePassphrase(passphrase: string): void {
  if (passphrase.length < KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH) {
    throw new Error(`Use a transfer passphrase with at least ${KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH} characters.`);
  }
}

export async function encryptKeySettingsTransfer(
  values: AppKeySettingFormValues,
  passphrase: string,
): Promise<EncryptedKeySettingsTransfer> {
  validatePassphrase(passphrase);
  const safeValues = validateKeySettingsValues(values);
  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure browser encryption is unavailable in this browser.");
  }

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveTransferKey(passphrase, salt);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: encoder.encode(TRANSFER_CONTEXT),
    },
    key,
    encoder.encode(JSON.stringify(safeValues)),
  );

  return {
    format: KEY_SETTINGS_TRANSFER_FORMAT,
    version: KEY_SETTINGS_TRANSFER_VERSION,
    cipher: TRANSFER_CIPHER,
    kdf: TRANSFER_KDF,
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

export async function decryptKeySettingsTransfer(
  fileText: string,
  passphrase: string,
): Promise<AppKeySettingFormValues> {
  validatePassphrase(passphrase);
  if (fileText.length > KEY_SETTINGS_TRANSFER_MAX_FILE_LENGTH) {
    throw new Error("Transfer file is too large.");
  }

  let candidate: unknown;
  try {
    candidate = JSON.parse(fileText);
  } catch {
    throw new Error("Transfer file is not valid JSON.");
  }

  if (
    !isRecord(candidate) ||
    candidate.format !== KEY_SETTINGS_TRANSFER_FORMAT ||
    (candidate.version !== KEY_SETTINGS_TRANSFER_VERSION &&
      candidate.version !== LEGACY_KEY_SETTINGS_TRANSFER_VERSION) ||
    candidate.cipher !== TRANSFER_CIPHER ||
    candidate.kdf !== TRANSFER_KDF ||
    candidate.iterations !== PBKDF2_ITERATIONS ||
    typeof candidate.salt !== "string" ||
    typeof candidate.iv !== "string" ||
    typeof candidate.ciphertext !== "string"
  ) {
    throw new Error("Transfer file has an unsupported format.");
  }

  try {
    const salt = base64ToBytes(candidate.salt);
    const iv = base64ToBytes(candidate.iv);
    const ciphertext = base64ToBytes(candidate.ciphertext);
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16 || ciphertext.length > 24 * 1024) {
      throw new Error("Invalid transfer payload size.");
    }
    const key = await deriveTransferKey(passphrase, salt);
    const plaintext = await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: encoder.encode(TRANSFER_CONTEXT),
      },
      key,
      toArrayBuffer(ciphertext),
    );
    const values = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
    return validateKeySettingsValues(
      values,
      candidate.version === LEGACY_KEY_SETTINGS_TRANSFER_VERSION,
    );
  } catch {
    throw new Error("Could not decrypt this transfer. Check the file and passphrase.");
  }
}
