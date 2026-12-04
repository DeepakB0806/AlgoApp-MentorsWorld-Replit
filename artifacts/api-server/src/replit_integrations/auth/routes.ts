import type { Express, Request, Response } from "express";
import { authStorage } from "./storage";
import { handleOidcLogout, isAuthenticated } from "./replitAuth";
import { getSafeReturnTo, sendLogoutDestination } from "./logout";
import { db } from "../../db";
import { users, invitations, authMfaBackupCodes, authMfaRecoveryEvents, authAuditEvents, AUTH_AUDIT_EVENT_CATEGORIES } from "../../models/auth";
import { eq, and, isNull, isNotNull, inArray, sql, desc } from "drizzle-orm";
import bcrypt from "bcryptjs";
import speakeasy from "speakeasy";
import QRCode from "qrcode";
import crypto from "crypto";
import { bindLocalSuperAdminMfa, hasLocalSuperAdminMfa, isDesignatedSuperAdmin, isReplitOidcSuperAdmin, SUPER_ADMIN_EMAIL } from "./local-mfa-session";
import {
  sendVerificationEmail,
  sendTeamInvitationEmail,
  sendMfaResetNotice,
  sendAccountLifecycleNotice,
  getBaseUrlFromRequest,
} from "../../services/email";
import { generateTotpUri, getTotpLogoUrl, TOTP_ISSUER } from "./totp-uri";
import {
  backfillLegacyBackupCodes,
  clearMfaAttempts,
  consumeBackupCode,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  hashRecoveryCodes,
  persistBackupCodeHashes,
  reserveMfaAttempt,
} from "./mfa";
import {
  recordAuthAuditEvent,
  recordMfaRecoveryEvent,
  trustedIpAddress,
  AuthAuditUnavailableError,
  type AuthAuditEventInput,
} from "./audit";

// Helper to check if user is Super Admin
function isSuperAdmin(userId: string, email?: string | null): boolean {
  // Super Admin is determined by email match
  if (!email) return false;
  return email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();
}

function toPublicAuthUser(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    profileImageUrl: user.profileImageUrl,
    role: user.role === "super_admin" && !isSuperAdmin(user.id, user.email) ? "customer" : user.role,
  };
}

// TOTP helper functions using speakeasy
function generateTotpSecret(): string {
  const secret = speakeasy.generateSecret({
    name: TOTP_ISSUER,
    length: 20,
  });
  return secret.base32;
}

function verifyTotpCode(token: string, secret: string): boolean {
  return speakeasy.totp.verify({
    secret,
    encoding: "base32",
    token,
    window: 1, // Allow 1 step before/after for clock skew
  });
}

const MFA_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const MFA_RESET_REASONS = new Set([
  "user_lost_authenticator",
  "user_lost_backup_codes",
  "suspected_compromise",
]);
const ACCOUNT_ACTION_REASONS = {
  disable: new Set(["temporary_suspension", "suspected_compromise", "policy_review"]),
  reactivate: new Set(["review_completed", "suspension_lifted", "access_restored"]),
  archive: new Set(["user_departed", "duplicate_account", "administrative_cleanup"]),
  restore: new Set(["archive_reversed", "user_reinstated", "incorrect_archive"]),
} as const;

function recordRequestAuditEvent(
  req: Request,
  event: Omit<AuthAuditEventInput, "ipAddress">,
): Promise<void> {
  return recordAuthAuditEvent({
    ...event,
    ipAddress: trustedIpAddress(req),
  });
}

async function getDesignatedSuperAdmin(req: any): Promise<typeof users.$inferSelect | null> {
  const actorId = String(req.user?.claims?.sub || req.teamUser?.id || "");
  if (!actorId) return null;
  const [admin] = await db.select().from(users).where(eq(users.id, actorId));
  if (!admin || admin.role !== "super_admin" || !isSuperAdmin(admin.id, admin.email)) return null;
  return admin;
}

async function verifySuperAdminStepUp(
  req: Request,
  admin: typeof users.$inferSelect,
  targetUserId: string,
  action: "mfa_recovery" | "account_disable" | "account_reactivate" | "account_archive" | "account_restore",
  code: string,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const audit = async (outcome: "failure" | "blocked", reasonCode: string) => {
    await recordRequestAuditEvent(req, {
      subjectUserId: targetUserId,
      actorUserId: admin.id,
      eventCategory: "mfa_lifecycle",
      eventType: "superadmin_stepup",
      outcome,
      authMethod: "totp",
      reasonCode,
    });
  };

  if (!admin.totpEnabled || !admin.totpVerified || !admin.totpSecret) {
    await audit("blocked", "superadmin_totp_not_enrolled");
    return { ok: false, status: 403, message: "Enroll SuperAdmin MFA before managing another account" };
  }
  if (!/^\d{6}$/.test(code)) {
    await audit("failure", "invalid_code_format");
    return { ok: false, status: 400, message: "Enter your current six-digit authenticator code" };
  }
  if (!await reserveMfaAttempt(admin.id, "admin_stepup")) {
    await audit("blocked", "rate_limited");
    return { ok: false, status: 429, message: "Too many attempts. Try again later." };
  }

  const secret = await readAndUpgradeTotpSecret(admin);
  if (!verifyTotpCode(code, secret)) {
    await audit("failure", "code_rejected");
    return { ok: false, status: 401, message: "The authenticator code is incorrect" };
  }
  await clearMfaAttempts(admin.id, "admin_stepup");
  await recordRequestAuditEvent(req, {
    subjectUserId: targetUserId,
    actorUserId: admin.id,
    eventCategory: "mfa_lifecycle",
    eventType: "superadmin_stepup",
    outcome: "success",
    authMethod: "totp",
    reasonCode: `authorize_${action}`,
  });
  return { ok: true };
}

async function getTeamMemberSummaries(archived: boolean) {
  const members = await db.select({
    id: users.id,
    email: users.email,
    firstName: users.firstName,
    lastName: users.lastName,
    role: users.role,
    emailVerified: users.emailVerified,
    totpVerified: users.totpVerified,
    isActive: users.isActive,
    reactivatedAt: users.reactivatedAt,
    archivedAt: users.archivedAt,
    createdAt: users.createdAt,
  }).from(users).where(and(
    eq(users.role, "team_member"),
    archived ? isNotNull(users.archivedAt) : isNull(users.archivedAt),
  ));

  if (members.length === 0) return [];
  const memberIds = members.map((member) => member.id);
  const [statusEvents, recoveryEvents] = await Promise.all([
    db.select({
      id: authAuditEvents.id,
      subjectUserId: authAuditEvents.subjectUserId,
      eventType: authAuditEvents.eventType,
      outcome: authAuditEvents.outcome,
      occurredAt: authAuditEvents.occurredAt,
      reasonCode: authAuditEvents.reasonCode,
    }).from(authAuditEvents).where(and(
      inArray(authAuditEvents.subjectUserId, memberIds),
      eq(authAuditEvents.eventCategory, "account_status"),
    )).orderBy(desc(authAuditEvents.occurredAt), desc(authAuditEvents.id)),
    db.select({
      id: authMfaRecoveryEvents.id,
      targetUserId: authMfaRecoveryEvents.targetUserId,
      action: authMfaRecoveryEvents.action,
      reasonCode: authMfaRecoveryEvents.reasonCode,
      occurredAt: authMfaRecoveryEvents.occurredAt,
    }).from(authMfaRecoveryEvents).where(and(
      inArray(authMfaRecoveryEvents.targetUserId, memberIds),
      eq(authMfaRecoveryEvents.action, "admin_reset"),
    )).orderBy(desc(authMfaRecoveryEvents.occurredAt), desc(authMfaRecoveryEvents.id)),
  ]);

  const latestStatusByUser = new Map<string, typeof statusEvents[number]>();
  const latestRecoveryByUser = new Map<string, typeof recoveryEvents[number]>();
  for (const event of statusEvents) {
    if (event.subjectUserId && !latestStatusByUser.has(event.subjectUserId)) {
      latestStatusByUser.set(event.subjectUserId, event);
    }
  }
  for (const event of recoveryEvents) {
    if (event.targetUserId && !latestRecoveryByUser.has(event.targetUserId)) {
      latestRecoveryByUser.set(event.targetUserId, event);
    }
  }

  return members.map((member) => ({
    ...member,
    isActive: member.isActive === true,
    lastStatusEvent: latestStatusByUser.get(member.id) ?? null,
    lastRecoveryEvent: latestRecoveryByUser.get(member.id) ?? null,
  }));
}

