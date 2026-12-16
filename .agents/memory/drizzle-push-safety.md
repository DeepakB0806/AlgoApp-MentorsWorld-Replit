---
name: Drizzle push safety
description: Safe handling of schema-push prompts that involve unrelated populated tables.
---

When a schema push asks to truncate a populated table for an unrelated constraint, do not choose truncation or `--force`. Check for conflicts without selecting sensitive values, then isolate the requested schema change and verify its columns. Keep development DDL separate from production; let Replit Publish handle managed production schema changes.

**Why:** This project's Drizzle schema includes a unique constraint on `error_routing` that was absent from the current databases, so an unfiltered push prompted about a populated table while adding an unrelated Key Settings table.

**How to apply:** Review any push confirmation against the user's requested scope. Prefer a targeted schema push; if the tooling cannot isolate it safely, use a single verified development-only DDL statement that exactly matches the Drizzle table, then validate the schema. Never use `push-force` just to bypass an unrelated prompt.
