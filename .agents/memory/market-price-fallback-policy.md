---
name: Market-price fallback policy
description: The user's intended priority for market prices and broker-side execution.
---

For this platform's algorithm orders, preserve the Basket + LMT invariant: every placed order must be a limit order, never MKT, regardless of Kotak API support for market orders. Use Kotak SFeed as the primary market-price source. If SFeed is unavailable, Scrip Master is the next source and should resolve the exact option contract, expiry, strike, token, and a verified price field suitable for the platform's LMT rules; do not look up an option token using only the underlying ticker. A SFeed outage alone is not a sufficient reason to hold when Scrip Master has usable data. Kotak determines the actual execution/fill price after placement; the app must still provide an LMT price.

**Why:** The user clarified on 2026-12-22 and reiterated on 2026-12-23 that Scrip Master must be the next usable source after SFeed failure, with exact contract resolution and a verified LMT price field. On 2026-12-23, they restated the platform invariant that every algorithm order is Basket + LMT even if Kotak's API technically offers MKT. Reuse the existing Limit Order Buffer (Points) calculation for any validated price source; do not create a second buffer setting or pricing architecture. The exact Scrip Master price-field semantics still require evidence before use.

**How to apply:** In feed-failure analysis, inspect whether Scrip Master resolved the target expiry, exact option contract/token, and allowed LMT price input before holding. Pass any validated base price through the existing buffer and tick-rounding path. Reject MKT configurations at both UI and runtime boundaries; do not allow a broker-field default to silently select MKT. Keep market data separate from fill confirmation, and never report a Scrip Master reference/base price as a live fill or actual execution.
