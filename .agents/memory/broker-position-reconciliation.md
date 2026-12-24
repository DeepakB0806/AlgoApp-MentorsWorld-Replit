---
name: Broker position reconciliation
description: User's policy for validating ongoing and unresolved strategy exposure against live broker Positions.
---

Treat the live broker Positions report as an important validation of whether an account currently has exposure, alongside Order Book, Trade Book, local trade rows, and recorded webhook signals. Scope every check to the exact broker profile/UCC; never pool positions across accounts.

A broker POS row is account-level net quantity, not inherently strategy-level attribution. If multiple strategies on the same UCC can hold the same contract, do not assign that net quantity to one strategy without matching broker order/trade evidence. Do not treat a missing row as zero unless the broker's report semantics guarantee completeness for that product and session.

If POS confirms flat exposure but no platform EXIT webhook was recorded, report the broker-flat state and the missing platform exit signal. Do not claim the user personally closed the position unless broker records establish that actor or source.

The user confirms that Legacy v2 did not block new entries because of an unresolved local trade state. They also recall that Square Off could close the trade in AlgoApp after it had already been closed manually in Kotak. Treat this as historical Legacy v2 behavior, distinct from Current v3's explicit unresolved-entry gate.

**Why:** The user asked for POS-based validation of ongoing and closed trades and raised the need to support multiple UCCs without leaving unresolved strategy state untreated.

**How to apply:** On unresolved entries/exits, failed EXIT signals, Square Off, and scheduled live-trade checks, fetch current reports using the plan's own broker profile. Preserve the Current v3 unresolved-entry block and alert the owner whenever position ownership, report completeness, or working-order status is ambiguous; do not attribute this behavior to Legacy v2.
