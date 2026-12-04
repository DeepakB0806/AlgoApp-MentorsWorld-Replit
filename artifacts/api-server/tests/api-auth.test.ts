import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import { isPublicIntegrationRequest, requireApplicationApiAccess } from "../src/routes/api-auth";
import {
  bindLocalSuperAdminMfa,
  isDesignatedSuperAdminEmail,
  isReplitOidcSuperAdmin,
} from "../src/replit_integrations/auth/local-mfa-session";
import { getUserFromRequest } from "../src/routes/helpers";

function responseRecorder() {
  const result: { statusCode?: number; body?: unknown } = {};
  const response = {
    status(code: number) {
      result.statusCode = code;
      return response;
    },
    json(body: unknown) {
      result.body = body;
      return response;
    },
  };
  return { response: response as unknown as Response, result };
}

function runAccessCheck(
  method: string,
  originalUrl: string,
  identity: Record<string, unknown> = {},
) {
  const { response, result } = responseRecorder();
  let nextCalled = false;
  const request = {
    method,
    originalUrl,
    ...identity,
    isAuthenticated: () => Boolean((identity.user as { claims?: { sub?: string } } | undefined)?.claims?.sub),
  } as unknown as Request;

  requireApplicationApiAccess(request, response, (() => {
    nextCalled = true;
  }) as NextFunction);

  return { ...result, nextCalled };
}

test("anonymous application API requests are rejected", () => {
  const result = runAccessCheck("GET", "/api/strategy-plans");
  assert.equal(result.statusCode, 401);
  assert.equal(result.nextCalled, false);
});

test("authenticated customers may read but cannot write application APIs", () => {
  const identity = { teamUser: { id: "customer-1", role: "customer" } };
  const read = runAccessCheck("GET", "/api/strategy-plans", identity);
  assert.equal(read.nextCalled, true);

  const write = runAccessCheck("POST", "/api/strategy-plans", identity);
  assert.equal(write.statusCode, 403);
  assert.equal(write.nextCalled, false);
});

test("verified local team and SuperAdmin sessions may write application APIs", () => {
  const team = runAccessCheck("POST", "/api/strategy-plans", {
    teamUser: { id: "team-1", role: "team_member", totpEnabled: true, totpVerified: true },
  });
  assert.equal(team.nextCalled, true);

  const admin = {
    id: "local-admin", email: "webadmin@mentorsworld.org", role: "super_admin",
    totpEnabled: true, totpVerified: true, sessionToken: "valid-token",
  };
  const session = {};
  bindLocalSuperAdminMfa({ session }, admin.id, admin.sessionToken);
  const localAdmin = runAccessCheck("POST", "/api/strategy-plans", { teamUser: admin, session });
  assert.equal(localAdmin.nextCalled, true);
});

test("team members without verified TOTP and non-admin OIDC users cannot write", () => {
  const teamWithoutTotp = runAccessCheck("POST", "/api/strategy-plans", {
    teamUser: { id: "team-2", role: "team_member", totpEnabled: true, totpVerified: false },
  });
  assert.equal(teamWithoutTotp.statusCode, 401);
  assert.equal(teamWithoutTotp.nextCalled, false);

  const otherOidcUser = runAccessCheck("POST", "/api/strategy-plans", {
    user: {
      claims: { sub: "oidc-user", email: "other@example.org" },
      expires_at: Math.floor(Date.now() / 1000) + 60,
    },
  });
  assert.equal(otherOidcUser.statusCode, 403);
  assert.equal(otherOidcUser.nextCalled, false);
});

test("Replit OIDC cannot authenticate the designated SuperAdmin; other identities remain customers", () => {
  assert.equal(isDesignatedSuperAdminEmail("webadmin@mentorsworld.org"), true);
  assert.equal(isDesignatedSuperAdminEmail("WEBADMIN@MENTORSWORLD.ORG"), true);
  assert.equal(isDesignatedSuperAdminEmail("customer@example.invalid"), false);
  const identity = {
    user: {
      claims: { sub: "replit-admin", email: "webadmin@mentorsworld.org" },
      expires_at: Math.floor(Date.now() / 1000) + 60,
    },
    isAuthenticated: () => true,
  };
  assert.equal(isReplitOidcSuperAdmin(identity), true);
  assert.equal(getUserFromRequest(identity), null);
  const deniedRead = runAccessCheck("GET", "/api/strategy-plans", identity);
  assert.equal(deniedRead.statusCode, 403);
  assert.equal(deniedRead.nextCalled, false);

  const regularOidc = {
    user: {
      claims: { sub: "oidc-customer", email: "customer@example.invalid" },
      expires_at: Math.floor(Date.now() / 1000) + 60,
    },
    isAuthenticated: () => true,
  };
  assert.equal(isReplitOidcSuperAdmin(regularOidc), false);
  assert.deepEqual(getUserFromRequest(regularOidc), { id: "oidc-customer", role: "customer" });
  const oidcRead = runAccessCheck("GET", "/api/strategy-plans", regularOidc);
  assert.equal(oidcRead.nextCalled, true);
  const oidcWrite = runAccessCheck("POST", "/api/strategy-plans", regularOidc);
  assert.equal(oidcWrite.statusCode, 403);
  assert.equal(oidcWrite.nextCalled, false);
});

test("local SuperAdmin access requires the exact identity and token-bound MFA proof", () => {
  const user = {
    id: "local-admin", email: "webadmin@mentorsworld.org", role: "super_admin",
    totpEnabled: true, totpVerified: true, sessionToken: "test-token",
  };
  const session = {};
  assert.equal(runAccessCheck("POST", "/api/strategy-plans", { teamUser: user, session }).statusCode, 403);
  bindLocalSuperAdminMfa({ session }, user.id, user.sessionToken);
  assert.equal(runAccessCheck("POST", "/api/strategy-plans", { teamUser: user, session }).nextCalled, true);
  assert.equal(runAccessCheck("GET", "/api/strategy-plans", {
    teamUser: { ...user, sessionToken: "another-token" }, session,
  }).statusCode, 403);
  assert.equal(runAccessCheck("GET", "/api/strategy-plans", {
    teamUser: { ...user, email: "not-admin@example.invalid" }, session,
  }).statusCode, 403);
  assert.equal(runAccessCheck("GET", "/api/strategy-plans", {
    teamUser: { ...user, totpVerified: false }, session,
  }).statusCode, 403);
});

test("only exact external integration routes bypass browser-session authentication", () => {
  assert.equal(isPublicIntegrationRequest("POST", "/api/webhook/abc?secret=x"), true);
  assert.equal(isPublicIntegrationRequest("POST", "/api/price-update"), true);
  assert.equal(isPublicIntegrationRequest("POST", "/api/strategy-configs/sync-receive"), true);
  assert.equal(isPublicIntegrationRequest("GET", "/api/webhook-data/webhook/abc"), true);
  assert.equal(isPublicIntegrationRequest("GET", "/api/webhook-registry"), true);

  assert.equal(isPublicIntegrationRequest("POST", "/api/webhooks"), false);
  assert.equal(isPublicIntegrationRequest("POST", "/api/webhook-registry/sync"), false);
  assert.equal(isPublicIntegrationRequest("POST", "/api/webhook/abc/logs/clear-all"), false);
});
