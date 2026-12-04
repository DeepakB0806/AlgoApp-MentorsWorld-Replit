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
  const [{ db, pool }, { users, authAuditEvents, authMfaBackupCodes }] = await Promise.all([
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
    await assert.rejects(
      consumeBackupCode(userId, recoveryCode, JSON.stringify([recoveryHash]), "x".repeat(46)),
      (error: unknown) => error instanceof Error,
      "an audit database error must abort the backup-code consumption transaction",
    );
    const afterAuditFailure = await db.select()
      .from(authMfaBackupCodes)
      .where(eq(authMfaBackupCodes.userId, userId));
    const failedAttemptCode = afterAuditFailure.find((record) => record.codeHash === recoveryHash);
    assert.equal(failedAttemptCode?.usedAt, null, "failed audit writes must not consume a code");

    const firstUse = await consumeBackupCode(userId, recoveryCode, JSON.stringify([recoveryHash]));
    assert.deepEqual(firstUse, { valid: true, remaining: 0 });

    const replay = await consumeBackupCode(userId, recoveryCode, JSON.stringify([]));
    assert.deepEqual(replay, { valid: false, remaining: 0 });
    const auditEvents = await db.select()
      .from(authAuditEvents)
      .where(eq(authAuditEvents.subjectUserId, userId));
    assert.equal(auditEvents.filter((event) => event.outcome === "success").length, 2);
    assert.equal(auditEvents.filter((event) => event.outcome === "failure").length, 1);
    assert.equal(JSON.stringify(auditEvents).includes(recoveryCode), false, "raw recovery codes must never be audited");
  } finally {
    await db.delete(authAuditEvents).where(eq(authAuditEvents.subjectUserId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await pool.end();
  }
});
