---
name: Per-subscriber UCC dashboards
description: Product scope for authenticated subscriber dashboards and UCC-level trading data.
---

Each subscriber has an individual login and a separate dashboard for their own UCC. Dashboard metrics, strategy records, risk state, event streams, caches, and account data must not be pooled across subscribers. If a subscriber is later assigned multiple UCCs, keep them separately scoped unless the product explicitly adds an aggregate view.

**Why:** The user confirmed this multi-subscriber operating model while refining the Dashboard audit. Cross-subscriber leakage or cross-account aggregation would expose account data and could mislead strategy risk decisions.

**How to apply:** When planning or implementing customer-facing dashboards, trace server-enforced authorization from the authenticated user to the allowed UCC/broker configuration. Apply the same scope to REST, SSE/WebSocket delivery, caches, calculations, and tests; do not rely on client-side filters.
