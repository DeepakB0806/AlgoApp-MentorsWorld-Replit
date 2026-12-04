# Task #381: authentication rollback procedure

## Purpose and status

User-requested recovery requirement for **Secure Team and SuperAdmin 2FA**.
Protect access for the designated SuperAdmin and other users if the new 2FA
behavior fails. This is a recovery plan, not an authentication bypass.

Before implementation began, the workspace was clean and the following code
baseline was recorded:

- Commit: `fe8fce9997f7dee6a2063b5c06ce5578abb77c18`
- Git tag: `task-381-pre-mfa-baseline`
- Baseline subject: `Refactor broker API page and add archived profiles component`
- At baseline creation: no Task #381 runtime code, schema, or enrollment-data
  changes had been made.

The tag identifies code only. It is **not** a database snapshot, an Agent
checkpoint ID, or a saved Production deployment. No database restore or
application rollback has been performed.

## Before schema or enrollment-data changes

1. Identify the Agent checkpoint corresponding to this clean pre-change state
   and record it in the implementation handover. A Git commit cannot substitute
   for a Development database recovery point.
2. If no suitable Agent checkpoint can be identified, stop before rewriting
   existing enrollment data. Do not create database copies, backup tables, or
   application-managed dump jobs.
3. Keep schema additions backward-compatible. Retain existing authenticator
   seeds and hashed backup codes; never expose those values in logs, reports,
   or this document.
4. Migrate each existing backup-code hash from `users.backup_codes` into its
   own normalized `auth_mfa_backup_codes` row. Preserve the JSON column as a
   compatibility mirror during the rollback window; atomically keep it in sync
   with code consumption, replacement, and revocation. Verify only counts and
   state totals, never hash/code values.
5. Before changing the representation of existing secrets, demonstrate that the
   rollback version can still use those records, or review a recovery procedure
   before any rewrite. An encryption backfill that old code cannot read makes
   code-only rollback insufficient.
6. Use disposable fixtures to verify access and rollback compatibility for an
   enrolled team member, an unenrolled team member, a customer, and the
   SuperAdmin password-plus-2FA flow; verify Replit OIDC rejects the designated SuperAdmin identity while other OIDC users remain unaffected. Check that logout still invalidates the correct session
   and that old or MFA-pending sessions cannot grant unintended access.
7. Verify that a SuperAdmin recovery action only invalidates and initiates
   re-enrollment, is recorded without secrets, and cannot retrieve existing
   plaintext codes or reset the SuperAdmin's own factor.

These checks are prerequisites, not tests claimed to have passed.

## Current safeguard status

The Git tag above remains a code reference only. No manual checkpoint-creation
control or specific pre-change Agent checkpoint/database restore point was
available to verify in this session. Replit manages checkpoints automatically;
before a real SuperAdmin enrollment, inspect the Checkpoints panel and confirm a
pre-enrollment point is available. If recovering encrypted MFA data, select its
Database option as well as the code version. Do not claim the Git tag is a
database snapshot.

The three additive MFA tables and their indexes were already present in the
Development database. Aggregate checks found zero legacy JSON backup-code
accounts and zero active normalized backup-code rows before the disposable
integration tests. Those tests created temporary test users and removed them
afterward. No existing user's enrollment data was changed by verification.

Task #381 authentication code is now implemented in the workspace but has not
been published. Production schema and data were not changed. First successful
verification of an existing plaintext TOTP secret upgrades that secret to
encrypted storage; a code-only rollback after that point is not sufficient.
Use a compatible Development database checkpoint for recovery, and do not
attempt a real SuperAdmin enrollment until a suitable checkpoint is confirmed.

Team Member 2FA was explicitly confirmed working by the user. Preserve its
authenticator seeds, backup-code hashes, and login behavior during this work.

## Corrected SuperAdmin first factor

The user authorized restoring the designated SuperAdmin's existing password
sign-in through the normal login form, followed by mandatory enrollment or
verification. The earlier OIDC-only rejection was a regression, not evidence
of an incorrect password. No separate SuperAdmin login button is required.

Local SuperAdmin access now requires the exact designated account, enabled and
verified TOTP, and a browser-session MFA proof bound to its newly issued local
session token. Previously issued password-only tokens cannot gain access just
because enrollment completes later. Replit OIDC must not create, promote, or
authenticate the designated SuperAdmin; other OIDC users remain supported.

Regression verification uses session-local PostgreSQL temporary tables for the
exact SuperAdmin identity; no real SuperAdmin password, seed, recovery codes, or
account row is read or changed by that test. The temporary tables drop at
transaction end. The prior checkpoint limitation still applies; these tests
do not create a database backup or prove that a recovery checkpoint exists.

## Trigger

Begin rollback review if any of the following occurs:

- SuperAdmin enrollment or a subsequent valid sign-in fails.
- Existing enrolled users can no longer use valid authenticator or backup codes.
- Customers or other users lose previously working access.
- Recovery or logout stops working.
- A partially authenticated identity gains protected page or API access.

## Single-instruction entry point

The user can say:

> Roll back the Task #381 2FA changes.

Treat that instruction as a reference to this exact baseline and procedure.
First determine whether the failure is in Development or Production and list
the changes/data affected. Do not execute a broad Git reset or database rewind
without checking for intervening work and explaining destructive consequences.

## Development recovery

1. Inspect the current task diff and any changes made after this task. Preserve
   unrelated work; a whole-workspace rollback can discard it.
2. Use Agent checkpoint recovery for the selected pre-change checkpoint when
   appropriate. Database rollback is optional and must not be assumed.
3. Prefer code recovery with compatible existing data. Select database recovery
   only after confirming it will not discard unrelated records and obtaining
   explicit confirmation for that consequence.
4. Never restore old authenticated sessions merely to regain access. Require
   fresh sign-in and verify the correct account/role checks.
5. Confirm the backup-code JSON compatibility mirror matches the normalized
   rows after any rollback window exercise; never expose code hashes or values.
6. Confirm SuperAdmin sign-in, existing team-member TOTP and recovery, customer
   access, protected API denial, and logout after recovery. Do not weaken
   authentication or introduce a public emergency-login endpoint.

## Production recovery

No Production release or data mutation is authorized by this task.

Before a separately approved release, record the prior published version and
verify the new schema and encrypted enrollment data remain compatible with
that version. A Development checkpoint/Git tag does not roll back a published
deployment or Production database.

If Production later fails, assess deployment recovery and authentication-data
compatibility separately. Any Production data recovery needs its own reviewed
authorization and the platform's supported recovery process. Do not rewind
trading history, orders, broker credentials, or unrelated users' records to
repair an authentication problem.

## References

- [Checkpoints and rollbacks](https://docs.replit.com/features/version-control/checkpoints-and-rollbacks)
- [Data recovery](https://docs.replit.com/features/data-and-storage/data-recovery)
- [After publishing](https://docs.replit.com/features/publishing/after-you-publish)
