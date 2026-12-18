---
name: Kotak static IP validity
description: Production order authorization depends on Kotak's registered static IP and same-IP session requirements.
---

The user found that the Kotak Broker App's previously configured IP whitelist entry had been deleted and suspects the registration is time-limited. The user has now set the Bangalore relay as the primary IP. Treat the validity period as unconfirmed until Kotak verifies it.

**Why:** Production returned `unauthorized` on order placement despite a successful earlier login, while the option contract had already resolved through the Scrip Master path. Kotak's policy requires a whitelisted static IP and a session created from that same IP.

**How to apply:** For future Kotak production order-auth failures, verify that the Bangalore relay's actual egress IP is currently registered and has not expired, then create a fresh broker session through that same egress IP. Do not infer a symbol-format problem from a generic 401 when the order call was reached after Scrip Master resolution.
