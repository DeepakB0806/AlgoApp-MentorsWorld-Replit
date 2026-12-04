import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { and, desc, eq, isNull } from "drizzle-orm";
import { authAuditPruningEnabled, trustedIpAddress } from "../src/replit_integrations/auth/audit-policy";

test("authentication audit trusts only the resolved request IP and gates Production pruning", () => {
  const requestWithSpoofedForwardingHeader = {
    ip: "203.0.113.10",
    headers: { "x-forwarded-for": "198.51.100.77" },
  };
  assert.equal(trustedIpAddress(requestWithSpoofedForwardingHeader), "203.0.113.10");
  assert.equal(trustedIpAddress({ ip: "not-an-ip" }), null);
  assert.equal(authAuditPruningEnabled("development", undefined), true);
  assert.equal(authAuditPruningEnabled("production", undefined), false);
  assert.equal(authAuditPruningEnabled("production", "true"), true);
});

const enabled =
  process.env.AUTH_AUDIT_DB_INTEGRATION === "1" &&
  process.env.NODE_ENV === "development" &&
  Boolean(process.env.DATABASE_URL);

test("Development auth audit enforces caps, retention, and visible write failures", {
  skip: !enabled ? "Set AUTH_AUDIT_DB_INTEGRATION=1 in Development for disposable audit fixtures" : false,
}, async () => {
  const [{ db, pool }, models, { recordAuthAuditEvent, recordMfaRecoveryEvent }, { storage }] =
    await Promise.all([
      import("../src/db"),
      import("../src/models/auth"),
      import("../src/replit_integrations/auth/audit"),
      import("../src/storage"),
    ]);

  const userId = crypto.randomUUID();
  const email = `auth-audit-${userId}@example.invalid`;
  const start = Date.UTC(2098, 0, 1);

  try {
    await db.insert(models.users).values({
      id: userId,
      email,
      role: "customer",
      isActive: true,
    });

    for (const category of models.AUTH_AUDIT_EVENT_CATEGORIES) {
      for (let sequence = 0; sequence < 12; sequence += 1) {
        await recordAuthAuditEvent({
          subjectUserId: userId,
          eventCategory: category,
          eventType: `test_${category}`,
          outcome: "success",
          authMethod: "integration_test",
          occurredAt: new Date(start + sequence * 1000),
          reasonCode: `sequence_${sequence}`,
        });
      }
      const rows = await db.select()
        .from(models.authAuditEvents)
        .where(and(
          eq(models.authAuditEvents.subjectUserId, userId),
          eq(models.authAuditEvents.eventCategory, category),
        ))
        .orderBy(desc(models.authAuditEvents.occurredAt), desc(models.authAuditEvents.id));
      assert.equal(rows.length, 10, `${category} should retain exactly ten events`);
      assert.deepEqual(
        rows.map((row) => row.reasonCode),
        Array.from({ length: 10 }, (_, index) => `sequence_${11 - index}`),
      );
      assert.equal("email" in rows[0], false);
      assert.equal("password" in rows[0], false);
      assert.equal("code" in rows[0], false);
    }

    const concurrentWrites = Array.from({ length: 20 }, (_, sequence) =>
      recordAuthAuditEvent({
        subjectUserId: userId,
        eventCategory: "account_status",
        eventType: "test_concurrent_status",
        outcome: "success",
        authMethod: "integration_test",
        occurredAt: new Date(start + 100_000 + sequence * 1000),
      })
    );
    await Promise.all(concurrentWrites);
    const concurrentRows = await db.select({ id: models.authAuditEvents.id })
      .from(models.authAuditEvents)
      .where(and(
        eq(models.authAuditEvents.subjectUserId, userId),
        eq(models.authAuditEvents.eventCategory, "account_status"),
      ));
    assert.equal(concurrentRows.length, 10, "concurrent writes must not exceed the cap");

    for (let sequence = 0; sequence < 12; sequence += 1) {
      await recordMfaRecoveryEvent({
        actorUserId: userId,
        targetUserId: userId,
        action: "test_recovery",
        reasonCode: `sequence_${sequence}`,
        occurredAt: new Date(start + sequence * 1000),
        ipAddress: "203.0.113.10",
      });
    }
    const recoveryRows = await db.select()
      .from(models.authMfaRecoveryEvents)
      .where(and(
        eq(models.authMfaRecoveryEvents.targetUserId, userId),
        eq(models.authMfaRecoveryEvents.action, "test_recovery"),
      ))
      .orderBy(desc(models.authMfaRecoveryEvents.occurredAt), desc(models.authMfaRecoveryEvents.id));
    assert.equal(recoveryRows.length, 10, "recovery events should cap per target and action");

    const oldAt = new Date(Date.now() - 366 * 86400_000);
    const ipExpiryAt = new Date(Date.now() - 91 * 86400_000);
    await db.insert(models.authAuditEvents).values([
      {
        subjectUserId: userId,
        eventCategory: "password_lifecycle",
        eventType: "test_expired_event",
        outcome: "success",
        occurredAt: oldAt,
        ipAddress: "203.0.113.11",
      },
      {
        subjectUserId: userId,
        eventCategory: "password_lifecycle",
        eventType: "test_ip_expiry",
        outcome: "success",
        occurredAt: ipExpiryAt,
        ipAddress: "203.0.113.12",
      },
    ]);
    await db.insert(models.authMfaRecoveryEvents).values([
      {
        actorUserId: userId,
        targetUserId: userId,
        action: "test_expired",
        reasonCode: "test",
        occurredAt: oldAt,
        ipAddress: "203.0.113.13",
      },
      {
        actorUserId: userId,
        targetUserId: userId,
        action: "test_ip_expiry",
        reasonCode: "test",
        occurredAt: ipExpiryAt,
        ipAddress: "203.0.113.14",
      },
    ]);

    assert.equal(await storage.deleteAuthAuditEventsOlderThan(365, userId), 1);
    assert.equal(await storage.deleteAuthMfaRecoveryEventsOlderThan(365, userId), 1);
    assert.equal(await storage.clearAuthAuditIpsOlderThan(90, userId), 2);
    const ipExpiredAudit = await db.select({ ipAddress: models.authAuditEvents.ipAddress })
      .from(models.authAuditEvents)
      .where(and(
        eq(models.authAuditEvents.subjectUserId, userId),
        eq(models.authAuditEvents.eventType, "test_ip_expiry"),
      ));
    const ipExpiredRecovery = await db.select({ ipAddress: models.authMfaRecoveryEvents.ipAddress })
      .from(models.authMfaRecoveryEvents)
      .where(and(
        eq(models.authMfaRecoveryEvents.targetUserId, userId),
        eq(models.authMfaRecoveryEvents.action, "test_ip_expiry"),
      ));
    assert.equal(ipExpiredAudit[0]?.ipAddress, null);
    assert.equal(ipExpiredRecovery[0]?.ipAddress, null);

    await assert.rejects(recordAuthAuditEvent({
      subjectUserId: crypto.randomUUID(),
      eventCategory: "login_attempt",
      eventType: "test_invalid_foreign_key",
      outcome: "failure",
      authMethod: "integration_test",
    }), "audit database write errors must propagate to callers");

    await assert.rejects(db.transaction(async (tx) => {
      const eventTypePrefix = `unknown_${userId.slice(0, 16)}`;
      for (let sequence = 0; sequence < 12; sequence += 1) {
        await recordAuthAuditEvent({
          subjectUserId: null,
          eventCategory: "login_attempt",
          eventType: eventTypePrefix,
          outcome: "failure",
          authMethod: "local_password",
          occurredAt: new Date(start + 500_000 + sequence * 1000),
          reasonCode: "account_not_found",
        }, tx);
      }
      const rows = await tx.select()
        .from(models.authAuditEvents)
        .where(and(
          isNull(models.authAuditEvents.subjectUserId),
          eq(models.authAuditEvents.eventCategory, "login_attempt"),
          eq(models.authAuditEvents.eventType, eventTypePrefix),
        ))
        .orderBy(desc(models.authAuditEvents.occurredAt), desc(models.authAuditEvents.id));
      assert.equal(rows.length, 10, "unknown-account login failures should retain ten globally");
      assert.equal("email" in rows[0], false);
      throw new Error("rollback unknown-account test fixture");
    }), /rollback unknown-account test fixture/);
  } finally {
    await db.delete(models.authAuditEvents).where(and(
      eq(models.authAuditEvents.subjectUserId, userId),
    ));
    await db.delete(models.authMfaRecoveryEvents).where(eq(models.authMfaRecoveryEvents.targetUserId, userId));
    await db.delete(models.users).where(eq(models.users.id, userId));
    await pool.end();
  }
});
