import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import express from "express";
import session from "express-session";
import cookieParser from "cookie-parser";
import passport from "passport";
import speakeasy from "speakeasy";
import test from "node:test";
import { eq, sql } from "drizzle-orm";

const enabled = process.env.MFA_DB_INTEGRATION === "1" && process.env.NODE_ENV === "development";

test("SuperAdmin password, enrollment, TOTP, recovery and logout on isolated temporary tables", {
  skip: !enabled ? "Set MFA_DB_INTEGRATION=1 in Development for temporary-table integration tests" : false,
}, async (t) => {
  process.env.MOCK_EMAIL_DELIVERY = "1";
  const { db, pool } = await import("../src/db");
  const { users, authAuditEvents, authMfaBackupCodes, authMfaRecoveryEvents } = await import("../src/models/auth");
  const { registerAuthRoutes } = await import("../src/replit_integrations/auth/routes");
  const { requireApplicationApiAccess } = await import("../src/routes/api-auth");
  const { isAuthenticated } = await import("../src/replit_integrations/auth/replitAuth");
  let server: Server | undefined;
  try {
    await db.transaction(async (tx) => {
      // Session-local shadows: the real designated account is never selected or changed.
      await tx.execute(sql.raw("CREATE TEMP TABLE users (LIKE public.users INCLUDING ALL) ON COMMIT DROP"));
      for (const name of ["auth_mfa_attempts", "auth_mfa_backup_codes", "auth_mfa_recovery_events", "auth_audit_events"]) {
        await tx.execute(sql.raw(`CREATE TEMP TABLE ${name} (LIKE public.${name} INCLUDING ALL) ON COMMIT DROP`));
      }
      const id = randomUUID();
      const impostorId = randomUUID();
      const memberId = randomUUID();
      const password = randomUUID();
      const passwordHash = await bcrypt.hash(password, 4);
      await tx.insert(users).values([
        { id, email: "webadmin@mentorsworld.org", role: "super_admin", password: passwordHash,
          isActive: true, totpEnabled: false, totpVerified: false },
        { id: impostorId, email: "impostor@example.invalid", role: "super_admin", password: passwordHash,
          isActive: true },
        { id: memberId, email: "audit-member@example.invalid", role: "team_member", password: passwordHash,
          isActive: true, totpEnabled: true, totpVerified: true,
          sessionToken: "member-active-session-token",
          sessionExpires: new Date(Date.now() + 60_000) },
      ]);
      await tx.insert(authAuditEvents).values({
        subjectUserId: memberId,
        actorUserId: memberId,
        eventCategory: "login_attempt",
        eventType: "test_member_login",
        outcome: "success",
        authMethod: "local_password",
        ipAddress: "203.0.113.10",
        reasonCode: "test_event",
      });
      // Pin all route/helper database operations to this one isolated connection.
      t.mock.method(db, "select", tx.select.bind(tx));
      t.mock.method(db, "update", tx.update.bind(tx));
      t.mock.method(db, "insert", tx.insert.bind(tx));
      t.mock.method(db, "transaction", tx.transaction.bind(tx));
      const app = express();
      app.use(express.json());
      app.use(session({ secret: randomUUID(), resave: false, saveUninitialized: false }));
      app.use(cookieParser());
      app.use(passport.initialize());
      registerAuthRoutes(app);
      app.get("/test/protected", isAuthenticated, (_req, res) => res.json({ ok: true }));
      app.post("/test/write", requireApplicationApiAccess, (_req, res) => res.json({ ok: true }));
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server!.once("listening", resolve));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}`;
      const cookies = new Map<string, string>();
      async function request(path: string, body?: object, jar = cookies, method?: string) {
        const response = await fetch(base + path, {
          method: method ?? (body ? "POST" : "GET"), redirect: "manual",
          headers: { "Content-Type": "application/json", Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        for (const header of response.headers.getSetCookie()) {
          const [pair] = header.split(";");
          const index = pair.indexOf("=");
          jar.set(pair.slice(0, index), pair.slice(index + 1));
        }
        return response;
      }
      async function login(inputPassword = password, email = "webadmin@mentorsworld.org") {
        return request("/api/auth/customer/login", { email, password: inputPassword });
      }
      assert.equal((await login("wrong")).status, 401);
      assert.equal((await login(password, "impostor@example.invalid")).status, 401);
      assert.equal((await request("/api/auth/totp/setup")).status, 403);
      const first = await login();
      assert.equal(first.status, 200);
      assert.equal((await first.json()).requiresTotpSetup, true);
      assert.equal((await request("/test/protected")).status, 401);
      assert.equal(cookies.has("team_session") && Boolean(cookies.get("team_session")), false);
      const setup = await request("/api/auth/totp/setup");
      assert.equal(setup.status, 200);
      const enrollment = await setup.json();
      const code = () => speakeasy.totp({ secret: enrollment.secret, encoding: "base32" });
      const completed = await request("/api/auth/totp/verify-setup", { code: code(), userId: impostorId });
      assert.equal(completed.status, 200);
      const result = await completed.json();
      assert.equal(result.user.id, id);
      assert.equal(result.backupCodes.length, 8);
      const enrollmentEvents = await tx.select()
        .from(authAuditEvents)
        .where(eq(authAuditEvents.subjectUserId, id));
      const enrollmentEventTypes = new Set(enrollmentEvents.map((event) => event.eventType));
      assert.ok(enrollmentEventTypes.has("totp_enrollment_qr_viewed"));
      assert.ok(enrollmentEventTypes.has("totp_enrollment_completed"));
      assert.ok(enrollmentEventTypes.has("backup_codes_generated"));
      assert.equal(JSON.stringify(enrollmentEvents).includes(password), false);
      assert.equal(JSON.stringify(enrollmentEvents).includes(enrollment.secret), false);
      assert.equal(JSON.stringify(enrollmentEvents).includes(result.backupCodes[0]), false);
      assert.equal((await request("/test/protected")).status, 200);
      assert.equal((await request("/test/write", {})).status, 200);
      const authUser = await (await request("/api/auth/user")).json();
      assert.equal(authUser.role, "super_admin");
      assert.equal("totpSecret" in authUser, false);
      assert.equal("backupCodes" in authUser, false);
      const auditResponse = await request(`/api/auth/team-members/${memberId}/audit`);
      assert.equal(auditResponse.status, 200);
      const auditHistory = await auditResponse.json();
      assert.equal(auditHistory.target.id, memberId);
      assert.equal(auditHistory.events.length, 1);
      assert.equal(auditHistory.events[0].ipAddress, "203.0.113.10");
      assert.equal("password" in auditHistory.events[0], false);
      assert.equal("secret" in auditHistory.events[0], false);

      assert.equal((await request(`/api/auth/team-members/${id}/mfa-reset`, {
        reasonCode: "user_lost_backup_codes",
        identityVetted: true,
        totpCode: code(),
      })).status, 400, "the SuperAdmin cannot reset their own account");
      const incorrectCode = ["000000", "000001", "000002", "000003"].find((candidate) =>
        !speakeasy.totp.verify({
          secret: enrollment.secret,
          encoding: "base32",
          token: candidate,
          window: 1,
        })
      );
      assert.ok(incorrectCode, "one candidate should be outside the current TOTP window");
      const rejectedStepUp = await request(`/api/auth/team-members/${memberId}/status`, {
        isActive: false,
        reasonCode: "temporary_suspension",
        totpCode: incorrectCode!,
      }, cookies, "PATCH");
      assert.equal(rejectedStepUp.status, 401, "an incorrect SuperAdmin code cannot change account status");
      const [stillActiveBeforeStatusChange] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.equal(stillActiveBeforeStatusChange.isActive, true);
      assert.equal((await request(`/api/auth/team-members/${memberId}/status`, {
        isActive: false,
        reasonCode: "temporary_suspension",
        totpCode: code(),
      }, cookies, "PATCH")).status, 200);
      const [disabledMember] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.equal(disabledMember.reactivatedAt, null, "newly created accounts have no reactivation timestamp");
      assert.equal(disabledMember.sessionToken, null, "disabling revokes the current team session");
      assert.equal((await request(`/api/auth/team-members/${memberId}/status`, {
        isActive: true,
        reasonCode: "review_completed",
        totpCode: code(),
      }, cookies, "PATCH")).status, 200);
      const [reactivatedMember] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.ok(reactivatedMember.reactivatedAt instanceof Date, "inactive-to-active sets the latest reactivation time");
      const reactivatedAt = reactivatedMember.reactivatedAt?.toISOString();
      assert.equal((await request(`/api/auth/team-members/${memberId}/status`, {
        isActive: true,
        reasonCode: "review_completed",
        totpCode: code(),
      }, cookies, "PATCH")).status, 200);
      const [repeatedlyEnabledMember] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.equal(
        repeatedlyEnabledMember.reactivatedAt?.toISOString(),
        reactivatedAt,
        "repeated activation does not refresh the reactivation timestamp",
      );

      const refreshedAudit = await (await request(`/api/auth/team-members/${memberId}/audit?category=account_status`)).json();
      assert.equal(refreshedAudit.events.length, 2, "only actual status transitions are retained");
      assert.equal(
        refreshedAudit.events.filter((event: { eventCategory: string }) => event.eventCategory === "account_status").length,
        2,
      );
      const activeMemberSummary = (await (await request("/api/auth/team-members")).json())
        .find((member: { id: string }) => member.id === memberId);
      assert.equal(activeMemberSummary.lastStatusEvent.eventType, "account_enabled");

      await tx.insert(authMfaBackupCodes).values({
        userId: memberId,
        generationId: randomUUID(),
        codeHash: await bcrypt.hash("OLD-RECOVERY-CODE", 4),
      });
      const resetWithoutVetting = await request(`/api/auth/team-members/${memberId}/mfa-reset`, {
        reasonCode: "user_lost_backup_codes",
        totpCode: code(),
        identityVetted: false,
      });
      assert.equal(resetWithoutVetting.status, 400, "MFA recovery requires an explicit identity-vetting attestation");
      const resetResponse = await request(`/api/auth/team-members/${memberId}/mfa-reset`, {
        reasonCode: "user_lost_backup_codes",
        totpCode: code(),
        identityVetted: true,
      });
      assert.equal(resetResponse.status, 200);
      const resetResult = await resetResponse.json();
      assert.equal(typeof resetResult.notificationSent, "boolean");
      const [recoveredMember] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.equal(recoveredMember.id, memberId);
      assert.equal(recoveredMember.email, "audit-member@example.invalid");
      assert.equal(recoveredMember.role, "team_member");
      assert.equal(recoveredMember.password, passwordHash);
      assert.equal(recoveredMember.isActive, true);
      assert.equal(recoveredMember.archivedAt, null);
      assert.equal(recoveredMember.totpSecret, null);
      assert.equal(recoveredMember.totpVerified, false);
      assert.equal(recoveredMember.sessionToken, null);
      const [revokedCode] = await tx.select().from(authMfaBackupCodes).where(eq(authMfaBackupCodes.userId, memberId));
      assert.ok(revokedCode.revokedAt instanceof Date, "recovery revokes old backup codes");
      const vettedEvents = await tx.select().from(authAuditEvents).where(eq(authAuditEvents.subjectUserId, memberId));
      assert.ok(vettedEvents.some((event) =>
        event.eventType === "mfa_recovery_identity_vetted" &&
        event.outcome === "success" &&
        event.reasonCode === "user_lost_backup_codes" &&
        event.actorUserId === id &&
        Boolean(event.ipAddress)
      ), "the audit event records the attestation, actor, reason, outcome and trusted IP");
      assert.equal(
        (await tx.select().from(authMfaRecoveryEvents).where(eq(authMfaRecoveryEvents.targetUserId, memberId))).length,
        1,
      );
      const memberCookies = new Map<string, string>();
      const memberLogin = await request("/api/auth/team/login", {
        email: "audit-member@example.invalid",
        password,
      }, memberCookies);
      assert.equal((await memberLogin.json()).requiresTotpSetup, true, "recovered account must enroll TOTP at next login");
      const newEnrollment = await (await request("/api/auth/totp/setup", undefined, memberCookies)).json();
      assert.equal("backupCodes" in newEnrollment, false, "recovery codes are not issued before enrollment verifies");
      const newTotpCode = speakeasy.totp({ secret: newEnrollment.secret, encoding: "base32" });
      const enrollmentComplete = await request("/api/auth/totp/verify-setup", { code: newTotpCode }, memberCookies);
      assert.equal(enrollmentComplete.status, 200);
      assert.equal((await enrollmentComplete.json()).backupCodes.length, 8);
      const recoveryAudit = await (await request(`/api/auth/team-members/${memberId}/audit?category=mfa_recovery`)).json();
      assert.ok(recoveryAudit.events.some((event: { eventType: string }) =>
        event.eventType === "mfa_recovery_identity_vetted"
      ), "the recovery category exposes the identity-vetting attestation");
      const recoveredSummary = (await (await request("/api/auth/team-members")).json())
        .find((member: { id: string }) => member.id === memberId);
      assert.equal(recoveredSummary.lastRecoveryEvent.action, "admin_reset");

      const archiveResponse = await request(`/api/auth/team-members/${memberId}/archive`, {
        reasonCode: "user_departed",
        totpCode: code(),
      });
      assert.equal(archiveResponse.status, 200);
      assert.equal(typeof (await archiveResponse.json()).notificationSent, "boolean");
      const [archivedMember] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.ok(archivedMember.archivedAt instanceof Date);
      assert.equal(archivedMember.isActive, false);
      assert.equal(archivedMember.sessionToken, null);
      const normalMembers = await (await request("/api/auth/team-members")).json();
      assert.equal(normalMembers.some((member: { id: string }) => member.id === memberId), false);
      const archivedMembers = await (await request("/api/auth/team-members/archived")).json();
      assert.equal(archivedMembers.some((member: { id: string }) => member.id === memberId), true);
      const archivedLogin = await request("/api/auth/team/login", {
        email: "audit-member@example.invalid",
        password,
      });
      assert.equal(archivedLogin.status, 401, "archived accounts cannot start a login");

      const archivedRecovery = await request(`/api/auth/team-members/${memberId}/mfa-reset`, {
        reasonCode: "user_lost_authenticator",
        totpCode: code(),
        identityVetted: true,
      });
      assert.equal(archivedRecovery.status, 200);
      const [stillArchived] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.ok(stillArchived.archivedAt instanceof Date, "recovery does not restore an archived account");
      assert.equal(stillArchived.isActive, false, "recovery does not reactivate an archived account");

      const restoreResponse = await request(`/api/auth/team-members/${memberId}/restore`, {
        reasonCode: "user_reinstated",
        totpCode: code(),
      });
      assert.equal(restoreResponse.status, 200);
      const restored = await restoreResponse.json();
      assert.equal(restored.user.isActive, false, "restoring the archive does not reactivate login");
      assert.equal(restored.user.archivedAt, null);
      assert.equal(typeof restored.notificationSent, "boolean");
      const [restoredMember] = await tx.select().from(users).where(eq(users.id, memberId));
      assert.equal(restoredMember.archivedAt, null);
      assert.equal(restoredMember.isActive, false);
      assert.equal(restoredMember.reactivatedAt?.toISOString(), reactivatedAt);
      assert.equal(
        (await tx.select().from(authMfaRecoveryEvents).where(eq(authMfaRecoveryEvents.targetUserId, memberId))).length,
        2,
      );
      const finalStatusAudit = await (await request(`/api/auth/team-members/${memberId}/audit?category=account_status`)).json();
      assert.equal(finalStatusAudit.events.length, 4, "disable, reactivate, archive and restore are retained");
      const signupPassword = randomUUID();
      const signupResponse = await request("/api/auth/customer/signup", {
        email: `audit-lifecycle-${randomUUID()}@example.invalid`,
        password: signupPassword,
        firstName: "Audit",
      });
      assert.equal(signupResponse.status, 201);
      const signup = await signupResponse.json();
      const passwordEvents = await tx.select()
        .from(authAuditEvents)
        .where(eq(authAuditEvents.subjectUserId, signup.userId));
      assert.equal(passwordEvents.length, 1);
      assert.equal(passwordEvents[0].eventCategory, "password_lifecycle");
      assert.equal(passwordEvents[0].eventType, "password_set");
      assert.equal(JSON.stringify(passwordEvents).includes(signupPassword), false);

      const tokenOnly = new Map([["team_session", cookies.get("team_session")!]]);
      assert.equal((await request("/test/protected", undefined, tokenOnly)).status, 401,
        "a token without its MFA-bound browser session must not authorize SuperAdmin");
      assert.equal((await request("/api/auth/team/logout", {})).status, 200);
      assert.equal((await request("/test/protected")).status, 401);
      assert.equal((await (await login()).json()).requiresTotp, true);
      assert.equal((await request("/test/protected")).status, 401);
      assert.equal((await request("/api/auth/team/verify-totp", { code: "bad" })).status, 400);
      assert.equal((await request("/api/auth/team/verify-totp", { code: code() })).status, 200);
      assert.equal((await request("/test/protected")).status, 200);
      await request("/api/auth/team/logout", {});
      await login();
      assert.equal((await request("/api/auth/team/verify-backup-code", { code: result.backupCodes[0] })).status, 200);
      await request("/api/auth/team/logout", {});
      await login();
      assert.equal((await request("/api/auth/team/verify-backup-code", { code: result.backupCodes[0] })).status, 401);
      await request("/api/auth/team/logout", {});
      await tx.execute(sql.raw(
        "ALTER TABLE auth_audit_events ADD CONSTRAINT reject_audit_test_password_factor CHECK (event_type <> 'password_factor') NOT VALID",
      ));
      assert.equal((await login()).status, 503, "audit persistence failure is explicit and fail-closed");
      assert.equal((await request("/test/protected")).status, 401, "failed audit writes must not create a login session");
      await tx.execute(sql.raw(
        "ALTER TABLE auth_audit_events DROP CONSTRAINT reject_audit_test_password_factor",
      ));
      await tx.update(users).set({ isActive: false }).where(eq(users.id, id));
      assert.equal((await login()).status, 401);
      t.mock.restoreAll();
      // All fixture tables drop automatically when this transaction finishes.
    });
  } finally {
    t.mock.restoreAll();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await pool.end();
  }
});
