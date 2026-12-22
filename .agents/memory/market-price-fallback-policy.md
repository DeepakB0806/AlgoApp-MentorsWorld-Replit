---
name: Market-price fallback policy
description: The user's intended priority for market prices and broker-side execution.
---

Use Kotak SFeed as the primary market-price source. If SFeed is unavailable, try the Scrip Master fallback before holding an otherwise valid trade; a SFeed outage alone is not a sufficient reason to hold when the fallback has usable data. Kotak determines the actual execution price at order execution, but preserve the selected order type: a market order delegates execution pricing to Kotak, while a limit order still requires an application-supplied limit.

**Why:** The user clarified this architecture on 2026-12-22, citing Legacy v2's Scrip Master price source and the rapidly changing market price. The current trade path's LMT flow differs from broker-priced MKT execution and must not be silently conflated.

**How to apply:** In feed-failure analysis, inspect whether contract/token resolution and the Scrip Master price fallback were attempted before holding. Keep market data separate from fill confirmation, and never report a Scrip Master reference/base price as a live fill or actual execution.
