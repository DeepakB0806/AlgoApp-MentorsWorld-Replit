---
name: Trade execution reliability goal
description: The user's target for reducing preventable entry and exit failures without weakening trade safety.
---

Treat “ZERO ERROR DRIVEN ENTRY AND EXIT” as the product reliability goal: eliminate avoidable application-caused missed, duplicated, or incorrectly processed entries and exits while preserving valid risk controls and honest unresolved states.

**Why:** The user explicitly set this goal on 2026-12-21 after repeated Kotak order-confirmation and exit-flow incidents.

**How to apply:** For trade audits and execution changes, trace the full signal-to-order-to-exit path, separate application defects from feed/broker failures and intentional holds, and never submit a blind retry or force an order merely to make the error count appear lower.
