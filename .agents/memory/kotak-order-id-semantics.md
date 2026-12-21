---
name: Kotak order-ID semantics
description: User-confirmed meaning of Kotak order IDs and safe handling when lifecycle reconciliation is unresolved.
---

Kotak generates an order ID only after an order is placed. The user says an ID-bearing order must be treated as a real placed/live order, not as an absent order. An ID alone does not establish filled quantity or terminal state; current order history or trade-book evidence is still needed to determine exposure.

**Why:** On 2026-12-21, Production stored an ID-bearing BUY as unresolved and held a later EXIT. The user clarified that Kotak only issues an order ID after placement.

**How to apply:** When a Kotak order has an ID but reconciliation is UNKNOWN, preserve it as unresolved exposure and do not infer the strategy is flat from the absence of local open rows. Reconcile its lifecycle and filled quantity before any contra-order; never blindly place a SELL based only on an order ID.
