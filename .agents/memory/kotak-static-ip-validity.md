---
name: Kotak static IP validity
description: Production order authorization depends on Kotak's registered static IP and same-IP session requirements.
---

The user found that the Kotak Broker App's previously configured IP whitelist entry had been deleted and suspects the registration is time-limited. As of 2026-12-18, the user confirms the Bangalore relay IP is whitelisted in the Kotak portal and is the primary IP, and that the active Production session was created through the relay's current egress. Treat the whitelist validity period as unconfirmed until Kotak verifies it.

On 2026-12-18, the user clarified that Replit reaches the Bangalore relay at its Reserved IP `168.144.0.191:8080`, while the relay reaches Kotak from its Public egress IP `143.110.241.187`. Compare Kotak's client-IP diagnostic with the public egress IP, never the relay's reserved ingress IP.

**Why:** Production returned `unauthorized` on order placement despite a successful earlier login, while the option contract had already resolved through the Scrip Master path. Kotak's policy requires a whitelisted static IP and a session created from that same IP.

**How to apply:** For future Kotak production order-auth failures, treat the Bangalore relay IP and current session provenance as confirmed by the user unless newer evidence contradicts it. Verify current egress and inspect Kotak's exact response code before concluding the cause. For the client's IP diagnostic, compare against the relay's public egress address, not the reserved ingress address. Do not infer a symbol-format problem from a generic 401 when the order call was reached after Scrip Master resolution.
