---
name: App-managed key settings
description: Security constraints for credentials editable from the AlgoApp Settings UI.
---

App-managed Key Settings must be read exclusively from the dedicated `key_settings` table in the project database. Do not import, fall back to, or report the four app values from same-named Replit environment variables. Keep the values write-only in the browser, editable only by SuperAdmins, and encrypted at rest. Derive a dedicated encryption key from stable `SESSION_SECRET` using a distinct HKDF context; do not use the raw session secret directly or return decrypted values from APIs. Require an API Server restart before saved values become active across instances.

**Why:** The user explicitly rejected an external database and selected the project's own schema as the source of truth, while requiring that relay and Mailjet values not come from Replit project Secrets. A project database is not guaranteed to persist across workspace transfers or remain shared across unrelated hosts; do not promise portability beyond the configured project database.

**How to apply:** Preserve database-only loading and fail closed when rows are missing or unreadable. Keep `SESSION_SECRET` stable because existing ciphertext depends on it; the four application values themselves must be saved through Key Settings.
