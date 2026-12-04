import type { Express, Request, Response } from "express";
import { authStorage } from "./storage";
import { handleOidcLogout, isAuthenticated } from "./replitAuth";
import { getSafeReturnTo, sendLogoutDestination } from "./logout";
import { db } from "../../db";
import { users, invitations, authMfaBackupCodes, authMfaRecoveryEvents } from "../../models/auth";
import { eq, and, isNull, sql } from "drizzle-orm";
import bcrypt from "bcryptjs";
import speakeasy from "speakeasy";
import QRCode from "qrcode";
import crypto from "crypto";
import { bindLocalSuperAdminMfa, hasLocalSuperAdminMfa, isDesignatedSuperAdmin } from "./local-mfa-session";
import { sendVerificationEmail, sendTeamInvitationEmail, sendMfaResetNotice, getBaseUrlFromRequest } from "../../services/email";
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

// Super Admin email - this email will have super admin privileges
const SUPER_ADMIN_EMAIL = "webadmin@mentorsworld.org";

// Helper to check if user is Super Admin
function isSuperAdmin(userId: string, email?: string | null): boolean {
  // Super Admin is determined by email match
  if (!email) return false;
  return email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();
}

function toPublicAuthUser(user: typeof users.$inferSelect, mfaRequired = false, requiresTotpSetup = false) {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    profileImageUrl: user.profileImageUrl,
    role: user.role === "super_admin" && !isSuperAdmin(user.id, user.email) ? "customer" : user.role,
    mfaRequired,
    requiresTotpSetup,
    requiresTotpVerification: mfaRequired && !requiresTotpSetup,
  };
}

// MentorsWorld branding for TOTP
const TOTP_ISSUER = "MentorsWorld";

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

function generateTotpUri(email: string, secret: string): string {
  return speakeasy.otpauthURL({
    secret,
    label: email,
    issuer: TOTP_ISSUER,
    encoding: "base32",
  });
}

const MFA_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const SUPER_ADMIN_MFA_TTL_MS = 12 * 60 * 60 * 1000;
const MFA_RESET_REASONS = new Set([
  "user_lost_authenticator",
  "user_lost_backup_codes",
  "suspected_compromise",
]);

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

function isAuthenticatedSuperAdmin(req: any): boolean {
  const claims = req.user?.claims;
  return Boolean(
    req.isAuthenticated?.() &&
    claims?.sub &&
    typeof claims?.email === "string" &&
    claims.email.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase()
  );
}

function isSuperAdminMfaVerified(req: any, userId: string): boolean {
  const session = req.session;
  const verifiedAt = Number(session?.superAdminMfaVerifiedAt || 0);
  return session?.superAdminMfaUserId === userId &&
    verifiedAt > 0 &&
    Date.now() - verifiedAt <= SUPER_ADMIN_MFA_TTL_MS;
}

