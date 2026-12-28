---
name: Kotak order-ID semantics
description: User-confirmed meaning of Kotak order IDs and safe handling when lifecycle reconciliation is unresolved.
---

Kotak generates an order ID only after an order is placed. The user says an ID-bearing order must be treated as a real placed/live order, not as an absent order. An ID alone does not establish filled quantity or terminal state; current order history or trade-book evidence is still needed to determine exposure.

AlgoApp must keep its own immutable order reference separate from Kotak's Order ID and must not send that internal reference to Kotak. Use the existing `P` webhook → `MC` Mother Configurator → `TPS` Trade Plan hierarchy, then identify the trade chain, leg, purpose, and attempt sequence. `EN` means entry, `SE` means a strategy SELL exit, and `SO` means Square Off. These purpose codes describe the requested path, not proof that an order filled or a position closed. Generate and persist the reference before submission; link Kotak's returned ID separately. Use Dashboard Live Trades for strategy attribution, live POS for current account exposure, and broker Order/Trade Book reports for order lifecycle.

Use both a Basket Ref and per-order references: one Basket Ref groups a logical plan action, while every individual leg order attempt gets its own Order Ref. A later exit or Square Off has a new Basket Ref, and its per-order references link back to the same trade-leg chain.

**Why:** Production held a later EXIT after an ID-bearing BUY remained unresolved; the user clarified that Kotak issues an ID after placement. One basket can also contain orders with different fills, rejections, and retries, so a basket-only ID cannot track each outcome independently.

**How to apply:** When a Kotak order has an ID but reconciliation is UNKNOWN, preserve it as unresolved exposure and do not infer the strategy is flat from the absence of local open rows. Reconcile its lifecycle and filled quantity before any contra-order; never blindly place a SELL based only on an order ID. For each submitted attempt, retain the internal order reference and the Kotak ID as separate values. Keep one parent Basket Ref for each logical plan action and a distinct Order Ref for each leg attempt. Broker-confirmed closure still requires broker evidence. Separately, the authenticated Strategy Close flow may record a user-attested external Square Off as terminal local `closed`, but it must not claim broker verification or modify fill/P&L facts.
