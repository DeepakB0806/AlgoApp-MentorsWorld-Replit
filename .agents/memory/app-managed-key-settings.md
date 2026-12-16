---
name: App-managed key settings
description: Security constraints for credentials editable from the AlgoApp Settings UI.
---

App-managed Key Settings must remain write-only in the browser, editable only by SuperAdmins, and encrypted at rest. Derive a dedicated encryption key from the stable `SESSION_SECRET` using a distinct HKDF context; do not reuse the raw session secret as an encryption key or return decrypted values from APIs. Keep existing Replit environment variables as fallbacks, and require an API Server restart before saved values become active across instances.

**Why:** The user explicitly chose app-editable relay and Mailjet settings while moving the project between workspaces. Returning or storing plaintext credentials would broaden exposure, while Autoscale instances do not share process memory.

**How to apply:** Preserve these constraints when adding or changing any app-managed credentials. Keep `SESSION_SECRET` stable across workspace transfer and rotation; if it changes, previously stored values must be re-entered.
