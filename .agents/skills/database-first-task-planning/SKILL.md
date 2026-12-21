---
name: database-first-task-planning
description: Audits existing persistence and defines schema, migration, and verification scope before creating or proposing a project task in the MentorsWorld Algo Trading project.
---

# Database-First Task Planning

Use this skill before creating or proposing any project task in this project. It is a task-framing gate, not an implementation checklist; read `.agents/skills/pre-build-checklist/SKILL.md` before implementation as well.

The MentorsWorld app is database-driven. Do not assume a field is new, persisted, or present in a particular environment without checking.

## Architecture audit gate

Before formally proposing any Agent Task, reread the current `replit.md` and apply `.agents/skills/agent-architecture-audit/SKILL.md`. Include an `## Architecture Audit` section in the task description with the skill path, relevant architecture decisions, evidence, and a `READY` or `BLOCKED` result. Check that every required field is present and consistent before proposing; missing fields mean the proposal is incomplete, while field presence alone does not establish architecture fit. If the plan materially conflicts with the architecture or remains unclear, revise it within the user's scope or ask the user before proposing.

After implementation, the same task executor must use the skill's post-implementation gate to compare the diff and verification evidence with the accepted plan and current architecture. Report the audit result, plan and architecture conformance, evidence, deviations, and blockers before marking the task complete. This does not replace the persistence audit below or the pre-build checklist.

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

## Broker-reference preflight

Apply this additional gate before proposing any task whose behavior, data, authentication, order handling, market feed, limits, or other requirements depend on a broker. It runs alongside—not instead of—the database audit above.

1. Identify each affected broker and the exact API areas the task touches. Check stored broker documentation/reference files first and record their filenames, titles, version or update date where available, and whether they may be stale.
2. Verify the relevant current first-party documentation at task-framing time. Use the official API docs for the affected behavior (for example authentication, order/report APIs, or market data); do not treat an SDK README or a third-party guide as authoritative broker policy.
3. Check the official source/SDK repository when one exists and is relevant. Record its URL, branch, full commit hash, and latest commit time when available. Identify user mirrors and forks separately and compare their revisions to the official source. Do not assume every broker uses GitHub or publishes an SDK.
4. For Kotak Neo, follow the project’s Kotak SDK reference policy in `replit.md`: review the stored Kotak documents, check the official Kotak Neo Python repository and the user's imported mirror, record their revisions and task-relevant differences, and keep SDK material reference-only. Refresh the private saved reference only as that policy directs; never publish it or apply its code automatically to the TypeScript runtime.
5. Record the exact check time in ISO-8601 with the `Asia/Kolkata` offset (`+05:30`) in the proposed task description. Record available document versions/update dates and repository branch/full commit. If a source supplies no revision information, say so explicitly.
6. Summarize only the requirements relevant to the proposed task. Call out disagreements between stored material, current official docs, official code, and user mirrors; do not silently choose a protocol interpretation. If a material conflict or missing source prevents a safe implementation plan, state the blocker and ask for clarification or make source verification the first task step.
7. If a current source cannot be accessed, record the attempted source and the timestamp, label the check as unavailable, and do not claim that the source is current. Never substitute an old stored snapshot for a current check without identifying it as historical.
8. Before proposing the task, run the local draft validator:

   ```sh
   pnpm --filter @workspace/scripts run broker-audit:validate -- .local/tasks/<draft-file>.md
   ```

   Use `--broker-related` when a future broker is not recognized by the script's broker-name hints. Use `--non-broker` only when the task does not change broker-dependent behavior. The validator checks audit-field completeness and format; it does not fetch sources, certify freshness, or block Replit's task service. It is a required manual pre-proposal step.
9. After the task has been successfully proposed and a task reference is assigned, append its source metadata to the private local history:

   ```sh
   pnpm --filter @workspace/scripts run broker-audit:record -- --task-ref '#123' --task-file .local/tasks/<draft-file>.md
   ```

   The append-only index is `.local/broker-reference-history.jsonl`. The task description remains the full audit and source of truth. Do not record credentials, raw broker responses, or full SDK/document files. Do not append an entry for a draft that was not proposed.
10. Search the local history when useful with `pnpm --filter @workspace/scripts run broker-audit:search -- "<task, broker, title, or commit>"`. Search is read-only, reports malformed line numbers without printing their contents, and redacts credential-like values from displayed source metadata.

Include this section in every broker-related task proposal:

```text
## Broker Reference Audit
- Checked at (Asia/Kolkata): YYYY-MM-DDTHH:mm:ss+05:30
- Broker(s) and API area(s):
- Stored official documents reviewed (filename, title, version/update date):
- Current official documentation (title, version/update date, link):
- Official repository/SDK (URL, branch, full commit, latest commit time; or not available):
- User mirror/fork comparison (URL, branch, full commit, relevant differences; or none/unavailable with a reason):
- Task-relevant requirements and how they affect scope:
- Conflicts, unavailable sources, and unresolved questions:
```

For a non-broker task, this audit is not required. The timestamp records when the source check was performed, not the publication date of the document.

## Task quality check

Before proposing, confirm that the task's first implementation step is the schema change whenever persistence is new or changed, and that its acceptance criteria verify both the database state and the requested user-visible behavior. If the existing schema or runtime database state is unclear, investigate before proposing instead of leaving the question implicit.