async function nextAccountStatusTimestamp(tx: any, userId: string): Promise<Date> {
  const [latest] = await tx.select({ occurredAt: authAuditEvents.occurredAt })
    .from(authAuditEvents)
    .where(and(
      eq(authAuditEvents.subjectUserId, userId),
      eq(authAuditEvents.eventCategory, "account_status"),
    ))
    .orderBy(desc(authAuditEvents.occurredAt), desc(authAuditEvents.id))
    .limit(1);
  const now = new Date();
  return latest && latest.occurredAt.getTime() >= now.getTime()
    ? new Date(latest.occurredAt.getTime() + 1)
    : now;
}

function respondToAuthAuditFailure(res: Response, error: unknown): boolean {
  if (!(error instanceof AuthAuditUnavailableError)) return false;
  res.status(503).json({
    message: "Authentication is temporarily unavailable. Please try again shortly.",
  });
  return true;
}

async function setPendingMfaChallenge(req: any, userId: string, purpose: "login" | "enroll") {
  if (!req.session?.regenerate) throw new Error("Authentication session is unavailable");
  await new Promise<void>((resolve, reject) => {
    req.session.regenerate((error: unknown) => error ? reject(error) : resolve());
  });
  req.session.pendingMfaUserId = userId;
  req.session.pendingMfaPurpose = purpose;
  req.session.pendingMfaExpiresAt = Date.now() + MFA_CHALLENGE_TTL_MS;
  await saveMfaSession(req);
}

function clearPendingMfaChallenge(req: any) {
  if (!req.session) return;
  delete req.session.pendingMfaUserId;
  delete req.session.pendingMfaPurpose;
  delete req.session.pendingMfaExpiresAt;
}

function getPendingMfaChallenge(
  req: any,
  expectedPurpose?: "login" | "enroll",
): { userId: string; purpose: "login" | "enroll" } | null {
  const session = req.session;
  if (
    !session?.pendingMfaUserId ||
    !session?.pendingMfaPurpose ||
    !session?.pendingMfaExpiresAt ||
    Date.now() > Number(session.pendingMfaExpiresAt) ||
    (expectedPurpose && session.pendingMfaPurpose !== expectedPurpose) ||
    !["login", "enroll"].includes(session.pendingMfaPurpose)
  ) {
    clearPendingMfaChallenge(req);
    return null;
  }
  return { userId: String(session.pendingMfaUserId), purpose: session.pendingMfaPurpose };
}

async function getMfaSetupAccount(req: any) {
  const userId = getPendingMfaChallenge(req, "enroll")?.userId ?? null;
  if (!userId) return null;
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user || user.isActive === false || user.archivedAt) return null;
  if (user.role !== "team_member" &&
      !isDesignatedSuperAdmin(user) && !(user.role === "customer" && user.totpEnabled)) return null;
  return user;
}

async function readAndUpgradeTotpSecret(user: typeof users.$inferSelect): Promise<string> {
  if (!user.totpSecret) throw new Error("TOTP secret is not configured");
  const decoded = decryptTotpSecret(user.totpSecret);
  if (decoded.needsEncryption) {
    await db.update(users)
      .set({ totpSecret: encryptTotpSecret(decoded.secret), updatedAt: new Date() })
      .where(eq(users.id, user.id));
  }
  return decoded.secret;
}

async function saveMfaSession(req: any): Promise<void> {
  if (!req.session?.save) throw new Error("Authentication session is unavailable");
  await new Promise<void>((resolve, reject) => {
    req.session.save((error: unknown) => error ? reject(error) : resolve());
  });
}

async function createTeamSession(
  req: any,
  res: Response,
  user: typeof users.$inferSelect,
  days = 1,
  authMethod = "password_totp",
) {
  const sessionToken = crypto.randomBytes(32).toString("hex");
  const expiresMs = days * 24 * 60 * 60 * 1000;
  const sessionExpires = new Date(Date.now() + expiresMs);
  if (isDesignatedSuperAdmin(user)) {
    bindLocalSuperAdminMfa(req, user.id, sessionToken);
    clearPendingMfaChallenge(req);
    await saveMfaSession(req);
  }
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.update(users)
      .set({ sessionToken, sessionExpires, lastLoginAt: now, updatedAt: now })
      .where(eq(users.id, user.id));
    await recordAuthAuditEvent({
      subjectUserId: user.id,
      eventCategory: "login_attempt",
      eventType: "login_completed",
      outcome: "success",
      authMethod,
      ipAddress: trustedIpAddress(req),
      reasonCode: "authentication_complete",
    }, tx);
  });
  res.cookie("team_session", sessionToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: expiresMs,
    path: "/",
  });
  clearPendingMfaChallenge(req);
}

// Middleware to validate team member session
async function validateTeamSession(req: Request, res: Response, next: any) {
  try {
    const sessionToken = req.cookies?.team_session;
    
    if (!sessionToken) {
      return next(); // No team session, continue to next middleware
    }
    
    // Find user by session token
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.sessionToken, sessionToken));
    
    if (!user) {
      res.clearCookie("team_session");
      return next(); // Session not found
    }
    
    if (!user.isActive || user.archivedAt) {
      res.clearCookie("team_session");
      return next(); // User deactivated or archived
    }
    
    if (!user.sessionExpires || new Date() > user.sessionExpires) {
      res.clearCookie("team_session");
      return next(); // Session expired
    }

    if (user.role === "super_admin" && !hasLocalSuperAdminMfa(req, user)) {
      res.clearCookie("team_session");
      return next();
    }
    
    // Attach team user to request
    (req as any).teamUser = user;
    next();
  } catch (error) {
    console.error("Error validating team session:", error);
    next();
  }
}

async function clearTeamSession(req: any, res: Response): Promise<boolean> {
  const hadTeamSession = Boolean(req.teamUser);

  if (hadTeamSession) {
    await db.update(users)
      .set({ sessionToken: null, sessionExpires: null })
      .where(eq(users.id, req.teamUser.id));
  }

  res.clearCookie("team_session");
  return hadTeamSession;
}

