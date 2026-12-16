import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decryptKeySettingsTransfer,
  encryptKeySettingsTransfer,
  KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH,
} from "../src/lib/key-settings-transfer";
import type { AppKeySettingFormValues } from "../src/lib/key-settings";

const values: AppKeySettingFormValues = {
  RELAY_TARGET_URL: "https://relay.example.test",
  RELAY_SECRET_KEY: "relay-secret-test-value",
  MAILJET_API_KEY: "mailjet-api-test-value",
  MAILJET_SECRET_KEY: "mailjet-secret-test-value",
};
const passphrase = "correct horse battery staple";

test("encrypted Key Settings transfer round-trips without exposing values", async () => {
  const envelope = await encryptKeySettingsTransfer(values, passphrase);
  const file = JSON.stringify(envelope);

  assert.equal(file.includes(values.RELAY_SECRET_KEY), false);
  assert.equal(file.includes(values.MAILJET_API_KEY), false);
  assert.equal(file.includes(passphrase), false);
  assert.deepEqual(await decryptKeySettingsTransfer(file, passphrase), values);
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
    /exactly the four supported/,
  );
});

test("encrypted Key Settings transfer requires a strong passphrase", async () => {
  await assert.rejects(
    encryptKeySettingsTransfer(values, "short"),
    new RegExp(`${KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH} characters`),
  );
});
