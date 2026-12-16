---
name: App-managed key settings
description: Security constraints for credentials editable from the AlgoApp Settings UI.
---

App-managed Key Settings must be read exclusively from the dedicated `key_settings` table in the project database. Do not import or fall back to the four app values from same-named Replit environment variables. Keep values encrypted at rest and editable only by SuperAdmins. Return saved plaintext only through the explicit SuperAdmin reveal/copy action, with no-cache headers; never put it in status responses, query caches, or logs. Derive a dedicated encryption key from stable `SESSION_SECRET` using a distinct HKDF context; do not use the raw session secret directly. Require an API Server restart before saved values become active across instances.

**Why:** The user explicitly rejected an external database and selected the project's own schema as the source of truth, while requiring that relay and Mailjet values not come from Replit project Secrets. The user later explicitly chose saved-value reveal and copy for SuperAdmins. A project database is not guaranteed to persist across workspace transfers or remain shared across unrelated hosts; do not promise portability beyond the configured project database.

**How to apply:** Preserve database-only loading and fail closed when rows are missing or unreadable. Keep ordinary status endpoints metadata-only; require explicit SuperAdmin authorization for reveal/copy. Keep `SESSION_SECRET` stable because existing ciphertext depends on it; the four application values themselves must be saved through Key Settings.
