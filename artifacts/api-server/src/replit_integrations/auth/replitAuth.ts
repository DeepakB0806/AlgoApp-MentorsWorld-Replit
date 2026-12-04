import * as client from "openid-client";
import { Strategy, type VerifyFunctionWithRequest } from "openid-client/passport";

import passport from "passport";
import session from "express-session";
import type { Express, RequestHandler } from "express";
import memoize from "memoizee";
import connectPg from "connect-pg-simple";
import { authStorage } from "./storage";
import { recordAuthAuditEvent, trustedIpAddress } from "./audit";
import { hasLocalSuperAdminMfa, isDesignatedSuperAdminEmail, isReplitOidcSuperAdmin } from "./local-mfa-session";
import {
  clearLocalAuthSession,
  getEndSessionParameters,
  sendLogoutDestination,
} from "./logout";

const getOidcConfig = memoize(
  async () => {
    return await client.discovery(
      new URL(process.env.ISSUER_URL ?? "https://replit.com/oidc"),
      process.env.REPL_ID!
    );
  },
  { maxAge: 3600 * 1000 }
);

export function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1000; // 1 week
  const pgStore = connectPg(session);
  const sessionStore = new pgStore({
    conString: process.env.DATABASE_URL,
    createTableIfMissing: false,
    ttl: sessionTtl,
    tableName: "sessions",
    errorLog: (err: Error) => {
      console.error("Session store error (non-fatal):", err.message);
    },
  });

  sessionStore.on("error", (err: Error) => {
    console.error("Session store connection error (non-fatal):", err.message);
  });

  const sessionMiddleware = session({
    secret: process.env.SESSION_SECRET!,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: true,
      maxAge: sessionTtl,
    },
  });

  return (req: any, res: any, next: any) => {
    sessionMiddleware(req, res, (err: any) => {
      if (err) {
        console.error("Session middleware error (non-fatal):", err.message);
        return next();
      }
      next();
    });
  };
}

function updateUserSession(
  user: any,
  tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers
) {
  user.claims = tokens.claims();
  user.access_token = tokens.access_token;
  user.refresh_token = tokens.refresh_token;
  user.expires_at = user.claims?.exp;
  if (tokens.id_token) {
    user.id_token = tokens.id_token;
  }
}

async function upsertUser(claims: any) {
  await authStorage.upsertUser({
    id: claims["sub"],
    email: claims["email"],
    firstName: claims["first_name"],
    lastName: claims["last_name"],
    profileImageUrl: claims["profile_image_url"],
  });
}

