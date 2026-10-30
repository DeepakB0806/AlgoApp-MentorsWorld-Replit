---
name: Exchange scheduling scope
description: User's live-trading boundary for reducing database compute through exchange-specific scheduling.
---

Reduce database compute by gating only exchange-specific background work outside that exchange's configured trading session. Do not pause the whole site, API, authentication, database, or other exchanges. Preserve the existing safety-critical monitoring cadence during each exchange's session and retain checks required for open positions or pending protective actions.

Exchange scheduling is based on database-backed exchange settings in General Settings, not broker identity. Binance is currently a broker only; do not treat it as an exchange or add an exchange schedule unless the user explicitly configures one.

**Why:** The app handles live trading, where reducing compute must not weaken in-session order and risk safeguards. The user plans to add more exchanges, and brokers and exchanges are separate dimensions.

**How to apply:** Key exchange-specific schedules to the exchange recorded on the strategy/trade and use configured hours and holiday data. If settings are unavailable or ambiguous, preserve protection rather than silently disabling it. Keep global app availability unchanged.
