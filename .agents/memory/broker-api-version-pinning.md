---
name: Broker API version pinning
description: Project rule for preserving explicit broker API and SDK compatibility baselines.
---

Use an explicit, tested adapter/API version for each broker profile. Never silently move a profile or runtime to a newer API or SDK release. Record the official documentation revision and repository/SDK commit used during a broker-related task; SDK code remains reference-only unless the project deliberately adds it as a runtime dependency. Treat each upgrade as a separate compatibility change with tests and an explicit profile migration where needed.

**Why:** Broker APIs and SDKs change over time, and unreviewed version drift can alter order placement, reconciliation, or broker-report interpretation.

**How to apply:** Preserve existing profile-version values while working on unrelated features. For each new broker or API version, define a versioned adapter contract, verify its official protocol, and require a deliberate migration or selection instead of resolving a floating `latest` version.
