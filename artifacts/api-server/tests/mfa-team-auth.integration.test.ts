import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import express from "express";
import session from "express-session";
import cookieParser from "cookie-parser";
import passport from "passport";
import speakeasy from "speakeasy";
import test from "node:test";
import { eq, inArray, or } from "drizzle-orm";
import { isAuthenticated } from "../src/replit_integrations/auth/replitAuth";

const enabled = process.env.MFA_DB_INTEGRATION === "1" && process.env.NODE_ENV === "development";

function cookieValue(header: string, name: string): string {
  const match = header.match(new RegExp(`(?:^|,\\s*)${name}=([^;,]+)`));
  assert.ok(match, `${name} cookie should be returned`);
  return `${name}=${match[1]}`;
}

test("team login requires its session-bound TOTP challenge and safe recovery codes", {
  skip: !enabled ? "Set MFA_DB_INTEGRATION=1 in Development to run disposable database fixtures" : false,
}, async () => {
  process.env.SESSION_SECRET ||= "test-only-mfa-route-session-key";
  const [{ db, pool }, { users, authAuditEvents, authMfaBackupCodes, authMfaRecoveryEvents }] = await Promise.all([
    import("../src/db"),
    import("../src/models/auth"),
  ]);
  const { encryptTotpSecret } = await import("../src/replit_integrations/auth/mfa");
  const { registerAuthRoutes } = await import("../src/replit_integrations/auth/routes");
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const emails = ids.map((id) => `mfa-route-${id}@example.invalid`);
  const password = "disposable-test-password";
  const passwordHash = await bcrypt.hash(password, 4);
  const totpSecret = speakeasy.generateSecret({ length: 20 }).base32;
  const recoveryCode = "ABCD-1234-EF56-7890";
  const recoveryHash = await bcrypt.hash(recoveryCode.replace(/-/g, ""), 4);
  let server: Server | undefined;

  try {
    await db.insert(users).values([
      {
        id: ids[0],
        email: emails[0],
        role: "team_member",
        password: passwordHash,
        isActive: true,
        totpEnabled: true,
        totpSecret: encryptTotpSecret(totpSecret),
        totpVerified: true,
        backupCodes: JSON.stringify([]),
      },
      {
        id: ids[1],
        email: emails[1],
        role: "team_member",
        password: passwordHash,
        isActive: true,
        totpEnabled: true,
        totpSecret: encryptTotpSecret(totpSecret),
        totpVerified: true,
        backupCodes: JSON.stringify([recoveryHash]),
      },
    ]);

    const app = express();
    app.use(express.json());
    app.use(session({
      secret: process.env.SESSION_SECRET,
      resave: false,
      saveUninitialized: true,
    }));
    app.use(cookieParser());
    app.use(passport.initialize());
    registerAuthRoutes(app);
    app.get("/test/protected", isAuthenticated, (req, res) => {
      res.json({ userId: (req as any).teamUser?.id || (req as any).user?.claims?.sub });
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server!.once("listening", resolve);
      server!.once("error", reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const loginOne = await fetch(`${baseUrl}/api/auth/team/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emails[0], password }),
    });
    assert.equal(loginOne.status, 200);
    assert.equal((await loginOne.json()).requiresTotp, true);
    let sessionCookie = cookieValue(loginOne.headers.get("set-cookie") || "", "connect.sid");
    const beforeTotp = await fetch(`${baseUrl}/test/protected`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(beforeTotp.status, 401, "a pending first-factor challenge must not reach protected APIs");

    const totpCode = speakeasy.totp({ secret: totpSecret, encoding: "base32" });
    const verifyTotp = await fetch(`${baseUrl}/api/auth/team/verify-totp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ code: totpCode, userId: ids[1] }),
    });
    assert.equal(verifyTotp.status, 200);
    const verifiedUser = await verifyTotp.json();
    assert.equal(verifiedUser.user.id, ids[0], "client-supplied userId must not change the session-bound identity");
    assert.equal("totpSecret" in verifiedUser.user, false);
    assert.equal("backupCodes" in verifiedUser.user, false);
    assert.equal("password" in verifiedUser.user, false);
    const teamCookie = cookieValue(verifyTotp.headers.get("set-cookie") || "", "team_session");
    const protectedRequest = await fetch(`${baseUrl}/test/protected`, {
      headers: { Cookie: `${sessionCookie}; ${teamCookie}` },
    });
    assert.equal(protectedRequest.status, 200);
    assert.equal((await protectedRequest.json()).userId, ids[0]);
    const unauthorizedReset = await fetch(`${baseUrl}/api/auth/team-members/${ids[1]}/mfa-reset`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${sessionCookie}; ${teamCookie}`,
      },
      body: JSON.stringify({ reasonCode: "user_lost_authenticator", totpCode: "123456" }),
    });
    assert.equal(unauthorizedReset.status, 403, "a team member cannot reset another account's MFA");
    const unauthorizedStatus = await fetch(`${baseUrl}/api/auth/team-members/${ids[1]}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${sessionCookie}; ${teamCookie}`,
      },
      body: JSON.stringify({ isActive: false, reasonCode: "temporary_suspension", totpCode: "123456" }),
    });
    assert.equal(unauthorizedStatus.status, 403, "a team member cannot disable another account");
    const unauthorizedArchive = await fetch(`${baseUrl}/api/auth/team-members/${ids[1]}/archive`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${sessionCookie}; ${teamCookie}`,
      },
      body: JSON.stringify({ reasonCode: "user_departed", totpCode: "123456" }),
    });
    assert.equal(unauthorizedArchive.status, 403, "a team member cannot archive another account");
    const unauthorizedArchivedList = await fetch(`${baseUrl}/api/auth/team-members/archived`, {
      headers: { Cookie: `${sessionCookie}; ${teamCookie}` },
    });
    assert.equal(unauthorizedArchivedList.status, 403, "a team member cannot view archived accounts");
    const unauthorizedAudit = await fetch(`${baseUrl}/api/auth/team-members/${ids[1]}/audit`, {
      headers: { Cookie: `${sessionCookie}; ${teamCookie}` },
    });
    assert.equal(unauthorizedAudit.status, 403, "a team member cannot read another account's audit history");
    await db.update(users)
      .set({ isActive: false, sessionToken: null, sessionExpires: null })
      .where(eq(users.id, ids[0]));
    const deactivatedRequest = await fetch(`${baseUrl}/test/protected`, {
      headers: { Cookie: `${sessionCookie}; ${teamCookie}` },
    });
    assert.equal(deactivatedRequest.status, 401, "deactivated accounts cannot reuse a local session");

    const secondLogin = await fetch(`${baseUrl}/api/auth/team/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emails[1], password }),
    });
    assert.equal(secondLogin.status, 200);
    sessionCookie = cookieValue(secondLogin.headers.get("set-cookie") || "", "connect.sid");
    const backupUse = await fetch(`${baseUrl}/api/auth/team/verify-backup-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ code: recoveryCode }),
    });
    assert.equal(backupUse.status, 200);
    assert.equal((await backupUse.json()).remainingCodes, 0);

    const replayLogin = await fetch(`${baseUrl}/api/auth/team/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emails[1], password }),
    });
    sessionCookie = cookieValue(replayLogin.headers.get("set-cookie") || "", "connect.sid");
    const replay = await fetch(`${baseUrl}/api/auth/team/verify-backup-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ code: recoveryCode }),
    });
    assert.equal(replay.status, 401, "a consumed recovery code must not be reusable");
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await db.delete(authAuditEvents).where(or(
      inArray(authAuditEvents.subjectUserId, ids),
      inArray(authAuditEvents.actorUserId, ids),
    ));
    await db.delete(authMfaRecoveryEvents).where(or(
      inArray(authMfaRecoveryEvents.targetUserId, ids),
      inArray(authMfaRecoveryEvents.actorUserId, ids),
    ));
    await db.delete(authMfaBackupCodes).where(inArray(authMfaBackupCodes.userId, ids));
    await db.delete(users).where(eq(users.id, ids[0]));
    await db.delete(users).where(eq(users.id, ids[1]));
    await pool.end();
  }
});
