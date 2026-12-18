---
name: Kotak static IP validity
description: Production order authorization depends on Kotak's registered static IP and same-IP session requirements.
---

The user found that the Kotak Broker App's previously configured IP whitelist entry had been deleted and suspects the registration is time-limited. As of 2026-12-18, the user confirms the Bangalore relay IP is whitelisted in the Kotak portal and is the primary IP. Treat the validity period as unconfirmed until Kotak verifies it. Whitelisting the relay does not by itself establish that the active broker session was created through that same egress IP.

**Why:** Production returned `unauthorized` on order placement despite a successful earlier login, while the option contract had already resolved through the Scrip Master path. Kotak's policy requires a whitelisted static IP and a session created from that same IP.

**How to apply:** For future Kotak production order-auth failures, treat the Bangalore relay IP as whitelisted per the user's confirmation, but verify the relay's current egress and that the active session was created through that same egress; reauthenticate through the relay when session provenance is uncertain. Do not infer a symbol-format problem from a generic 401 when the order call was reached after Scrip Master resolution.