async function getMfaSetupAccount(req: any) {
  let userId: string | null = null;
  const oidcSuperAdmin = isAuthenticatedSuperAdmin(req);
  if (oidcSuperAdmin) {
    userId = String(req.user.claims.sub);
  } else {
    userId = getPendingMfaChallenge(req, "enroll")?.userId ?? null;
  }
  if (!userId) return null;
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user || user.isActive === false) return null;
  if (oidcSuperAdmin && !isSuperAdmin(user.id, user.email)) return null;
  if (!oidcSuperAdmin && user.role !== "team_member" &&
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

function markSuperAdminMfaVerified(req: any, userId: string) {
  req.session.superAdminMfaUserId = userId;
  req.session.superAdminMfaVerifiedAt = Date.now();
}

async function saveMfaSession(req: any): Promise<void> {
  if (!req.session?.save) throw new Error("Authentication session is unavailable");
  await new Promise<void>((resolve, reject) => {
    req.session.save((error: unknown) => error ? reject(error) : resolve());
  });
}

async function createTeamSession(req: any, res: Response, user: typeof users.$inferSelect, days = 1) {
  const sessionToken = crypto.randomBytes(32).toString("hex");
  const expiresMs = days * 24 * 60 * 60 * 1000;
  const sessionExpires = new Date(Date.now() + expiresMs);
  if (isDesignatedSuperAdmin(user)) {
    bindLocalSuperAdminMfa(req, user.id, sessionToken);
    clearPendingMfaChallenge(req);
    await saveMfaSession(req);
  }
  await db.update(users)
    .set({ sessionToken, sessionExpires, lastLoginAt: new Date(), updatedAt: new Date() })
    .where(eq(users.id, user.id));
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
    
    if (!user.isActive) {
      res.clearCookie("team_session");
      return next(); // User deactivated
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
  
  // Get current authenticated user (supports both Replit Auth and team member auth)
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
      
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Check if this user should be super admin
      const shouldBeSuperAdmin = isSuperAdmin(userId, user.email);
      
      // Update role if needed
      if (shouldBeSuperAdmin && user.role !== "super_admin") {
        const [updatedUser] = await db
          .update(users)
          .set({ role: "super_admin", updatedAt: new Date() })
          .where(eq(users.id, userId))
          .returning();
        if (!updatedUser) return res.status(404).json({ message: "User not found" });
        const mfaRequired = !isSuperAdminMfaVerified(req, userId);
        const requiresTotpSetup = !updatedUser.totpEnabled || !updatedUser.totpVerified;
        return res.json(toPublicAuthUser(updatedUser, mfaRequired, requiresTotpSetup));
      }

      const mfaRequired = shouldBeSuperAdmin && !isSuperAdminMfaVerified(req, userId);
      const requiresTotpSetup = shouldBeSuperAdmin && (!user.totpEnabled || !user.totpVerified);
      res.json(toPublicAuthUser(user, mfaRequired, requiresTotpSetup));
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
      
      // Check if this user should be super admin
      const shouldBeSuperAdmin = isSuperAdmin(userId, user.email);
      
      // Update role if needed
      if (shouldBeSuperAdmin && user.role !== "super_admin") {
        const [updatedUser] = await db
          .update(users)
          .set({ role: "super_admin", updatedAt: new Date() })
          .where(eq(users.id, userId))
          .returning();
        if (!updatedUser) return res.status(404).json({ message: "User not found" });
        return res.json(toPublicAuthUser(updatedUser));
      }
      
      res.json(toPublicAuthUser(user));
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });
  
  // ============ TEAM MEMBER AUTHENTICATION ============
  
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
      const [newUser] = await db
        .insert(users)
        .values({
          email: invitation.email,
          role: invitation.role as any,
          password: hashedPassword,
          invitedBy: invitation.invitedBy,
          emailVerificationToken,
          emailVerificationExpires,
          totpSecret,
          totpEnabled: true, // TOTP is required for team members
          totpVerified: false,
          emailVerified: true, // Email verified via invitation link
          isActive: true,
        })
        .returning();
      
      // Mark invitation as accepted
      await db.update(invitations)
        .set({ status: "accepted", acceptedAt: new Date() })
        .where(eq(invitations.id, invitation.id));

      await setPendingMfaChallenge(req, newUser.id, "enroll");
      
      res.status(201).json({
        message: "Registration successful. Complete two-factor setup to continue.",
        requiresTotpSetup: true,
      });
    } catch (error: any) {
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
      const [newUser] = await db
        .insert(users)
        .values({
          email: email.toLowerCase(),
          role: shouldBeSuperAdmin ? "super_admin" : "customer",
          password: hashedPassword,
          firstName: firstName || null,
          lastName: lastName || null,
          emailVerified: true, // Bypassed - auto-verify for now
          emailVerificationToken,
          emailVerificationExpires,
          isActive: true,
          totpEnabled: false,
          totpVerified: false,
        })
        .returning();
      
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
      await db.update(users)
        .set({ sessionToken, sessionExpires, lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(users.id, user.id));
      res.cookie("team_session", sessionToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: "/",
      });
      res.redirect("/user-home?verified=true");
    } catch (error) {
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

      const otpauth = generateTotpUri(user.email || "user", secret);
      const qrCode = await QRCode.toDataURL(otpauth, { errorCorrectionLevel: "H", margin: 2 });
      res.json({
        qrCode,
        secret,
        issuer: TOTP_ISSUER,
        account: user.email,
        user: toPublicAuthUser(user),
      });
    } catch (error) {
      console.error("Error getting TOTP setup:", error);
      res.status(500).json({ message: "Failed to get TOTP setup" });
    }
  });
  
  // Verify and complete TOTP setup
  app.post("/api/auth/totp/verify-setup", async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || "");
      const user = await getMfaSetupAccount(req);
      if (!user) return res.status(403).json({ message: "A valid enrollment session is required" });
      if (user.totpVerified) return res.status(409).json({ message: "TOTP is already enabled" });
      if (!user.totpSecret) return res.status(400).json({ message: "Start setup before verifying a code" });
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ message: "Enter a six-digit code" });
      const purpose = "enroll";
      if (!await reserveMfaAttempt(user.id, purpose)) {
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const secret = await readAndUpgradeTotpSecret(user);
      if (!verifyTotpCode(code, secret)) {
        return res.status(401).json({ message: "Invalid TOTP code" });
      }
      await clearMfaAttempts(user.id, purpose);

      const backupCodes = generateRecoveryCodes();
      const hashedBackupCodes = await hashRecoveryCodes(backupCodes);
      await persistBackupCodeHashes(user.id, hashedBackupCodes);
      await db.update(users)
        .set({ totpEnabled: true, totpVerified: true, updatedAt: new Date() })
        .where(eq(users.id, user.id));

      if (isAuthenticatedSuperAdmin(req)) {
        markSuperAdminMfaVerified(req, user.id);
        await saveMfaSession(req);
      } else {
        await createTeamSession(req, res, { ...user, totpEnabled: true, totpVerified: true }, user.role === "customer" ? 7 : 1);
      }

      res.json({
        message: "TOTP setup complete. Save your backup codes securely - they will only be shown once!",
        backupCodes,
        user: toPublicAuthUser({ ...user, totpEnabled: true, totpVerified: true }),
      });
    } catch (error) {
      console.error("Error verifying TOTP setup:", error);
      res.status(500).json({ message: "Failed to verify TOTP" });
    }
  });
  
  // Team member login (Email + Password)
  app.post("/api/auth/team/login", async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;
      
      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }
      
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email));
      
      if (!user || !user.password) {
        return res.status(401).json({ message: "Invalid email or password" });
      }
      
      if (user.role !== "team_member") {
        return res.status(401).json({ message: "Use the standard login for this account" });
      }
      
      // Skip email verification check in development for easier testing
      // In production, uncomment the check below:
      // if (!user.emailVerified) {
      //   return res.status(401).json({ message: "Please verify your email first" });
      // }
      
      if (!user.isActive) {
        return res.status(401).json({ message: "Account is deactivated" });
      }
      
      // Verify password
      const isValidPassword = await bcrypt.compare(password, user.password);
      if (!isValidPassword) {
        return res.status(401).json({ message: "Invalid email or password" });
      }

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
      console.error("Error during team login:", error);
      res.status(500).json({ message: "Failed to log in" });
    }
  });
  
  // Verify TOTP for login
  app.post("/api/auth/team/verify-totp", async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || "");
      const challenge = getPendingMfaChallenge(req, "login");
      if (!challenge) return res.status(401).json({ message: "Login challenge is missing or expired" });
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ message: "Enter a six-digit code" });
      const [user] = await db.select().from(users).where(eq(users.id, challenge.userId));
      if (
        !user ||
        user.isActive === false ||
        !user.totpEnabled ||
        !user.totpVerified ||
        !user.totpSecret ||
        (user.role !== "team_member" && !isDesignatedSuperAdmin(user) &&
          !(user.role === "customer" && user.totpEnabled))
      ) {
        clearPendingMfaChallenge(req);
        return res.status(401).json({ message: "This account cannot complete the MFA challenge" });
      }
      if (!await reserveMfaAttempt(user.id, "login")) {
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const secret = await readAndUpgradeTotpSecret(user);
      if (!verifyTotpCode(code, secret)) {
        return res.status(401).json({ message: "Invalid TOTP code" });
      }
      await clearMfaAttempts(user.id, "login");
      await createTeamSession(req, res, user, user.role === "customer" ? 7 : 1);
      res.json({
        success: true,
        user: toPublicAuthUser(user),
      });
    } catch (error) {
      console.error("Error verifying TOTP:", error);
      res.status(500).json({ message: "Failed to verify TOTP" });
    }
  });
  
  // Verify backup code for login (alternative to TOTP)
  app.post("/api/auth/team/verify-backup-code", async (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || "");
      const challenge = getPendingMfaChallenge(req, "login");
      if (!challenge) return res.status(401).json({ message: "Login challenge is missing or expired" });
      const [user] = await db.select().from(users).where(eq(users.id, challenge.userId));
      if (
        !user ||
        user.isActive === false ||
        !user.totpEnabled ||
        !user.totpVerified ||
        (user.role !== "team_member" && user.role !== "customer" && !isDesignatedSuperAdmin(user))
      ) {
        clearPendingMfaChallenge(req);
        return res.status(401).json({ message: "This account cannot complete the MFA challenge" });
      }
      if (!await reserveMfaAttempt(user.id, "login")) {
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const result = await consumeBackupCode(user.id, code, user.backupCodes);
      if (!result.valid) {
        return res.status(401).json({ message: "Invalid backup code" });
      }
      await clearMfaAttempts(user.id, "login");
      await createTeamSession(req, res, user, user.role === "customer" ? 7 : 1);
      res.json({
        success: true,
        message: `Login successful. You have ${result.remaining} backup codes remaining.`,
        remainingCodes: result.remaining,
        user: toPublicAuthUser(user),
      });
    } catch (error) {
      console.error("Error verifying backup code:", error);
      res.status(500).json({ message: "Failed to verify backup code" });
    }
  });

  app.post("/api/auth/totp/verify-login", async (req: Request, res: Response) => {
    try {
      if (!isAuthenticatedSuperAdmin(req)) return res.status(401).json({ message: "SuperAdmin OIDC session required" });
      const code = String(req.body?.code || "");
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ message: "Enter a six-digit code" });
      const userId = String((req as any).user.claims.sub);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || user.isActive === false || !isSuperAdmin(user.id, user.email) || !user.totpEnabled || !user.totpVerified || !user.totpSecret) {
        return res.status(403).json({ message: "SuperAdmin MFA is not enrolled for this account" });
      }
      if (!await reserveMfaAttempt(user.id, "superadmin_login")) {
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const secret = await readAndUpgradeTotpSecret(user);
      if (!verifyTotpCode(code, secret)) return res.status(401).json({ message: "Invalid TOTP code" });
      await clearMfaAttempts(user.id, "superadmin_login");
      markSuperAdminMfaVerified(req, user.id);
      await saveMfaSession(req);
      res.json({ success: true });
    } catch (error) {
      console.error("Error verifying SuperAdmin MFA:", error);
      res.status(500).json({ message: "Failed to verify two-factor authentication" });
    }
  });

  app.post("/api/auth/totp/verify-backup", async (req: Request, res: Response) => {
    try {
      if (!isAuthenticatedSuperAdmin(req)) return res.status(401).json({ message: "SuperAdmin OIDC session required" });
      const code = String(req.body?.code || "");
      const userId = String((req as any).user.claims.sub);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || user.isActive === false || !isSuperAdmin(user.id, user.email) || !user.totpEnabled || !user.totpVerified) {
        return res.status(403).json({ message: "SuperAdmin MFA is not enrolled for this account" });
      }
      if (!await reserveMfaAttempt(user.id, "superadmin_login")) {
        return res.status(429).json({ message: "Too many attempts. Try again later." });
      }
      const result = await consumeBackupCode(user.id, code, user.backupCodes);
      if (!result.valid) return res.status(401).json({ message: "Invalid backup code" });
      await clearMfaAttempts(user.id, "superadmin_login");
      markSuperAdminMfaVerified(req, user.id);
      await saveMfaSession(req);
      res.json({ success: true, remainingCodes: result.remaining });
    } catch (error) {
      console.error("Error verifying SuperAdmin backup code:", error);
      res.status(500).json({ message: "Failed to verify recovery code" });
    }
  });
  
  // Customer login (Email + Password, requires email verification)
  app.post("/api/auth/customer/login", async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;
      
      if (!email || !password) {
        return res.status(400).json({ message: "Email and password are required" });
      }
      
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email.toLowerCase()));
      
      if (!user || !user.password) {
        return res.status(401).json({ message: "Invalid email or password" });
      }
      
      if (!user.isActive) {
        return res.status(401).json({ message: "Account is deactivated" });
      }

      if (user.role !== "customer" && user.role !== "team_member" && !isDesignatedSuperAdmin(user)) {
        return res.status(401).json({ message: "This account role cannot use password sign-in" });
      }
      
      // Verify password
      const isValidPassword = await bcrypt.compare(password, user.password);
      if (!isValidPassword) {
        return res.status(401).json({ message: "Invalid email or password" });
      }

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
      await db.update(users)
        .set({ 
          sessionToken, 
          sessionExpires,
          lastLoginAt: new Date(),
          updatedAt: new Date() 
        })
        .where(eq(users.id, user.id));
      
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
  
  // Get all team members (Super Admin only)
  app.get("/api/auth/team-members", isAuthenticated, async (req: any, res: Response) => {
    try {
      const userId = req.user.claims.sub;
      const user = await authStorage.getUser(userId);
      
      if (!user || user.role !== "super_admin" || !isSuperAdmin(user.id, user.email)) {
        return res.status(403).json({ message: "Only Super Admin can view team members" });
      }
      
      const teamMembers = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          role: users.role,
          emailVerified: users.emailVerified,
          totpVerified: users.totpVerified,
          isActive: users.isActive,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.role, "team_member"));
      
      res.json(teamMembers);
    } catch (error) {
      console.error("Error fetching team members:", error);
      res.status(500).json({ message: "Failed to fetch team members" });
    }
  });
  
  // Deactivate/activate team member (Super Admin only)
  app.patch("/api/auth/team-members/:id/status", isAuthenticated, async (req: any, res: Response) => {
    try {
      const adminId = req.user.claims.sub;
      const admin = await authStorage.getUser(adminId);
      
      if (!admin || admin.role !== "super_admin" || !isSuperAdmin(admin.id, admin.email)) {
        return res.status(403).json({ message: "Only Super Admin can manage team members" });
      }
      
      const { id } = req.params;
      const { isActive } = req.body;
      if (typeof isActive !== "boolean") {
        return res.status(400).json({ message: "isActive must be a boolean" });
      }
      
      const [updated] = await db
        .update(users)
        .set({
          isActive,
          ...(isActive ? {} : { sessionToken: null, sessionExpires: null }),
          updatedAt: new Date(),
        })
        .where(and(eq(users.id, id), eq(users.role, "team_member")))
        .returning();
      
      if (!updated) {
        return res.status(404).json({ message: "User not found" });
      }
      
      res.json({
        message: `User ${isActive ? "activated" : "deactivated"}`,
        user: { id: updated.id, email: updated.email, isActive: updated.isActive },
      });
    } catch (error) {
      console.error("Error updating team member status:", error);
      res.status(500).json({ message: "Failed to update team member status" });
    }
  });

  // SuperAdmin resets another team member's MFA only after fresh TOTP confirmation.
  app.post("/api/auth/team-members/:id/mfa-reset", isAuthenticated, async (req: any, res: Response) => {
    try {
      const actorId = String(req.user?.claims?.sub || "");
      const actor = actorId ? await authStorage.getUser(actorId) : null;
      if (!actor || !isSuperAdmin(actor.id, actor.email)) {
        res.status(403).json({ message: "Only the configured SuperAdmin can reset MFA" });
        return;
      }

      const targetId = String(req.params.id || "");
      if (!targetId || targetId === actorId) {
        res.status(400).json({ message: "Select another team member to reset" });
        return;
      }
      const reasonCode = String(req.body?.reasonCode || "");
      const code = String(req.body?.totpCode || "");
      if (!MFA_RESET_REASONS.has(reasonCode)) {
        res.status(400).json({ message: "Choose a valid reset reason" });
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        res.status(400).json({ message: "Enter your current six-digit authenticator code" });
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

      const [admin] = await db.select().from(users).where(eq(users.id, actorId));
      if (
        !admin ||
        !admin.totpEnabled ||
        !admin.totpVerified ||
        !admin.totpSecret ||
        !isSuperAdmin(admin.id, admin.email)
      ) {
        res.status(403).json({ message: "Enroll SuperAdmin MFA before resetting another account" });
        return;
      }
      if (!await reserveMfaAttempt(admin.id, "admin_reset")) {
        res.status(429).json({ message: "Too many attempts. Try again later." });
        return;
      }
      const adminSecret = await readAndUpgradeTotpSecret(admin);
      if (!verifyTotpCode(code, adminSecret)) {
        res.status(401).json({ message: "The authenticator code is incorrect" });
        return;
      }
      await clearMfaAttempts(admin.id, "admin_reset");

      const now = new Date();
      await db.transaction(async (tx) => {
        await tx.update(authMfaBackupCodes)
          .set({ revokedAt: now })
          .where(and(
            eq(authMfaBackupCodes.userId, target.id),
            isNull(authMfaBackupCodes.usedAt),
            isNull(authMfaBackupCodes.revokedAt),
          ));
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
        await tx.insert(authMfaRecoveryEvents).values({
          actorUserId: actor.id,
          targetUserId: target.id,
          action: "admin_reset",
          reasonCode,
          occurredAt: now,
        });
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
