import { createHash } from "node:crypto";

export const SUPER_ADMIN_EMAIL = "webadmin@mentorsworld.org";

export function isDesignatedSuperAdminEmail(email: unknown) {
  return typeof email === "string" && email.toLowerCase() === SUPER_ADMIN_EMAIL;
}

export function isDesignatedSuperAdmin(user: { email?: string | null; role?: string }) {
  return user.role === "super_admin" && isDesignatedSuperAdminEmail(user.email);
}

export function isReplitOidcSuperAdmin(req: any) {
  const claims = req.user?.claims;
  return Boolean(
    req.isAuthenticated?.() &&
    claims?.sub &&
    isDesignatedSuperAdminEmail(claims.email)
  );
}

export function bindLocalSuperAdminMfa(req: any, userId: string, sessionToken: string) {
  req.session.superAdminLocalMfaUserId = userId;
  req.session.superAdminLocalMfaTokenHash = createHash("sha256").update(sessionToken).digest("hex");
}

// Enrollment flags alone must not make an older, password-only session valid.
export function hasLocalSuperAdminMfa(req: any, user: {
  id: string;
  email?: string | null;
  role?: string;
  totpEnabled?: boolean | null;
  totpVerified?: boolean | null;
  sessionToken?: string | null;
}) {
  return Boolean(
    isDesignatedSuperAdmin(user) &&
    user.totpEnabled &&
    user.totpVerified &&
    user.sessionToken &&
    req.session?.superAdminLocalMfaUserId === user.id &&
    req.session?.superAdminLocalMfaTokenHash === createHash("sha256").update(user.sessionToken).digest("hex")
  );
}
