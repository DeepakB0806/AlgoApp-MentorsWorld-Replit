---
name: Market-price fallback policy
description: The user's intended priority for market prices and broker-side execution.
---

Use Kotak SFeed as the primary market-price source. If SFeed is unavailable, Scrip Master is the next source and should resolve the exact option contract, expiry, strike, token, and a verified price field suitable for the platform's basket/limit-order rules; do not look up an option token using only the underlying ticker. A SFeed outage alone is not a sufficient reason to hold when Scrip Master has usable data. Kotak determines the actual execution price after placement, but preserve the selected order type: a market order delegates execution pricing to Kotak, while a limit order still requires an application-supplied limit.

**Why:** The user clarified on 2026-12-22 and reiterated on 2026-12-23 that Scrip Master must be the next usable source after SFeed failure, including exact contract resolution and a price field compatible with basket limit orders. They expect Kotak to determine the actual execution price after placement; this does not remove the application's obligation to supply an LMT price. Reuse the existing Limit Order Buffer (Points) calculation for a Scrip Master-derived LMT base; do not create a second buffer setting or pricing architecture. The exact Scrip Master price-field semantics still require evidence before use.

**How to apply:** In feed-failure analysis, inspect whether Scrip Master resolved the target expiry, exact option contract/token, and allowed LMT price input before holding. If that source supplies the LMT base price, pass it through the existing buffer and tick-rounding path. Keep market data separate from fill confirmation, and never report a Scrip Master reference/base price as a live fill or actual execution.
