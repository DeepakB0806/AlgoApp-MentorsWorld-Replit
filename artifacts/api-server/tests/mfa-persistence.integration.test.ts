import assert from "node:assert/strict";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import test from "node:test";
import { eq } from "drizzle-orm";

const enabled = process.env.MFA_DB_INTEGRATION === "1" && process.env.NODE_ENV === "development";

test("Development MFA persistence throttles attempts and consumes recovery codes once", {
  skip: !enabled ? "Set MFA_DB_INTEGRATION=1 in Development to run disposable database fixtures" : false,
}, async () => {
  process.env.SESSION_SECRET ||= "test-only-mfa-persistence-key";
  const [{ db, pool }, { users }] = await Promise.all([
    import("../src/db"),
    import("../src/models/auth"),
  ]);
  const {
    backfillLegacyBackupCodes,
    clearMfaAttempts,
    consumeBackupCode,
    persistBackupCodeHashes,
    reserveMfaAttempt,
  } = await import("../src/replit_integrations/auth/mfa");
  const userId = crypto.randomUUID();
  const email = `mfa-test-${userId}@example.invalid`;
  const recoveryCode = "ABCD-1234-EF56-7890";
  const recoveryHash = await bcrypt.hash(recoveryCode.replace(/-/g, ""), 4);
  const legacyCode = "FACE-B00C-12AB-34CD";
  const legacyHash = await bcrypt.hash(legacyCode.replace(/-/g, ""), 4);

  try {
    await db.insert(users).values({
      id: userId,
      email,
      role: "customer",
      isActive: true,
      totpEnabled: true,
      totpVerified: true,
      backupCodes: JSON.stringify([legacyHash]),
    });

    const allowedAttempts = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      allowedAttempts.push(await reserveMfaAttempt(userId, "test_login"));
    }
    assert.deepEqual(allowedAttempts, [true, true, true, true, false]);
    assert.equal(await reserveMfaAttempt(userId, "test_login"), false);
    await clearMfaAttempts(userId, "test_login");
    assert.equal(await reserveMfaAttempt(userId, "test_login"), true);

    const migrated = await backfillLegacyBackupCodes();
    assert.ok(migrated.accounts >= 1);
    assert.ok(migrated.codes >= 1);
    const migratedUse = await consumeBackupCode(userId, legacyCode, JSON.stringify([legacyHash]));
    assert.deepEqual(migratedUse, { valid: true, remaining: 0 });

    await persistBackupCodeHashes(userId, [recoveryHash]);
    const firstUse = await consumeBackupCode(userId, recoveryCode, JSON.stringify([recoveryHash]));
    assert.deepEqual(firstUse, { valid: true, remaining: 0 });

    const replay = await consumeBackupCode(userId, recoveryCode, JSON.stringify([]));
    assert.deepEqual(replay, { valid: false, remaining: 0 });
  } finally {
    await db.delete(users).where(eq(users.id, userId));
    await pool.end();
  }
});
