---
name: Team MFA baseline
description: User-confirmed status and compatibility requirement for existing Team Member two-factor authentication.
---

The user confirmed on December 4, 2026 that Team Members' 2FA is working correctly.

**Why:** SuperAdmin MFA is being added to an existing app with live user accounts; regressions to the working team login would lock out users.

**How to apply:** Treat current Team Member TOTP setup, verification, backup-code use, and session behavior as a compatibility baseline. Preserve these paths and include regression tests when changing shared MFA logic.
