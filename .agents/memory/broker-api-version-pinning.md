---
name: Broker API version pinning
description: Project rule for preserving explicit broker API and SDK compatibility baselines.
---

Use an explicit, tested adapter/API version for each broker profile. Never silently move a profile or runtime to a newer API or SDK release. Record the official documentation revision and repository/SDK commit used during a broker-related task; SDK code remains reference-only unless the project deliberately adds it as a runtime dependency. Treat each upgrade as a separate compatibility change with tests and an explicit profile migration where needed.

Unresolved-trade recovery is part of the shared contract for every active broker/API version and must be required of future adapters and API upgrades before activation. Do not expand active recovery work to archived or retired APIs that are no longer in use; preserve their records without reactivating them.

**Why:** Broker APIs and SDKs change over time, and unreviewed version drift can alter order placement, reconciliation, or broker-report interpretation.

**How to apply:** Preserve existing profile-version values while working on unrelated features. For each active broker/API and every future broker or API version, apply the shared reconciliation conformance contract and verify the official protocol before activation. Leave retired/archived versions outside active recovery scope. Require a deliberate version selection or migration instead of resolving a floating `latest` version.
