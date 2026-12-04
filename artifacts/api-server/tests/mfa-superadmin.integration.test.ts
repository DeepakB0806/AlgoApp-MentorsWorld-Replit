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
  const { db, pool } = await import("../src/db");
  const { users } = await import("../src/models/auth");
  const { registerAuthRoutes } = await import("../src/replit_integrations/auth/routes");
  const { requireApplicationApiAccess } = await import("../src/routes/api-auth");
  const { isAuthenticated } = await import("../src/replit_integrations/auth/replitAuth");
  let server: Server | undefined;
  try {
    await db.transaction(async (tx) => {
      // Session-local shadows: the real designated account is never selected or changed.
      await tx.execute(sql.raw("CREATE TEMP TABLE users (LIKE public.users INCLUDING ALL) ON COMMIT DROP"));
      for (const name of ["auth_mfa_attempts", "auth_mfa_backup_codes", "auth_mfa_recovery_events"]) {
        await tx.execute(sql.raw(`CREATE TEMP TABLE ${name} (LIKE public.${name} INCLUDING ALL) ON COMMIT DROP`));
      }
      const id = randomUUID();
      const impostorId = randomUUID();
      const password = randomUUID();
      const passwordHash = await bcrypt.hash(password, 4);
      await tx.insert(users).values([
        { id, email: "webadmin@mentorsworld.org", role: "super_admin", password: passwordHash,
          isActive: true, totpEnabled: false, totpVerified: false },
        { id: impostorId, email: "impostor@example.invalid", role: "super_admin", password: passwordHash,
          isActive: true },
      ]);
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
      async function request(path: string, body?: object, jar = cookies) {
        const response = await fetch(base + path, {
          method: body ? "POST" : "GET", redirect: "manual",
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
      assert.equal((await request("/test/protected")).status, 200);
      assert.equal((await request("/test/write", {})).status, 200);
      const authUser = await (await request("/api/auth/user")).json();
      assert.equal(authUser.role, "super_admin");
      assert.equal("totpSecret" in authUser, false);
      assert.equal("backupCodes" in authUser, false);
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