// Register auth-specific routes
export function registerAuthRoutes(app: Express): void {
  // Apply team session validation middleware to all routes
  app.use(validateTeamSession);

  // Unified browser logout entry point. Team sessions are handled locally;
  // only requests without a validated local session continue to OIDC logout.
  app.get("/api/auth/logout", async (req: any, res) => {
    const returnTo = getSafeReturnTo(req.query.returnTo);

    if (req.teamUser) {
      try {
        await clearTeamSession(req, res);
        return sendLogoutDestination(req, res, returnTo);
      } catch (error) {
        console.error("Error logging out local team session:", error);
        return res.status(500).json({ message: "Unable to complete local logout" });
      }
    }

    return handleOidcLogout(req, res, returnTo);
  });
  
  // Get current authenticated user (supports Replit OIDC users and local accounts)
  app.get("/api/auth/user", async (req: any, res) => {
    try {
      // First check for team member session
      if (req.teamUser) {
        return res.json(toPublicAuthUser(req.teamUser));
      }
      
      // Then check for Replit Auth session
      if (!req.user?.claims?.sub) {
        return res.json(null);
      }
      if (isReplitOidcSuperAdmin(req)) return res.json(null);
      
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      res.json(toPublicAuthUser(user));
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });
  
  // Team member logout
  app.post("/api/auth/team/logout", async (req: any, res) => {
    try {
      const hadTeamSession = await clearTeamSession(req, res);
      res.json({
        message: "Logged out successfully",
        teamSession: hadTeamSession,
      });
    } catch (error) {
      console.error("Error logging out:", error);
      res.status(500).json({ message: "Failed to logout" });
    }
  });
  
  // Get current authenticated user with role (Replit Auth only - legacy)
  app.get("/api/auth/replit-user", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      res.json(toPublicAuthUser(user));
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });
  
  // ============ TEAM MEMBER AUTHENTICATION ============
  
  // Password lifecycle coverage currently consists of invitation registration and customer signup.
  // Any future password-change or password-reset route must write its matching password_lifecycle
  // event in the same transaction; never include the submitted password or its hash in the event.
  // Register a team member (via invitation)
  app.post("/api/auth/team/register", async (req: Request, res: Response) => {
    try {
      const { token, password, confirmPassword } = req.body;
      
      if (!token || !password) {
        return res.status(400).json({ message: "Token and password are required" });
      }
      
      if (password !== confirmPassword) {
        return res.status(400).json({ message: "Passwords do not match" });
      }
      
      if (password.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters" });
      }
      
      // Find the invitation
      const [invitation] = await db
        .select()
        .from(invitations)
        .where(and(
          eq(invitations.token, token),
          eq(invitations.status, "pending")
        ));
      
      if (!invitation) {
        return res.status(400).json({ message: "Invalid or expired invitation" });
      }
      if (invitation.role !== "team_member") {
        return res.status(403).json({ message: "Only team-member invitations are supported" });
      }
      
      // Check expiration
      if (new Date() > invitation.expiresAt) {
        await db.update(invitations)
          .set({ status: "expired" })
          .where(eq(invitations.id, invitation.id));
        return res.status(400).json({ message: "Invitation has expired" });
      }
      
      // Hash password
      const hashedPassword = await bcrypt.hash(password, 12);
      
      // Generate email verification token
      const emailVerificationToken = crypto.randomBytes(32).toString("hex");
      const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
      
      // Generate TOTP secret for the user
      const totpSecret = encryptTotpSecret(generateTotpSecret());
      
      // Create user - email is verified since they received the invitation email
      const newUser = await db.transaction(async (tx) => {
        const [created] = await tx.insert(users)
          .values({
            email: invitation.email,
            role: invitation.role as any,
            password: hashedPassword,
            invitedBy: invitation.invitedBy,
            emailVerificationToken,
            emailVerificationExpires,
            totpSecret,
            totpEnabled: true,
            totpVerified: false,
            emailVerified: true,
            isActive: true,
          })
          .returning();
        await tx.update(invitations)
          .set({ status: "accepted", acceptedAt: new Date() })
          .where(eq(invitations.id, invitation.id));
        await recordAuthAuditEvent({
          subjectUserId: created.id,
          actorUserId: created.id,
          eventCategory: "password_lifecycle",
          eventType: "password_set",
          outcome: "success",
          authMethod: "local_password",
          ipAddress: trustedIpAddress(req),
          reasonCode: "invitation_registration",
        }, tx);
        return created;
      });

      await setPendingMfaChallenge(req, newUser.id, "enroll");
      
      res.status(201).json({
        message: "Registration successful. Complete two-factor setup to continue.",
        requiresTotpSetup: true,
      });
    } catch (error: any) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error registering team member:", error);
      if (error.code === "23505") {
        return res.status(400).json({ message: "Email already registered" });
      }
      res.status(500).json({ message: "Failed to register" });
    }
  });
  
  // Customer self-signup (no invitation required)
  app.post("/api/auth/customer/signup", async (req: Request, res: Response) => {
    try {
      const { email, password, firstName, lastName } = req.body;
      
      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }
      
      if (password.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters" });
      }
      
      // Check if email already exists
      const [existingUser] = await db
        .select()
        .from(users)
        .where(eq(users.email, email.toLowerCase()));
      
      if (existingUser) {
        return res.status(400).json({ message: "Email already registered" });
      }
      
      // Hash password
      const hashedPassword = await bcrypt.hash(password, 12);
      
      // Check if this email should be Super Admin
      const shouldBeSuperAdmin = isSuperAdmin("", email);
      
      // Generate email verification token
      const emailVerificationToken = crypto.randomBytes(32).toString("hex");
      const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
      
      // Create user with customer role (or super_admin if email matches)
      // Email verification bypassed - set emailVerified to true
      const newUser = await db.transaction(async (tx) => {
        const [created] = await tx.insert(users)
          .values({
            email: email.toLowerCase(),
            role: shouldBeSuperAdmin ? "super_admin" : "customer",
            password: hashedPassword,
            firstName: firstName || null,
            lastName: lastName || null,
            emailVerified: true,
            emailVerificationToken,
            emailVerificationExpires,
            isActive: true,
            totpEnabled: false,
            totpVerified: false,
          })
          .returning();
        await recordAuthAuditEvent({
          subjectUserId: created.id,
          actorUserId: created.id,
          eventCategory: "password_lifecycle",
          eventType: "password_set",
          outcome: "success",
          authMethod: "local_password",
          ipAddress: trustedIpAddress(req),
          reasonCode: "account_registration",
        }, tx);
        return created;
      });
      
      // Email verification bypassed - skip sending verification email
      // const emailSent = await sendVerificationEmail(
      //   email.toLowerCase(),
      //   emailVerificationToken,
      //   firstName
      // );
      // 
      // if (!emailSent) {
      //   console.error("Failed to send verification email to:", email);
      // }
      
      res.status(201).json({
        message: "Account created successfully! You can now log in.",
        userId: newUser.id,
        requiresEmailVerification: false, // Bypassed
      });
    } catch (error: any) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error in customer signup:", error);
      if (error.code === "23505") {
        return res.status(400).json({ message: "Email already registered" });
      }
      res.status(500).json({ message: "Failed to create account" });
    }
  });

  // Verify email
  app.get("/api/auth/verify-email/:token", async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token || "");
      
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.emailVerificationToken, token));
      
      if (!user) {
        return res.redirect("/login?error=invalid_token");
      }
      
      if (user.emailVerificationExpires && new Date() > user.emailVerificationExpires) {
        return res.redirect("/login?error=token_expired");
      }
      
      // Mark email as verified. Team members must still complete password + TOTP login.
      await db.update(users)
        .set({
          emailVerified: true,
          emailVerificationToken: null,
          ...(user.role === "team_member" ? { sessionToken: null, sessionExpires: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(users.id, user.id));

      if (user.role === "team_member" && !user.totpVerified) {
        await setPendingMfaChallenge(req, user.id, "enroll");
        return res.redirect("/totp-setup");
      }

      if (user.role === "team_member") return res.redirect("/login?verified=true");

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const sessionExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx.update(users)
          .set({ sessionToken, sessionExpires, lastLoginAt: now, updatedAt: now })
          .where(eq(users.id, user.id));
        await recordAuthAuditEvent({
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "login_completed",
          outcome: "success",
          authMethod: "email_verification",
          ipAddress: trustedIpAddress(req),
          reasonCode: "email_verification_signin",
        }, tx);
      });
      res.cookie("team_session", sessionToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: "/",
      });
      res.redirect("/user-home?verified=true");
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error verifying email:", error);
      res.redirect("/login?error=verification_failed");
    }
  });
  
  // Resend verification email
  app.post("/api/auth/resend-verification", async (req: Request, res: Response) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ message: "Email is required" });
      }
      
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email.toLowerCase()));
      
      if (!user) {
        // Don't reveal if email exists
        return res.json({ message: "If an account with that email exists, a verification email has been sent." });
      }
      
      if (user.emailVerified) {
        return res.status(400).json({ message: "Email is already verified" });
      }
      
      // Generate new verification token
      const emailVerificationToken = crypto.randomBytes(32).toString("hex");
      const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
      
      await db.update(users)
        .set({
          emailVerificationToken,
          emailVerificationExpires,
          updatedAt: new Date(),
        })
        .where(eq(users.id, user.id));
      
      // Send verification email with request-derived base URL
      const baseUrl = getBaseUrlFromRequest(req);
      await sendVerificationEmail(
        user.email || email,
        emailVerificationToken,
        user.firstName || undefined,
        baseUrl
      );
      
      res.json({ message: "Verification email sent. Please check your inbox." });
    } catch (error) {
      console.error("Error resending verification:", error);
      res.status(500).json({ message: "Failed to resend verification email" });
    }
  });
  
  // Get TOTP setup only for an OIDC-bound SuperAdmin or a short-lived enrollment challenge.
  app.get("/api/auth/totp/setup", async (req: Request, res: Response) => {
    try {
      const user = await getMfaSetupAccount(req);
      if (!user) return res.status(403).json({ message: "A valid enrollment session is required" });
      if (user.totpVerified) {
        return res.status(409).json({ message: "TOTP already configured; verify the existing factor instead" });
      }

      let secret: string;
      if (!user.totpSecret) {
        secret = generateTotpSecret();
        await db.update(users)
          .set({ totpEnabled: true, totpSecret: encryptTotpSecret(secret), updatedAt: new Date() })
          .where(eq(users.id, user.id));
      } else {
        const decoded = decryptTotpSecret(user.totpSecret);
        secret = decoded.secret;
        if (decoded.needsEncryption) {
          await db.update(users)
            .set({ totpSecret: encryptTotpSecret(secret), updatedAt: new Date() })
            .where(eq(users.id, user.id));
        }
      }

      const otpauth = generateTotpUri(user.email || "user", secret, getBaseUrlFromRequest(req));
      const qrCode = await QRCode.toDataURL(otpauth, { errorCorrectionLevel: "H", margin: 2 });
      await recordRequestAuditEvent(req, {
        subjectUserId: user.id,
        actorUserId: user.id,
        eventCategory: "mfa_lifecycle",
        eventType: "totp_enrollment_qr_viewed",
        outcome: "success",
        authMethod: "totp",
        reasonCode: "enrollment_setup",
      });
      res.json({
        qrCode,
        secret,
        issuer: TOTP_ISSUER,
        account: user.email,
        user: toPublicAuthUser(user),
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error getting TOTP setup:", error);
      res.status(500).json({ message: "Failed to get TOTP setup" });
    }
  });

  if (process.env.NODE_ENV === "development") {
    app.get("/api/dev/totp-logo-test", async (req: Request, res: Response): Promise<void> => {
      try {
        const account = "logo-preview-only";
        const dummySecret = "JBSWY3DPEHPK3PXP";
        const baseUrl = getBaseUrlFromRequest(req);
        const logoUrl = getTotpLogoUrl(baseUrl);
        const issuers = [TOTP_ISSUER, "mentorsworld.org"];
        const variants = await Promise.all(issuers.map(async (issuer) => {
          const otpauth = generateTotpUri(account, dummySecret, baseUrl, issuer);
          const qrCode = await QRCode.toDataURL(otpauth, { errorCorrectionLevel: "H", margin: 2 });
          return { issuer, qrCode };
        }));

        res.setHeader("Cache-Control", "no-store");
        res.json({
          variants,
          logoUrl,
          account,
          testOnly: true,
        });
      } catch {
        res.status(500).json({ message: "Could not generate the Development logo test QR" });
      }
    });
  }
  
  // Verify and complete TOTP setup
  app.post("/api/auth/totp/verify-setup", async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || "");
      const user = await getMfaSetupAccount(req);
      if (!user) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "mfa_lifecycle",
          eventType: "totp_enrollment_verification",
          outcome: "failure",
          authMethod: "totp",
          reasonCode: "invalid_enrollment_session",
        });
        return res.status(403).json({ message: "A valid enrollment session is required" });
      }
      if (user.totpVerified) return res.status(409).json({ message: "TOTP is already enabled" });
      if (!user.totpSecret) return res.status(400).json({ message: "Start setup before verifying a code" });
      if (!/^\d{6}$/.test(code)) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          actorUserId: user.id,
          eventCategory: "mfa_lifecycle",
          eventType: "totp_enrollment_verification",
          outcome: "failure",
          authMethod: "totp",
          reasonCode: "invalid_code_format",
        });
        return res.status(400).json({ message: "Enter a six-digit code" });
      }
      const purpose = "enroll";
      if (!await reserveMfaAttempt(user.id, purpose)) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          actorUserId: user.id,
          eventCategory: "mfa_lifecycle",
          eventType: "totp_enrollment_verification",
          outcome: "blocked",
          authMethod: "totp",
          reasonCode: "rate_limited",
        });
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const secret = await readAndUpgradeTotpSecret(user);
      if (!verifyTotpCode(code, secret)) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          actorUserId: user.id,
          eventCategory: "mfa_lifecycle",
          eventType: "totp_enrollment_verification",
          outcome: "failure",
          authMethod: "totp",
          reasonCode: "code_rejected",
        });
        return res.status(401).json({ message: "Invalid TOTP code" });
      }
      await clearMfaAttempts(user.id, purpose);

      const backupCodes = generateRecoveryCodes();
      const hashedBackupCodes = await hashRecoveryCodes(backupCodes);
      await db.transaction(async (tx) => {
        await persistBackupCodeHashes(user.id, hashedBackupCodes, tx);
        await tx.update(users)
          .set({ totpEnabled: true, totpVerified: true, updatedAt: new Date() })
          .where(eq(users.id, user.id));
        await recordAuthAuditEvent({
          subjectUserId: user.id,
          actorUserId: user.id,
          eventCategory: "mfa_lifecycle",
          eventType: "totp_enrollment_completed",
          outcome: "success",
          authMethod: "totp",
          ipAddress: trustedIpAddress(req),
          reasonCode: "enrollment_verified",
        }, tx);
        await recordAuthAuditEvent({
          subjectUserId: user.id,
          actorUserId: user.id,
          eventCategory: "backup_code",
          eventType: "backup_codes_generated",
          outcome: "success",
          authMethod: "totp_enrollment",
          ipAddress: trustedIpAddress(req),
          reasonCode: "enrollment_completed",
        }, tx);
      });

      await createTeamSession(
        req,
        res,
        { ...user, totpEnabled: true, totpVerified: true },
        user.role === "customer" ? 7 : 1,
        "password_totp_setup",
      );

      res.json({
        message: "TOTP setup complete. Save your backup codes securely - they will only be shown once!",
        backupCodes,
        user: toPublicAuthUser({ ...user, totpEnabled: true, totpVerified: true }),
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error verifying TOTP setup:", error);
      res.status(500).json({ message: "Failed to verify TOTP" });
    }
  });
  
  // Team member login (Email + Password)
  app.post("/api/auth/team/login", async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;
      
      if (!email || !password) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "login_attempt",
          eventType: "team_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "missing_credentials",
        });
        return res.status(400).json({ message: "Email and password are required" });
      }
      
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email));
      
      if (!user || !user.password) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "login_attempt",
          eventType: "team_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "account_not_found",
        });
        return res.status(401).json({ message: "Invalid email or password" });
      }
      
      if (user.role !== "team_member") {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "team_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "wrong_account_type",
        });
        return res.status(401).json({ message: "Use the standard login for this account" });
      }
      
      // Skip email verification check in development for easier testing
      // In production, uncomment the check below:
      // if (!user.emailVerified) {
      //   return res.status(401).json({ message: "Please verify your email first" });
      // }
      
      if (user.archivedAt) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "team_password_login",
          outcome: "blocked",
          authMethod: "local_password",
          reasonCode: "account_archived",
        });
        return res.status(401).json({ message: "Account is archived" });
      }

      if (!user.isActive) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "team_password_login",
          outcome: "blocked",
          authMethod: "local_password",
          reasonCode: "account_disabled",
        });
        return res.status(401).json({ message: "Account is deactivated" });
      }
      
      // Verify password
      const isValidPassword = await bcrypt.compare(password, user.password);
      if (!isValidPassword) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "team_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "password_rejected",
        });
        return res.status(401).json({ message: "Invalid email or password" });
      }

      await recordRequestAuditEvent(req, {
        subjectUserId: user.id,
        eventCategory: "login_attempt",
        eventType: "password_factor",
        outcome: "success",
        authMethod: "local_password",
        reasonCode: "password_accepted",
      });

      await clearTeamSession(req, res);
      
      if (!user.totpEnabled || !user.totpVerified) {
        const secret = user.totpSecret || encryptTotpSecret(generateTotpSecret());
        await db.update(users)
          .set({ totpEnabled: true, totpSecret: secret, totpVerified: false, updatedAt: new Date() })
          .where(eq(users.id, user.id));
        await setPendingMfaChallenge(req, user.id, "enroll");
        return res.json({ requiresTotpSetup: true, message: "TOTP setup required" });
      }

      await setPendingMfaChallenge(req, user.id, "login");
      return res.json({ requiresTotp: true, message: "TOTP verification required" });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error during team login:", error);
      res.status(500).json({ message: "Failed to log in" });
    }
  });
  
  // Verify TOTP for login
  app.post("/api/auth/team/verify-totp", async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || "");
      const challenge = getPendingMfaChallenge(req, "login");
      if (!challenge) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "login_attempt",
          eventType: "totp_challenge",
          outcome: "failure",
          authMethod: "totp",
          reasonCode: "missing_or_expired_challenge",
        });
        return res.status(401).json({ message: "Login challenge is missing or expired" });
      }
      if (!/^\d{6}$/.test(code)) {
        await recordRequestAuditEvent(req, {
          subjectUserId: challenge.userId,
          eventCategory: "login_attempt",
          eventType: "totp_challenge",
          outcome: "failure",
          authMethod: "totp",
          reasonCode: "invalid_code_format",
        });
        return res.status(400).json({ message: "Enter a six-digit code" });
      }
      const [user] = await db.select().from(users).where(eq(users.id, challenge.userId));
      if (
        !user ||
        user.isActive === false ||
        Boolean(user.archivedAt) ||
        !user.totpEnabled ||
        !user.totpVerified ||
        !user.totpSecret ||
        (user.role !== "team_member" && !isDesignatedSuperAdmin(user) &&
          !(user.role === "customer" && user.totpEnabled))
      ) {
        clearPendingMfaChallenge(req);
        await recordRequestAuditEvent(req, {
          subjectUserId: challenge.userId,
          eventCategory: "login_attempt",
          eventType: "totp_challenge",
          outcome: "blocked",
          authMethod: "totp",
          reasonCode: "account_cannot_complete_mfa",
        });
        return res.status(401).json({ message: "This account cannot complete the MFA challenge" });
      }
      if (!await reserveMfaAttempt(user.id, "login")) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "totp_challenge",
          outcome: "blocked",
          authMethod: "totp",
          reasonCode: "rate_limited",
        });
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const secret = await readAndUpgradeTotpSecret(user);
      if (!verifyTotpCode(code, secret)) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "totp_challenge",
          outcome: "failure",
          authMethod: "totp",
          reasonCode: "code_rejected",
        });
        return res.status(401).json({ message: "Invalid TOTP code" });
      }
      await clearMfaAttempts(user.id, "login");
      await recordRequestAuditEvent(req, {
        subjectUserId: user.id,
        eventCategory: "login_attempt",
        eventType: "totp_challenge",
        outcome: "success",
        authMethod: "totp",
        reasonCode: "code_accepted",
      });
      await createTeamSession(req, res, user, user.role === "customer" ? 7 : 1, "password_totp");
      res.json({
        success: true,
        user: toPublicAuthUser(user),
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error verifying TOTP:", error);
      res.status(500).json({ message: "Failed to verify TOTP" });
    }
  });
  
  // Verify backup code for login (alternative to TOTP)
  app.post("/api/auth/team/verify-backup-code", async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || "");
      const challenge = getPendingMfaChallenge(req, "login");
      if (!challenge) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "backup_code",
          eventType: "backup_code_login",
          outcome: "failure",
          authMethod: "backup_code",
          reasonCode: "missing_or_expired_challenge",
        });
        return res.status(401).json({ message: "Login challenge is missing or expired" });
      }
      const [user] = await db.select().from(users).where(eq(users.id, challenge.userId));
      if (
        !user ||
        user.isActive === false ||
        Boolean(user.archivedAt) ||
        !user.totpEnabled ||
        !user.totpVerified ||
        (user.role !== "team_member" && user.role !== "customer" && !isDesignatedSuperAdmin(user))
      ) {
        clearPendingMfaChallenge(req);
        await recordRequestAuditEvent(req, {
          subjectUserId: challenge.userId,
          eventCategory: "backup_code",
          eventType: "backup_code_login",
          outcome: "blocked",
          authMethod: "backup_code",
          reasonCode: "account_cannot_complete_mfa",
        });
        return res.status(401).json({ message: "This account cannot complete the MFA challenge" });
      }
      if (!await reserveMfaAttempt(user.id, "login")) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "backup_code",
          eventType: "backup_code_login",
          outcome: "blocked",
          authMethod: "backup_code",
          reasonCode: "rate_limited",
        });
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const result = await consumeBackupCode(user.id, code, user.backupCodes, trustedIpAddress(req));
      if (!result.valid) {
        return res.status(401).json({ message: "Invalid backup code" });
      }
      await clearMfaAttempts(user.id, "login");
      await createTeamSession(req, res, user, user.role === "customer" ? 7 : 1, "password_backup_code");
      res.json({
        success: true,
        message: `Login successful. You have ${result.remaining} backup codes remaining.`,
        remainingCodes: result.remaining,
        user: toPublicAuthUser(user),
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error verifying backup code:", error);
      res.status(500).json({ message: "Failed to verify backup code" });
    }
  });

  // Customer login (Email + Password, requires email verification)
  app.post("/api/auth/customer/login", async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;
      
      if (!email || !password) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "login_attempt",
          eventType: "customer_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "missing_credentials",
        });
        return res.status(400).json({ message: "Email and password are required" });
      }
      
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email.toLowerCase()));
      
      if (!user || !user.password) {
        await recordRequestAuditEvent(req, {
          subjectUserId: null,
          eventCategory: "login_attempt",
          eventType: "customer_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "account_not_found",
        });
        return res.status(401).json({ message: "Invalid email or password" });
      }
      
      if (!user.isActive) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "customer_password_login",
          outcome: "blocked",
          authMethod: "local_password",
          reasonCode: "account_disabled",
        });
        return res.status(401).json({ message: "Account is deactivated" });
      }

      if (user.role !== "customer" && user.role !== "team_member" && !isDesignatedSuperAdmin(user)) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "customer_password_login",
          outcome: "blocked",
          authMethod: "local_password",
          reasonCode: "account_role_blocked",
        });
        return res.status(401).json({ message: "This account role cannot use password sign-in" });
      }
      
      // Verify password
      const isValidPassword = await bcrypt.compare(password, user.password);
      if (!isValidPassword) {
        await recordRequestAuditEvent(req, {
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "customer_password_login",
          outcome: "failure",
          authMethod: "local_password",
          reasonCode: "password_rejected",
        });
        return res.status(401).json({ message: "Invalid email or password" });
      }

      await recordRequestAuditEvent(req, {
        subjectUserId: user.id,
        eventCategory: "login_attempt",
        eventType: "password_factor",
        outcome: "success",
        authMethod: "local_password",
        reasonCode: "password_accepted",
      });

      await clearTeamSession(req, res);
      
      // Email verification bypassed - skip check
      // if (!user.emailVerified) {
      //   return res.status(401).json({ 
      //     message: "Please verify your email first",
      //     requiresEmailVerification: true,
      //     email: user.email,
      //   });
      // }
      
      if (user.role === "team_member" || isDesignatedSuperAdmin(user) || user.totpEnabled) {
        if (!user.totpEnabled || !user.totpVerified) {
          const secret = user.totpSecret || encryptTotpSecret(generateTotpSecret());
          await db.update(users)
            .set({ totpEnabled: true, totpSecret: secret, totpVerified: false, updatedAt: new Date() })
            .where(eq(users.id, user.id));
          await setPendingMfaChallenge(req, user.id, "enroll");
          return res.json({ requiresTotpSetup: true, message: "TOTP setup required" });
        }
        await setPendingMfaChallenge(req, user.id, "login");
        return res.json({ requiresTotp: true, message: "TOTP verification required" });
      }
      
      // Generate session token
      const sessionToken = crypto.randomBytes(32).toString("hex");
      const sessionExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      
      // Store session token in database
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx.update(users)
          .set({
            sessionToken,
            sessionExpires,
            lastLoginAt: now,
            updatedAt: now,
          })
          .where(eq(users.id, user.id));
        await recordAuthAuditEvent({
          subjectUserId: user.id,
          eventCategory: "login_attempt",
          eventType: "login_completed",
          outcome: "success",
          authMethod: "local_password",
          ipAddress: trustedIpAddress(req),
          reasonCode: "authentication_complete",
        }, tx);
      });
      
      // Set HTTP-only cookie with session token
      res.cookie("team_session", sessionToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: "/",
      });
      
      res.json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
        },
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error during customer login:", error);
      res.status(500).json({ message: "Failed to log in" });
    }
  });
  
  // ============ INVITATION MANAGEMENT (Super Admin only) ============
  
  // Create invitation
  app.post("/api/auth/invitations", isAuthenticated, async (req: any, res: Response) => {
    try {
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user || user.role !== "super_admin" || !isSuperAdmin(user.id, user.email)) {
        return res.status(403).json({ message: "Only Super Admin can invite team members" });
      }
      
      const { email, role = "team_member" } = req.body;
      
      if (!email) {
        return res.status(400).json({ message: "Email is required" });
      }
      if (role !== "team_member") {
        return res.status(400).json({ message: "Only team-member invitations are supported" });
      }
      
      // Check if user already exists
      const [existingUser] = await db
        .select()
        .from(users)
        .where(eq(users.email, email));
      
      if (existingUser) {
        return res.status(400).json({ message: "User with this email already exists" });
      }
      
      // Check for pending invitation
      const [pendingInvitation] = await db
        .select()
        .from(invitations)
        .where(and(
          eq(invitations.email, email),
          eq(invitations.status, "pending")
        ));
      
      if (pendingInvitation) {
        return res.status(400).json({ message: "Invitation already sent to this email" });
      }
      
      // Create invitation token
      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      
      const inviteUrl = `/register?token=${token}`;
      
      // Send invitation email with request-derived base URL
      const inviterName = user.firstName && user.lastName 
        ? `${user.firstName} ${user.lastName}` 
        : user.email;
      const baseUrl = getBaseUrlFromRequest(req);
      
      const emailSent = await sendTeamInvitationEmail(email, token, inviterName || undefined, baseUrl);
      
      // Create invitation with email status
      const [invitation] = await db
        .insert(invitations)
        .values({
          email,
          role,
          invitedBy: userId,
          token,
          expiresAt,
          status: "pending",
          emailSent,
          emailSentAt: emailSent ? new Date() : null,
        })
        .returning();
      
      if (!emailSent) {
        console.warn(`Failed to send invitation email to ${email}, but invitation was created`);
      }
      
      res.status(201).json({
        message: emailSent ? "Invitation sent successfully" : "Invitation created (email delivery failed)",
        emailSent,
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
          emailSent: invitation.emailSent,
          emailSentAt: invitation.emailSentAt,
          inviteUrl,
        },
      });
    } catch (error) {
      console.error("Error creating invitation:", error);
      res.status(500).json({ message: "Failed to create invitation" });
    }
  });
  
  // Get all invitations (Super Admin only)
  app.get("/api/auth/invitations", isAuthenticated, async (req: any, res: Response) => {
    try {
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user || user.role !== "super_admin" || !isSuperAdmin(user.id, user.email)) {
        return res.status(403).json({ message: "Only Super Admin can view invitations" });
      }
      
      const allInvitations = await db.select().from(invitations);
      res.json(allInvitations);
    } catch (error) {
      console.error("Error fetching invitations:", error);
      res.status(500).json({ message: "Failed to fetch invitations" });
    }
  });
  
  // Revoke invitation (Super Admin only)
  app.delete("/api/auth/invitations/:id", isAuthenticated, async (req: any, res: Response) => {
    try {
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user || user.role !== "super_admin" || !isSuperAdmin(user.id, user.email)) {
        return res.status(403).json({ message: "Only Super Admin can revoke invitations" });
      }
      
      const { id } = req.params;
      
      await db.update(invitations)
        .set({ status: "revoked" })
        .where(eq(invitations.id, id));
      
      res.json({ message: "Invitation revoked" });
    } catch (error) {
      console.error("Error revoking invitation:", error);
      res.status(500).json({ message: "Failed to revoke invitation" });
    }
  });
  
  // Resend invitation email (Super Admin only)
  app.post("/api/auth/invitations/:id/resend", isAuthenticated, async (req: any, res: Response) => {
    try {
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user || user.role !== "super_admin" || !isSuperAdmin(user.id, user.email)) {
        return res.status(403).json({ message: "Only Super Admin can resend invitations" });
      }
      
      const { id } = req.params;
      
      // Get the invitation
      const [invitation] = await db
        .select()
        .from(invitations)
        .where(eq(invitations.id, id));
      
      if (!invitation) {
        return res.status(404).json({ message: "Invitation not found" });
      }
      
      if (invitation.status !== "pending") {
        return res.status(400).json({ message: "Can only resend pending invitations" });
      }
      
      // Check if expired
      if (new Date(invitation.expiresAt) < new Date()) {
        return res.status(400).json({ message: "Invitation has expired" });
      }
      
      // Send the email with request-derived base URL
      const inviterName = user.firstName && user.lastName 
        ? `${user.firstName} ${user.lastName}` 
        : user.email;
      const baseUrl = getBaseUrlFromRequest(req);
      
      const emailSent = await sendTeamInvitationEmail(invitation.email, invitation.token, inviterName || undefined, baseUrl);
      
      if (emailSent) {
        // Update invitation with new email sent timestamp
        await db.update(invitations)
          .set({ 
            emailSent: true, 
            emailSentAt: new Date() 
          })
          .where(eq(invitations.id, id));
        
        res.json({ 
          message: "Invitation email resent successfully",
          emailSent: true,
          emailSentAt: new Date()
        });
      } else {
        res.status(500).json({ 
          message: "Failed to send invitation email",
          emailSent: false
        });
      }
    } catch (error) {
      console.error("Error resending invitation:", error);
      res.status(500).json({ message: "Failed to resend invitation" });
    }
  });
  
  // ============ USER MANAGEMENT (Super Admin only) ============
  
  // Get non-archived team members (Super Admin only).
  app.get("/api/auth/team-members", isAuthenticated, async (req: any, res: Response): Promise<void> => {
    try {
      const admin = await getDesignatedSuperAdmin(req);
      if (!admin) {
        res.status(403).json({ message: "Only Super Admin can view team members" });
        return;
      }

      res.json(await getTeamMemberSummaries(false));
    } catch (error) {
      console.error("Error fetching team members:", error);
      res.status(500).json({ message: "Failed to fetch team members" });
    }
  });

  app.get("/api/auth/team-members/archived", isAuthenticated, async (req: any, res: Response): Promise<void> => {
    try {
      const admin = await getDesignatedSuperAdmin(req);
      if (!admin) {
        res.status(403).json({ message: "Only Super Admin can view archived team members" });
        return;
      }

      res.json(await getTeamMemberSummaries(true));
    } catch (error) {
      console.error("Error fetching archived team members:", error);
      res.status(500).json({ message: "Failed to fetch archived team members" });
    }
  });

  // Enable/disable a non-archived team member with fresh SuperAdmin TOTP.
  app.patch("/api/auth/team-members/:id/status", isAuthenticated, async (req: any, res: Response): Promise<void> => {
    try {
      const admin = await getDesignatedSuperAdmin(req);
      if (!admin) {
        res.status(403).json({ message: "Only Super Admin can manage team members" });
        return;
      }
      const id = String(req.params.id || "");
      const { isActive, reasonCode, totpCode } = req.body ?? {};
      if (typeof isActive !== "boolean") {
        res.status(400).json({ message: "isActive must be a boolean" });
        return;
      }
      const action = isActive ? "reactivate" : "disable";
      if (!ACCOUNT_ACTION_REASONS[action].has(String(reasonCode || ""))) {
        res.status(400).json({ message: "Choose a valid reason for this status change" });
        return;
      }
      if (!id || id === admin.id) {
        res.status(400).json({ message: "Select another team member" });
        return;
      }
      const [target] = await db.select().from(users).where(and(
        eq(users.id, id),
        eq(users.role, "team_member"),
      ));
      if (!target) {
        res.status(404).json({ message: "Team member not found" });
        return;
      }
      if (target.archivedAt) {
        res.status(409).json({ message: "Restore the archived account before changing its status" });
        return;
      }

      const stepUp = await verifySuperAdminStepUp(req, admin, target.id, `account_${action}`, String(totpCode || ""));
      if (!stepUp.ok) {
        res.status(stepUp.status).json({ message: stepUp.message });
        return;
      }

      const result = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(users).where(and(
          eq(users.id, id),
          eq(users.role, "team_member"),
        )).for("update");
        if (!current) return { kind: "missing" as const };
        if (current.archivedAt) return { kind: "archived" as const };

        const wasActive = current.isActive === true;
        if (wasActive === isActive) {
          return { kind: "unchanged" as const, updated: current };
        }

        const now = await nextAccountStatusTimestamp(tx, current.id);
        const [updated] = await tx.update(users)
          .set({
            isActive,
            ...(isActive
              ? { reactivatedAt: now }
              : { sessionToken: null, sessionExpires: null }),
            updatedAt: now,
          })
          .where(eq(users.id, current.id))
          .returning();

        await recordAuthAuditEvent({
          subjectUserId: current.id,
          actorUserId: admin.id,
          eventCategory: "account_status",
          eventType: isActive ? "account_enabled" : "account_disabled",
          outcome: "success",
          authMethod: "superadmin_totp",
          occurredAt: now,
          ipAddress: trustedIpAddress(req),
          reasonCode,
        }, tx);
        return { kind: "updated" as const, updated };
      });

      if (result.kind === "missing") {
        res.status(404).json({ message: "User not found" });
        return;
      }
      if (result.kind === "archived") {
        res.status(409).json({ message: "Restore the archived account before changing its status" });
        return;
      }

      const changed = result.kind === "updated";
      const notificationSent = changed
        ? await sendAccountLifecycleNotice(
            result.updated.email || "",
            result.updated.firstName || undefined,
            isActive ? "reactivated" : "disabled",
            String(reasonCode),
          )
        : null;
      res.json({
        message: changed
          ? `User ${isActive ? "reactivated" : "disabled"}`
          : `User was already ${isActive ? "active" : "disabled"}`,
        notificationSent,
        user: {
          id: result.updated.id,
          email: result.updated.email,
          isActive: result.updated.isActive === true,
          reactivatedAt: result.updated.reactivatedAt,
          archivedAt: result.updated.archivedAt,
          statusChanged: changed,
        },
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error updating team member status:", error);
      res.status(500).json({ message: "Failed to update team member status" });
    }
  });

  app.post("/api/auth/team-members/:id/archive", isAuthenticated, async (req: any, res: Response): Promise<void> => {
    try {
      const admin = await getDesignatedSuperAdmin(req);
      if (!admin) {
        res.status(403).json({ message: "Only Super Admin can archive team members" });
        return;
      }
      const id = String(req.params.id || "");
      const { reasonCode, totpCode } = req.body ?? {};
      if (!ACCOUNT_ACTION_REASONS.archive.has(String(reasonCode || ""))) {
        res.status(400).json({ message: "Choose a valid archive reason" });
        return;
      }
      if (!id || id === admin.id) {
        res.status(400).json({ message: "Select another team member" });
        return;
      }
      const [target] = await db.select().from(users).where(and(
        eq(users.id, id),
        eq(users.role, "team_member"),
      ));
      if (!target) {
        res.status(404).json({ message: "Team member not found" });
        return;
      }
      if (target.archivedAt) {
        res.status(409).json({ message: "This account is already archived" });
        return;
      }

      const stepUp = await verifySuperAdminStepUp(req, admin, target.id, "account_archive", String(totpCode || ""));
      if (!stepUp.ok) {
        res.status(stepUp.status).json({ message: stepUp.message });
        return;
      }

      const result = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(users).where(and(
          eq(users.id, id),
          eq(users.role, "team_member"),
        )).for("update");
        if (!current) return { kind: "missing" as const };
        if (current.archivedAt) return { kind: "already_archived" as const, updated: current };
        const now = await nextAccountStatusTimestamp(tx, current.id);
        const [updated] = await tx.update(users)
          .set({
            archivedAt: now,
            isActive: false,
            sessionToken: null,
            sessionExpires: null,
            updatedAt: now,
          })
          .where(eq(users.id, current.id))
          .returning();
        await recordAuthAuditEvent({
          subjectUserId: current.id,
          actorUserId: admin.id,
          eventCategory: "account_status",
          eventType: "account_archived",
          outcome: "success",
          authMethod: "superadmin_totp",
          occurredAt: now,
          ipAddress: trustedIpAddress(req),
          reasonCode,
        }, tx);
        return { kind: "archived" as const, updated };
      });
      if (result.kind === "missing") {
        res.status(404).json({ message: "Team member not found" });
        return;
      }
      if (result.kind === "already_archived") {
        res.status(409).json({ message: "This account is already archived" });
        return;
      }

      const notificationSent = await sendAccountLifecycleNotice(
        result.updated.email || "",
        result.updated.firstName || undefined,
        "archived",
        String(reasonCode),
      );
      res.json({
        message: "User archived and signed out",
        notificationSent,
        user: {
          id: result.updated.id,
          email: result.updated.email,
          isActive: result.updated.isActive === true,
          archivedAt: result.updated.archivedAt,
          reactivatedAt: result.updated.reactivatedAt,
        },
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error archiving team member:", error);
      res.status(500).json({ message: "Failed to archive team member" });
    }
  });

  app.post("/api/auth/team-members/:id/restore", isAuthenticated, async (req: any, res: Response): Promise<void> => {
    try {
      const admin = await getDesignatedSuperAdmin(req);
      if (!admin) {
        res.status(403).json({ message: "Only Super Admin can restore team members" });
        return;
      }
      const id = String(req.params.id || "");
      const { reasonCode, totpCode } = req.body ?? {};
      if (!ACCOUNT_ACTION_REASONS.restore.has(String(reasonCode || ""))) {
        res.status(400).json({ message: "Choose a valid restore reason" });
        return;
      }
      if (!id || id === admin.id) {
        res.status(400).json({ message: "Select another team member" });
        return;
      }
      const [target] = await db.select().from(users).where(and(
        eq(users.id, id),
        eq(users.role, "team_member"),
      ));
      if (!target) {
        res.status(404).json({ message: "Team member not found" });
        return;
      }
      if (!target.archivedAt) {
        res.status(409).json({ message: "This account is not archived" });
        return;
      }

      const stepUp = await verifySuperAdminStepUp(req, admin, target.id, "account_restore", String(totpCode || ""));
      if (!stepUp.ok) {
        res.status(stepUp.status).json({ message: stepUp.message });
        return;
      }

      const result = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(users).where(and(
          eq(users.id, id),
          eq(users.role, "team_member"),
        )).for("update");
        if (!current) return { kind: "missing" as const };
        if (!current.archivedAt) return { kind: "not_archived" as const, updated: current };
        const now = await nextAccountStatusTimestamp(tx, current.id);
        const [updated] = await tx.update(users)
          .set({ archivedAt: null, isActive: false, updatedAt: now })
          .where(eq(users.id, current.id))
          .returning();
        await recordAuthAuditEvent({
          subjectUserId: current.id,
          actorUserId: admin.id,
          eventCategory: "account_status",
          eventType: "account_restored",
          outcome: "success",
          authMethod: "superadmin_totp",
          occurredAt: now,
          ipAddress: trustedIpAddress(req),
          reasonCode,
        }, tx);
        return { kind: "restored" as const, updated };
      });
      if (result.kind === "missing") {
        res.status(404).json({ message: "Team member not found" });
        return;
      }
      if (result.kind === "not_archived") {
        res.status(409).json({ message: "This account is not archived" });
        return;
      }

      const notificationSent = await sendAccountLifecycleNotice(
        result.updated.email || "",
        result.updated.firstName || undefined,
        "restored",
        String(reasonCode),
      );
      res.json({
        message: "Archive removed. The account remains disabled until explicitly reactivated.",
        notificationSent,
        user: {
          id: result.updated.id,
          email: result.updated.email,
          isActive: result.updated.isActive === true,
          archivedAt: result.updated.archivedAt,
          reactivatedAt: result.updated.reactivatedAt,
        },
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error restoring archived team member:", error);
      res.status(500).json({ message: "Failed to restore archived team member" });
    }
  });

  app.get("/api/auth/team-members/:id/audit", isAuthenticated, async (req: any, res: Response) => {
    try {
      const adminId = req.user?.claims?.sub;
      const admin = adminId ? await authStorage.getUser(adminId) : null;
      if (!admin || admin.role !== "super_admin" || !isSuperAdmin(admin.id, admin.email)) {
        res.status(403).json({ message: "Only Super Admin can view authentication history" });
        return;
      }

      const targetId = String(req.params.id || "");
      const [target] = await db.select({
        id: users.id,
        email: users.email,
        reactivatedAt: users.reactivatedAt,
        archivedAt: users.archivedAt,
        isActive: users.isActive,
      }).from(users).where(and(
        eq(users.id, targetId),
        eq(users.role, "team_member"),
      ));
      if (!target) {
        res.status(404).json({ message: "Team member not found" });
        return;
      }

      const requestedCategory = typeof req.query.category === "string"
        ? req.query.category
        : "all";
      const allowedCategories = ["all", "mfa_recovery", ...AUTH_AUDIT_EVENT_CATEGORIES];
      if (!allowedCategories.includes(requestedCategory)) {
        res.status(400).json({ message: "Choose a valid audit category" });
        return;
      }

      const categories = requestedCategory === "all"
        ? AUTH_AUDIT_EVENT_CATEGORIES
        : AUTH_AUDIT_EVENT_CATEGORIES.filter((category) => category === requestedCategory);
      const categorizedEvents = await Promise.all(categories.map(async (category) =>
        db.select({
          id: authAuditEvents.id,
          eventCategory: authAuditEvents.eventCategory,
          eventType: authAuditEvents.eventType,
          outcome: authAuditEvents.outcome,
          authMethod: authAuditEvents.authMethod,
          occurredAt: authAuditEvents.occurredAt,
          ipAddress: authAuditEvents.ipAddress,
          reasonCode: authAuditEvents.reasonCode,
          actorEmail: users.email,
        })
          .from(authAuditEvents)
          .leftJoin(users, eq(users.id, authAuditEvents.actorUserId))
          .where(and(
            eq(authAuditEvents.subjectUserId, target.id),
            eq(authAuditEvents.eventCategory, category),
          ))
          .orderBy(desc(authAuditEvents.occurredAt), desc(authAuditEvents.id))
          .limit(10)
      ));

      const recoveryEvents = requestedCategory === "all" || requestedCategory === "mfa_recovery"
        ? await db.select({
            id: authMfaRecoveryEvents.id,
            action: authMfaRecoveryEvents.action,
            reasonCode: authMfaRecoveryEvents.reasonCode,
            occurredAt: authMfaRecoveryEvents.occurredAt,
            ipAddress: authMfaRecoveryEvents.ipAddress,
            actorEmail: users.email,
          })
            .from(authMfaRecoveryEvents)
            .leftJoin(users, eq(users.id, authMfaRecoveryEvents.actorUserId))
            .where(and(
              eq(authMfaRecoveryEvents.targetUserId, target.id),
              eq(authMfaRecoveryEvents.action, "admin_reset"),
            ))
            .orderBy(desc(authMfaRecoveryEvents.occurredAt), desc(authMfaRecoveryEvents.id))
            .limit(10)
        : [];
      const recoveryAttestations = requestedCategory === "mfa_recovery"
        ? await db.select({
            id: authAuditEvents.id,
            eventCategory: authAuditEvents.eventCategory,
            eventType: authAuditEvents.eventType,
            outcome: authAuditEvents.outcome,
            authMethod: authAuditEvents.authMethod,
            occurredAt: authAuditEvents.occurredAt,
            ipAddress: authAuditEvents.ipAddress,
            reasonCode: authAuditEvents.reasonCode,
            actorEmail: users.email,
          })
            .from(authAuditEvents)
            .leftJoin(users, eq(users.id, authAuditEvents.actorUserId))
            .where(and(
              eq(authAuditEvents.subjectUserId, target.id),
              eq(authAuditEvents.eventCategory, "mfa_lifecycle"),
              eq(authAuditEvents.eventType, "mfa_recovery_identity_vetted"),
            ))
            .orderBy(desc(authAuditEvents.occurredAt), desc(authAuditEvents.id))
            .limit(10)
        : [];

      const events = [
        ...categorizedEvents.flat(),
        ...recoveryAttestations.map((event) => ({ ...event, eventCategory: "mfa_recovery" })),
        ...recoveryEvents.map((event) => ({
          id: event.id,
          eventCategory: "mfa_recovery",
          eventType: event.action,
          outcome: "success",
          authMethod: "superadmin_totp",
          occurredAt: event.occurredAt,
          ipAddress: event.ipAddress,
          reasonCode: event.reasonCode,
          actorEmail: event.actorEmail,
        })),
      ].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());

      res.json({ target, events });
    } catch (error) {
      console.error("Error fetching team member audit history:", error);
      res.status(500).json({ message: "Failed to fetch authentication history" });
    }
  });

  // SuperAdmin resets another team member's MFA only after fresh TOTP confirmation.
  app.post("/api/auth/team-members/:id/mfa-reset", isAuthenticated, async (req: any, res: Response): Promise<void> => {
    try {
      const actor = await getDesignatedSuperAdmin(req);
      if (!actor) {
        res.status(403).json({ message: "Only the configured SuperAdmin can reset MFA" });
        return;
      }

      const targetId = String(req.params.id || "");
      if (!targetId || targetId === actor.id) {
        res.status(400).json({ message: "Select another team member to reset" });
        return;
      }
      const reasonCode = String(req.body?.reasonCode || "");
      const code = String(req.body?.totpCode || "");
      if (!MFA_RESET_REASONS.has(reasonCode)) {
        res.status(400).json({ message: "Choose a valid reset reason" });
        return;
      }
      const [target] = await db.select().from(users).where(and(
        eq(users.id, targetId),
        eq(users.role, "team_member"),
      ));
      if (!target) {
        res.status(404).json({ message: "Team member not found" });
        return;
      }
      if (req.body?.identityVetted !== true) {
        await recordRequestAuditEvent(req, {
          subjectUserId: target.id,
          actorUserId: actor.id,
          eventCategory: "mfa_lifecycle",
          eventType: "mfa_recovery_identity_vetting",
          outcome: "blocked",
          authMethod: "superadmin_action",
          reasonCode: "attestation_required",
        });
        res.status(400).json({ message: "Confirm that identity vetting is complete before resetting MFA" });
        return;
      }
      const stepUp = await verifySuperAdminStepUp(req, actor, target.id, "mfa_recovery", code);
      if (!stepUp.ok) {
        res.status(stepUp.status).json({ message: stepUp.message });
        return;
      }

      const now = new Date();
      await db.transaction(async (tx) => {
        await recordAuthAuditEvent({
          subjectUserId: target.id,
          actorUserId: actor.id,
          eventCategory: "mfa_lifecycle",
          eventType: "mfa_recovery_identity_vetted",
          outcome: "success",
          authMethod: "superadmin_totp",
          ipAddress: trustedIpAddress(req),
          reasonCode,
        }, tx);
        await tx.update(authMfaBackupCodes)
          .set({ revokedAt: now })
          .where(and(
            eq(authMfaBackupCodes.userId, target.id),
            isNull(authMfaBackupCodes.usedAt),
            isNull(authMfaBackupCodes.revokedAt),
          ));
        await recordAuthAuditEvent({
          subjectUserId: target.id,
          actorUserId: actor.id,
          eventCategory: "backup_code",
          eventType: "backup_codes_revoked",
          outcome: "success",
          authMethod: "superadmin_totp",
          ipAddress: trustedIpAddress(req),
          reasonCode: "mfa_admin_reset",
        }, tx);
        await tx.update(users)
          .set({
            totpEnabled: true,
            totpSecret: null,
            totpVerified: false,
            backupCodes: JSON.stringify([]),
            sessionToken: null,
            sessionExpires: null,
            updatedAt: now,
          })
          .where(eq(users.id, target.id));
        await recordMfaRecoveryEvent({
          actorUserId: actor.id,
          targetUserId: target.id,
          action: "admin_reset",
          reasonCode,
          occurredAt: now,
          ipAddress: trustedIpAddress(req),
        }, tx);
      });

      const notificationSent = await sendMfaResetNotice(
        target.email || "",
        target.firstName || undefined,
        reasonCode,
      );
      res.json({
        success: true,
        message: "MFA reset. The team member must enroll again at their next login.",
        notificationSent,
      });
    } catch (error) {
      if (respondToAuthAuditFailure(res, error)) return;
      console.error("Error resetting team member MFA:", error);
      res.status(500).json({ message: "Failed to reset MFA" });
    }
  });
  
  // Check invitation validity
  app.get("/api/auth/invitations/check/:token", async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token || "");
      
      const [invitation] = await db
        .select()
        .from(invitations)
        .where(eq(invitations.token, token));
      
      if (!invitation) {
        return res.status(404).json({ valid: false, message: "Invitation not found" });
      }
      
      if (invitation.status !== "pending") {
        return res.status(400).json({ 
          valid: false, 
          message: invitation.status === "accepted" ? "Invitation already used" : "Invitation is no longer valid" 
        });
      }
      
      if (new Date() > invitation.expiresAt) {
        return res.status(400).json({ valid: false, message: "Invitation has expired" });
      }
      
      res.json({
        valid: true,
        email: invitation.email,
        role: invitation.role,
      });
    } catch (error) {
      console.error("Error checking invitation:", error);
      res.status(500).json({ message: "Failed to check invitation" });
    }
  });
}
