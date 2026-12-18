import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decryptKeySettingsTransfer,
  encryptKeySettingsTransfer,
  KEY_SETTINGS_TRANSFER_FORMAT,
  KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH,
} from "../src/lib/key-settings-transfer";
import {
  EMPTY_APP_KEY_SETTINGS,
  type AppKeySettingFormValues,
} from "../src/lib/key-settings";

const values: AppKeySettingFormValues = {
  RELAY_TARGET_URL: "https://relay.example.test",
  RELAY_SECRET_KEY: "relay-secret-test-value",
  MAILJET_API_KEY: "mailjet-api-test-value",
  MAILJET_SECRET_KEY: "mailjet-secret-test-value",
  RELAY_PUBLIC_IP: "143.110.241.187",
};
const passphrase = "correct horse battery staple";

test("encrypted Key Settings transfer round-trips without exposing values", async () => {
  const envelope = await encryptKeySettingsTransfer(values, passphrase);
  const file = JSON.stringify(envelope);

  assert.equal(file.includes(values.RELAY_SECRET_KEY), false);
  assert.equal(file.includes(values.MAILJET_API_KEY), false);
  assert.equal(file.includes(values.RELAY_PUBLIC_IP), false);
  assert.equal(file.includes(passphrase), false);
  assert.deepEqual(await decryptKeySettingsTransfer(file, passphrase), values);
});

test("encrypted Key Settings transfer imports older files without a Relay Public IP", async () => {
  const legacyValues = Object.fromEntries(
    Object.entries(values).filter(([name]) => name !== "RELAY_PUBLIC_IP"),
  );
  const encoder = new TextEncoder();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const material = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const key = await globalThis.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: 310_000,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: encoder.encode("mentorsworld-key-settings-transfer-v1"),
    },
    key,
    encoder.encode(JSON.stringify(legacyValues)),
  );
  const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const legacyFile = JSON.stringify({
    format: KEY_SETTINGS_TRANSFER_FORMAT,
    version: 1,
    cipher: "AES-256-GCM",
    kdf: "PBKDF2-SHA-256",
    iterations: 310_000,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
  });

  assert.deepEqual(await decryptKeySettingsTransfer(legacyFile, passphrase), {
    ...EMPTY_APP_KEY_SETTINGS,
    ...legacyValues,
  });
});

test("encrypted Key Settings transfer rejects the wrong passphrase", async () => {
  const envelope = await encryptKeySettingsTransfer(values, passphrase);
  await assert.rejects(
    decryptKeySettingsTransfer(JSON.stringify(envelope), "wrong transfer passphrase"),
    /Could not decrypt/,
  );
});

test("encrypted Key Settings transfer rejects tampering and unsupported keys", async () => {
  const envelope = await encryptKeySettingsTransfer(values, passphrase);
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -4)}AAAA` };
  await assert.rejects(decryptKeySettingsTransfer(JSON.stringify(tampered), passphrase));

  await assert.rejects(
    encryptKeySettingsTransfer({ ...values, UNKNOWN_KEY: "not-allowed" } as AppKeySettingFormValues, passphrase),
    /exactly all supported/,
  );
});

test("encrypted Key Settings transfer requires a strong passphrase", async () => {
  await assert.rejects(
    encryptKeySettingsTransfer(values, "short"),
    new RegExp(`${KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH} characters`),
  );
});