export async function handleOidcLogout(
  req: any,
  res: any,
  returnToValue: unknown = req.query.returnTo,
) {
  const config = await getOidcConfig();
  const parameters = getEndSessionParameters(
    req,
    returnToValue,
    process.env.REPL_ID!,
    req.user?.id_token,
  );
  const endSessionUrl = client.buildEndSessionUrl(config, parameters);
  const cleanup = await clearLocalAuthSession(req, res);

  if (cleanup.logoutError || cleanup.sessionError) {
    console.error("OIDC logout cleanup failed; provider logout was not started", {
      logoutError: cleanup.logoutError,
      sessionError: cleanup.sessionError,
    });
    return res.status(500).json({ message: "Unable to complete logout cleanup" });
  }

  return sendLogoutDestination(req, res, endSessionUrl.href);
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());

  const config = await getOidcConfig();

  const verify: VerifyFunctionWithRequest = async (
    req,
    tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers,
    verified: passport.AuthenticateCallback
  ) => {
    const claims = tokens.claims();
    if (!claims) {
      verified(new Error("OIDC token response is missing verified claims"));
      return;
    }
    if (isDesignatedSuperAdminEmail(claims.email)) {
      try {
        const knownUser = claims.sub ? await authStorage.getUser(claims.sub) : undefined;
        await recordAuthAuditEvent({
          subjectUserId: knownUser?.id ?? null,
          eventCategory: "login_attempt",
          eventType: "oidc_login",
          outcome: "blocked",
          authMethod: "replit_oidc",
          ipAddress: trustedIpAddress(req),
          reasonCode: "local_superadmin_login_required",
        });
      } catch (error) {
        verified(error as Error);
        return;
      }
      verified(null, false, { code: "LOCAL_SUPER_ADMIN_LOGIN_REQUIRED" });
      return;
    }
    const user = {};
    updateUserSession(user, tokens);
    try {
      await upsertUser(claims);
      await recordAuthAuditEvent({
        subjectUserId: claims.sub,
        eventCategory: "login_attempt",
        eventType: "oidc_login",
        outcome: "success",
        authMethod: "replit_oidc",
        ipAddress: trustedIpAddress(req),
        reasonCode: "authentication_complete",
      });
      verified(null, user);
    } catch (error) {
      verified(error as Error);
    }
  };

  // Keep track of registered strategies
  const registeredStrategies = new Set<string>();

  // Helper function to ensure strategy exists for a domain
  const ensureStrategy = (domain: string) => {
    const strategyName = `replitauth:${domain}`;
    if (!registeredStrategies.has(strategyName)) {
      const strategy = new Strategy(
        {
          name: strategyName,
          config,
          scope: "openid email profile offline_access",
          callbackURL: `https://${domain}/api/callback`,
          passReqToCallback: true,
        },
        verify
      );
      passport.use(strategy);
      registeredStrategies.add(strategyName);
    }
  };

  passport.serializeUser((user: Express.User, cb) => cb(null, user));
  passport.deserializeUser((user: Express.User, cb) => cb(null, user));

  app.get("/api/login", (req, res, next) => {
    ensureStrategy(req.hostname);
    passport.authenticate(`replitauth:${req.hostname}`, {
      prompt: "login consent",
      scope: ["openid", "email", "profile", "offline_access"],
    })(req, res, next);
  });

  app.get("/api/callback", (req, res, next) => {
    ensureStrategy(req.hostname);
    passport.authenticate(`replitauth:${req.hostname}`, {
      successReturnToOrRedirect: "/",
      failureRedirect: "/login?error=local_auth_required",
    })(req, res, next);
  });

  app.get("/api/logout", async (req, res) => {
    return handleOidcLogout(req, res);
  });
}

export const isAuthenticated: RequestHandler = async (req, res, next) => {
  // First check for team member session (set by validateTeamSession middleware)
  if ((req as any).teamUser) {
    const teamUser = (req as any).teamUser;
    if (teamUser.role === "super_admin" && !hasLocalSuperAdminMfa(req, teamUser)) {
      res.status(403).json({ code: "MFA_REQUIRED", message: "SuperAdmin two-factor verification is required" });
      return;
    }
    if (!["team_member", "customer", "super_admin"].includes(teamUser.role)) {
      res.status(403).json({ message: "This account role cannot use a local session" });
      return;
    }
    if (
      (teamUser.role === "team_member" && (!teamUser.totpEnabled || !teamUser.totpVerified)) ||
      (teamUser.role === "customer" && teamUser.totpEnabled && !teamUser.totpVerified)
    ) {
      res.status(401).json({ message: "A valid local account session is required" });
      return;
    }
    // Team member is authenticated via HTTP-only session cookie
    // Set req.user.claims.sub for compatibility with downstream handlers
    (req as any).user = {
      claims: {
        sub: (req as any).teamUser.id,
      },
    };
    return next();
  }
  
  // Then check for Replit Auth session
  const user = req.user as any;

  if (!req.isAuthenticated() || !user?.expires_at) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (isReplitOidcSuperAdmin(req)) {
    res.status(403).json({
      code: "LOCAL_SUPER_ADMIN_LOGIN_REQUIRED",
      message: "Use the application password sign-in and required two-factor verification for this account",
    });
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  if (now <= user.expires_at) {
    return next();
  }

  const refreshToken = user.refresh_token;
  if (!refreshToken) {
    res.status(401).json({ message: "Unauthorized" });
    return;
  }

  try {
    const config = await getOidcConfig();
    const tokenResponse = await client.refreshTokenGrant(config, refreshToken);
    updateUserSession(user, tokenResponse);
    if (isReplitOidcSuperAdmin(req)) {
      res.status(403).json({
        code: "LOCAL_SUPER_ADMIN_LOGIN_REQUIRED",
        message: "Use the application password sign-in and required two-factor verification for this account",
      });
      return;
    }
    return next();
  } catch (error) {
    res.status(401).json({ message: "Unauthorized" });
    return;
  }
};
