---
name: agent-architecture-audit
description: Checks MentorsWorld Agent Task plans against current project architecture before proposal and audits completed changes against the accepted plan. Use before formally proposing a task and before completing its implementation.
---

# Agent Architecture Audit

Use this skill with the same Agent Task executor at two gates: before a task is formally proposed and after its implementation. This is an evidence-based self-audit, not an independent second-agent review, and it does not replace the database-first planning or pre-build checklists.

## Before formally proposing an Agent Task

1. Re-read the current `replit.md` immediately before proposing. Do not rely only on earlier conversation context or a copied excerpt.
2. Read the relevant sections of `replit.md`, the relevant sections of `docs/architecture/algorithm-trading.md`, the feature's existing implementation, and any applicable project skills. Check whether the capability already exists and identify the actual gap. Treat the guide's evidence labels literally: user-mandated rules, code-verified behavior, Kotak protocol, and unresolved gaps are different categories.
3. Compare the proposed outcome, scope, data flow, and risks with the platform's architecture decisions, safety boundaries, and established conventions. For database work, also complete `.agents/skills/database-first-task-planning/SKILL.md`; do not replace its persistence audit.
4. Check whether the plan would change protected behavior, public interfaces, ownership boundaries, broker behavior, or production data beyond the user's request. Do not treat a task plan as permission for those changes.
5. If a material conflict or missing architectural decision remains, do not formally propose the task as written. Revise it within the user's scope or ask the user to decide. Do not invent an architecture rule to force a pass.
6. Include the skill path in the Agent Task description and add a concise `Architecture Audit` section that records the relevant decisions and whether the proposal is ready or blocked.

Before marking a proposal `READY`, check that the section includes every field in the proposal report below and that the result agrees with the evidence and unresolved questions. `READY` requires `replit.md reread: YES`, `Plan fit: MATCH`, and no unresolved material question. Missing fields mean the proposal is incomplete. A structurally complete report is not proof that the architecture judgment is correct; verify its claims against the project instructions and code.

The project task system has no separate skill-attachment field. Make the requirement explicit in `replit.md`, the project task-planning guidance, and each task description; do not claim the platform attached the skill automatically.

## Before completing an assigned Agent Task

1. Re-read the accepted task description and current `replit.md`, then consult the relevant sections of `docs/architecture/algorithm-trading.md`. Use the accepted plan as the scope reference; do not silently reinterpret or broaden it. If the approved implementation changes a documented architecture boundary, update the relevant guide section within the accepted scope.
2. Inspect the complete task diff and the relevant surrounding code, data/schema changes, and tests. Compare each observable acceptance criterion and architecture constraint with the actual result.
3. Verify the claimed behavior with the task's required checks. A passing test is evidence for that check only; it does not prove unrelated architecture requirements.
4. Check for unplanned files, behavior, dependencies, API changes, data writes, production changes, and modifications to protected areas. If a material deviation cannot be corrected within the accepted scope, stop and request user direction or a revised task.
5. Correct in-scope findings before reporting completion. Do not conceal a deviation or claim an independent review by another agent.
6. Report the audit result before task completion using the format below. Do not mark a materially blocked task complete.

Before reporting `PASS`, check that the report is complete and internally consistent:

- `Plan conformance` must be `MATCH`, or `PARTIAL` only when the user approved the deviation and the task record reflects that approval.
- `Architecture conformance` must be `MATCH`.
- `Unresolved blockers` must be `none`.
- Any deviation must be absent or explicitly approved and reflected in the task record.
- Evidence must identify the changed files and the actual checks run; verify those claims against the diff and test/build output.

If any condition fails or remains unclear, report `BLOCKED`. A completeness check only checks the report's structure; it does not prove the report's claims.

## Audit report

For a proposal:

```text
Architecture Audit: READY | BLOCKED
replit.md reread: YES
Relevant architecture decisions: [decision or section]
Plan fit: MATCH | CONFLICT | UNCLEAR
Evidence: [existing files, behavior, or tests checked]
Unresolved questions: [none or specific question]
```

For completed work:

```text
Architecture Audit: PASS | BLOCKED
Plan conformance: MATCH | PARTIAL | MISMATCH
Architecture conformance: MATCH | CONFLICT | UNCLEAR
Evidence: [changed files and relevant check results]
Deviations: [none or each deviation with disposition]
Unresolved blockers: [none or specific blocker]
```

Use `BLOCKED` when a material conflict, scope expansion, or required check remains unresolved. A partial plan match is not a pass unless the user approved the deviation and the task record reflects it.
