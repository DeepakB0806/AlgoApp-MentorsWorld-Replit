---
name: Broker reconciliation cadence
description: User requirement for configurable broker-profile reconciliation timing.
---

Broker reconciliation must have a user-editable interval in Trade Execution, defaulting to 60 seconds. Keep this setting distinct from the plan/expiry monitor cadence; broker reconciliation should not depend on that monitor's adaptive idle interval.

**Why:** The user expects broker Order Book, Trade Book, and Positions checks to run at an explicit, controllable frequency when a profile has active or unresolved strategy exposure.

**How to apply:** Store the setting through the existing schema-backed application settings mechanism, expose the interval in seconds in Trade Execution, and make saved changes take effect without a server restart. Run checks per exact broker profile/UCC and only when reconciliation is needed.
