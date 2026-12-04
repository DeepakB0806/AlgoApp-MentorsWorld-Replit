---
name: Auth session routing
description: The app has local customer/team sessions alongside Replit OIDC sessions, and logout must identify which one is active.
---

Customer and team users authenticate with the local `team_session` cookie; they should be invalidated locally and returned to the app. Replit-authenticated users require the OIDC end-session flow.

**Why:** Production customer sign-outs were incorrectly sent to Replit OIDC, whose intermediate browser form made the app appear stuck on “Found. Redirecting” / “Submitting Callback”.

**How to apply:** Before redirecting to the provider, inspect whether the request actually has a validated team session. Do not treat `/api/logout` as a generic logout endpoint for every auth mode.

The browser should enter logout through one server-owned route. That route clears a validated local session and redirects home; only requests without a local session may delegate to the Replit OIDC endpoint. Provider cleanup errors must stop before provider navigation.

**Why:** A client-side “clear local session, then decide whether to visit OIDC” flow can misroute when the local cleanup request fails or when auth state changes between the two requests.

**How to apply:** Keep the local/provider decision on the server, and make authenticated browser logout tests assert both the home redirect and the absence of provider navigation.

The app-owned logout caller requests a JSON destination and performs the final browser navigation itself; direct endpoint requests may still use ordinary HTTP redirects.

**Why:** Express redirect bodies were becoming the visible page instead of the browser completing navigation to home.

**How to apply:** Preserve content negotiation when changing logout routes so the UI never treats an API redirect response as its final document.

Keep the existing customer/team cookie sessions and Replit OIDC sign-in; do not migrate customer/team accounts to Clerk without an explicit request. New app API routes should authenticate using those existing sessions, while health, login, and machine-integration routes remain separately scoped.

**Why:** The app has two working session types with different logout and access behavior, and the user explicitly chose to keep the current sign-in system when extending API protection.

**How to apply:** Add the shared API gate after auth routes are registered. Keep the service-route exceptions exact and review their independent credentials separately; do not make a broad `/api` exception.

The designated SuperAdmin uses the same email/password form as existing users, with mandatory 2FA afterward. Do not require an OIDC-only login or add a separate SuperAdmin button.

**Why:** The user explicitly chose to restore password-plus-2FA after an OIDC-only restriction locked the previously working SuperAdmin account out. Adding MFA must not silently replace its first factor.

**How to apply:** Preserve password verification, session-bound enrollment/challenges, and MFA enforcement on protected APIs together. Existing password-only SuperAdmin sessions must not become valid merely because the account enrolls later. Keep OIDC support separate.

Do not infer SuperAdmin privileges from a Replit OIDC email claim. The exact designated address must use its local password plus required TOTP; reject that address from OIDC while retaining OIDC for other accounts.

**Why:** The user clarified that Replit OIDC is not the SuperAdmin identity provider and did not authorize it as a SuperAdmin first factor.

**How to apply:** Block the designated address at OIDC callback and protected API boundaries, and ensure OIDC role helpers never return `super_admin` based on email.