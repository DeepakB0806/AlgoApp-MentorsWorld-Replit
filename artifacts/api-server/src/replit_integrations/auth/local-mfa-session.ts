import { createHash } from "node:crypto";

export function isDesignatedSuperAdmin(user: { email?: string | null; role?: string }) {
  return user.role === "super_admin" &&
    user.email?.toLowerCase() === "webadmin@mentorsworld.org";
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
