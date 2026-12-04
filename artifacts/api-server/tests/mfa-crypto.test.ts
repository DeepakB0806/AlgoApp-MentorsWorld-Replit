import assert from "node:assert/strict";
import test from "node:test";

test("TOTP secrets are authenticated-encrypted and can be upgraded from legacy plaintext", async () => {
  process.env.SESSION_SECRET ||= "test-only-mfa-encryption-key";
  const {
    decryptTotpSecret,
    encryptTotpSecret,
    generateRecoveryCodes,
    hashRecoveryCodes,
  } = await import("../src/replit_integrations/auth/mfa");

  const plaintext = "JBSWY3DPEHPK3PXP";
  const encrypted = encryptTotpSecret(plaintext);
  assert.notEqual(encrypted, plaintext);
  assert.match(encrypted, /^mwenc:v1:/);
  assert.deepEqual(decryptTotpSecret(encrypted), { secret: plaintext, needsEncryption: false });
  assert.deepEqual(decryptTotpSecret(plaintext), { secret: plaintext, needsEncryption: true });

  const parts = encrypted.split(":");
  parts[3] = `${parts[3][0] === "A" ? "B" : "A"}${parts[3].slice(1)}`;
  const tampered = parts.join(":");
  assert.throws(() => decryptTotpSecret(tampered));

  const recoveryCodes = generateRecoveryCodes();
  assert.equal(recoveryCodes.length, 8);
  assert.equal(new Set(recoveryCodes).size, 8);
  assert.ok(recoveryCodes.every((code) => /^[A-F0-9]{4}(?:-[A-F0-9]{4}){3}$/.test(code)));
  const hashes = await hashRecoveryCodes(recoveryCodes);
  assert.equal(hashes.length, recoveryCodes.length);
  assert.ok(hashes.every((hash, index) => hash !== recoveryCodes[index]));
});
