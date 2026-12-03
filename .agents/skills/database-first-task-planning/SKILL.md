---
name: database-first-task-planning
description: Audits existing persistence and defines schema, migration, and verification scope before creating or proposing a project task in the MentorsWorld Algo Trading project.
---

# Database-First Task Planning

Use this skill before creating or proposing any project task in this project. It is a task-framing gate, not an implementation checklist; read `.agents/skills/pre-build-checklist/SKILL.md` before implementation as well.

The MentorsWorld app is database-driven. Do not assume a field is new, persisted, or present in a particular environment without checking.

## Before proposing a task

1. **Locate the feature path.** Find the existing UI, API/backend, storage layer, settings, scheduled jobs, and tests relevant to the requested behavior.
2. **Inspect existing persistence.** Check the source-of-truth Drizzle schema in `lib/db/src/schema/schema.ts` and relevant storage/query code. Inspect related settings tables and existing JSON/config fields where appropriate. If the task depends on development or production state, distinguish schema definitions from actual environment state and verify the target environment with the appropriate database workflow.
3. **Inventory data fields.** Include fields displayed, submitted, computed, or persisted. For each persisted field, record:
   - Whether the schema already has it; if so, its table/column, type, nullability/default, and relevant reads/writes.
   - If it is new, its proposed table/column, type, nullability/default, relationships/indexes, and retention needs.
   - If it is not persisted, why runtime computation or transient storage is appropriate.
4. **Choose the right existing storage.** Reuse a suitable table or setting rather than duplicating it. Keep configuration/rule records separate from event/history records when their lifecycles differ.
5. **Make schema work explicit.** If new persisted fields or tables are needed, make the schema change the first implementation step. Include the migration or schema-push method, target environment, and verification query/check before dependent backend, API, or UI work. Do not claim a database is migrated based only on the source schema.
6. **Scope the complete feature.** Include schema, migration, storage/data access, API/types, UI, compatibility/default/backfill behavior, retention, and tests as applicable. If no schema change is needed, explain why in the task.
7. **Protect production data.** Do not plan production migrations, data rewrites, or destructive cleanup without a reviewed rollout and rollback plan. A task plan is not permission to make those changes.
8. **Show the audit in the task proposal** using this concise line:

   `Schema change: YES/NO; existing fields/tables: ...; new fields/tables: ...; migration and verification: ...`

## Task quality check

Before proposing, confirm that the task's first implementation step is the schema change whenever persistence is new or changed, and that its acceptance criteria verify both the database state and the requested user-visible behavior. If the existing schema or runtime database state is unclear, investigate before proposing instead of leaving the question implicit.
