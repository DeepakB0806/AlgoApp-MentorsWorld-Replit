# MentorsWorld Algo Trading Platform

An automated algorithmic trading platform integrating with Kotak Neo broker API. Supports strategy management, webhook-triggered trade execution, broker configuration, real-time P&L tracking, and admin controls.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port from $PORT)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5, http.createServer (SSE + WS support)
- DB: PostgreSQL + Drizzle ORM
- Frontend: React + Vite + Tailwind v3 + wouter routing
- Auth: Replit Auth (openid-client/passport) + custom team auth with TOTP
- Broker: Kotak Neo v3 API
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/mentors-world/` — React frontend (previewPath `/`)
- `artifacts/api-server/` — Express backend (previewPath `/api`)
- `lib/db/src/schema/schema.ts` — source-of-truth DB schema
- `lib/db/src/schema/models/auth.ts` — auth tables (users, sessions, invitations)
- `artifacts/api-server/src/routes/` — all API route files
- `artifacts/api-server/src/storage.ts` — data access layer (IStorage interface)
- `artifacts/api-server/src/replit_integrations/auth/` — auth middleware + routes
- `.migration-backup/` — original app preserved as reference

## Architecture decisions

- Large legacy app: OpenAPI spec skipped; existing frontend fetch layer preserved (too many endpoints to rewrite safely)
- `registerRoutes(httpServer, app)` pattern kept (complex SSE, WS, middleware) — not refactored to Express Router
- auth models (`users`, `sessions`, `invitations`) live both in `lib/db/src/schema/models/auth.ts` (for DB push) and `artifacts/api-server/src/models/auth.ts` (for runtime use)
- Tailwind v3 used (not v4) — PostCSS config + tailwind.config.ts in frontend artifact
- wouter Router wraps App with `base={import.meta.env.BASE_URL}` for path-based proxy routing

## Canonical algorithm architecture

- Use [`docs/architecture/algorithm-trading.md`](docs/architecture/algorithm-trading.md) as the source-backed map of the signal-to-order-to-exit flow. Agent Architecture Audits must read the relevant sections before proposing and completing tasks, distinguish user policy from current code and broker protocol, and update the guide when an approved change alters a documented boundary.
- If a user has already squared off a strategy outside AlgoApp, the authenticated Strategy Close action may finalize that plan's active/unresolved local trade rows only after explicit confirmation. Record the actor and user-attested evidence; do not contact the broker, submit an order, or invent fill/P&L facts. Mark those trade IDs terminal `closed`, not broker-verified, and prevent them from becoming unresolved again.

## Broker-neutral strategy trade recovery

- This lifecycle belongs to the core algo, not to a specific broker. It applies to every supported active broker and active API version, including future adapters; archived/retired API versions are excluded. A version-pinned broker adapter translates its native order lifecycle, fill/trade, and position reports into the common reconciliation contract. Do not create a separate unresolved-state machine for each broker.
- Reconcile only within the exact broker profile/UCC, strategy, and attributable contract/order chain. A broker Order ID proves order registration/placement, not fill. An absent Positions row alone does not prove flat exposure.
- Start a check on the configured per-profile broker reconciliation cycle while eligible exposure or unresolved records exist, and immediately after uncertain entry/exit results, an EXIT without confirmed close, Square Off, or an authorized Resolve request. This schedule is separate from `plan-monitor.ts`; plan/time/expiry checks do not replace broker-report reconciliation.
- If evidence confirms exposure, retain the strategy's in-trade/exit lifecycle and prevent duplicate entries. If current evidence establishes flat/rejected/cancelled with no working order, use only the corresponding evidence-supported state; never replay the old held webhook. When reports are inconclusive, alert the exact profile owner, hold only new entries for that strategy/UCC, keep exit management and user Square Off available, and allow fresh manual evidence review.
- SuperAdmins configure `broker_trade_unresolved_auto_resolve_timeout_hours` in Trade Execution; persist it as a key/value in `app_settings`, with choices 24, 36, 48, 60, and 72 hours and a default of 24. Start each timer from that unresolved episode's first persisted event; retries and scheduled checks do not reset it. Send the exact profile owner one deduplicated email reminder during the final hour before the deadline; the reminder does not change trade state, entry hold, or broker state. A later distinct unresolved trade/closure episode gets a new timer.
- When the selected timeout expires for an unresolved/pending-basket episode, record `auto_resolved_timeout`, release that episode's new-entry hold, allow later entries only when the plan remains active and ordinary platform gates pass, and stop automated reconciliation for that episode. Do not time out known `open`, `partially_closed`, or `close_failed` exposure.
- `auto_resolved_timeout` is an administrative timeout—not broker-flat, rejected, cancelled, or closed. Preserve broker IDs and all fill, quantity, price, and P&L facts. Tell the owner that broker state remains unverified and that a real position may still be open while new entries are allowed. Never place, cancel, or replay an order as part of timeout.
- The current lifecycle is code-verified for Kotak Current v3 only. Any other active or future broker/version must pass adapter conformance and the same profile-isolation, timeout, and lifecycle tests before activation; do not infer conformance from this broker-neutral policy.

### Broker-neutral trade recovery flow

This diagram applies to the shared strategy lifecycle for supported active broker/API adapters. The adapter must return normalized, fresh evidence for the exact broker profile/UCC. The current runtime is verified for Kotak Current v3; future adapters must pass the shared conformance gate before activation.

```mermaid
flowchart TD
  START["Scheduled profile check or an uncertain entry/exit, EXIT without confirmed close, or Square Off"] --> PROFILE["Select exact broker profile/UCC, strategy, trade, and contract"]
  PROFILE --> REPORTS["Read normalized Order Book, Trade Book, and live Positions; check report freshness"]
  REPORTS --> COMPLETE{"Required reports available, fresh, and for the selected profile?"}
  COMPLETE -- "No" --> UNRESOLVED
  COMPLETE -- "Yes" --> ATTRIBUTION{"Can evidence be attributed to this exact strategy trade and contract?"}
  ATTRIBUTION -- "No" --> UNRESOLVED
  ATTRIBUTION -- "Yes" --> EXPOSURE{"Does the exact contract show attributable non-zero exposure?"}
  EXPOSURE -- "Yes" --> IN_TRADE["Resolved — In Trade; preserve exit lifecycle and prevent duplicate entry"]
  EXPOSURE -- "No / zero" --> WORKING{"Does a matching working order remain?"}
  WORKING -- "Yes" --> UNRESOLVED
  WORKING -- "No" --> CONSISTENT{"Are Trade Book and order evidence consistent with no unmatched quantity?"}
  CONSISTENT -- "Yes" --> FLAT["Broker-flat / closed from current evidence; do not invent fill or P&L"]
  CONSISTENT -- "No / unknown" --> UNRESOLVED
  UNRESOLVED["UNRESOLVED — alert the exact owner; hold only new entries for this strategy/UCC; keep exits and user Square Off available; start or continue the same episode timer"]
  UNRESOLVED --> DEADLINE{"Has the configured 24/36/48/60/72-hour deadline elapsed?"}
  DEADLINE -- "No" --> WAIT["Remain unresolved; retain alert and entry hold; wait for the next saved reconciliation interval (60 seconds by default); accept fresh owner evidence"]
  WAIT --> REPORTS
  DEADLINE -- "Yes" --> FINAL["Run the normal final fresh report check; evidence-supported open or flat outcomes take precedence"]
  FINAL --> FINAL_RESULT{"Did that check conclusively resolve the episode?"}
  FINAL_RESULT -- "Open exposure" --> IN_TRADE
  FINAL_RESULT -- "Flat / terminal status with no working order" --> FLAT
  FINAL_RESULT -- "No; reports still unavailable, conflicting, or unattributable" --> TIMEOUT["AUTO-RESOLVED BY TIMEOUT — release only this episode's entry hold; stop checks; preserve history; broker state remains unverified"]
  TIMEOUT --> LATER["Later entries use ordinary plan/platform gates. A later distinct unresolved episode starts a new timer."]
```

Known `open`, `partially_closed`, and `close_failed` exposure does not enter the timeout branch. Timeout is not broker-flat or trade-closed evidence and must never send, cancel, or replay an order. See the [printable recovery flow](docs/architecture/broker-neutral-trade-recovery-flow.pdf).

## Before creating project tasks

- Before creating or proposing any project task, read and apply `.agents/skills/database-first-task-planning/SKILL.md`.
- Before formally proposing each Agent Task, reread the current `replit.md` and apply `.agents/skills/agent-architecture-audit/SKILL.md`; include an `## Architecture Audit` section with the skill path, relevant decisions, evidence, and a `READY` or `BLOCKED` result.
- Before completing an assigned Agent Task, the same executor must use `.agents/skills/agent-architecture-audit/SKILL.md` to compare the actual changes with the accepted plan and current architecture, then report the result, conformance, evidence, deviations, and blockers before marking the task complete.
- Every Agent Task description must name `.agents/skills/agent-architecture-audit/SKILL.md` and link the relevant section of `docs/architecture/algorithm-trading.md` (or state that no relevant guide section exists); do not claim a skill was attached automatically.
- Before proposing any task or follow-up, inspect the existing feature path and relevant schema; confirm whether the capability already exists and propose only a specific, evidenced gap. For broker-dependent work, inspect the applicable broker flow and complete the required broker-reference preflight before defining scope.
- Each task proposal must identify existing database fields/tables, state any new schema work explicitly, and include migration plus verification scope when persistence changes. If no schema change is needed, say why.
- Every user-requested task and proposed follow-up must be framed as an Agent Task intended for task-agent execution. Its description must explicitly say `Agent Task created: YES` (or `NO` with a reason), identify whether it came from a user request or follow-up, and state that it is proposed—not assigned—until the user accepts and chooses the executor. Do not claim an Agent Task is assigned before that happens.
- Every task and follow-up must include a risk assessment and mitigation plan. Identify likelihood and impact for material risks, describe prevention and rollback/recovery measures, and explicitly state when no material risks were identified.
- Before proposing any broker-related task, also complete the skill's **Broker-reference preflight** and include its timestamped source audit in the task description. This applies to Kotak Neo, Binance, and future brokers.
- Before proposing a broker-related task, manually run `pnpm --filter @workspace/scripts run broker-audit:validate -- .local/tasks/<draft-file>.md`. Add `--broker-related` for a future broker not recognized by the name hints; use `--non-broker` only if the task does not change broker-dependent behavior. This validates metadata completeness only: it does not check whether sources are current and does not block the Replit task service.
- After the proposal succeeds and returns a task reference, run `pnpm --filter @workspace/scripts run broker-audit:record -- --task-ref '#123' --task-file .local/tasks/<draft-file>.md`. This appends audit metadata to `.local/broker-reference-history.jsonl`; the task description remains the full source of truth. The index is local-only, Git-ignored, and excluded from deployment. Do not store credentials, raw broker responses, or full SDK/document files.
- To find a prior audit, run `pnpm --filter @workspace/scripts run broker-audit:search -- "<task, broker, title, or commit>"`. Search is read-only, reports malformed line numbers without printing raw records, and redacts credential-like values in displayed source metadata.
- This task-framing check complements (and does not replace) `.agents/skills/pre-build-checklist/SKILL.md`, which remains required before implementation.

## Product

- Landing page with sign-in / get-started flow
- Dashboard: live P&L, open trades, broker capital
- Strategies: configure algo trading plans with entry/exit rules
- Webhooks: receive TradingView alerts, map to broker orders
- Broker API: connect/manage Kotak Neo accounts
- Settings + User Management (super-admin only)
- Real-time SSE streaming for trade/plan status updates

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

- Keep trade-failure audits inside the Process Flow Log rather than as a separate card, and highlight failures in red.

## Multi-broker scaling model

The platform is designed to scale to multiple brokers without changing the core strategy or fit-check logic:

- **Margins are broker-specific** — each strategy is deployed under a specific broker. Margin data (via API and/or CSV) is fetched from that broker's own endpoints. A Kotak Neo plan uses Kotak Neo margin rates; a future Zerodha plan would use Zerodha's rates.
- **Available Funds are UCC-specific per broker** — the capital snapshot (available funds) belongs to a UCC on a particular broker, not a pooled cross-broker figure. The fit check groups plans by UCC + brokerConfig and evaluates each group independently.
- **To onboard a new broker** — add a new section under Broker API alongside the existing Kotak Neo section. Each broker gets its own connection flow, credential management, margin engine, and capital snapshot. No changes needed to strategies, webhooks, fit-check, or TSL/SL logic — they already key off `brokerConfigId`.
- **UI pattern** — the Broker API page will grow one link/tab per broker (e.g. Kotak Neo | Zerodha | …). Each tab manages connections for that broker only.

## Gotchas

- Do NOT run `pnpm dev` at workspace root — use `restart_workflow` instead
- `pnpm --filter @workspace/api-server run typecheck` may show legacy TS errors — acceptable per task scope
- Auth requires `REPLIT_DEPLOYMENT`, `REPL_ID`, `ISSUER_URL`, `SESSION_SECRET` env vars for Replit Auth; TOTP/email auth works without them
- DB push requires drizzle-kit; run `pnpm install` first if it fails with MODULE_NOT_FOUND

## Kotak SDK reference policy

- Whenever framing or implementing a Kotak Broker API task, check the current public upstream repository `https://github.com/Kotak-Neo/kotak-neo-python`, the user's imported mirror `https://github.com/DeepakB0806/kotak_neo_api_v3`, and the relevant official Kotak API documentation without waiting for the user to remind you.
- Compare the official repository head with the saved reference report; compare the user's mirror head with the official head and note any divergence and task-relevant changes.
- Record the exact source-check time in `Asia/Kolkata` and the document versions/repository commit hashes in the broker-related task proposal, following the Broker-reference preflight above.
- Treat the Python SDK as reference material only. Do not copy SDK code into the TypeScript trading runtime or change live trading behavior automatically; validate wire-protocol changes against Kotak's official documentation and the existing TypeScript architecture.
- Keep the SDK archive and reference reports private; never publish or deploy the SDK or its checker as an application or scheduled service.
- Refresh the saved SDK reference on demand while framing or completing a Kotak task with `pnpm --filter @workspace/scripts run kotak-sdk:sync` when a newer upstream commit is found. Update AlgoApp only through task-specific, reviewed changes.

## Kotak API version UI

- While Legacy v2 is available, show its status in the versioned HSI/HSM health card and offer it in the Kotak API version selector.
- When the version-level Legacy v2 archive is active or its status is unavailable, hide Legacy v2 from those cards and show Current v3 only.
- Restoring Legacy v2 makes its version choice and health status visible again.
- Preserve already-saved Legacy v2 profiles and the separate archive/restore flow. Do not silently change a stored API version or delete profile data.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details

## Frontend UI layout crosscheck

When changing any frontend page, card, table, text block, dialog, sheet, preview, sticky header, Tailwind breakpoint, or authenticated route:

- Keep protected pages inside `AuthenticatedPageShell`; it owns the dynamic viewport height, vertical scrolling, overscroll behavior, background, and main scroll container.
- Do not introduce fixed-height clipping or page-level `overflow-hidden` to solve a local layout issue.
- Check narrow and wide layouts for wrapping, stacking, horizontal overflow, and intentional inner scrolling for tables, logs, sheets, and previews.
- Run `pnpm --filter @workspace/mentors-world run test:ui-layout`, `pnpm --filter @workspace/mentors-world run typecheck`, and the correctly configured production build.
- For authenticated browser checks, run `LAYOUT_TEST_STORAGE_STATE=/path/to/super-admin-storage-state.json LAYOUT_TEST_BASE_URL=http://127.0.0.1:18772 pnpm --filter @workspace/mentors-world run test:layout:browser`.
- The browser check requires a Playwright-compatible storage-state JSON for a super-admin test session; never commit credentials or weaken production authentication to create one. If it is unavailable, report that limitation explicitly rather than treating the public landing page as authenticated verification.
- For the full release gate, run `pnpm run test:regression-gates`. This always runs auth, Kotak compatibility, and UI source checks. Add `REGRESSION_GATE_BROWSER=required AUTH_LOGOUT_TEST_STORAGE_STATE=/path/to/disposable-local-session.json AUTH_LOGOUT_TEST_BASE_URL=http://127.0.0.1:18772` to make authenticated layout and local-logout browser checks blocking.

## Milestones

> Milestones before 2026-05-13 archived to `.local/milestone-history.md`

### [MILESTONE] Fix neutral legs double-entry on explicit ENTRY@neutralLegs — verified 2026-05-13

**Task:** #259 — Fix neutral legs double-entry on explicit ENTRY@neutralLegs

**What changed:** Added a one-line guard `&& ctx.resolvedBlockType !== "neutralLegs"` to the Task #112 auto-seed condition in `buildEntryBasket`. Without this guard, when MC config `ea52c439` dispatches `ENTRY@neutralLegs` explicitly, `ctx.legs` and `ctx.neutralLegs` both contain the same neutral legs — so the basket was built with 4 items instead of 2, placing 2× lots at the broker. Confirmed in production: every fresh BUY_DT and BUY_UT entry since Task #112 was deployed created 4 DB records and 2 lots each in the Kotak position book.

**Key files:**
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1135` — added `&& ctx.resolvedBlockType !== "neutralLegs"` to the `buildEntryBasket` auto-seed condition; updated LOCKED BLOCK comment [4] with Task #259 annotation explaining the guard

**How it works:** `selectLegs(tradeParams, "neutralLegs")` returns the neutral legs array when `resolvedBlockType === "neutralLegs"`. The Task #112 auto-seed also pushes `ctx.neutralLegs` (same array). The guard prevents the auto-seed from firing when the block type is already `neutralLegs` — `ctx.legs` alone handles the entry. Fresh-session reversal behavior (Task #112) is unaffected: reversals always resolve to `uptrendLegs`/`downtrendLegs`, not `neutralLegs`, so the auto-seed still fires correctly on those paths.

**Diagnostic — if this breaks, check:**
1. On next fresh BUY_DT or BUY_UT: `SELECT block_type, trading_symbol, COUNT(*) FROM strategy_trades WHERE plan_id='9c331a6a-...' AND DATE(created_at)=TODAY GROUP BY 1,2` — neutralLegs should show COUNT=1 per symbol, not 2
2. `[TE] Fresh session: auto-seeding N neutral leg(s)` log must NOT appear when `blockType=neutralLegs` in PFL; it SHOULD appear on fresh-session reversal (SELL_DT+BUY_UT with no open positions)
3. Kotak position book: neutral legs should show 1 lot each (65 qty), not 2 lots (130 qty)

### [MILESTONE] Fill price REST retry — schema-based configurable settings — verified 2026-05-15

**Task:** #260 — Wire fill-price REST retry to Trade Execution settings

**What changed:** `getFillPrice`'s REST fallback no longer has hardcoded retry behaviour (1 retry, 1000ms delay). It now reads two new `app_settings` keys — `fill_price_rest_retry_count` (default 3) and `fill_price_rest_retry_delay_ms` (default 2000ms) — seeded at startup in `index.ts` and configurable from the Trade Execution section of the Settings page. Both call sites of `getFillPrice` now pass `storage` so the settings can be read.

**Key files:**
- `artifacts/api-server/src/te-kotak-neo-v3.ts:53` — `getFillPrice` signature gained `storage: IStorage` param; REST fallback block (lines ~75–130) replaced hardcoded single-retry with a settings-driven loop logging `[TE] REST fill retry N/M for {orderId} — waiting {delay}ms`
- `artifacts/api-server/src/te-kotak-neo-v3.ts:918,1576` — both call sites updated to pass `storage` as first argument
- `artifacts/api-server/src/index.ts:250-253` — seeded `fill_price_rest_retry_count="3"` and `fill_price_rest_retry_delay_ms="2000"` with `if (!existing)` guards
- `artifacts/mentors-world/src/pages/settings.tsx` — added queries, state, useEffects, mutations, and two UI blocks ("Fill Price REST Retry Attempts" and "Fill Price REST Retry Delay") in the Trading Execution card, following the identical pattern as existing retry settings

**How it works:** On each HSI timeout, `getFillPrice` reads the two settings keys once via `storage.getSetting()`. It then loops up to `retryCount` times, waiting `retryDelayMs` ms between each attempt. The first attempt fires immediately (no pre-delay). If any attempt returns a non-empty order history with a positive fill price, it returns that fill price and exits early. If all attempts are exhausted, ₹0 is returned as before (MTM guard skips those legs). Default 3 × 2000ms = up to 6 seconds of REST polling after HSI timeout — well inside Kotak's typical 2–5s history lag.

**Diagnostic — if this breaks, check:**
1. On HSI timeout, logs must show `[TE] WARN: HSI fill confirmation timeout for {orderId} — falling back to REST getOrderHistory` followed by `[TE] REST fill retry 2/3 for {orderId} — waiting 2000ms` (attempt 1 is immediate, retries log from attempt 2)
2. If ₹0 is stored despite a valid fill, check `SELECT value FROM app_settings WHERE key IN ('fill_price_rest_retry_count','fill_price_rest_retry_delay_ms')` — if rows are missing, the seed in `index.ts` did not run (restart server)
3. Settings UI: General Settings → Trading Execution → "Fill Price REST Retry Attempts" and "Fill Price REST Retry Delay" fields should show 3 and 2000 respectively after first server boot

### [MILESTONE] tradedStatus field — entry/exit hooks, margin skip, UI badge — verified 2026-05-15

**Task:** #240 — Add `tradedStatus` to `strategy_plans`; wire TE entry/exit; skip margin recalc; show badge

**What changed:** Added `traded_status text NOT NULL DEFAULT 'not_traded'` column to `strategy_plans`. The Trade Executor sets it to `"traded"` on every successful entry basket (both BUY and SELL signal paths), and clears it back to `"not_traded"` when the last open leg closes. The margin calculator skips plans where `tradedStatus === "traded"` to avoid overwriting margin figures while a basket is live. The Broker Linking UI shows a blue "● Traded" or muted "○ Not Traded" indicator inline with each plan's capital gating row, and the capital simulation treats traded plans as always-fitting (no deduction) since their margin is already deployed.

**Key files:**
- `lib/db/src/schema/schema.ts:186` — added `tradedStatus: text("traded_status").notNull().default("not_traded")` to `strategyPlans` pgTable
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1225-1230` — executeBuySignal: replaced `if (awaitingCleanEntry)` block with unconditional `updateStrategyPlan({ tradedStatus: "traded", ...(awaitingCleanEntry ? { awaitingCleanEntry: false } : {}) })`
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1319-1324` — executeSellSignal leg-interchange path: same unconditional entry hook
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1621` — closeTrade exit choke-point: added `tradedStatus: "not_traded"` alongside `awaitingCleanEntry: true` in the `remainingOpen.length === 0` block
- `artifacts/api-server/src/cm-kotak-neo-v3.ts:530-536` — `calculatePlanMargins` filter: `.filter(p => p.tradedStatus !== "traded")` added; skipped plans are logged at `[MARGIN-CALC]`
- `artifacts/mentors-world/src/components/broker-linking.tsx:644-648` — capital simulation: `isTraded = p.tradedStatus === "traded"`, `fits = isTraded || gatingMargin <= remaining`, deduction skipped for traded plans; `isTraded` added to `out` map type
- `artifacts/mentors-world/src/components/broker-linking.tsx:1095-1099` — UI: added "● Traded" (blue) / "○ Not Traded" (muted) badge inline in the capital gating row

**How it works:**
- **Entry**: After `executeLegBasket` returns without error in both BUY and SELL execution paths, a single `updateStrategyPlan` call sets `tradedStatus: "traded"` and conditionally clears `awaitingCleanEntry` in the same DB round-trip. No separate update needed.
- **Exit**: `closeTrade` already calls `updateStrategyPlan({ awaitingCleanEntry: true })` when `remainingOpen.length === 0`. `tradedStatus: "not_traded"` is now included in that same call.
- **Margin skip**: The `plansToCalc` filter chain in `calculatePlanMargins` now has a second `.filter()` that drops any plan with `tradedStatus === "traded"`, preventing overwrite of a live basket's margin figure.
- **Capital sim**: Traded plans contribute `fits=true` but do not reduce `remaining` — the broker's capital already reflects the deployed margin, so simulating a deduction would incorrectly block lower-ranked plans.

**Diagnostic — if this breaks, check:**
1. After a BUY entry fires: `SELECT traded_status FROM strategy_plans WHERE id='<plan-id>'` must be `"traded"` within seconds
2. After square-off (all legs closed): same query must return `"not_traded"`
3. Margin recalc log: `[MARGIN-CALC] Plan "X" — status=Traded, skipping recalculation` must appear for any plan currently in trade during the daily 09:12 run
4. UI: Broker Linking page → any plan with an active basket must show "● Traded" (blue) in its capital row; all others "○ Not Traded"
5. If `tradedStatus` column is missing after deploy: run `pnpm --filter @workspace/db run push` — the column has `DEFAULT 'not_traded'` so it is safe to add to a populated table

### [MILESTONE] Recalculate button also refreshes Available Funds — verified 2026-05-15

**Task:** #261 — Recalculate button also refreshes Available Funds

**What changed:** Clicking ↻ Recalculate now atomically recalculates margins AND refreshes the Available Funds capital snapshot in one action. Previously the user had to separately hit the funds refresh button to see updated capital after recalculating margins.

**Key files:**
- `artifacts/api-server/src/routes/broker-routes.ts:164-167` — after `calculatePlanMargins` completes, calls `refreshCapitalForBrokerConfig(storage, config.id)` and returns the snapshot in the response body alongside `{ success: true }`
- `artifacts/mentors-world/src/components/broker-linking.tsx:597-598` — `onSuccess` of `recalculateMarginMutation` now invalidates both `["/api/strategy-plans"]` (margin figures) and `["/api/broker-capital-snapshots"]` (Available Funds)

**How it works:** The backend does the capital refresh synchronously before responding, so by the time the frontend mutation resolves, the DB already holds a fresh snapshot. The two `invalidateQueries` calls then trigger React Query refetches for both data sets, causing the UI to display updated margin figures and Available Funds without any further user action. The standalone funds-refresh button is unchanged.

**Diagnostic — if this breaks, check:**
1. After clicking Recalculate, server logs must show `[CAPITAL-MGR] Manual refresh UCC X: ₹N` immediately after the `[MARGIN-CALC]` lines — if missing, `refreshCapitalForBrokerConfig` call was removed from the endpoint
2. Available Funds figure in Broker Linking must update within 1-2s of the toast — if still stale, check that `queryKey: ["/api/broker-capital-snapshots"]` invalidation is present in `onSuccess`
3. If the broker is not connected, `refreshCapitalForBrokerConfig` returns `reason: "broker not connected"` — margins are still recalculated; only the capital figure stays as-is (expected behaviour)

### [MILESTONE] Auto-refresh strategy cards on scheduled margin calc — verified 2026-05-15

**Task:** #262 — Auto-refresh strategy cards on scheduled margin calc

**What changed:** When the 09:12 IST scheduled margin calc fires (or the 09:15 fit check), connected browser tabs on the Broker Linking page now automatically refresh their strategy cards — margin figures, "Date: … IST" timestamps, and Available Funds — without any page reload. A "Margins refreshed" toast appears after the margin calc event so the user knows fresh data has arrived.

**Key files:**
- `artifacts/api-server/src/cm-kotak-neo-v3.ts:32` — added `import { broadcast } from "./sse-hub"`
- `artifacts/api-server/src/cm-kotak-neo-v3.ts:719-720` — in `runAndRescheduleMarginCalc`, emits `broadcast("margin_calc_complete", { t })` immediately after `runMarginCalcForAllBrokers` returns
- `artifacts/api-server/src/cm-kotak-neo-v3.ts:758-759` — in the 30s chain catch-up path inside `runAndRescheduleMarginCalc`, emits `broadcast("fit_check_complete", { t })` after the chained `runDailyFitCheck`
- `artifacts/api-server/src/cm-kotak-neo-v3.ts:828-829` — in `runAndRescheduleFitCheck` (scheduled path), emits `broadcast("fit_check_complete", { t })` after `runDailyFitCheck`
- `artifacts/mentors-world/src/components/broker-linking.tsx:529-562` — added `useEffect` in `BrokerLinking` that opens an `EventSource` to `/api/sse/feed`, listens for `margin_calc_complete` (invalidates plans + capital, shows toast) and `fit_check_complete` (invalidates plans + capital silently), with 5s reconnect on error and cleanup on unmount

**How it works:**
- The existing `broadcast()` hub in `sse-hub.ts` fans out SSE events to all connected clients over the `/api/sse/feed` endpoint
- `margin_calc_complete` fires once per scheduled margin calc run (after `runMarginCalcForAllBrokers` returns)
- `fit_check_complete` fires from both the scheduled path (`runAndRescheduleFitCheck`) and the 30s chain catch-up path inside `runAndRescheduleMarginCalc`
- On either event, React Query invalidates `["/api/strategy-plans"]` and `["/api/broker-capital-snapshots"]`, triggering refetches that re-render the strategy card margin amounts, timestamps, and Available Funds
- The `marginCalculatedAt` field is already included in the plans API response, so the "Date: … IST" label updates automatically from the refreshed plan data

**Diagnostic — if this breaks, check:**
1. Server logs at 09:12 IST must show `[MARGIN-SCHED] … running calculatePlanMargins` followed by no `broadcast` error — if missing, `import { broadcast }` may have been removed from cm-kotak-neo-v3.ts
2. In browser DevTools → Network → `/api/sse/feed` (EventStream tab): after 09:12 IST, an event `margin_calc_complete` should appear in the stream
3. Strategy card "Date: … IST" should update to today's date within seconds of the SSE event — if still showing yesterday's date, the `invalidateQueries` for `/api/strategy-plans` is not firing (check the `addEventListener("margin_calc_complete")` call in broker-linking.tsx)
4. `fit_check_complete` fires from two places — the scheduled `runAndRescheduleFitCheck` and the chain inside `runAndRescheduleMarginCalc`; if one is missing, only one path emits

### [MILESTONE] TSL wired into live trade execution — verified 2026-05-18

**Task:** #270 — Fix TSL not activating for trades opened during a live session

**What changed:** Two gaps closed. TSL was completely inactive for any trade opened after server startup. The 2026-05-18 production incident (user forced to manually square off NIFTY50 OTM 5 STRATEGY) was caused by both bugs firing together.

**Bug 1 (CRITICAL):** `executeLegBasket` in the TE promoted trades to `status="open"` but never called `registerNewTrail`. The in-memory TSL engine (`trailsBySymbol` map) only rehydrates at startup from DB. Every trade opened during a live session was invisible to TSL.

**Bug 2 (SECONDARY):** `startWsGateway` filtered `openTrades.filter(t => t.productType === "NRML")` before seeding `subscriptions`. MIS open trades were silently excluded — HSM sent zero subscriptions for them on restart, so no live ticks flowed.

**Key files:**
- `artifacts/api-server/src/te-kotak-neo-v3.ts:33-34` — added imports: `hsmSubscribe` from hsm, `registerNewTrail` from tsl
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1135-1143` — after basket success, loop `finalTrades`: call `registerNewTrail(t)` when `trailingStep > 0`, call `hsmSubscribe(t.tradingSymbol)` for all
- `artifacts/api-server/src/hsm-kotak-neo-v3.ts:524-530` — removed NRML filter; all open trades pre-subscribed at startup

**Verified at restart:** `[HSM] Pre-subscribed 1 open trade symbol(s)` (was `NRML symbols`). `[TSL] TSL Engine started` visible.

**Diagnostic — if TSL still silent after a trade opens:**
1. `[TSL] Registered trail for {symbol} ...` must appear within seconds of order fill — if missing, check `openTrade.trailingStep` value in DB (`SELECT trading_symbol, trailing_step, tsl_activate_at FROM strategy_trades WHERE status='open'`)
2. TSL fields only written when `productType = NRML` — MIS trades still have null `trailingStep` → TSL won't register (separate task #271)
3. `[HSM] Pre-subscribed N open trade symbol(s)` at startup — N must match count of open trades

### [MILESTONE] HSI rejection wired into fill price pipeline — verified 2026-05-18

**Task:** #268 — Wire HSI rejection into fill price pipeline

**What changed:** Three connected fixes so a Kotak RMS rejection (API-accepted but internally rejected) no longer creates an orphan open trade that triggers a spurious square-off.

1. **`orderRejectRegistry` added to HSI** — mirrors `orderConfirmRegistry`. `registerOrderRejectCallback`/`deregisterOrderRejectCallback` exported. The existing HSI `rejected`/`cancelled` event handler now calls the reject callback immediately when it fires.
2. **`getFillPrice` races confirm + reject** — registers both callbacks in the HSI race block. On rejection, resolves immediately with `{ rejected: true, rejReason }` — no 10s timeout, no REST round-trip. Returns `{ fillPrice: 0, status: "REJECTED" }` at once.
3. **TE rejection branch extended to `"UNKNOWN"`** — when both HSI and REST fail (status="UNKNOWN"), the order now enters the rejection branch instead of falling through to a `status="open"` DB write. Prevents orphan trades even when HSI is down and REST is also unreachable.

**Root cause of 2026-05-18 incident:** NIFTY 23450 CE SELL was RMS-rejected. HSI fired a rejection event but it had no path back to `getFillPrice`. That callback timed out → REST also failed → `status="UNKNOWN"` → trade written as open → square-off bought the CE at ₹108.15 → user had to manually sell at ₹101.95 (₹403 loss).

**Key files:**
- `artifacts/api-server/src/hsi-kotak-neo-v3.ts:58-66` — `orderRejectRegistry`, `registerOrderRejectCallback`, `deregisterOrderRejectCallback`
- `artifacts/api-server/src/hsi-kotak-neo-v3.ts:338-349` — rejection event handler calls `rejectCb(rejRsn)`
- `artifacts/api-server/src/te-kotak-neo-v3.ts:32` — import of new reject callbacks
- `artifacts/api-server/src/te-kotak-neo-v3.ts:57-81` — `getFillPrice` races both callbacks; early return on reject
- `artifacts/api-server/src/te-kotak-neo-v3.ts:971` — rejection branch condition adds `|| orderStatus === "UNKNOWN"`

**Diagnostic — if this breaks, check:**
1. On any rejected entry order: `[TE] Order XXXXXXXX REJECTED via HSI: <reason>` must appear in logs within < 1s of order placement — no 10s timeout log
2. `[HSI] Order REJECTED: <orderId> reason="..."` must appear first (HSI fires the event)
3. No orphan open trade in DB: `SELECT symbol, status, price FROM strategy_trades WHERE status='open' AND price=0` should be empty after any rejection
4. If HSI is down and REST also fails → `status="UNKNOWN"` → rejection branch fires → `[ORDER] N/A → UNKNOWN | symbol: ...` in PFL → no DB write as open

### [MILESTONE] Deploy form pre-fill + summary chip read from schema columns — verified 2026-05-17

**Tasks:** #265 (deploy form pre-fill) + #266 (summary chip schema reads)

**What changed:** Two broker-linking.tsx cleanups after #264 promoted SL/PT/TSL to schema columns.

(#265) `initDeployConfig` was pre-filling the deploy form stoploss/profitTarget from `plan.deployStoploss || baseSL` and `plan.deployProfitTarget || basePT`. If `deploy_stoploss` was stale (plan SL changed in Trade Planning after last deployment), the form opened with the old value. Now uses `baseSL` / `basePT` directly — both already read from `stoplossValue` / `profitTargetValue` schema columns with JSON fallback.

(#266) The collapsed strategy summary chip and the expanded config panel SL/PT chips were still reading `tp.stoploss.enabled` / `tp.stoploss.value` / `tp.stoploss.mode` from the JSON blob. Updated to `plan.stoplossEnabled ?? tp.stoploss?.enabled` etc., matching the schema-column-first pattern used everywhere else in the file after #264.

**Key files:**
- `artifacts/mentors-world/src/components/broker-linking.tsx:840-841` — `initDeployConfig`: `stoploss: baseSL`, `profitTarget: basePT` (removed stale `plan.deployStoploss` / `plan.deployProfitTarget` fallback)
- `artifacts/mentors-world/src/components/broker-linking.tsx:1088` — summary chip: schema-column reads with JSON fallback
- `artifacts/mentors-world/src/components/broker-linking.tsx:1254-1255` — expanded config panel SL/PT chips: schema-column reads with JSON fallback

**Diagnostic:**
1. Open Broker Linking → click Deploy on any plan → SL field should show the current `stoplossValue` (not an older deployment's override)
2. Collapsed summary chip should show `SL: N` reading from `plan.stoplossValue`
3. TSL chip (line 1256) still reads from `tp.trailingSL` JSON — intentional, `tslChipLabel()` needs the full config object and JSON is always in sync

### [MILESTONE] Fix two silent storage.ts bugs — verified 2026-05-17

**Task:** #267 — Fix two silent storage bugs

**What changed:** Three `lt()` comparisons against text-typed `createdAt` columns now pass `.toISOString()` strings instead of `Date` objects (fixes TS2769 and ensures correct lexicographic comparison in Postgres). `addProcessFlowLogToDB` now generates and injects `id: randomUUID()` at insert time — previously every process flow log insert was silently failing because the PK column has no DB default.

**Key files:**
- `artifacts/api-server/src/storage.ts:1078` — `deleteStrategyTradesByPlan`: `cutoff` → `cutoff.toISOString()`
- `artifacts/api-server/src/storage.ts:1096` — `deleteStrategyTradesOlderThan`: `cutoff` → `cutoff.toISOString()`
- `artifacts/api-server/src/storage.ts:1624` — `addProcessFlowLogToDB`: `values(log)` → `values({ ...log, id: randomUUID() })`

**How it works:** All `createdAt` columns in `strategy_trades` store ISO-8601 strings (e.g. `"2026-05-17 14:16:20"`). Passing a JS `Date` to Drizzle's `lt()` would cause a type error and potentially wrong results. `.toISOString()` produces a comparable string. For process flow logs: `process_flow_logs.id` is a `varchar(36) PRIMARY KEY` with no `DEFAULT` — Postgres would reject any insert without an explicit id value, silently eating the error in the calling code's try/catch.

**Diagnostic — if this breaks, check:**
1. `SELECT COUNT(*) FROM process_flow_logs` — should grow after any trade signal fires; if still zero, check `addProcessFlowLogToDB` call sites for a try/catch swallowing errors
2. Data retention logs: after the daily job runs, `[DATA-RETENTION]` should show a non-zero deleted count if old trades exist
3. `pnpm --filter @workspace/api-server run typecheck 2>&1 | grep storage.ts` should return empty (no matches)

### [MILESTONE] SL / PT / TSL promoted to strategy_plans schema columns — verified 2026-05-17

**Task:** #264 — Promote SL, Profit Target, and TSL to schema columns

**What changed:** Stoploss, profit target, and trailing SL configuration moved from the `trade_params` JSON blob to 12 dedicated columns on `strategy_plans`. The Broker Linking card now reads `stoplossValue` directly (fixing the stale `deploy_stoploss` display bug). MTM monitor and Trade Executor read from schema columns with JSON fallback for any unmigrated plans. A one-time startup backfill migrated all 6 existing plans.

**Key files:**
- `lib/db/src/schema/schema.ts:187-199` — 12 new columns added: `stoploss_enabled/mode/value`, `profit_target_enabled/mode/value`, `trailing_sl_enabled/type/activate_at/lock_profit_at/when_profit_increase_by/increase_tsl_by`
- `artifacts/api-server/src/index.ts:258-290` — startup backfill: scans plans where `stoplossValue IS NULL`, parses `trade_params`, writes all 12 columns
- `artifacts/mentors-world/src/components/trade-planning.tsx:261-273` — `handleSave` payload now includes all 12 schema fields
- `artifacts/mentors-world/src/components/broker-linking.tsx:822-853` — `initDeployConfig` reads schema columns first; `effectiveSL`/`effectivePT` use `stoplossValue`/`profitTargetValue` (no longer `deployStoploss`)
- `artifacts/api-server/src/mtm-monitor.ts:84-103` — reads `stoplossEnabled/Value/Mode` and `profitTargetEnabled/Value/Mode` from plan columns; falls back to JSON only if schema values are 0/false
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1053-1070` — reads TSL config from `plan.trailingSLEnabled/Type/ActivateAt/…`; falls back to JSON only if schema column is null

**How it works:**
- **Backfill guard**: `stoplossValue IS NULL` identifies pre-migration plans (all rows populated with defaults on db:push, so `== null` in JS catches both null and undefined). Backfill runs once on startup; subsequent restarts skip (all plans will have non-null `stoplossValue` after first run).
- **Read priority**: schema column → JSON fallback. For MTM monitor: if `stoplossEnabled===false && value===0`, falls through to JSON parse for backward compat. For TE: if `trailingSLEnabled` column is null (truly unmigrated), reads JSON.
- **Display fix**: `effectiveSL` badge on Broker Linking card now shows `plan.stoplossValue` (source of truth from Trade Planning save) rather than `plan.deployStoploss` (was stale in production: 500 vs actual 1200).

**Diagnostic — if this breaks, check:**
1. On startup: `[STARTUP] #264 backfill: migrated N plan(s)` or `already have SL/PT/TSL schema columns` — if missing, the backfill block errored; check `[STARTUP] #264 backfill error:`
2. After saving a plan in Trade Planning, `SELECT stoploss_enabled, stoploss_value, trailing_sl_enabled FROM strategy_plans WHERE name = '...'` — must reflect the form values
3. Broker Linking SL badge: if still shows stale value, check `plan.stoplossValue` in the `/api/strategy-plans` response — if null, the save didn't include the new fields (check `handleSave` payload)
4. MTM stoploss trigger: if plans with SL stop triggering, `stoplossEnabled` column may be false while JSON has it true — force a save from Trade Planning to re-sync

### [MILESTONE] Keep legs intact on config change — verified 2026-05-15

**Task:** #263 — Keep legs intact on config change

**What changed:** Changing the Parent Configuration dropdown in the Trade Planning plan form (create or edit) no longer wipes execution legs, stoploss, profit target, trailing SL, or time logic. Users can now seamlessly switch between configs (e.g. 3-min vs 5-min timeframe variants of the same strategy) without rebuilding legs from scratch.

**Key files:**
- `artifacts/mentors-world/src/components/trade-planning.tsx:324` — `onValueChange` handler on the Parent Configuration `Select` reduced to `setConfigId(v)` only; all seven downstream reset calls (`setUptrendLegs([])`, `setDowntrendLegs([])`, `setNeutralLegs([])`, `setStoploss(...)`, `setProfitTarget(...)`, `setTrailingSL(...)`, `setTimeLogic(...)`) removed

**How it works:** Legs, stoploss, and time logic are instrument-agnostic — they store strike type, direction, quantity, and risk values, none of which are config-specific. The existing `useEffect` (line 113–119) already handles the only things that genuinely need to refresh on config change: indicator badge selections (reset to new config's signal list) and exchange/ticker auto-fill (when blank). No other state needs resetting.

**Diagnostic — if this breaks, check:**
1. Open New Plan → select Config A → add legs → change to Config B → legs must still be present
2. Open Edit Plan → change config → legs must be preserved and save correctly with the new configId
3. Closing the dialog (Cancel or X) must still fully reset legs — `closeDialog()` is untouched and still calls all reset setters

### [MILESTONE] Distinguish UNKNOWN order: session expiry vs genuine rejection — verified 2026-05-18

**Task:** #272 — Distinguish UNKNOWN order status: session expiry vs genuine rejection

**What changed:** When both HSI and REST fill confirmation fail, the system now distinguishes between two causes: (1) session/auth error (orders placed at broker but fill unconfirmed) → trade written as `open` with `price=0` for manual review; (2) genuine order-not-found failure → existing UNKNOWN → rejection branch unchanged. MTM monitor now also skips NFO/BFO legs with `entryPrice === 0` to prevent false SL/PT triggers.

**Key files:**
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — `getFillPrice`: hoisted `restAuthError` variable above `try/catch`; REST retry loop detects auth keywords in error message (session, token, unauthorized, unauthenticated, authentication) → sets `restAuthError` and breaks; after catch, if `restAuthError` is set returns `{ status: "UNCONFIRMED" }` instead of `"UNKNOWN"`. New `UNCONFIRMED` branch before rejection block logs warning and lets execution fall through to basket success path (trade written `open` with `price=0`, `rejectedReason` stores auth error detail).
- `artifacts/api-server/src/mtm-monitor.ts` — sanity guard: after `> 5000` check, added `=== 0` check — skips NFO/BFO legs with zero entry price, preventing false SL/profit-target exits on unconfirmed positions.

**How it works:**
- **Auth detection**: `histResult.error` from `EL.getOrderHistory` is lowercased and checked for auth keywords. If matched → `restAuthError` is set and the retry loop breaks immediately (no point retrying a session error).
- **UNCONFIRMED path**: `getFillPrice` returns `{ fillPrice: 0, status: "UNCONFIRMED", reason: "session_error: ..." }`. The `UNCONFIRMED` block in `executeLegBasket` logs `[TE] WARN: Order XXXXXXXX placed but UNCONFIRMED` and does NOT set `attemptFailed`. Execution continues to `stagedTrade` write (with `price=0` and `rejectedReason = session error message`), then basket success promotes to `status="open"`.
- **MTM guard**: `entryPrice === 0` on NFO/BFO → skip with `WARN: entry price is ₹0 (fill unconfirmed — requires manual review)`. These trades stay open for human review/square-off; no automated exit fires.
- **UNKNOWN unchanged**: non-auth REST failures still reach `return { status: "UNKNOWN" }` → existing rejection branch.

**Diagnostic — if this breaks, check:**
1. On session expiry + order placement: logs must show `[TE] REST fill lookup: session/auth error for XXXXXXXX — "..." — skipping retries` followed by `[TE] WARN: Order XXXXXXXX placed but UNCONFIRMED`
2. Trade must appear in DB as `open` with `price=0` and `rejected_reason` containing `session_error:` — check `SELECT id, status, price, rejected_reason FROM strategy_trades WHERE price = 0`
3. MTM monitor must log `WARN: skipping ... — entry price is ₹0` for the unconfirmed trade — if not, the `=== 0` guard is not firing (check `entryPrice` is actually `0` and not `null`)
4. Genuine REJECTED orders still must NOT create open trades — verify by checking that `status: "REJECTED"` from HSI still enters the rejection branch (HSI rejection path is unchanged at line ~77)

### [MILESTONE] Fix HSI startup log to show correct UCC — verified 2026-05-18

**Task:** #275 — Fix HSI startup log to use correct UCC field from schema

**What changed:** One-line fix — `config.clientId ?? config.id` → `config.ucc ?? config.id` in the HSI startup log.

**Key files:**
- `artifacts/api-server/src/hsi-kotak-neo-v3.ts:489` — log now reads `config.ucc` (schema's `ucc: text("ucc")` column) instead of `config.clientId` (a different Kotak login field)

**How it works:** `config.ucc` is the broker's Unique Client Code stored in `broker_configs.ucc`. It is used consistently everywhere else that identifies a broker by its trading identity. Falls back to `config.id` (internal UUID) only if `ucc` is null.

**Diagnostic:** On startup, logs must show `[HSI] Starting HSI instance for UCC=2KVW9 URL=...` with the actual Kotak UCC, not an internal UUID.

### [MILESTONE] Archive pre-2026-05-13 milestones from replit.md — verified 2026-05-18

**Task:** #276 — Archive older milestones from replit.md to keep it lean

**What changed:** 10 milestone blocks verified before 2026-05-13 (Tasks #251, #253, #254, #256, #257, #258, #245, #247, HSM single-source finding, and Agent skills setup) moved from `replit.md` to `.local/milestone-history.md`. Archive note added immediately above the remaining milestone list under `## Milestones`.

**Key files:**
- `replit.md` — removed 10 pre-2026-05-13 milestone blocks; added `> Milestones before 2026-05-13 archived to \`.local/milestone-history.md\`` note; all retained milestones now live directly under `## Milestones`
- `.local/milestone-history.md` — created (gitignored); holds the 10 archived milestone blocks verbatim

**How it works:** No runtime behaviour changed — documentation reorganisation only. `replit.md` drops from 555 lines to ~370 lines, reducing token load on every future agent session. `.local/` is gitignored so the archive file is workspace-local only.

**Diagnostic — if milestones are missing:**
1. Check `.local/milestone-history.md` — archived entries are there and fully intact
2. `grep "### \[MILESTONE\]" replit.md` — should list 14 entries (2026-05-13 through 2026-05-18)
3. `grep "### \[MILESTONE\]" .local/milestone-history.md` — should list 10 entries (all pre-2026-05-13)

### [MILESTONE] SL / TSL per-lot scaling fix — verified 2026-05-20

**Task:** #278 — SL / TSL per-lot scaling fix

**What changed:** Two bugs fixed where configured "per lot" values were applied at the wrong scale. (1) MTM monitor now multiplies `stoplossValue` and `profitTargetValue` by `plan.lotMultiplier` before the threshold check when mode is "amount" — a plan with `lotMultiplier=3` and SL=₹500 now correctly stops at ₹1,500 total MTM loss. (2) TE now stores TSL amount-type thresholds (`tslActivateAt`, `tslLockProfit`, `tslProfitStep`, `trailingStep`) in per-unit price terms by dividing by `lotSize × leg.lots`, matching the `ltp - entryPrice` unit that `processTick` (locked block) uses for comparison — TSL was previously using raw rupee amounts against per-unit price differences, so it could never activate.

**Key files:**
- `artifacts/api-server/src/mtm-monitor.ts:115-169` — added `lotMultiplier` scaling for amount-mode SL/PT; updated log lines to show `× N lots` annotation when multiplier > 1
- `artifacts/api-server/src/te-kotak-neo-v3.ts:1112-1126` — removed `× lotMult` multiplier; added `tslUnitDivisor = lotSize × tslLegLots` divisor; all four resolved TSL thresholds now stored as per-unit price (₹/unit)

**How it works:**
- **MTM (Bug 1):** `scaledSlValue = stoplossValue × lotMultiplier` (amount mode only); passed to `resolveThreshold` in place of raw value. Percentage mode unaffected — capital already reflects total qty × lotMultiplier.
- **TSL (Bug 2):** For a NIFTY trade (lotSize=65, leg.lots=1), user-configured `tslActivateAt=₹2,000/lot` → stored as `2000/65 = ₹30.77/unit`. `processTick` fires when `ltp - entryPrice ≥ 30.77` (= ₹2,000 profit on 65 qty). `lotMult` cancels out and was removed. The locked block (`processTick`, `registerNewTrail`, `flushDirtyTrails`) has zero edits.

**Diagnostic — if this breaks, check:**
1. MTM SL log must show `threshold=-1000 (amount 500 × 2 lots)` for a plan with `lotMultiplier=2`, SL=₹500 — if still shows `-500`, the `scaledSlValue` computation was removed
2. On new trade entry (NRML, amount TSL), `SELECT tsl_activate_at FROM strategy_trades WHERE id='...'` must be a small decimal (e.g., 30.77 for NIFTY ₹2000 config), not a large rupee amount (e.g., 2000) — large value means the fix wasn't applied
3. Existing open trades from before this deploy will still have wrong TSL thresholds stored — they need re-entry or the Task #279 backfill to correct them

### [MILESTONE] Expiry multiplier exit-day gate — verified 2026-07-10

**Task:** #277 — Expiry multiplier exit-day gate

**What changed:** For weekly offset-0 strategies, the SEBI ELM Expiry X margin multiplier is now only applied when the strategy's configured `weeklyEndDay` matches the index's actual expiry day (from `index_margin_settings`). Previously, any plan whose target contract expired today received the multiplier regardless of whether the strategy exits before that expiry. A Monday-exit NIFTY plan was incorrectly getting the Tuesday-expiry multiplier. Monthly, custom, and next-week (offset ≥ 1) strategies are unaffected.

**Key files:**
- `artifacts/api-server/src/cm-kotak-neo-v3.ts:581-602` — added `weeklyEndDay` to `timeLogic` cast; computed `exitDayMatchesExpiry` flag; gated `isExpiry` on the flag; added log line when gate blocks the multiplier

**How it works:** `exitDayMatchesExpiry` is `true` for all strategy types except weekly offset-0 with a known `weeklyEndDay`. For that case it is `weeklyEndDay === expiryDay`. The final `isExpiry = exitDayMatchesExpiry && cmIsExpiryDay(targetExpiryDate)` — so a Monday-exit strategy on NIFTY (expiryDay=Thursday) yields `false && <whatever>` = `false`, leaving `effectiveSpanRate` at the base rate. When `weeklyEndDay` is not set in `timeLogic` (legacy plans), the condition falls through to `true` (safe default — existing behaviour preserved).

**Diagnostic — if this breaks, check:**
1. On expiry day, server logs must show `[MARGIN-CALC] Plan "X" — weeklyEndDay (Monday) ≠ expiryDay (Thursday), skipping expiry multiplier` for any plan whose exit day differs from the index expiry day
2. Plans whose `weeklyEndDay` matches `expiryDay` must still log `EXPIRY DAY: spanRate ×1.25` as before
3. If `weeklyEndDay` is missing from `timeLogic` JSON for a plan, the gate defaults to `true` (multiplier applied) — check `SELECT trade_params->>'timeLogic' FROM strategy_plans WHERE id='...'` to confirm the field is present

### [MILESTONE] Kotak Neo v3 compatibility hardening — verified 2026-09-18

**Task:** #280 — Kotak Neo v3 Compatibility Hardening

**What changed:** Added a persisted per-configuration Kotak API profile (`v3_current` by default, `v2_legacy` for compatibility), an explicit Broker API version selector, and a shared adapter that routes Kotak operations through the existing relay-backed Execution Layer. Version changes now invalidate all session state and require fresh authentication; v3 adds strict order validation and fixed ALL/ALL/ALL limits semantics.

**Key files:**
- `lib/db/src/schema/schema.ts` — added the persisted `broker_configs.api_version` profile with a safe v3 default
- `artifacts/api-server/src/kotak-api-adapter.ts` — added profile normalization, version routing, v3 order guards, and v3 limits behavior
- `artifacts/api-server/src/routes/broker-routes.ts` — validates profiles, atomically clears sessions on changes, and records profile diagnostics
- `artifacts/mentors-world/src/pages/broker-api.tsx` — added the Kotak API Version card, status, warning, and explicit save/disconnect action

**How it works:** All discovered API-server callers import the version façade instead of the raw EL singleton. Both profiles retain the proven TOTP→MPIN transport because Kotak's migration guide states that authentication flow is unchanged; v3 adds compatibility validation before entering the existing locked order block. The façade delegates network work to the unchanged EL, so Bangalore relay headers, targets, and request dispatch remain intact. Saving a different profile clears connected state, tokens, session IDs, URLs, data-center metadata, and intermediate login tokens before HSM/HSI refresh.

**Diagnostic — if this breaks, check:**
1. Confirm `broker_configs.api_version` exists, is non-null, and defaults to `v3_current`
2. On a version switch, confirm `is_connected=false` and all access/session/base URL/data-center/view token fields are null before login
3. Confirm Kotak callers import `kotak-api-adapter.ts`; only that adapter should import `el-kotak-neo-v3.ts`
4. Confirm the locked relay, authenticate, and order-management blocks in `el-kotak-neo-v3.ts` have no edits

### [MILESTONE] Layout regression guards — verified 2026-09-18

**Task:** #283 — Add scroll and responsive layout regression guards

**What changed:** Added a dependency-free automated layout suite that protects shared footer coverage, vertical page scrolling, the Broker API scroll container, global overflow safety, viewport metadata, and representative responsive layout contracts.

**Key files:**
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — added five Node test groups covering authenticated pages and shared layout invariants
- `artifacts/mentors-world/package.json` — added the `test:layout` command

**How it works:** The suite uses Node's built-in test runner to inspect the current React page sources and shared styles. It fails when an authenticated page loses its footer or viewport-height root, when a global scroll lock is introduced, when Broker API loses its explicit vertical scroll region, or when key mobile/tablet responsive classes disappear.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run test:layout` and identify the named contract that failed
2. For footer or root failures, check the page's top-level wrapper and `<PageFooter />` placement
3. For responsive failures, preserve wrapping, breakpoint, grid, and horizontal table overflow behavior instead of weakening the assertion

### [MILESTONE] Authenticated page footer scrolling — verified 2026-09-18

**Task:** #286 — Restore authenticated page scrolling to the shared footer

**What changed:** Applied one consistent vertical scroll contract to every authenticated page and removed Broker API's fixed viewport-height root. The shared footer remains in normal page flow and can be reached by scrolling through each route's content.

**Key files:**
- `artifacts/mentors-world/src/pages/user-home.tsx` — added the shared vertical scroll and overscroll classes to the authenticated home root
- `artifacts/mentors-world/src/pages/dashboard.tsx` — added the shared vertical scroll contract to the dashboard root
- `artifacts/mentors-world/src/pages/strategies.tsx` — added the shared vertical scroll contract to the strategies root
- `artifacts/mentors-world/src/pages/webhooks.tsx` — added the shared vertical scroll contract to the webhooks root
- `artifacts/mentors-world/src/pages/broker-api.tsx` — replaced fixed `h-screen` sizing with `min-h-screen` while retaining vertical scrolling
- `artifacts/mentors-world/src/pages/user-management.tsx` — added the shared vertical scroll contract to the user-management root
- `artifacts/mentors-world/src/pages/settings.tsx` — added the shared vertical scroll contract to the settings root
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — requires every authenticated root to use vertical scrolling without a standalone fixed `h-screen` lock

**How it works:** Each authenticated page keeps a minimum viewport height but explicitly allows vertical scrolling with contained overscroll. Content-heavy pages grow naturally, while a constrained preview can scroll the page root directly; intentional table, log, sheet, and dialog scroll areas remain unchanged.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run test:layout` and confirm every authenticated root has `overflow-y-auto overscroll-y-contain`
2. Check that a page root still uses `min-h-screen` or `min-h-dvh` and does not reintroduce standalone `h-screen`
3. Confirm `<PageFooter />` remains inside the page root after all page content

### [MILESTONE] UI scrolling and responsiveness crosscheck — verified 2026-09-18

**Task:** #288 — Protect UI scrolling and responsiveness during future upgrades

**What changed:** Made protected-route layout coverage derive from the application router, added authenticated browser smoke coverage for footer reachability and horizontal overflow at mobile, tablet, and desktop sizes, registered a named `ui-layout` validation, and documented the required agent crosscheck for future UI upgrades.

**Key files:**
- `artifacts/mentors-world/src/App.tsx` — centralized the seven protected routes into one router-driven inventory while preserving their existing access rules
- `artifacts/mentors-world/tests/route-inventory.mjs` — derives protected page files from the router inventory for shared test coverage
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — verifies every protected route has footer, shell, and responsive coverage
- `artifacts/mentors-world/tests/layout-browser-smoke.test.mjs` — checks authenticated route footer reachability, page overflow, and inner-scroll CSS across three viewport sizes using system Chromium
- `artifacts/mentors-world/package.json` — added `test:layout:browser` and combined `test:ui-layout` commands
- `replit.md` — added the frontend UI layout crosscheck and authenticated storage-state instructions

**How it works:** The source-level suite parses protected routes from `App.tsx`, so a new protected route must be added to the responsive contract map or validation fails. The browser suite consumes a Playwright-compatible super-admin storage-state file when supplied, launches system Chromium through the DevTools protocol, visits every protected route at three viewport sizes, scrolls the shared shell to the footer, and fails on login redirects, clipped footers, or page-level horizontal overflow. Without that state file it skips explicitly rather than treating public-page rendering as authenticated evidence.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run test:ui-layout` and identify whether the router inventory, shell, footer, or responsive contract failed
2. For authenticated browser coverage, provide `LAYOUT_TEST_STORAGE_STATE` for a non-production super-admin session and set `LAYOUT_TEST_BASE_URL` to the running frontend
3. Check `artifacts/mentors-world/src/App.tsx` protected route definitions and `tests/route-inventory.mjs` parsing if a new route is not discovered

### [MILESTONE] Production home-page scrolling — verified 2026-09-19

**Task:** #294 — Restore production home scrolling

**What changed:** The public home page now owns a viewport-height vertical scroll container instead of depending on document/body scrolling in production. Added static and real-browser regression checks for scrolling through the footer, section-anchor navigation, sticky header behavior, and horizontal overflow at mobile, tablet, and desktop widths.

**Key files:**
- `artifacts/mentors-world/src/pages/home.tsx` — added the route-local viewport scroll shell and suppressed horizontal overflow
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — protects the public home scroll, anchor, sticky-header, and footer source contracts
- `artifacts/mentors-world/tests/layout-browser-smoke.test.mjs` — verifies the rendered home page scrolls to its footer across supported viewport sizes

**How it works:** The home root is fixed to the current viewport with `h-screen h-dvh`, then owns vertical scrolling through `overflow-y-auto`; `overflow-x-hidden` prevents a mobile horizontal scrollbar from reducing the usable height. The sticky header and `#how-it-works` target remain inside the same scroll container, so native anchor navigation and sticky positioning continue to work.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run test:layout` and confirm the public home scroll-shell contract passes
2. Run `LAYOUT_TEST_BASE_URL="<running frontend URL>" pnpm --filter @workspace/mentors-world run test:layout:browser` and confirm the public home test passes at all three viewport sizes
3. Inspect `[data-testid="home-scroll-container"]`; its client height should match the viewport, `overflow-y` should be `auto`, and it should have no horizontal scrollbar

### [MILESTONE] Production logout redirect — verified 2026-09-19

**Task:** #297 — Fix production logout redirect

**What changed:** Logout now sends a validated artifact return path, produces an exact canonical post-logout URL with a trailing slash, supplies the OIDC ID-token hint when available, destroys the local Passport session, and clears both application auth cookies before leaving the app.

**Key files:**
- `artifacts/api-server/src/replit_integrations/auth/logout.ts` — added safe origin/return-path handling, OIDC end-session parameters, and resilient local session cleanup
- `artifacts/api-server/src/replit_integrations/auth/replitAuth.ts` — retains the ID token and uses the hardened logout flow
- `artifacts/mentors-world/src/hooks/use-auth.tsx` — sends the artifact base path as the intended post-logout destination
- `artifacts/api-server/tests/auth-logout.test.ts` — covers custom-domain and preview redirects, open-redirect rejection, ID-token parameters, and cleanup failures
- `artifacts/api-server/package.json` — added the focused auth regression command

**How it works:** The browser navigates to `/api/logout` with a same-origin relative `returnTo`. The server accepts only local paths, resolves them against the trusted proxied origin, includes the stored ID token in the provider logout request when available, and completes local session/cookie cleanup even if Passport or the session store reports an error.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:auth` and confirm all logout redirect and cleanup cases pass
2. Inspect the `/api/logout` 302 `Location` header; `post_logout_redirect_uri` must decode to the environment's public home URL with a trailing slash
3. Confirm both `connect.sid` and `team_session` are expired by the logout response
4. For a fresh Replit-authenticated session, confirm the OIDC end-session URL includes `id_token_hint` and returns to the public home page

### [MILESTONE] Session-aware logout routing — verified 2026-09-19

**Task:** #300 — Route logout by session type

**What changed:** Customer and team sessions now report whether local logout handled an active `team_session`. The browser returns directly to the public home page for that branch and only starts Replit OIDC logout when no local team session was active.

**Key files:**
- `artifacts/api-server/src/replit_integrations/auth/routes.ts` — reports the session type handled by the existing local logout endpoint
- `artifacts/mentors-world/src/hooks/use-auth.tsx` — routes local sessions directly home and preserves the OIDC path for Replit sessions
- `artifacts/api-server/tests/auth-logout.test.ts` — covers the session-aware response and both client redirect branches

**How it works:** The client calls local logout while the `team_session` cookie is still present. The server validates and clears that session, returns `teamSession:true`, and the client navigates directly to the artifact base path. A Replit-authenticated browser receives `teamSession:false` and continues through the hardened `/api/logout` OIDC flow.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:auth` and confirm all eight auth tests pass
2. Inspect the local logout response; an active customer/team session must return `teamSession:true`
3. Confirm the browser only requests `/api/logout` when `teamSession` is false
4. Confirm the production build includes the updated frontend bundle before testing a customer sign-out

### [MILESTONE] Versioned HSI/HSM health cards — verified 2026-09-19

**Task:** #305 — Show HSI HSM Health By Version

**What changed:** Broker API health now exposes Legacy v2 and Current v3 HSI/HSM status independently, including lifecycle state, authentication, connection details, timestamps, reconnect data, and version-specific history/reconnect actions.

**Key files:**
- `artifacts/api-server/src/hsi-kotak-neo-v3.ts` — aggregates HSI gateway instances by API version while preserving the existing primary status endpoint.
- `artifacts/api-server/src/hsm-kotak-neo-v3.ts` — labels the active HSM gateway by API version and reports configured-but-not-running versions honestly.
- `artifacts/api-server/src/routes/admin-routes.ts` — adds versioned status/history endpoints and version-targeted reconnect requests.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — renders separate Legacy v2 and Current v3 HSI/HSM panels.
- `artifacts/api-server/tests/kotak-compatibility.test.ts` — verifies both profiles and avoids cross-reporting.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — protects the versioned health-card UI contract.

**How it works:** The API derives version labels from each connected Kotak broker configuration and in-memory gateway state. The frontend fetches stable two-entry status/history collections, shows `Not configured` versus `Not running`, and posts the selected API version when reconnecting.

**Diagnostic — if this breaks, check:**
1. `GET /api/admin/hsi/status-by-version` and `GET /api/admin/hsm/status-by-version` must return `v2_legacy` and `v3_current` entries.
2. Confirm the entry’s `lifecycle`, `authOk`, and `connected` values match the gateway logs for that version.
3. Run `pnpm --filter @workspace/api-server run test:kotak` and `pnpm --filter @workspace/mentors-world run test:layout`.
4. Verify reconnect requests include `{ apiVersion: "v2_legacy" }` or `{ apiVersion: "v3_current" }` for the selected panel.

### [MILESTONE] Current v3 HSI isolation with Legacy v2 freeze — verified 2026-09-21

**Task:** #293 — Make Current v3 HSI operational

**What changed:** Added an isolated v4-suffixed Current v3 HSI gateway and version router for startup, refresh, status, reconnect, and trade-confirmation callbacks. The existing Legacy v2 HSI gateway file and its locked behavior were left unchanged.

**Key files:**
- `artifacts/api-server/src/hsi-kotak-neo-v4.ts` — isolated Current v3 HSI lifecycle, credentials, socket state, heartbeat, reconnect, status history, and callbacks
- `artifacts/api-server/src/hsi-kotak-neo.ts` — routes Legacy v2 and Current v3 to separate HSI implementations
- `artifacts/api-server/src/index.ts` — starts the version router instead of starting the shared gateway directly
- `artifacts/api-server/src/routes/admin-routes.ts` — exposes aggregated version-specific HSI status, history, and reconnect behavior
- `artifacts/api-server/src/routes/broker-routes.ts` — refreshes the correct HSI implementation and ignores disconnected credential-reset records
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — routes fill, rejection, and exit callbacks by broker API version
- `artifacts/api-server/tests/kotak-hsi-router.test.ts` — protects version-specific status and disconnected-reset behavior

**How it works:** `v2_legacy` continues through the existing v3-suffixed gateway, while `v3_current` uses the new v4-suffixed gateway. Each gateway owns its own WebSocket, credentials, heartbeat, reconnect timer, authentication state, history, and callback registries. The runtime endpoint confirms separate Legacy v2 and Current v3 status entries.

**Diagnostic — if this breaks, check:**
1. Confirm `git diff -- artifacts/api-server/src/hsi-kotak-neo-v3.ts` is empty; that file is the protected Legacy v2 baseline.
2. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-compatibility.test.ts tests/kotak-hsi-router.test.ts`.
3. Check `GET /api/admin/hsi/status-by-version` and verify the two entries retain their correct logical API versions.
4. If Current v3 reaches Kotak and is rejected before `cn ok`, re-authenticate the Current v3 broker configuration; the verified development session was expired, while Legacy v2 code was not changed.

### [MILESTONE] Kotak native-batch market feed migration — verified 2026-10-12

**Task:** #312 — Migrate Kotak Native-Batch Market Feed

**What changed:** Replaced HSM as the market-data source with Kotak's native-batch WebSocket, passing the account-specific `feedUrl` returned by MPIN authentication into the configured broker record. Added native packet decoding, reconnect/resubscribe handling, entry risk gating with fresh REST quote fallback, and operator-visible feed health; HSI remains the separate order/fill channel.

**Key files:**
- `artifacts/api-server/src/kotak-native-feed.ts` — native connection, authentication, subscription, packet parsing, reconnects, status, and risk reasons
- `artifacts/api-server/src/el-kotak-neo-v3.ts` — returns Kotak's `feedUrl` from the narrowly authorized authenticate change
- `artifacts/api-server/src/routes/broker-routes.ts` — persists the feed URL and configures/stops feed state with broker lifecycle
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — routes subscriptions to native feed and gates new entries on fresh prices
- `artifacts/mentors-world/src/pages/broker-api.tsx` — shows native feed status and explainable risk reasons
- `artifacts/api-server/tests/kotak-native-feed.test.ts` — verifies sample price scaling, truncated-packet rejection, and adjacent packet decoding

**How it works:** After successful broker login, the returned feed URL and current session are used to send Kotak's JSON `native_batch` authentication frame. Active plan tokens are subscribed, binary batches update validated quote state, and disconnects trigger bounded reconnects with resubscription. New entries are held if the feed is critical unless an immediate REST quote is available; exits and HSI confirmations are unchanged.

**Diagnostic — if this breaks, check:**
1. Re-authenticate the broker to populate its `feedUrl`; older saved sessions may not have one and should remain critical until refreshed.
2. Check `GET /api/kotak-native-feed/status` for connection, tick age, subscription count, risk reasons, and last error.
3. Review API logs for native-feed auth result and reconnect state; never log the feed URL or session token.
4. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-native-feed.test.ts tests/kotak-compatibility.test.ts tests/kotak-hsi-router.test.ts`.
5. Live native-feed authentication was not verified in this environment because the broker record did not yet contain the new feed URL; Current v3 HSI authentication was confirmed.

### [MILESTONE] SFeed heartbeat health card — verified 2026-10-12

**Task:** #319 — SFeed Heartbeat Health

**What changed:** Added native WebSocket ping/pong monitoring and a dedicated SFeed health card in place of the discontinued HSM market-data status card. The card reports connection/auth state, heartbeat freshness and latency, last message, last market tick, subscriptions, reconnects, and sanitized errors without treating a healthy heartbeat as proof of a live market tick.

**Key files:**
- `artifacts/api-server/src/kotak-native-feed.ts` — tracks heartbeat and message timestamps, terminates/reconnects after a missed pong, clears timers on close/stop, and exposes sanitized heartbeat status.
- `artifacts/api-server/tests/kotak-native-feed.test.ts` — covers heartbeat freshness/recovery and timer cleanup.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — polls and renders the distinct SFeed health card; HSI status remains separate.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — protects the SFeed card and the distinction between heartbeat and tick freshness.

**How it works:** The existing native feed sends a WebSocket ping every 20 seconds and expects a pong within 10 seconds. A missed pong terminates the socket and enters the existing reconnect path. The UI polls the existing feed status endpoint every five seconds and distinguishes transport health from market-tick activity.

**Diagnostic — if this breaks, check:**
1. `GET /api/kotak-native-feed/status` should expose `heartbeatStatus`, `lastHeartbeatAt`, `heartbeatLatencyMs`, `lastMessageAt`, and `lastTickAt` separately.
2. A healthy heartbeat with no tick is not market-feed proof: confirm `subscriptions` is nonzero and `lastTickAt` advances during market hours.
3. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-native-feed.test.ts`, `pnpm --filter @workspace/mentors-world run typecheck`, `pnpm --filter @workspace/mentors-world run test:ui-layout`, and `pnpm run test:regression-gates`.
4. The broker page is sign-in protected; without an authenticated browser session, the preview can verify only the sign-in screen, not the health card.

### [MILESTONE] SFeed health parity with HSI — verified 2026-10-12

**Task:** #322 — Show SFeed health like HSI

**What changed:** Expanded SFeed health into a collapsible HSI-style diagnostic card with per-configuration lifecycle, auth, heartbeat, connection timestamps/history, reconnect state, tick/subscription/risk details, and a safe targeted reconnect action. Connection history is bounded and in-memory only; feed URLs and credentials remain hidden.

**Key files:**
- `artifacts/api-server/src/kotak-native-feed.ts` — tracks bounded runtime connection history and returns redacted lifecycle and reconnect diagnostics.
- `artifacts/api-server/src/routes/broker-routes.ts` — returns all saved Kotak feed configurations and safely reconnects only the selected authenticated Kotak profile.
- `artifacts/api-server/tests/kotak-native-feed.test.ts` — verifies status fields and that credentials/feed URLs are not serialized.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — presents the expanded SFeed health card and conditional targeted reconnect control.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — protects key SFeed diagnostics and redaction labels.

**How it works:** The status endpoint merges saved Kotak configuration records with runtime feed state without returning the raw endpoint or authentication values. Socket open/close events populate a 25-entry in-memory history; the reconnect endpoint validates the selected Kotak profile and uses its own configuration and active plan symbols.

**Diagnostic — if this breaks, check:**
1. `GET /api/kotak-native-feed/status` should report lifecycle, authenticated/connected counts, heartbeat and tick separately, and never include the feed URL, session, access token, or UCC.
2. Use `POST /api/kotak-native-feed/:brokerConfigId/reconnect` only for a connected Kotak profile with feed credentials; it must not affect other profiles.
3. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-native-feed.test.ts`, `pnpm --filter @workspace/mentors-world run typecheck`, `pnpm --filter @workspace/mentors-world run test:ui-layout`, and `pnpm run test:regression-gates`.
4. The signed-in health card could not be visually verified in the browser because the preview has no authenticated session. The API status check showed one authenticated SFeed socket with a healthy heartbeat but no market tick; the market was closed.

### [MILESTONE] Reversible Kotak Neo Sandbox archive — verified 2026-10-14

**Task:** #326 — Archive Unused Kotak Sandbox

**What changed:** Added a persisted archive flag and Broker API actions to archive and restore only non-primary Kotak Neo Sandbox profiles. The development Sandbox profile is archived; its database row and historical links remain in place. Kotak Neo Production remains the active, primary profile. The published Production database was not changed.

**Key files:**
- `lib/db/src/schema/schema.ts` and `artifacts/mentors-world/src/shared/schema.ts` — add the non-null `is_archived` column with a false default.
- `artifacts/api-server/src/storage.ts` — keep archived profiles out of default operational lookups while retaining explicit archived reads for the restore screen.
- `artifacts/api-server/src/routes/broker-routes.ts` — add guarded archive/restore actions; prevent Sandbox from becoming primary or being permanently deleted.
- `artifacts/api-server/src/hsi-kotak-neo.ts`, `hsi-kotak-neo-v3.ts`, `hsi-kotak-neo-v4.ts`, and `kotak-native-feed.ts` — stop or exclude archived profiles from HSI/SFeed startup and reconnect.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — show archived profiles separately with one-step restore; only the page requests archived records.
- `artifacts/api-server/tests/kotak-native-feed.test.ts` — verify archived profiles are omitted from SFeed status and manual reconnect.

**How it works:** Archiving changes only `is_archived`; credentials, IDs, strategy references, and trade history are preserved. Default broker lookups and lists exclude archived rows, while the Broker API page requests them explicitly and offers Restore. The development flow was tested archive → restore → archive, leaving Sandbox archived and Production unchanged.

**Diagnostic — if this breaks, check:**
1. Confirm the development schema has `broker_configs.is_archived`; production schema migration occurs on Publish, not from this task.
2. `GET /api/broker-configs` should omit Sandbox, while `GET /api/broker-configs?includeArchived=true` should include its archived row.
3. `GET /api/kotak-native-feed/status` and HSI status should not list archived Sandbox; Production should remain primary and connected.
4. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-native-feed.test.ts`, the API build, frontend typecheck, UI layout tests, and regression gates. API typecheck currently reports 114 existing diagnostics, with no non-return type errors in the changed files.

### [MILESTONE] Compact archived broker profiles — verified 2026-10-14

**Task:** #329 — Collapse Archived Broker Profiles

**What changed:** The Archived broker profiles section now starts collapsed, shows its profile count while closed, and offers an accessible toggle. Expanding it reveals the existing profile rows and Restore actions; the section remains available when no active broker profiles exist.

**Key files:**
- `artifacts/mentors-world/src/pages/broker-api.tsx` — adds collapsed-by-default state, visible count, and an aria-labelled expand/collapse control.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — protects the collapsed default, accessible toggle, archived-only page state, and restore-row rendering.

**How it works:** The open/closed state is local React state initialized to false and is not persisted. The Restore rows stay in the DOM under a hidden content panel while collapsed.

**Diagnostic — if this breaks, check:**
1. The toggle should report `aria-expanded` and point `aria-controls` to `archived-broker-profiles-list`.
2. The title count should remain visible when collapsed; Restore controls should appear after expansion.
3. Run `pnpm --filter @workspace/mentors-world run typecheck`, `pnpm --filter @workspace/mentors-world run test:ui-layout`, and `pnpm run test:regression-gates`.
4. The signed-in page was not visually inspected because the preview browser has no authenticated session; automated source-level UI regression checks passed.

### [MILESTONE] Archive Kotak Neo Sandbox in Production — verified 2026-10-14

**Task:** #327 — Archive Kotak Neo Sandbox in the published database after publishing

**What changed:** Archived only the non-primary Kotak Neo Sandbox profile in the published Production database using the existing archive action. A read-only recheck confirmed Sandbox is archived and Kotak Neo – Live remains the primary profile; no other Production records were copied or modified.

**Key files:** None — this was a Production data-only change through the existing archive endpoint.

**How it works:** The existing archive action sets `is_archived` for the selected Sandbox profile and stops its configured HSI/SFeed connections. The profile row, credentials, and historical links remain available for restore.

**Diagnostic — if this breaks, check:**
1. A read-only Production query of `name`, `environment`, `is_archived`, and `is_primary` should show Sandbox as `true/false` and Live as `false/true`.
2. The Broker API page should list Sandbox under Archived broker profiles; Restore should remain available.
3. The archive action returned HTTP 200, and the Production database recheck confirmed the intended flags. No profile response body or credentials were read.

### [MILESTONE] Fix Scrip Master download after credential redaction — verified 2026-10-15

**Task:** #336 — Fix Scrip Master CSV Download After Credential Redaction

**What changed:** The Broker API Scrip Master card now selects and validates a Kotak profile using the safe `hasConsumerKey` flag instead of the intentionally redacted `consumerKey` value. It distinguishes a missing broker profile from a profile whose saved key is absent; the download endpoint continues to use the server-side database record and returns a clear not-yet-synced response.

**Key files:**
- `artifacts/mentors-world/src/pages/broker-api.tsx` — uses the safe configured-key flag for selection and download gating.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — prevents the Scrip Master card from depending on a raw credential field.

**How it works:** Broker-config API responses redact credential values but include configured-status booleans. The Scrip Master card now consumes that boolean, while the CSV route independently reads the full broker record on the server and streams the locally synced NFO CSV.

**Diagnostic — if this breaks, check:**
1. `/api/broker-configs` should return `consumerKey: null` and `hasConsumerKey: true` for a profile with a saved key.
2. The card should choose a Kotak profile with `hasConsumerKey` and enable Download CSV; it must not inspect `consumerKey`.
3. If download fails with “Scrip master file not ready”, check the NFO sync logs and whether today’s `scrip_master_nfo_YYYY-MM-DD.csv` exists in the API server working directory.
4. Run `pnpm --filter @workspace/mentors-world run typecheck`, `pnpm --filter @workspace/mentors-world run test:layout`, and `pnpm run test:regression-gates`.

### [MILESTONE] SFeed cards identify saved broker profiles — verified 2026-10-16

**Task:** #325 — Label SFeed Cards by Broker Profile

**What changed:** Added the persisted broker profile name to each safe SFeed status row and used it in the compact summary and expanded profile heading instead of API-version labels. No profile records, authentication, feed behavior, health calculations, or inclusion rules changed.

**Key files:**
- `artifacts/api-server/src/kotak-native-feed.ts` — includes only `brokerProfileName` from the existing configuration alongside the existing safe status fields.
- `artifacts/api-server/tests/kotak-native-feed.test.ts` — checks same-version profiles with distinct names, rename/single-profile/empty states, and existing credential redaction.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — consumes the saved name in both labels, handles unnamed profiles explicitly, and wraps long names.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — protects name-based headings and compact summaries while retaining ID-based keys.

**How it works:** The status route already reads broker records from storage. The status serializer now returns each record's name without exposing its feed URL or credentials. The existing ten-second polling supplies fresh names to the card; labels do not infer environments from API version.

**Diagnostic — if this breaks, check:**
1. Each `/api/kotak-native-feed/status` row should contain `brokerProfileName` matching the saved profile name; unnamed profiles display “Unnamed Kotak profile”.
2. Run the native-feed tests, frontend typecheck, UI layout suite, configured frontend production build, and regression gates. All executable checks passed; API startup/build also passed.
3. Authenticated browser checks were skipped without disposable session state; the screenshot verified the sign-in page only, not the protected SFeed card.
4. Routine generated CSV rotation was already present in the workspace and was not edited for this label-only task.

### [MILESTONE] Reconcile recent task completion — verified 2026-10-16

**Task:** #341 — Reconcile last seven days of task completion

**What changed:** Audited the 30-task date-window inventory and recorded evidence and limitations in the task plan. No original task states or Production records were changed: already-merged tasks remain merged, while incomplete or unverified tasks remain Draft or Archived. The latest Development logs show Current v3 HSI authentication rejected; this is not evidence about Production or SFeed.

**Key files:**
- `.local/tasks/seven-day-completion-audit.md` — records the audit inventory, focused validation, Production metadata findings, and reasons candidate tasks were not closed.
- `replit.md` — records this milestone and the checks needed to repeat the audit safely.

**How it works:** Completion was assessed from existing milestones, source and tests, anonymous-route checks, and count-only Production metadata. A stored connected flag was not treated as proof of live authentication. Archived tasks were not reopened, and no candidate was marked complete outside the assigned-task workflow.

**Diagnostic — if this breaks, check:**
1. Read the audit plan for each task’s current state and evidence gaps before changing any task status.
2. Production checks must remain read-only and must not retrieve historical TOTP, token, or SID values.
3. `/api/broker-configs` and `/api/kotak-native-feed/status` should reject anonymous requests; the checks returned HTTP 401.
4. Authenticated browser verification remains outstanding for the production archive/Restore UI and the credential-edit/login flows. Development HSI auth rejections do not establish SFeed status or Production health.

### [MILESTONE] Exchange-aware background scheduling — verified 2026-11-01

**Task:** #347 — Exchange-Aware Database Scheduling

**What changed:** Exchange hours and holiday settings are cached in memory and refreshed after General Settings changes. MTM, plan, capital, and Scrip Master polling retain their active cadence when an exchange is open, its schedule is unknown, or open positions require monitoring, and back off to ten minutes only when applicable exchanges are known closed and no open position requires the faster cadence. The user explicitly chose to leave the locked 10-second settlement sweep unchanged.

**Key files:**
- `artifacts/api-server/src/market-calendar.ts` — caches database-backed exchange schedules and computes fail-open session and adaptive polling status.
- `artifacts/api-server/src/routes/market-calendar-routes.ts` — refreshes the cache immediately after hours or holiday settings are changed.
- `artifacts/api-server/src/mtm-monitor.ts` — preserves five-second monitoring when required and backs off safely when markets are closed.
- `artifacts/api-server/src/plan-monitor.ts` — preserves exit checks when needed and defers closed-session checks.
- `artifacts/api-server/src/cm-kotak-neo-v3.ts` — slows eligible intraday capital refresh polling outside configured sessions.
- `artifacts/api-server/src/scrip-sync-scheduler.ts` — slows eligible intraday Scrip Master scheduling outside configured sessions.
- `artifacts/api-server/tests/market-calendar.test.ts` — covers open/closed sessions, holidays, overlapping schedules, cache refresh, active positions, and fail-open behavior.

**How it works:** Polling decisions read an in-memory snapshot loaded from the existing database settings rather than querying the calendar on every monitor tick. Schedule changes refresh that snapshot and wake affected schedulers. Unknown or missing schedule data keeps the faster cadence. The settlement engine still queries every ten seconds, so database idle suspension is not established by this change.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server exec tsx --test tests/market-calendar.test.ts` and `pnpm run test:regression-gates`.
2. Confirm `refreshMarketCalendarCache` succeeds after editing exchange hours or holidays; a failed or missing schedule must keep fast polling.
3. The API server builds and starts, but current Development logs show Kotak HSI auth rejection after reconnect; this is separate from scheduling and should be resolved before relying on Development market data.
4. API-server typecheck still reports 114 existing errors across 13 files; no errors were reported in the new calendar logic or the monitor/scheduler changes.
5. Production was not deployed or measured. Compare a post-rollout Usage interval with the previously reported baseline before claiming compute savings; the unchanged settlement sweep may continue to prevent idle suspension.

### [MILESTONE] Verify HSI startup UCC label — verified 2026-11-02

**Task:** #275 — Fix HSI startup log to use correct UCC field from schema

**What changed:** No application-source edit was needed: the HSI startup log already prefers `config.ucc` and falls back to `config.id`. Confirmed the database-derived `BrokerConfig` uses the nullable `ucc` column and the API server build passes.

**Key files:**
- `replit.md` — records the verification and diagnostic checks; the requested source expression was already present.

**How it works:** `BrokerConfig.ucc` is inferred from the nullable text column in the broker configuration schema. HSI startup logs use `config.ucc ?? config.id`, so the login client identifier is not mislabeled as the broker UCC.

**Diagnostic — if this breaks, check:**
1. The `Starting HSI instance for UCC=` log expression should use `config.ucc ?? config.id`, not `config.clientId`.
2. The Current v3 HSI gateway should retain the same schema-backed UCC behavior.
3. Run `pnpm --filter @workspace/api-server run build` after changes.

### [MILESTONE] Reversible Legacy v2 archive — verified 2026-11-02

**Task:** #354 — Archive Kotak Legacy v2

**What changed:** Added a database-backed, version-level Legacy v2 archive and one-click restore flow. The archive refuses while Legacy v2 profiles are connected, HSI/HSM instances are running, linked plans are active/deployed, or related trades are unresolved. It preserves the broker rows and captures HSI/HSM connection history. Restore only makes Legacy v2 available again; it does not claim or start a Kotak session. Current v3 routes and gateways remain separate.

**Key files:**
- `artifacts/api-server/src/kotak-legacy-v2-archive.ts` — persistence, dependency preflight, archival, and restore operations using existing app settings.
- `artifacts/api-server/src/kotak-legacy-v2-archive-state.ts` — in-process archive state and retained history.
- `artifacts/api-server/src/hsi-kotak-neo.ts` — prevents Legacy v2 HSI startup/reconnect while archived and preserves Current v3 behavior.
- `artifacts/api-server/src/routes/broker-routes.ts` — archive/restore/preflight endpoints and API-level Legacy v2 guards.
- `artifacts/api-server/src/routes/admin-routes.ts` — HSI/HSM reconnect guards, archived status, and retained history.
- `artifacts/api-server/tests/kotak-compatibility.test.ts` — archive-state, blocker, and history-merge checks.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — archive status, dependency check, explicit Kotak positions/orders confirmation, and restore control.

**How it works:** The archive flag and HSI/HSM history snapshot use the existing `app_settings` table; no columns or migration were added. Restore does not change profiles, credentials, selected broker, or orders. The user must authenticate through the existing Kotak login flow to establish a valid session. The service workflows remained running; a manual API restart was avoided because Development currently has a connected Current v3 profile. No Production data was changed, and Production metadata could not be queried from this session due to the platform requiring authenticated Production database access. Do not archive Production until the in-app preflight passes and Kotak’s server-side open orders/positions are checked.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run build`, `pnpm --filter @workspace/api-server run test:kotak`, `pnpm --filter @workspace/mentors-world run typecheck`, and `pnpm run test:regression-gates`.
2. Confirm `/api/health` returns HTTP 200 and the Legacy v2 archive status endpoint is available.
3. The API-wide TypeScript check still reports 116 diagnostics across 13 files; the new archive service and state modules do not appear in that diagnostic list.
4. Production was not archived or visually verified. The screenshot browser remains signed out, so the authenticated Broker API page was not visually checked.

### [MILESTONE] Hide archived Legacy v2 from Broker API cards — verified 2026-12-03

**Task:** #358 — Hide Archived Legacy v2 UI

**What changed:** The versioned HSI/HSM health card now uses the existing archive-state query to omit Legacy v2 from both its collapsed summary and expanded panels while Legacy v2 is unavailable. The Kotak API Version card already hid the Legacy v2 selector in that state; its existing one-step restore card remains unchanged.

**Key files:**
- `artifacts/mentors-world/src/pages/broker-api.tsx` — passes the archive/unavailable state into the versioned health card and renders only Current v3 while archived.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — checks that archived Legacy v2 is hidden and the restore path remains present.

**How it works:** The existing `legacyV2Unavailable` value is true while archive status is loading, unavailable, or archived. The health card filters its version list to Current v3 in those states and uses a single-column layout. Once the existing restore mutation refreshes archive status, Legacy v2 becomes visible again. No profile, login, gateway, or trading behavior changed.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run test:layout` and `pnpm --filter @workspace/mentors-world run typecheck`.
2. Build with the required environment: `PORT=5173 BASE_PATH=/ pnpm --filter @workspace/mentors-world run build`.
3. The UI source tests and regression gates passed; authenticated browser checks were skipped because no valid super-admin browser state was available, so the signed-in page was not visually verified.
4. Kotak’s official SDK advanced to commit `8300ad219f829666580cfa8f9b7f8fcba865c38f`; the user mirror remains at `346e4c64c17a49fce6f927a2dab2bcba2d0f5e93`. The single upstream commit changed Python SDK feed-client/docs files only and did not affect this UI task or the TypeScript trading runtime.

### [MILESTONE] Require database review before proposing tasks — verified 2026-12-03

**Task:** #362 — Add database-first task planning flow

**What changed:** Added a reusable database-first task-planning skill and a persistent project instruction requiring it before any project task is created or proposed. The flow requires checking current schema and data paths, identifying existing versus new persisted fields, and explicitly stating migration and verification scope.

**Key files:**
- `.agents/skills/database-first-task-planning/SKILL.md` — records the pre-task database audit and task quality gate.
- `replit.md` — reminds future agents to apply the flow before creating or proposing project tasks.

**How it works:** The new skill governs task framing; the existing pre-build checklist remains the separate required gate before implementation. No application schema, data, or trading behavior was changed.

**Diagnostic — if this breaks, check:**
1. Confirm `.agents/skills/database-first-task-planning/SKILL.md` exists and contains the field inventory and migration/verification requirements.
2. Confirm `replit.md` directs agents to read the skill before creating or proposing any project task.

### [MILESTONE] Make Kotak v3 Error Routing Safe — verified 2026-12-03

**Task:** #361 — Make Kotak v3 Error Routing Safe

**What changed:** Added database-backed operation/source/code/priority routing and structured broker error history. A rejected or unconfirmed exit is no longer marked closed by a routing rule: legacy `terminal_close` is interpreted as stop-and-review, retaining unresolved exposure and preventing automatic resubmission.

**Key files:**
- `lib/db/src/schema/schema.ts` — four routing fields, scoped uniqueness, event table, nullable foreign keys and indexes.
- `artifacts/api-server/src/kotak-error-policy.ts` — redaction, structured normalization, deterministic matching and safe classifications.
- `artifacts/api-server/src/kotak-error-routing.ts` — safe actions and durable unresolved-exit markers.
- `artifacts/api-server/src/kotak-error-events.ts` — sanitized REST and informational Current v3 HSI records.
- `artifacts/api-server/src/el-kotak-neo-v3.ts` — preserves HTTP status and Kotak error fields through the existing single dispatch chain.
- `artifacts/api-server/src/hsi-kotak-neo-v4.ts` — informational rejection recording; Legacy v2 gateway unchanged.
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — context propagation and failed/unconfirmed exit protection without changing entry sequencing or margin rollback.
- `artifacts/api-server/src/storage.ts` — event persistence, guarded unresolved writes, priority reads and seed preservation.
- `artifacts/api-server/src/routes/admin-routes.ts` — validated rules and super-admin-only rule/event access.
- `artifacts/api-server/src/data-retention.ts` — deletes event history older than 30 days.
- `artifacts/mentors-world/src/pages/settings.tsx` and `artifacts/mentors-world/src/components/broker-error-events.tsx` — scoped rule editing, action explanations and recent database event history.
- `artifacts/api-server/tests/kotak-error-routing.test.ts` — official response examples, scoped matching, secret redaction and unresolved exit regressions.

**How it works:** Lower numeric priorities win, then rule ID; supplied code and message criteria both must match. Historic numeric patterns match exact codes/HTTP statuses rather than substrings. Existing stored rule values are preserved; scope defaults retain broad matching. Rule uniqueness now includes operation/source/code/pattern, allowing code-only rules per operation. Explicitly rejected transient REST failures retain existing retries, while ambiguous exits receive a persistent review marker in the existing trade `rejected_reason`. Uncorrelated HSI events are informational only. Guarded writes preserve concurrent completed closes. User authorized narrow EL-1/EL-2, EL-4 and TE invariant [5] edits; no login sequence, request payload translation or socket authentication changes were made.

**Diagnostic — if this breaks, check:**
1. Development schema push and introspection verified all columns, seven new indexes, four event foreign keys with `ON DELETE SET NULL`, scoped uniqueness and all 20 original rules. A rolled-back synthetic transaction verified two code-only operation scopes and rule-deletion reference clearing; it left no test rows.
2. `pnpm run test:regression-gates` passed (auth, Kotak and UI source contracts). Frontend typecheck and configured frontend/API builds passed. Full API typecheck still reports pre-existing legacy errors outside the new routing modules. Browser layout checks were skipped without authenticated storage state; the screenshot reached sign-in, not the changed authenticated UI.
3. Development startup showed all 20 seed patterns already present and both Current v3 HSI and SFeed authenticated. Health returned 200; unauthenticated rule/event API requests returned 401. No live test orders were submitted.
4. Check General Settings → Error Routing for scope, priority, legacy-rule warning and event outcomes. A `close_failed` trade with `[error_routing:manual_review]` must not be retried automatically; it requires broker-side review, not a local force-close assumption.
5. Production was not migrated or republished. Review the schema diff and rollback compatibility separately before publishing; never truncate existing rules. Official SDK/reference checks found only feed lifecycle/documentation changes, not order-error changes, at the saved upstream revision; the imported mirror was one commit behind.

### [MILESTONE] Reconcile unknown Kotak entry orders safely — verified 2026-12-03

**Task:** #357 — Reconcile Unknown Kotak Orders

**What changed:** Accepted Current v3 entries whose outcome cannot be confirmed are now persisted as unresolved, with requested quantity kept separate from actual fills. The full basket remains blocked from further entries and trading automation until a read-only Kotak report check can establish every order's terminal state.

**Key files:**
- `lib/db/src/schema/schema.ts` and `artifacts/mentors-world/src/shared/schema.ts` — nullable requested quantity and partial uniqueness indexes for broker order IDs and unresolved signal legs.
- `artifacts/api-server/src/storage.ts` — idempotent unresolved persistence, atomic basket finalization, and retention/clear protection.
- `artifacts/api-server/src/kotak-order-reconciliation.ts` — documented envelope validation, exact order matching, lifecycle/fill classification, bounded report serialization, and mockable read-only basket reconciliation.
- `artifacts/api-server/src/el-kotak-neo-v3.ts` — routes all Current v3 REST calls through the shared process queue and validates Order History responses.
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — holds unknown entry baskets and promotes only confirmed exposure after full reconciliation; HSI and Task #272 authentication behavior remain unchanged.
- `artifacts/api-server/src/routes/broker-routes.ts` and `artifacts/mentors-world/src/components/broker-linking.tsx` — protected manual report recheck and an unresolved-orders panel with no Force Close action.
- `artifacts/api-server/tests/kotak-order-reconciliation.test.ts` — documented payload, fill outcomes, auth stop, basket holding/finalization, rate spacing, entry guard and clear preflight tests.

**How it works:** Unknown order outcomes are not treated as rejections or open positions. Confirmed prior legs are held as unresolved, so TSL, square-off, new entries, retry and rollback do not act on a partially known basket. Manual recheck performs only exact order-history and Trade Book reads; all basket rows are finalized together only after each submitted order is conclusive. Partial fills remain recorded as open exposure. Requests are serialized at 125 ms spacing within each API process.

**Diagnostic — if this breaks, check:**
1. Development schema verification found `requested_quantity`, both partial indexes, zero duplicate plan/order pairs, and 6 existing trade rows with 0 unresolved or pending-basket rows. Endpoint rows are `POST /quick/order/history` and `GET /quick/user/trades`; Production was not queried or changed.
2. `pnpm --filter @workspace/api-server run test:kotak` passed 38 tests; `pnpm run test:regression-gates` passed; frontend typecheck and both configured builds passed. UI layout source tests passed; authenticated browser tests were skipped because no saved test session was available.
3. The full API typecheck still reports 113 pre-existing `TS7030` errors in legacy route handlers; no diagnostics were reported in the new reconciliation, storage, execution-layer, or UI modules.
4. The restarted Development API came up cleanly and authenticated Current v3 HSI/SFeed. No live order or Kotak reconciliation request was submitted. Production was not migrated or republished.
5. The official Python SDK reference is saved privately at upstream commit `dcbaa64445a7d226c0411638ee1dfe6c2af27e03`; the user's mirror is at `346e4c64c17a49fce6f927a2dab2bcba2d0f5e93` (three commits behind). The current upstream changes are feed lifecycle/protocol documentation and tests, not order-report APIs; no SDK code was copied into the TypeScript runtime.

### [MILESTONE] Require timestamped broker-source reviews before task proposals — verified 2026-12-03

**Task:** #369 — Verify broker sources before task creation

**What changed:** Extended the database-first task-planning gate with a broker-reference audit that must run before proposing tasks involving broker behavior. Broker task proposals must now record the exact Asia/Kolkata check time, stored and current official documentation, relevant repository commits and mirrors, task-specific findings, and any source gaps or conflicts.

**Key files:**
- `.agents/skills/database-first-task-planning/SKILL.md` — added the broker-reference checklist and required audit template.
- `replit.md` — made the audit mandatory for Kotak Neo, Binance, and future broker task proposals; retained Kotak’s reference-only SDK policy.
- `.agents/skills/sop-bop/SKILL.md` — requires the source audit before proposing or starting broker onboarding.

**How it works:** The broker audit supplements Task #362 rather than replacing its schema, migration, and verification audit. It first identifies stored references, then requires a current first-party documentation check and a relevant official repository check where one exists. Kotak additionally requires comparing its official upstream repository with the user's mirror. It records unavailable sources honestly and does not authorize SDK code to be copied into the TypeScript trading runtime.

**Diagnostic — if this breaks, check:**
1. Before proposing a broker task, read `.agents/skills/database-first-task-planning/SKILL.md`; confirm both the schema audit line and the Broker Reference Audit section are present in the task description.
2. The dry-run used timestamp `2026-12-03T19:46:16+05:30`. Kotak's stored documents were identified, but saved SDK revisions were labeled historical because no current repository head was checked in that documentation-only run. No local official Binance reference files were found, so its current docs and repository were explicitly left unverified for a future Binance task.
3. `git diff --check` passed. This is an instruction/template change only: no application database fields, broker runtime, credentials, or live broker connections were changed. Follow-up drafts #370 and #371 cover optional automated completeness checks and a private source-revision history.

### [MILESTONE] Validate broker audit drafts and preserve source history — verified 2026-12-03

**Task:** #372 — Strengthen broker source preflight

**What changed:** Added a local validator for the required broker-source audit, plus an append-only private history record after a broker task is successfully proposed. The database-first and current-source reviews remain required; the validator checks completeness only and does not claim to verify source freshness or block Replit's task service.

**Key files:**
- `scripts/src/broker-reference-audit.ts` — checks timestamp, source references, repository revisions, mirror comparisons, conflicts, and credential-like values; appends source metadata to the local history only after a task reference is assigned.
- `scripts/src/broker-reference-audit.test.ts` — covers Kotak and Binance examples, incomplete audits, non-broker drafts, append-only behavior, and credential rejection.
- `scripts/package.json` — adds commands for manual validation, history recording, and validator tests.
- `.agents/skills/database-first-task-planning/SKILL.md` — makes validation and post-proposal history recording part of the broker task workflow.
- `.agents/skills/sop-bop/SKILL.md` — applies the same manual checks to future broker onboarding.
- `replit.md` — documents the required manual commands and clarifies their limits.

**How it works:** Run the validator against the task draft before proposing it. After the proposal returns a task reference, the record command appends only source metadata to `.local/broker-reference-history.jsonl`; it does not rewrite the task audit. `.local` is Git-ignored and excluded from deployment. No application schema, broker runtime, credentials, or live broker behavior changed.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/scripts run test:broker-audit` and `pnpm --filter @workspace/scripts run typecheck`.
2. A successful validation confirms required fields and formats only. A human must still verify source currentness and resolve any material source conflict; the task service remains unblocked.
3. Confirm `.local/broker-reference-history.jsonl` remains ignored by Git and `.local` remains excluded in `.replitignore`; the history file is created only when the record command is run.

### [MILESTONE] Search private broker audits and run their tests by default — verified 2026-12-03

**Task:** #375 — Consolidate broker audit tools

**What changed:** Added the broker-audit tests to the standard regression command and added read-only search for the private audit history. Search supports task reference, broker, source text, and commit queries; it handles missing or malformed records without changing the file and redacts credential-like values from results.

**Key files:**
- `scripts/run-regression-gates.mjs` — runs the broker-audit suite and propagates its failure status.
- `scripts/src/broker-reference-audit.ts` — searches the local history and displays only selected, redacted audit metadata.
- `scripts/src/broker-reference-audit.test.ts` — tests search, missing/empty and malformed history, redaction, and regression-runner failure propagation.
- `scripts/package.json` — exposes the history search command.
- `.agents/skills/database-first-task-planning/SKILL.md` and `replit.md` — document the read-only search command.

**How it works:** `broker-audit:search` reads `.local/broker-reference-history.jsonl` only; it never writes, polls external sources, or contacts a broker. The regression runner invokes the audit tests with the other configured checks. No application schema, broker runtime, or published service changed.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/scripts run typecheck` and `pnpm --filter @workspace/scripts run test:broker-audit`.
2. Run `pnpm run test:regression-gates`; confirm it reports the broker audit workflow and stops with the test's nonzero exit code when that check fails.
3. `pnpm --filter @workspace/scripts run broker-audit:search -- "Kotak"` should report that no history file exists until the first audit is recorded; malformed lines must be reported by line number without changing the file.

### [MILESTONE] Align HSI and SFeed health headers — verified 2026-12-03

**Task:** #378 — Align Broker Health Card Headers

**What changed:** Matched the collapsed HSI and SFeed health-card headers to a compact, responsive layout based on HSI. SFeed now shows each saved profile's connection summary in the same header treatment, with status colors reflecting the existing health state and an accessible group label.

**Key files:**
- `artifacts/mentors-world/src/pages/broker-api.tsx` — aligned collapsed header structure, wrapping, profile summaries, and status styling without changing the existing data sources or expanded diagnostics.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — added responsive source-contract checks for both card headers and SFeed per-profile summaries.

**How it works:** Both header rows use the same shrinkable title block and wrapping status/chevron region. SFeed keeps its per-profile labels, so authentication, subscriptions, and tick freshness remain distinct; no database, API, feed, or trading logic changed.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run typecheck`, `pnpm --filter @workspace/mentors-world run test:ui-layout`, `pnpm run test:regression-gates`, and `PORT=5173 BASE_PATH=/ pnpm --filter @workspace/mentors-world run build`.
2. Source-level responsive tests passed. Authenticated browser tests were skipped because no saved test session was configured; preview screenshots showed the sign-in page, so the signed-in card rendering was not visually verified in-browser.
3. Confirm the expanded HSI and SFeed diagnostics still use their existing status endpoints and that no API, database, or broker runtime files changed.

### [MILESTONE] Enforce Team and SuperAdmin two-factor authentication — verified 2026-12-04

**Task:** #381 — Secure Team and SuperAdmin 2FA

**Initial implementation:** Added an OIDC-based SuperAdmin TOTP gate, strengthened Team Member enrollment/login challenges, and added database-backed one-time recovery codes, shared attempt throttling, and audited SuperAdmin reset/re-enrollment controls. The OIDC first-factor assumption was not requested by the user and was corrected in the later milestones below.

**Key files:**
- `artifacts/api-server/src/replit_integrations/auth/routes.ts` — binds enrollment and verification to the authenticated account, enforces the exact SuperAdmin identity, and adds guarded team recovery/reset flows.
- `artifacts/api-server/src/replit_integrations/auth/replitAuth.ts` — blocks pending or unverified MFA sessions from protected API routes.
- `artifacts/api-server/src/replit_integrations/auth/mfa.ts` — encrypts TOTP secrets, hashes high-entropy recovery codes, and uses database-backed throttling and atomic code consumption.
- `artifacts/api-server/src/index.ts` — imports legacy recovery-code hashes at startup and logs counts without logging user data or secrets.
- `artifacts/mentors-world/src/hooks/use-auth.tsx`, `artifacts/mentors-world/src/pages/totp-setup.tsx`, and `artifacts/mentors-world/src/pages/totp-verify.tsx` — route SuperAdmin users through required enrollment or verification and clearly explain authenticator branding limits.
- `artifacts/mentors-world/src/pages/user-management.tsx` — gives the SuperAdmin an audited reset/re-enrollment action for another team member.
- `docs/security/task-381-rollback.md` — records the current rollback limitation and the need for a compatible Development database checkpoint before real enrollment.

**How the original version worked:** It required TOTP after OIDC for the SuperAdmin. The user later clarified that SuperAdmin must use the existing MentorsWorld password login instead; see the correction milestones below. Team login uses short-lived session challenges. Recovery codes are hashed, consumed once, and cannot be retrieved; another team member's reset requires the SuperAdmin's fresh authenticator code, a fixed reason, session/code revocation, and notification.

**Diagnostic — if this breaks, check:**
1. `pnpm --filter @workspace/api-server run build`, `pnpm --filter @workspace/api-server run test:auth`, `NODE_ENV=development MFA_DB_INTEGRATION=1 pnpm --filter @workspace/api-server exec tsx --test tests/mfa-persistence.integration.test.ts tests/mfa-team-auth.integration.test.ts`, `pnpm --filter @workspace/mentors-world run typecheck`, `pnpm --filter @workspace/mentors-world run test:layout`, and `pnpm run test:regression-gates` passed. The two disposable Development database tests passed and their test users/codes were confirmed removed.
2. API strict typecheck still reports 112 diagnostics across existing project code; the new MFA reset handler has no typecheck diagnostic. The API build and configured regression gates pass.
3. The original OIDC SuperAdmin route has been removed by the correction milestone below. A signed-in real SuperAdmin browser flow and authenticator scan were not tested.
4. No specific pre-change Agent checkpoint/database restore point was verified. The Git tag `task-381-pre-mfa-baseline` is code-only, not a database checkpoint. Do not enroll a real Development SuperAdmin until a suitable checkpoint with its Database restore option is confirmed; see `docs/security/task-381-rollback.md`.
5. Only Development API and web workflows were restarted. Development Current v3 HSI and SFeed authenticated after restart. No Production schema, data, deployment, or publishing action was performed. Task #384 covers a separate Production rollout review.

### [MILESTONE] Restore the existing SuperAdmin password login with required 2FA — verified 2026-12-04

**Related task:** #381 — correction explicitly authorized by the user after the previously working password login was blocked.

**What changed:** Removed the OIDC-only rejection from the standard password endpoint for the exact designated SuperAdmin. Password verification now leads to required enrollment or verification through the existing login form; no separate SuperAdmin button was added. Existing local password-only SuperAdmin sessions remain invalid.

**Key files:**
- `artifacts/api-server/src/replit_integrations/auth/routes.ts` — accepts the designated password account into short-lived enrollment/login challenges and issues a local session only after MFA.
- `artifacts/api-server/src/replit_integrations/auth/local-mfa-session.ts` — requires the exact account, verified enrollment and a browser-session proof bound to the newly issued local token.
- `artifacts/api-server/src/replit_integrations/auth/replitAuth.ts` — enforces the local proof and blocks the designated email from OIDC login.
- `artifacts/api-server/src/routes/helpers.ts` — no longer maps Replit OIDC email claims to SuperAdmin privileges.
- `artifacts/api-server/tests/mfa-superadmin.integration.test.ts` — verifies the real route handlers against connection-local temporary tables, without accessing or modifying the real SuperAdmin record.
- `artifacts/mentors-world/src/pages/totp-setup.tsx` — uses a new-document navigation after enrollment, preventing a stale auth cache from returning a valid newly enrolled session to login.
- `docs/security/task-381-rollback.md` — records the corrected first-factor behavior and unchanged checkpoint limitations.

**How it works:** The ordinary form checks the existing password, binds a short-lived challenge to that account, and requires TOTP enrollment or verification. Recovery codes use the same challenge. Local SuperAdmin authorization requires both its local cookie and corresponding browser-session MFA proof, so an older password-only cookie cannot gain access when enrollment completes later. Replit OIDC now rejects the exact designated SuperAdmin email before creating/updating an OIDC user; any legacy OIDC session for that email is denied protected API access. Other OIDC identities remain customers and cannot claim SuperAdmin through their email.

**Diagnostic — if this breaks, check:**
1. API build and 19 auth tests passed; three Development integration tests passed separately, including SuperAdmin enrollment, protected read/write access, TOTP login, recovery replay denial, wrong password/account rejection, logout and deactivation. The SuperAdmin fixture uses temporary tables that drop automatically, never a real account mutation.
2. Frontend typecheck, configured frontend build and 19 UI source tests passed. The optional storage-state layout/logout scripts skipped without configured session state. Full API strict typecheck retains 112 pre-existing diagnostics.
3. Browser verification with a disposable team account passed password-to-enrollment, pre-MFA API denial, TOTP re-login and logout. It found a post-enrollment navigation race, corrected by document navigation. A targeted follow-up confirmed that clicking Continue to App now reaches the authenticated `/user-home` without manual navigation. Browser fixtures were removed. The real SuperAdmin's credentials and browser login were not exercised.
4. No password reset, real-account enrollment reset, schema migration or Production publish was performed. The pre-existing Development checkpoint limitation remains documented; do not describe the code-only Git tag as a database backup.

### [MILESTONE] Remove Replit OIDC as a SuperAdmin login — verified 2026-12-04

**What changed:** Replit OIDC now rejects the exact designated SuperAdmin email before creating or updating an OIDC user. Existing OIDC sessions for that email cannot access protected APIs; OIDC claims no longer produce the SuperAdmin role. The unused OIDC-only MFA endpoints and page were removed. OIDC remains enabled for other accounts, which are treated as customers.

**Why:** The user clarified that Replit OIDC was never requested as the SuperAdmin's identity provider. The OIDC first-factor instruction had been introduced by the agent into Task #381 based on an incorrect assumption about the existing account flow.

**Verification:** The shared API middleware test confirms the exact email is denied and ordinary OIDC users remain non-admin. API auth unit tests passed (19); the three isolated Development MFA integration tests passed. Frontend typecheck, build, and 19 UI tests passed. The app was not republished, and no Production account, data, or deployment was changed. The actual external OIDC provider callback was not manually exercised.

### [MILESTONE] Add user-authorized experimental logo URL to TOTP QR — verified 2026-12-04

**What changed:** The TOTP enrollment URL now includes an experimental `image` parameter pointing to the same-origin public `mw-logo.png`. The setup page states that compatible authenticators may use it but others may ignore it.

**Why:** The user explicitly chose to try the non-standard field after being told that standard TOTP and Authy/Google Authenticator documentation do not guarantee support. This supersedes Task #381's original instruction not to add unsupported URI fields for this scoped experiment only.

**Safety:** No schema field or migration is involved; the image URL is calculated from the current request origin and the static public logo path. The TOTP secret and issuer are unchanged. Authy/Google behavior still requires the user to scan a fresh QR; this code change cannot prove either app will render the logo. No Production publish or account-factor reset is included.

### [MILESTONE] Add a Development-only disposable TOTP logo test — verified 2026-12-04

**What changed:** Added a public Development-only test page and API route that display a QR using a fixed, non-account dummy TOTP key and the experimental logo URL parameter. The dummy token cannot authenticate to MentorsWorld, is not stored, and the route is not registered when the API runs outside Development. The UI tells the user to delete the token after testing.

**Verification:** API auth/URI tests passed, the SuperAdmin route integration test passed, frontend typecheck and 20 UI tests passed, and both builds completed. The preview-host API returned the QR and the same-origin `/mw-logo.png` returned HTTP 200 with `image/png`. No real account, database record, SuperAdmin factor, or Production deployment was changed.

**Follow-up experiment:** After Authy still selected PrepExpert for issuer `MentorsWorld`, the user chose a second disposable QR with issuer `mentorsworld.org`. Both variants share the public dummy secret and image URL; this tests Authy's issuer lookup only and does not change the real account issuer.

### [MILESTONE] Add database-backed authentication audit history — verified 2026-12-04

**Task:** #385 — Authentication Audit Trail

**What changed:** Added nullable `users.reactivated_at` and the categorized `auth_audit_events` ledger, including password-set, local/OIDC login, TOTP, backup-code, and account-status outcomes. Added recovery-event IP capture, latest-10 retention per account/category, 365-day event retention, 90-day IP clearing, and a SuperAdmin-only read-only history view. Audit failures are explicit HTTP 503 responses for affected authentication operations; backup-code use and its audit row commit atomically.

**Key files:**
- `lib/db/src/schema/models/auth.ts` — source schema for reactivation and authentication audit history.
- `artifacts/api-server/src/models/auth.ts` and `artifacts/mentors-world/src/shared/models/auth.ts` — runtime and frontend schema mirrors.
- `artifacts/api-server/src/replit_integrations/auth/audit.ts` and `audit-policy.ts` — safe-IP capture, transactional writes, per-category cap, and Production pruning gate.
- `artifacts/api-server/src/replit_integrations/auth/routes.ts` and `mfa.ts` — audit event wiring, SuperAdmin history authorization, and atomic recovery-code use.
- `artifacts/api-server/src/storage.ts` and `data-retention.ts` — 365-day deletion and 90-day IP clearing.
- `artifacts/mentors-world/src/pages/user-management.tsx` — read-only per-member audit history.
- `artifacts/api-server/tests/auth-audit.integration.test.ts`, `mfa-persistence.integration.test.ts`, `mfa-team-auth.integration.test.ts`, and `mfa-superadmin.integration.test.ts` — privacy, limits, retention, authorization, reactivation, fail-closed and recovery atomicity checks.

**How it works:** Writes take a transaction-scoped advisory lock for the account/category partition, insert the event, and trim older records after the ten newest. Only Express's resolved `req.ip` is stored; forwarding headers, passwords, hashes, TOTP secrets, and recovery codes are excluded. Development retention is enabled. Production deletion remains disabled until a separate dry-run and approval.

**Diagnostic — if this breaks, check:**
1. Development database integration tests passed for audit caps, unknown-account retention, 365/90-day cleanup, audit failure behavior, recovery-code atomicity, SuperAdmin-only history, and reactivation timestamps. Auth tests, regression gates, frontend typecheck, UI layout checks, and API/frontend builds passed.
2. The API-wide strict typecheck still reports 110 legacy diagnostics across unrelated existing files; it reports no new error in the audit implementation. Authenticated browser checks were skipped because no disposable signed-in browser state was configured.
3. Drizzle push stalled on its pre-existing `error_routing_match_scope_unique` prompt. To avoid truncating existing error-routing rows, only additive Development DDL was applied and verified; no existing audit or recovery rows were pruned. Production schema/data were not changed or published.
4. Before enabling Production pruning, perform and review a dry-run count, then obtain separate approval. Production DDL remains Publish-only; do not set `AUTH_AUDIT_PRODUCTION_PRUNING_APPROVED=true` as part of an unrelated release.

### [MILESTONE] Add verified account recovery and reversible archiving — verified 2026-12-04

**Task:** #386 — Secure Account Recovery, Audit Retention, and Archiving

**What changed:** Added designated-SuperAdmin-only, fresh-TOTP controls to disable/reactivate, archive/restore, and reset another team member's MFA after an explicit identity-vetting attestation. Added a reversible nullable `users.archived_at` field, separate archived-member UI, safe lifecycle email notices, and audit events through the existing Task #385 schema.

**Key files:**
- `lib/db/src/schema/models/auth.ts`, `artifacts/api-server/src/models/auth.ts`, and `artifacts/mentors-world/src/shared/models/auth.ts` — nullable archive timestamp in schema mirrors.
- `artifacts/api-server/src/replit_integrations/auth/routes.ts` — SuperAdmin authorization, fresh TOTP, controlled reasons, session/code revocation, audit events, and archive-aware login checks.
- `artifacts/api-server/src/services/email.ts` — account lifecycle notices; test-only email mock prevents provider calls in integration tests.
- `artifacts/mentors-world/src/pages/user-management.tsx` — account status, recovery attestation, and archived-member controls.
- `artifacts/api-server/tests/mfa-superadmin.integration.test.ts` and `mfa-team-auth.integration.test.ts` — lifecycle, recovery, authorization, audit, and team-member restriction coverage.

**How it works:** Recovery preserves the existing account ID, login email, role, and password, revokes sessions and unused backup codes, clears the old TOTP secret, and requires re-enrollment. Archive disables the account; restore clears the archive marker but leaves it disabled. Both paths require a controlled reason and a fresh SuperAdmin TOTP, and use the existing audit categories.

**Follow-up tasks proposed:** #389 reviews the Production schema rollout before any publish; #390 verifies the authenticated account-control UI with a disposable browser session.

**Production read-only review — 2026-12-04 20:12 IST:** `users` exists, but Production does not have `reactivated_at`, `archived_at`, `auth_audit_events`, `auth_mfa_recovery_events`, or `auth_mfa_backup_codes`. It contains seven users in aggregate: 3 active customers, 1 active SuperAdmin, 2 active team members, and 1 disabled team member. Category/action counts, rows over ten or 365 days, and IPs older than 90 days are unavailable because the audit tables are absent; this is not a zero-count result. No Production rows/schema were changed, and nothing was published.

**Verification and diagnostics:**
1. Development auth integration tests passed (27/27); the UI source/layout tests passed (20/20); the regression gate passed; API and frontend builds and frontend typecheck passed.
2. Authenticated browser checks were skipped because no disposable signed-in browser state was available. The public preview loaded, but the signed-in User Management screen was not visually verified.
3. API-wide typecheck still reports existing TS7030 return-path diagnostics in unrelated handlers; the changed account handlers produced no new type errors.
4. Review the Publish schema diff before any Production rollout. Do not publish, prune Production history, or enable Production pruning without separate approval.

### [MILESTONE] Use Kotak SFeed index spot for margin ATM — verified 2026-12-16

**Task:** #391 — Use SFeed for Margin ATM

**What changed:** Wired Kotak's native SFeed WebSocket to subscribe to supported configured indices via `subscribeIndices` (`ack_symbol: true`, `auction: false`), decode binary message code `7207` index packets with exchange dividers into a transient freshness-checked spot cache, and drive margin ATM calculation from fresh SFeed spot while retaining Scrip Master for option contracts and premiums. Fixed overlapping ticker prefix matching (`NIFTY` vs `NIFTYNXT50`), removed the silent `₹150` premium default and silent `FUT` skip, and gated DB margin writes on valid calculations only.

**Key files:**
- `artifacts/api-server/src/kotak-native-feed.ts` — added `SUPPORTED_KOTAK_INDICES`, `buildNativeIndexSubscriptionFrame`/`buildNativeIndexSnapshotFrame` (with `auction: false`), `decodeNativeIndexBatch` (message `7207`), deduplicated per-profile index subscriptions sharing the 3,000-token cap, and transient freshness-checked spot cache (`getFreshSFeedIndexSpot`/`getSFeedIndexSpotDiagnostics`).
- `artifacts/api-server/src/cm-kotak-neo-v3.ts` — updated `calculatePlanMargins`, `cmBuildTokenAndPriceMap`, and `cmDistanceSpanBlock` to prefer fresh SFeed index spot for ATM, log SFeed vs Scrip Master parity fallback explicitly, remove the `instrument_configs.token` ATM overwrite and `₹150` default, reject unsupported leg types and missing contracts/premiums, and update `estimated_margin`/`margin_calculated_at`/`is_expiry_margin` only after valid calculations.
- `artifacts/api-server/src/smc-kotak-neo-v3.ts` — added `matchAllowedTicker` and exported `parseScripMasterCSV` so overlapping tickers like `NIFTYNXT50` never match `NIFTY`.
- `artifacts/api-server/src/routes/broker-routes.ts` — included paused and primary-broker index tickers in post-login `configureNativeFeed`.
- `artifacts/api-server/tests/kotak-native-feed.test.ts`, `artifacts/api-server/tests/margin-sfeed-atm.test.ts`, and `artifacts/api-server/package.json` — added deterministic unit tests covering all 6 indices, wire frames, `7207` decoding, freshness, overlapping tickers, spreads/expiry uplift, invalid inputs, and no-margin-estimate behavior; wired into `test:kotak` and `test:regression-gates`.

**How it works:** On startup and post-login, each connected Kotak SFeed profile subscribes once per required supported index using `{"event":"subscribeIndices","inputtoken":"<exchange>|<indexName>","ack_symbol":true,"auction":false}` and replays those subscriptions after `1117` auth confirmation on reconnect. Incoming `7207` packets are decoded using the auth-provided exchange divider and matched strictly by `(exchange, name)`. During `calculatePlanMargins`, a fresh SFeed spot (≤60s old) computes ATM with `index_margin_settings.strike_interval`; otherwise the calculator logs and uses the Scrip Master put-call parity fallback. Option contracts and premiums still come from Scrip Master (with optional REST LTP override) and must validate before any DB write.

**Diagnostic — if this breaks, check:**
1. On startup/login, API server logs must show `Kotak SFeed subscription acknowledgement received` with `confirmedSubscriptions >= 1` for active index plans.
2. Margin logs must explicitly report `[source=SFeed index_value=... age=...ms]` when SFeed is fresh, or `[source=ScripMaster parity fallback; SFeed absent|stale]` when falling back.
3. Invalid legs or missing contracts/premiums must log `invalid margin inputs (...); skipping DB update` and leave `strategy_plans.estimated_margin` untouched.
4. Run `pnpm --filter @workspace/api-server run test:kotak` and `pnpm run test:regression-gates` to verify all 61 Kotak/SFeed/margin checks pass without placing broker orders.

### [MILESTONE] Complete the per-UCC Dashboard and strategy risk audit — verified 2026-12-17

**Task:** #393 — Audit Per-UCC Dashboard and Strategy Risk

**What changed:** Completed a read-only audit of subscriber/UCC access, Dashboard data lineage, SFeed/HSI/REST roles, and SL/PT/MTM/TSL calculations. The report identifies missing per-subscriber server-side scoping, symbol-only quote and strategy matching, a TSL restart baseline risk, and limits on what could be verified from Development and Production.

**Key files:**
- `docs/audits/per-ucc-dashboard-strategy-risk-2026-12-17.md` — evidence, cadence/source matrix, calculation trace, segment coverage, limitations, and recommendations.
- `replit.md` — this audit milestone and follow-up diagnostics.

**How it works:** Development database queries returned aggregate counts only (2 broker profiles, 1 UCC, 6 plans, 6 trades, 3 daily-P&L rows). Production database access was denied for lack of an authenticated read-only user, and no live broker account was queried. Code inspection shows SFeed for live quotes, HSI for order/fill events, and REST for account snapshots/reconciliation; their current cache, authorization, and risk calculation limitations are documented in the report.

**Diagnostic — before relying on subscriber dashboards or risk values:**
1. Verify distinct test subscribers can access only their assigned broker profile and cannot receive another profile's API response or SSE events.
2. Compare a trade's immutable fill, high-water mark, current stop, and activation/lock state across a controlled server restart; do not place a live order for this check.
3. Repeat broker-to-project reconciliation with authenticated Production read-only access and an explicitly authorized broker sample; current Production and live-account results remain unverified.

### [MILESTONE] Add immediate webhook trade-failure audits — verified 2026-12-17

**Task:** #396 — Agent Audit Trade Failures

**What changed:** Added an immediate, read-only audit for webhook trade failures and intentionally skipped signals. Audit rows correlate webhook, plan, trade, order, and failure stage; outcome aggregation distinguishes full success, partial failure, failure, unresolved outcomes, and skips. SuperAdmins can view recent entries and matched, sanitized broker-error evidence in Broker API. The webhook sender keeps the existing successful acknowledgement, and the auditor adds no broker requests, orders, retries, or remediation.

**Key files:**
- `lib/db/src/schema/schema.ts` and `artifacts/mentors-world/src/shared/schema.ts` — added nullable webhook/trade correlation and failure-stage fields with foreign keys and lookup indexes.
- `artifacts/api-server/src/webhook-trade-audit.ts` and `artifacts/api-server/src/routes/webhook-routes.ts` — classify results, recognize actionable unmapped BUY/SELL alerts, persist audit rows, and update completed webhook outcomes.
- `artifacts/api-server/src/storage.ts` and `artifacts/api-server/src/routes/admin-routes.ts` — retrieve recent audits and matched broker-error evidence through a SuperAdmin-only endpoint.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — show audit outcomes, correlations, and sanitized broker-error evidence.
- `artifacts/api-server/tests/webhook-trade-audit.test.ts` and `artifacts/api-server/tests/trade-failure-audit-route.test.ts` — cover classification, skips, unresolved/partial outcomes, write failures, access control, and evidence redaction.

**How it works:** The webhook handler reviews the existing trade results and already-persisted trades before it finishes. It records one audit entry for each distinct failed or unresolved trade, plus explicit skip entries, then writes the aggregate outcome to webhook_data and webhook_logs. Missing trade-book evidence remains unresolved rather than being treated as proof of no fill. The admin endpoint joins matching broker_error_events by trade/order ID and removes credential-shaped values before returning them.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server exec tsx --test tests/webhook-trade-audit.test.ts tests/trade-failure-audit-route.test.ts`; all 8 focused tests passed. The configured regression gates passed, the frontend typecheck passed, and the MentorsWorld production build completed.
2. API workflow rebuilt and started successfully. Full API TypeScript checking still reports 104 existing diagnostics across unrelated code and legacy handler return paths; it reported no new errors in the audit helper, storage, or route changes.
3. The Development schema was applied with targeted additive DDL after Drizzle push requested truncating 20 existing error-routing rows to add an unrelated unique constraint. The added columns, foreign keys, indexes, and preserved row count were verified; no Production schema/data changes were made.
4. Authenticated browser verification was unavailable without a disposable SuperAdmin session. The public landing page loaded; the signed-in Broker API audit view was not visually verified. No orders were placed and no Production publish occurred.

### [MILESTONE] Isolate subscriber Dashboards and correct visible metrics — verified 2026-12-18

**Task:** #399 — Correct Per-UCC Dashboard Metrics

**What changed:** Added explicit nullable broker-profile ownership and SuperAdmin assignment controls; Dashboard REST data, strategy cards, caches, and SFeed price/refresh events now use the selected authorized profile. Investments derives daily P&L from Kotak's documented `closingPrice`/live price and `prevDayLtp`; Positions uses the documented net `qty` plus carry-forward quantities/amounts for cost basis, and excludes quotes older than 10 seconds. Each segment shows last successful fetch age, while stale or missing prices remain snapshot-based or unavailable.

**Key files:**
- `lib/db/src/schema/schema.ts` — added nullable `broker_configs.owner_user_id` foreign key and index.
- `artifacts/api-server/src/routes/dashboard-access.ts` and `artifacts/api-server/src/routes/broker-routes.ts` — enforce owner scoping and SuperAdmin assignment; normalize account snapshots and return profile-scoped Dashboard data.
- `artifacts/api-server/src/sse-hub.ts`, `artifacts/api-server/src/routes/sse-routes.ts`, `artifacts/api-server/src/md-kotak-neo-v3.ts`, and `artifacts/api-server/src/kotak-native-feed.ts` — scope account refreshes and native SFeed price updates to the authorized broker profile.
- `artifacts/mentors-world/src/pages/dashboard.tsx` and `artifacts/mentors-world/src/lib/dashboard-metrics.ts` — add profile selection, accurate/partial metrics, order-state counts, and profile-scoped Live Trades.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — add SuperAdmin-only customer ownership assignment.
- `artifacts/api-server/tests/dashboard-access.test.ts`, `dashboard-sse-scope.test.ts`, `kotak-dashboard-normalization.test.ts`, and `artifacts/mentors-world/tests/dashboard-metrics.test.ts` — cover account isolation, event scoping, missing/negative P&L, and segment aggregation.

**Audit matrix:**
- **Investments:** Official holding `unrealisedGainLoss` for snapshot P&L; documented `closingPrice`/fresh SFeed mark and `prevDayLtp` for today's P&L; missing prior close stays unavailable.
- **Positions:** Equity-only summary; official `qty` and `cf*`/current-day buy-sell quantities and amounts for cost basis; SFeed mark for unrealized P&L; unsupported total/realized P&L fields stay unavailable.
- **NFO POS:** Same metrics computed separately from F&O rows, including signed short quantities and market exposure; SFeed prices older than 10 seconds are excluded.
- **Orders:** Selected-profile order book, completion/rejection/open counts, and visible broker rejection reasons.
- **Live Trades:** Plans and related trades restricted to the selected profile; positions remain linked by the plan's traded symbols.

**How it works:** Customer access resolves `owner_user_id` from the authenticated identity; unassigned profiles remain staff-only and staff with multiple profiles must select one. Fresh SFeed ticks are timestamped on receipt and used for at most 10 seconds, matching the existing feed-health stale threshold; the UI shows the last successful REST fetch age and latest tick age. The schema change was applied and verified in Development using targeted additive DDL after the general Drizzle push prompted for an unrelated destructive constraint operation. Existing profiles remain unassigned. The Dashboard refreshes via scoped SSE and polls REST every 30 seconds while SSE is disconnected.

**Diagnostic — if this breaks, check:**
1. Confirm a customer sees only the profile explicitly assigned to their user ID; check assignments in Broker API → Subscriber Dashboard assignments.
2. Confirm profile A receives only profile A's refresh and SFeed price events; run `pnpm --filter @workspace/api-server run test:dashboard`.
3. Confirm live prices expire after 10 seconds and the freshness strip labels last successful REST fetch age. For Investments, daily P&L requires both `prevDayLtp` and a current/snapshot price; Positions realized/total P&L remains unavailable unless a documented source is added.
4. Frontend typecheck, frontend build, Dashboard metrics tests, and configured regression gates passed. API build and focused Dashboard tests passed; API-wide typecheck still reports existing unrelated legacy diagnostics. Authenticated browser checks were skipped because no test session state was available, so the signed-in UI was not visually verified.
5. No Production migration, Production database query/write, broker order, or publish was performed. Restarting the Development API reconnected its preconfigured Kotak Production broker profile and ran existing Scrip Master sync, read-only capital refresh, and startup margin calculation; margin/capital estimates may have been refreshed in Development.

### [MILESTONE] Add a safe signed-in Development UI viewer — verified 2026-12-18

**Task:** #402 — View Signed-In Development Pages

**What changed:** Added a command-line Agent UI Viewer that captures approved signed-in Development pages without adding an app route or changing authentication. The viewer uses a local browser session file, allows only approved Development hosts and read-only pages, blocks write requests, and stores private temporary screenshots under the ignored `.local` directory.

**Key files:**
- `artifacts/mentors-world/tests/agent-ui-viewer.mjs` — added host/route/session-state checks, cookie scoping, read-only request interception, screenshot capture, and private cleanup.
- `artifacts/mentors-world/tests/agent-ui-viewer.test.mjs` — covered allowed and rejected hosts/routes, missing/expired state, valid screenshot capture, cleanup, and write blocking with a disposable local fixture.
- `artifacts/mentors-world/package.json` — added the viewer and test commands to the UI browser test workflow.
- `replit.md` — recorded this milestone and the test-session limitation.

**How it works:** Run `pnpm --filter @workspace/mentors-world run agent:ui-viewer -- --path /dashboard --viewport desktop` with `LAYOUT_TEST_BASE_URL` and `LAYOUT_TEST_STORAGE_STATE` set locally. Screenshots go to `.local/agent-ui-viewer`; read the printed relative path and remove captures with `pnpm --filter @workspace/mentors-world run agent:ui-viewer -- --cleanup`. The Development session file must be outside tracked files or Git-ignored; its contents are never printed. No database fields, tables, or migrations were added. Follow-ups #403 and #404 were proposed for screenshot retention and a sanitized fixture-only Dashboard preview.

**Diagnostic — if this breaks, check:**
1. Use a loopback HTTP host or an HTTPS `*.replit.dev` host; Production hosts, Key Settings, Broker API credential pages, query strings, and unapproved routes are rejected.
2. The session file must be valid Playwright-style JSON with cookies matching the Development host. Missing, expired, or mismatched cookies must fail without producing a screenshot.
3. Run `pnpm --filter @workspace/mentors-world run test:agent-ui-viewer`; the disposable browser tests must confirm valid capture, auth failure, cleanup, and blocked writes.
4. Frontend typecheck, UI layout checks, and configured regression gates passed. No local signed-in session-state file was configured, so the actual Development account Dashboard was not captured; existing authenticated browser checks were skipped. No Production app/database access or broker orders were performed.

### [MILESTONE] Share Dashboard captures privately from Development — verified 2026-12-18

**Task:** #405 — Share Development Dashboard Capture

**What changed:** Added a Development-only Dashboard capture action for signed-in SuperAdmins. It captures the Dashboard DOM, requires preview confirmation before upload, and stores the PNG privately with automatic 24-hour cleanup; no database or broker behavior changed.

**Key files:**
- `artifacts/mentors-world/src/pages/dashboard.tsx` — gated the capture button to Development SuperAdmins, added local preview/confirmation, bounded PNG upload, and visible success/failure messages.
- `artifacts/api-server/src/routes/agent-ui-viewer-routes.ts` — enforced Development origin and SuperAdmin access, validated PNG content and size, rejected symlink paths, generated private filenames, and expired captures after 24 hours.
- `artifacts/api-server/src/routes/index.ts` — registered the capture endpoint behind the existing application API authentication gate.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` and `artifacts/api-server/tests/agent-ui-viewer-capture.test.ts` — covered preview-before-upload structure, privacy boundaries, role/environment/origin checks, invalid and oversized requests, no public read route, path safety, and retention.

**How it works:** The browser captures only the rendered Dashboard element and holds it locally until the SuperAdmin confirms sharing. The API accepts only same-origin Development PNG uploads, saves them under the ignored `.local/agent-ui-viewer` directory with private permissions, and exposes no read URL. The existing `agent:ui-viewer -- --cleanup` command removes temporary capture files immediately.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:agent-ui-viewer-capture`; all five route/security tests must pass.
2. Run `pnpm --filter @workspace/mentors-world run test:ui-layout` and `pnpm run test:regression-gates`; both configured workflows passed. The browser-only authenticated layout checks were skipped because no disposable SuperAdmin session state was available.
3. The MentorsWorld typecheck and production build, and the API production build, passed. API-wide typecheck still reports existing unrelated errors across legacy files; it reported no diagnostics in the capture route or its test.
4. The signed-in Dashboard capture UI was not visually verified; the public preview redirected to Sign In. No credentials or authentication bypass were used.

### [MILESTONE] Add a manual Kotak IP diagnostic through the relay — verified 2026-12-18

**Task:** #409 — Add a manual Kotak IP diagnostic card

**What changed:** Added a manual Broker API card to ask Kotak which public IP it sees for a single authenticated Current v3 diagnostic request. The result is request-specific; it does not establish which IP Kotak saw for a past order, and it does not place or alter orders.

**Key files:**
- `artifacts/mentors-world/src/pages/broker-api.tsx` — added profile selection, manual check action, safe result display, and the historical-request caveat.
- `artifacts/api-server/src/routes/broker-routes.ts` — added an authenticated, profile-scoped endpoint that accepts only the broker profile ID.
- `artifacts/api-server/src/el-kotak-neo-v3.ts` — added the fixed Kotak client-IP GET through the existing relay-only dispatcher and sanitized response handling.
- `artifacts/api-server/src/seed-broker-el.ts` — seeded the `get_client_ip` endpoint through the existing catalog path.
- `artifacts/api-server/tests/kotak-client-ip.test.ts` and `artifacts/mentors-world/tests/layout-regressions.test.mjs` — covered headers, relay dispatch, invalid IPs, credential redaction, missing credentials, and card presence.

**How it works:** The manual route resolves an authorized connected Current v3 profile, then calls Kotak's documented `GET /login/1.0/get-client-ip` using stored session headers. The endpoint registry is seeded at startup; no schema migration or result persistence was added.

**Diagnostic — if this breaks, check:**
1. Confirm API startup logs show `get_client_ip` in the endpoint registry and that the response contains a valid `data[0].ip`.
2. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-client-ip.test.ts`, `pnpm --filter @workspace/mentors-world run test:ui-layout`, and `pnpm run test:regression-gates`; all passed.
3. The API production build and MentorsWorld production build passed. API-wide typecheck still reports existing unrelated legacy diagnostics; none referenced the new route or execution-layer method.
4. The signed-in Broker API card was not visually verified because the preview browser is unauthenticated. No live IP check was run, no orders were placed, and no Production changes were made.

### [MILESTONE] Keep a short, safe history of Kotak IP checks — verified 2026-12-18

**Task:** #412 — Kotak IP Check History

**What changed:** Manual Kotak client-IP checks now save sanitized, profile-scoped results in the existing broker test-log table. The Broker API page shows a compact history trigger and a Process Flow Log-style viewer with refresh, expand, status details, and CSV export.

**Key files:**
- `artifacts/api-server/src/kotak-ip-history.ts` — added a namespaced metadata format with IP, timestamp, HTTP status, and Kotak code validation; rejected unsafe timestamps and redacted error values.
- `artifacts/api-server/src/storage.ts` — added a profile- and marker-filtered history query over existing broker test logs.
- `artifacts/api-server/src/routes/broker-routes.ts` — persisted manual diagnostic outcomes and added an authenticated, profile-authorized history response that returns only safe fields.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — added the short history trigger and responsive log viewer with refresh, expand, and spreadsheet-safe CSV export.
- `artifacts/api-server/tests/kotak-ip-history.test.ts` and `artifacts/mentors-world/tests/layout-regressions.test.mjs` — covered redaction, profile access, unrelated-row filtering, retention, save failures, and viewer layout.

**How it works:** The implementation reuses `broker_test_logs` and its existing retention job, which defaults to seven days. Diagnostic rows use a stable marker so general connectivity results do not appear in the viewer. The history endpoint checks the user's access to the selected unarchived Current v3 profile and never returns raw broker responses, credentials, or the storage marker. A failed save is shown explicitly instead of silently losing history.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server exec tsx --test tests/kotak-ip-history.test.ts`; all four tests must pass.
2. Run `pnpm --filter @workspace/api-server run build` and `pnpm run test:regression-gates`; both passed. The API server restarted and served on port 8080.
3. API-wide typecheck still reports existing unrelated legacy diagnostics; it reported none in the changed history helper, storage method, or added route.
4. The signed-in Broker API viewer was not visually verified because no disposable SuperAdmin browser session was available; the preview showed Sign In. No live IP check or order was run, and no schema migration was needed.

### [MILESTONE] Compare Kotak's observed IP with the relay egress — verified 2026-12-18

**Task:** #415 — Verify Kotak Sees Relay IP

**What changed:** Added an encrypted `Relay Public IP` Key Setting, IPv4 validation, and an exact comparison against Kotak's observed IP. New checks and the short history now show `OK` only for a match, with separate mismatch, missing/invalid setting, and failed-check states. The expected IP is not stored in diagnostic history or hardcoded in source.

**Key files:**
- `artifacts/api-server/src/key-settings.ts` and `artifacts/api-server/src/routes/admin-routes.ts` — added the new database-only setting and validated IPv4 values on save.
- `artifacts/mentors-world/src/lib/key-settings.ts` and `artifacts/mentors-world/src/pages/settings.tsx` — added the masked Relay Public IP field and restart-required save notice.
- `artifacts/api-server/src/kotak-ip-history.ts` and `artifacts/api-server/src/routes/broker-routes.ts` — compare observed IPs and persist only the comparison status with each history row.
- `artifacts/mentors-world/src/pages/broker-api.tsx` — display comparison states in the latest result, history viewer, and CSV export.
- `artifacts/mentors-world/src/lib/key-settings-transfer.ts` — upgraded encrypted settings exports while preserving import support for older files.
- `artifacts/api-server/tests/key-settings.test.ts`, `artifacts/api-server/tests/kotak-ip-history.test.ts`, and `artifacts/mentors-world/tests/key-settings-transfer.test.ts` — cover validation, matching/mismatch states, history, redaction, and transfer compatibility.

**How it works:** The expected IPv4 is encrypted in the existing `key_settings` table and loaded at API startup. Each successful `What's My IP` response is compared exactly with that saved value; the API returns a match status but never the configured address. Existing `broker_test_logs.message` stores the outcome under the current retention policy, so no schema migration is needed. A match describes that diagnostic request only; it does not prove which IP Kotak saw for a previous order or session.

**Diagnostic — if this breaks, check:**
1. Save the relay's public egress IP in Key Settings separately for each environment and restart its API Server; settings are not hardcoded or seeded.
2. Run `pnpm --filter @workspace/api-server exec tsx --test tests/key-settings.test.ts tests/kotak-ip-history.test.ts`; all 16 tests passed.
3. Run `pnpm --filter @workspace/mentors-world run test:ui-layout` and `pnpm run test:regression-gates`; both completed successfully. The frontend typecheck, API and frontend production builds, and focused UI tests passed.
4. API-wide typecheck still reports existing errors in unrelated legacy handlers. The signed-in page was not visually verified because no disposable SuperAdmin browser session was available; interactive browser checks were skipped. No live Kotak IP check, order, or Production setting change was performed.

### [MILESTONE] Add architecture audits to Agent Tasks — verified 2026-12-21

**Task:** #418 — Add Agent Architecture Audit

**What changed:** Added a project-local Agent Architecture Audit skill with a pre-proposal gate and a post-implementation plan-conformance audit. Updated task-planning guidance so each new Agent Task rereads the current architecture instructions, references the skill, and reports evidence and deviations before completion.

**Key files:**
- `.agents/skills/agent-architecture-audit/SKILL.md` — defines proposal and completion audit steps, blocker handling, and report formats.
- `.agents/skills/database-first-task-planning/SKILL.md` — requires the audit skill alongside the existing persistence audit.
- `replit.md` — makes the audit skill and both gates part of the project Agent Task process.

**How it works:** The task proposer must reread the current `replit.md` and include an `Architecture Audit` section with a READY or BLOCKED result. After implementation, the same task executor compares the complete diff and verification evidence against the accepted plan and current architecture, then reports PASS or BLOCKED with conformance, evidence, deviations, and unresolved blockers. The task platform has no separate skill-attachment field, so project instructions and each task description explicitly reference the skill.

**Diagnostic — if this breaks, check:**
1. A new task proposal includes the skill path, relevant architecture decisions, evidence, and a READY or BLOCKED result before it is formally proposed.
2. A completion report includes plan conformance, architecture conformance, evidence, deviations, and unresolved blockers; a material conflict remains blocked.
3. The database-first persistence audit and the mandatory pre-build checklist remain in place; this workflow changes no application code or database schema.
4. The skill frontmatter and both audit templates passed the documentation checks, and `git diff --check` passed.

### [MILESTONE] Audited the Kotak v3 Production trade pipeline — verified 2026-12-21

**Task:** #424 — Audit Kotak V3 Trade Pipeline

**What changed:** Completed a sanitized, read-only audit from persisted webhook records through order confirmation and exit handling. The report identifies the exact cutover as unknown, the unresolved December 21 order as unverified, a disconnected-exit path that can mark a trade locally closed without broker confirmation, and a Current v3 HSI fill-confirmation path that does not match the documented order-event fields. No application code, schema, Production data, session, plan, order, or broker setting changed.

**Key files:**
- `docs/audits/kotak-v3-trade-pipeline-audit-2026-12-21.md` — Production evidence, December 21 trace, source findings, limitations, and architecture audit.
- `replit.md` — this milestone for future audit work.

**How it works:** The report separates webhook receipt, order-ID acceptance, confirmed fill, and confirmed exit. It uses only read-only Production queries and source/document review; it does not treat locally closed rows or webhook success counts as proof of Kotak fills or closures. Follow-ups were proposed for disconnected-exit safety (#425) and Kotak API-version history (#426).

**Diagnostic — if this breaks, check:**
1. A Kotak order ID proves the order was accepted, not that it filled; verify lifecycle and fill quantity in the broker's order/trade records before calling the position flat.
2. A local `closed` status can be insufficient evidence when the broker session was unavailable; review the disconnected-session finding in the report.
3. The exact Production v2-to-v3 cutover and historical HSI confirmation source remain unknown; do not infer either from the current profile value.
4. No application tests were needed for this report-only task. The report's Production database checks were read-only; no live broker request was made.

**Architecture Audit:** PASS
**Plan conformance:** MATCH
**Architecture conformance:** MATCH
**Evidence:** `docs/audits/kotak-v3-trade-pipeline-audit-2026-12-21.md`, accepted plan `.local/tasks/audit-december-21-trade-flow.md`, current `replit.md`, Drizzle schema, relevant webhook/execution/relay/HSI/SFeed/reconciliation/monitor/retention source, official Kotak documentation, and read-only Production query results.
**Deviations:** None. The accepted plan allows the actual cutover date and unavailable historical evidence to be reported as limitations.
**Unresolved blockers:** None for delivering the audit. The actual Kotak fill/position and historical HSI confirmation source were not established.

### [MILESTONE] Reconcile verified Kotak fills before Current v3 exits — verified 2026-12-21

**Task:** #427 — Reconcile Kotak Fills Before Exits

**What changed:** Current v3 now checks exact-order Trade Book evidence when order history returns an unrecognized lifecycle status. It confirms a full fill only when the verified requested quantity, consistent exact-order fill quantity, and positive average price agree. A partial fill retains its verified quantity and price but remains unresolved. Before an EXIT that would otherwise be held with no open trades, the server refreshes state and performs one bounded read-only recheck for one unresolved basket; it routes only the current EXIT through the existing close path after the basket resolves. Ambiguous outcomes remain held with order IDs and sanitized status in Process Flow.

**Key files:**
- `artifacts/api-server/src/kotak-order-reconciliation.ts` — strict exact-ID Trade Book proof for unknown lifecycle states, sanitized status details, and fail-closed pre-EXIT basket preparation.
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — Current v3-only integration at the existing awaiting-clean-entry EXIT gate.
- `artifacts/api-server/tests/kotak-order-reconciliation.test.ts` — full/partial/invalid evidence, basket resolution/holds, multiple-basket fail-closed behavior, and EXIT-gate wiring checks.
- `replit.md` — this implementation milestone and post-implementation architecture audit.

**How it works:** Existing recognized lifecycle behavior remains unchanged. Unknown states resolve only from consistent exact-order Trade Book rows and a verified full requested quantity. Read-only rechecks do not place, modify, cancel, or reverse orders. The existing execution path receives only refreshed, confirmed exposure from the current EXIT signal; an earlier held signal is never replayed. Multiple unresolved baskets remain held for manual resolution.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:kotak`; all 73 tests passed.
2. The API-server bundle rebuilt and started on port 8080 after restart. `git diff --check` passed. API-server typecheck still reports existing diagnostics outside the changed files, including return-path errors in `src/routes/webhook-routes.ts`; none reference the changed files.
3. `pnpm --filter @workspace/scripts run kotak-sdk:sync` confirmed the private reference is current at official commit `44c7ac982adf7cbf6f05cbe207326735581207b5`.
4. The read-only Production incident query required an authenticated user and could not run. The retained Task #424 report and local audit records do not contain the raw historical `ordSt`; no Production result is claimed. No Production database write or order request was made. The API workflow restart performed its normal Scrip Master read against the saved Kotak Production profile, authenticated SFeed, and attempted HSI authentication; HSI disconnected and no order was placed.

**Architecture Audit:** PASS
**Plan conformance:** MATCH
**Architecture conformance:** MATCH
**Evidence:** The four files above, full diff review, 73 passing Kotak tests, changed-file typecheck scan, successful API bundle/workflow restart, SDK sync, and `git diff --check`.
**Deviations:** None. Available authorized historical evidence was checked; the Production query was unavailable because the session required authentication, and the raw incident status remains unrecovered.
**Unresolved blockers:** None for the implemented safety behavior. The historical Production lifecycle value remains unavailable.

### [MILESTONE] Add configurable Scrip Master fallback retries — verified 2026-12-23

**Task:** #430 — Kotak SFeed Relay and Fallbacks

**What changed:** Added separate Trade Execution controls for local Scrip Master fallback attempts and delay, using existing `app_settings` key/value rows. The default is 3 attempts with a 50 ms delay; the first lookup is immediate, and delay applies only between failed lookups. This is separate from REST market-quote retries and HSI/order-history fill retries.

**Key files:**
- `artifacts/api-server/src/kotak-market-price.ts` — bounded validation and retry helper for local Scrip Master fallback lookups.
- `artifacts/api-server/src/routes/admin-routes.ts` — validates the two new settings.
- `artifacts/api-server/src/index.ts` — seeds defaults only when rows are absent.
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — applies the live settings when SFeed index spot is stale or absent and records attempts in Process Flow.
- `artifacts/mentors-world/src/pages/settings.tsx` — shows separate Scrip Master attempt and delay controls in Trade Execution.
- `artifacts/api-server/tests/kotak-market-price.test.ts` and `artifacts/api-server/tests/kotak-native-feed.test.ts` — cover bounds, retry behavior, fallback logging, relay-only reconnection, re-authentication, and resubscription.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — checks the new setting controls and source separation.

**How it works:** SFeed remains the first source for a fresh index spot. If it is stale or absent, the app immediately checks the local Scrip Master cache for the target expiry and parity ATM strike, then retries that local lookup using the saved attempt/delay values. `pScripBasePrice` is only a strike-resolution input; the exact option's LMT price still requires a valid REST quote. HSI and order history remain responsible for order/fill confirmation. No new columns or migration were needed. The Development `app_settings` rows were verified as `3` and `50`; the saved values are read during each signal, without restarting the API.

**Diagnostic — if this breaks, check:**
1. Confirm the two `app_settings` rows exist and the saved values are within 1–5 attempts and 0–30000 ms.
2. On SFeed fallback, Process Flow should show SFeed freshness, Scrip Master attempts/delay, resolved parity strike or the precise failure, and that the LMT quote still comes from REST.
3. Run `pnpm --filter @workspace/api-server run test:kotak` and `pnpm run test:regression-gates`; 90 Kotak tests and all configured regression checks passed. The Development API bundle rebuilt and started on port 8080; SFeed authenticated and subscribed through the relay.
4. Frontend typecheck and production build passed. API-wide typecheck still reports existing unrelated diagnostics; none referenced the changed API files. The signed-in Settings page was not visually verified because the browser showed Sign In and no disposable SuperAdmin browser state was available.
5. No Production rows, relay settings, or orders were changed. The Production setting rows will be seeded when the updated app is published.
6. No actual Legacy v2 execution implementation is present in the repository; `.migration-backup/server/te-kotak-neo-v3.ts` is an archived Current v3 path. Do not infer Legacy v2 pricing behavior from that backup.

**Architecture Audit:** PASS
**Plan conformance:** PARTIAL — the user explicitly added Scrip Master retry controls to the accepted Task #430 scope; this approved extension is recorded in the task completion drift reason.
**Architecture conformance:** MATCH
**Evidence:** Current Task #430 plan and source audit; `replit.md`; implementation files and regression tests above; Development `app_settings` query; successful API restart with relay authentication/subscription; frontend typecheck/build; 90 Kotak tests; regression gates; `git diff --check`.
**Deviations:** User-approved addition of two Scrip Master retry settings in existing `app_settings`; no schema migration or Production write. No other deviations.
**Unresolved blockers:** None for the implemented Development behavior. Production values await the user's publish; authenticated visual review remains unavailable without a disposable session state.

### [MILESTONE] Simplify SFeed health card labels — verified 2026-12-23

**Task:** #432 — Simplify SFeed Health Card Labels

**What changed:** Renamed the SFeed card to “SFeed Connection Health” and removed saved broker profile names from the collapsed status summary. Expanded per-profile diagnostics still show each saved profile name; the API response, saved names, SFeed state calculations, and HSI card remain unchanged.

**Key files:**
- `artifacts/mentors-world/src/pages/broker-api.tsx` — changed only the SFeed card title and collapsed status labels.
- `artifacts/mentors-world/tests/layout-regressions.test.mjs` — asserts generic collapsed labels, retained expanded profile names, and responsive header layout.
- `replit.md` — records this completion audit.

**How it works:** The collapsed header renders each profile's health label without the saved profile name. Expanding the card still shows the saved name alongside that profile's detailed diagnostics.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/mentors-world run test:ui-layout`; the layout assertions and related UI checks passed.
2. Run `pnpm --filter @workspace/mentors-world run typecheck` and `PORT=18772 BASE_PATH=/ pnpm --filter @workspace/mentors-world run build`; both passed.
3. The browser screenshot of `/broker-api` showed Sign In. Authenticated visual verification was unavailable without a disposable session state; authenticated route tests were skipped, and production authentication was not bypassed.
4. No API, database, saved profile, feed behavior, or HSI changes were made. Follow-ups were proposed for collapsed multi-profile warning clarity (#436) and signed-in browser verification (#437).

**Architecture Audit:** PASS
**Plan conformance:** MATCH
**Architecture conformance:** MATCH
**Evidence:** The accepted Task #432 plan, current `replit.md`, the UI and layout-test diff, 31 layout regression tests plus the connected key-settings/dashboard tests, frontend typecheck, successful production build, and the sign-in-only preview result.
**Deviations:** None.
**Unresolved blockers:** None for the requested presentation change. The protected card was not visually inspected in an authenticated browser because no disposable session state was available.

### [MILESTONE] Apply exact-source LMT pricing across Kotak order paths — verified 2026-12-23

**Task:** #435 — Apply LMT Buffer Across Price Sources; protected entry and basket rollback were implemented under the user's explicit authorization for #438.

**What changed:** Current v3 now resolves option LMT bases in priority order from a fresh profile-scoped exact SFeed tick, an exact Scrip Master contract reference, then a REST quote using the exact mapped token. Entry, basket rollback, normal close, and persistent rollback pass the selected base through the shared buffer once; PFL records source, base, buffer, final limit, and fallback details. Missing prices, invalid limits, missing tokens, or unavailable sessions do not submit an LMT order or falsely mark an exit closed.

**Key files:**
- `artifacts/api-server/src/kotak-native-feed.ts` — caches exact option ticks by broker profile, exchange, and token with freshness diagnostics.
- `artifacts/api-server/src/cm-kotak-neo-v3.ts` — matches exact Scrip Master contract fields and returns `pScripBasePrice` only as a labelled reference.
- `artifacts/api-server/src/kotak-market-price.ts` — contains the ordered source resolver and the shared BUY/SELL buffer calculation.
- `artifacts/api-server/src/te-kotak-neo-v3.ts` — routes all four LMT paths through the resolver while preserving the plan order type and basket retry/state sequence.
- `artifacts/api-server/tests/kotak-market-price.test.ts`, `artifacts/api-server/tests/kotak-native-feed.test.ts`, and `artifacts/api-server/tests/margin-sfeed-atm.test.ts` — cover waterfall, exact mapping, profile/freshness isolation, buffer rounding, path wiring, and fallback failure.

**How it works:** Only an exact option-contract quote is accepted from SFeed. If none is fresh, the resolver checks the current Scrip Master row for matching symbol, token, exchange, expiry, strike, and option side; its base price is a reference, not a live quote or fill. REST is the final quote fallback. MKT orders bypass the LMT buffer. HSI and order history remain responsible for execution confirmation.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:kotak`; all 97 focused tests passed.
2. Run `pnpm --filter @workspace/api-server run build` and `pnpm run test:regression-gates`; both passed. API typecheck still reports diagnostics in untouched files and none in the changed API files.
3. In Process Flow, verify the selected source, exact option symbol/token, base, buffer, final limit, and any failed-source details; no zero or invented LMT should be sent.
4. When every source fails, entries remain unplaced and exits/rollbacks remain in failure states. Confirm the Kotak lifecycle separately; a price source is not fill evidence.
5. No Production writes, broker orders, API restart, or publish occurred.

**Architecture Audit:** PASS
**Plan conformance:** MATCH
**Architecture conformance:** MATCH
**Evidence:** Task #435 and the user-authorized #438 scope, current `replit.md`, Current v3 source diff, 97 Kotak tests, API bundle build, regression gates, and `git diff --check`.
**Deviations:** None. No schema fields, migrations, public API changes, or Production operations were introduced.
**Unresolved blockers:** None for the implementation. API-wide TypeScript diagnostics remain in untouched files; the repository's `replit.md` allows these legacy errors within task scope.

### [MILESTONE] Reconcile strategy trades by broker profile — verified 2026-12-24

**Task:** #439 — Reconcile Strategy Trades Per UCC

**What changed:** Added per-broker-profile reconciliation for active and unresolved strategy trades, exact-profile owner alerts, manual evidence review, scoped entry holds, and auditable Basket/Order references. Trade Execution now includes separate controls for the reconciliation cadence and the maximum age of broker/manual-review evidence; both default to 60 seconds, persist in `app_settings`, and apply without an API restart.

**Key files:**
- `lib/db/src/schema/schema.ts` — defines durable basket, order-attempt, and reconciliation-event records, including manual-evidence provenance.
- `artifacts/api-server/src/broker-reconciliation-adapters.ts` — normalizes active provider reports and enforces the explicit provider/API-version adapter boundary.
- `artifacts/api-server/src/broker-reconciliation-settings.ts` — validates the configurable evidence-age setting and its 60-second default.
- `artifacts/api-server/src/trade-reconciliation.ts` — reconciles exact Order Book, Trade Book, and Positions evidence; applies configured freshness; records manual review, alerts, retries, and scoped recovery.
- `artifacts/api-server/src/te-kotak-neo-v3.ts` and `artifacts/api-server/src/platform-order-references.ts` — create and link internal basket/order references around the authorized existing order flow without sending them to Kotak.
- `artifacts/api-server/src/routes/admin-routes.ts` and `artifacts/api-server/src/index.ts` — validate settings and seed defaults in the existing settings table.
- `artifacts/mentors-world/src/pages/settings.tsx`, `artifacts/mentors-world/src/pages/dashboard.tsx`, and `artifacts/mentors-world/src/components/trade-recovery-panel.tsx` — expose settings and profile-scoped trade status/recovery in Trade Execution and Dashboard.
- `artifacts/api-server/tests/trade-reconciliation-service.test.ts`, `artifacts/api-server/tests/trade-reconciliation-contract.test.ts`, and `artifacts/mentors-world/tests/layout-regressions.test.mjs` — cover lifecycle evidence, configurable freshness, owner recovery, settings visibility, and layout contracts.
- `docs/architecture/algorithm-trading.md` — documents the adapter boundary, unresolved lifecycle rules, and separate reconciliation/freshness settings.

**How it works:** The monitor checks only eligible broker profiles, and it never pools UCC data. Order Book, Trade Book, Live Trades, and exact-profile Positions provide distinct evidence; an Order ID proves registration, not fill. Missing, stale, contradictory, unsupported, or unattributable evidence remains unresolved and keeps only the affected strategy/profile entry hold. The exact profile owner can request a fresh recheck or append a clearly labeled manual review; manual review cannot place or alter orders. The maximum evidence age is read from `app_settings` for each reconciliation/review, independently of the scheduler cadence. The user clarified during implementation that this age must be configurable in Trade Execution, schema-backed, and default to 60 seconds; that approved scope addition is also recorded in the task completion drift reason.

**Diagnostic — if this breaks, check:**
1. Confirm `app_settings.broker_trade_reconciliation_interval_seconds` and `app_settings.broker_trade_reconciliation_evidence_max_age_seconds`; the Development evidence-age row was verified at `60`. The evidence-age setting uses the existing key/value table, so it adds no new column.
2. Run `pnpm run test:regression-gates`; all configured checks passed, including 134 Kotak tests, 15 broker-audit tests, 33 UI layout source tests, and the connected settings/dashboard test suites. Four optional database-backed auth tests were skipped by their documented opt-in flags.
3. The frontend typecheck and configured production build passed; the API bundle and `pnpm run typecheck:libs` passed. API-wide typecheck still reports existing unrelated errors in legacy files (including `app.ts`, Binance, auth, and other route handlers); no diagnostics were reported for the changed reconciliation/settings code.
4. The authenticated Settings page was not visually verified because the preview showed Sign In and no disposable SuperAdmin browser state was available. Do not bypass authentication to test it.
5. The Development API restarted successfully. Its normal startup performed read-only broker/Scrip Master checks for a saved profile named “Kotak Neo - Production”; SFeed authenticated through the relay, HSI attempted Current v3 authentication and disconnected, and no trade order was sent. No Production database write, Production migration, or publish occurred.

**Architecture Audit:** PASS
**Plan conformance:** PARTIAL — the user explicitly clarified that maximum evidence age must be a configurable, schema-backed Trade Execution setting with a 60-second default; this approved scope addition is recorded in the task completion drift reason.
**Architecture conformance:** MATCH
**Evidence:** Accepted Task #439 scope, current `replit.md`, `docs/architecture/algorithm-trading.md`, schema and reconciliation implementations, all configured regression gates, reconciliation tests, frontend typecheck/build, API bundle build, library typecheck, Development `app_settings` query, Development API startup logs, and `git diff --check`.
**Deviations:** The clarified maximum-evidence-age control extends the originally accepted settings scope; the user approved it in chat and the task completion drift reason records it. No other deviations.
**Unresolved blockers:** None for the approved implementation. Production schema/data changes and publishing remain for the user's release flow; authenticated browser verification remains unavailable without a disposable session state.

### [MILESTONE] Add timed recovery for unresolved strategy trades — verified 2026-12-28

**Task:** #442 — Resolve Uncertain Strategy Trades

**What changed:** Added the SuperAdmin-configurable 24/36/48/60/72-hour unresolved timeout (24-hour default), episode-aware timestamp/backfill logic, timeout alerting, and strategy-card recovery controls. A timeout releases only the affected entry hold and stops reconciliation for that episode; it never claims the broker is flat, closes a trade, changes deployment status, or sends an order.

**Key files:**
- `artifacts/api-server/src/broker-reconciliation-settings.ts`, `src/index.ts`, and `src/routes/admin-routes.ts` — define, seed, and authorize the `app_settings` timeout setting.
- `artifacts/api-server/src/storage.ts` — preserves unresolved episode timestamps and atomically records timeout status plus its audit event using existing schema-backed tables.
- `artifacts/api-server/src/trade-reconciliation.ts` — checks final reports before timeout, applies evidence precedence, alerts the exact profile owner, and records a Process Flow warning linked by durable trade ID rather than a possibly-retained webhook payload.
- `artifacts/api-server/src/routes/broker-routes.ts` — routes strategy-card Resolve through the exact-profile read-only reconciler and returns explicit outcomes.
- `artifacts/mentors-world/src/pages/settings.tsx`, `src/components/broker-linking.tsx`, `src/components/trade-recovery-panel.tsx`, and `src/shared/schema.ts` — expose the setting, unresolved/timeout statuses, owner-only Resolve action, and delivery state.
- `artifacts/api-server/tests/`, `artifacts/mentors-world/tests/layout-regressions.test.mjs`, and `artifacts/api-server/package.json` — cover timeout rules, evidence precedence, profile ownership, no-order behavior, settings authorization, and UI contracts.
- `docs/architecture/algorithm-trading.md` — documents timeout semantics and recovery boundaries. No new database column was needed; the existing `app_settings`, `strategy_trades`, and reconciliation-event schema is reused.

**How it works:** The timer starts at the first persisted unresolved event for the current episode and is not reset by retries. Legacy rows use the current episode event, then the trade's creation/execution timestamp, and only use first observation if those are absent. At expiry, the normal read-only reports run first; any supported evidence wins. If uncertainty remains, the row becomes `auto_resolved_timeout`, its entry hold is released, the exact profile owner is warned that exposure may remain, and that episode is excluded from later automated checks. The Strategy-card Resolve button instead requests fresh broker reports and does not submit or replay orders.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:reconciliation` (47 passing tests), `pnpm --filter @workspace/mentors-world run test:ui-layout`, frontend typecheck, and `pnpm run test:regression-gates` (all configured checks passed; optional authenticated browser tests were skipped because no disposable session state was available).
2. `pnpm run typecheck:libs` passes. API-wide typecheck still reports repository legacy diagnostics (including existing route return-path errors); no new reconciliation/storage/settings type errors were reported.
3. In Development Process Flow, confirm timeout warnings retain `tradeId` and do not fail when an old trade references a webhook payload that has since expired. The recent Development logs showed that foreign-key failure before the fix; the regression test now verifies the reconciliation warning omits that stale link.
4. The API bundle rebuilt and the Development workflow restarted successfully. Startup used the saved broker profile named “Kotak Neo - Production” for read-only Scrip Master/SFeed checks; HSI disconnected, and no order was placed. No Production database write or publish occurred.
5. The signed-in Strategy and SuperAdmin Settings screens were not visually verified because the preview rendered Sign In and no disposable authenticated browser state was available.

**Architecture Audit:** PASS
**Plan conformance:** MATCH
**Architecture conformance:** MATCH
**Evidence:** Accepted Task #442 requirements; current `replit.md` and `docs/architecture/algorithm-trading.md`; reviewed source/schema diff; 47 focused reconciliation tests; UI layout suite and frontend typecheck; all configured regression gates; `pnpm run typecheck:libs`; successful API build/restart; and `git diff --check`.
**Deviations:** None. Existing schema-backed storage was reused; no Production data, broker order, protected Current v3 invariant, or publication was changed.
**Unresolved blockers:** None for the task scope. Authenticated visual browser verification remains unavailable without a disposable session state; API-wide typecheck retains the documented legacy diagnostics.

### [MILESTONE] Show the unresolved timeout deadline in both recovery views — verified 2026-12-28

**Task:** #445 — Show unresolved timeout deadline

**What changed:** Broker Linking strategy details and Dashboard Live Trades now show each unresolved episode's start, active timeout duration, exact IST deadline, and remaining time. When the deadline passes before the server persists its timeout transition, the UI keeps the trade visibly unresolved and states that the entry hold remains active.

**Key files:**
- `artifacts/api-server/src/trade-reconciliation.ts` — shares the episode-start fallback and deadline calculation while keeping display reads read-only; only the reconciliation runtime persists a first-observation timestamp.
- `artifacts/api-server/src/routes/broker-routes.ts` — adds profile-scoped server-computed timeout metadata to the existing Live Trades response; a metadata failure does not fabricate a deadline or hide Live Trades.
- `artifacts/mentors-world/src/components/unresolved-timeout-display.tsx` — formats server deadline data in IST and updates the countdown locally without broker requests or per-second polling.
- `artifacts/mentors-world/src/components/broker-linking.tsx`, `src/components/trade-recovery-panel.tsx`, and `src/pages/dashboard.tsx` — pass the same timeout metadata into both requested recovery surfaces.
- `artifacts/api-server/tests/dashboard-live-trades.test.ts` and `artifacts/api-server/tests/trade-reconciliation-service.test.ts` — cover server deadline data, profile isolation, setting failures, timestamp fallback, and no timer mutation from a display read.
- `artifacts/mentors-world/tests/unresolved-timeout-display.test.ts` and `artifacts/mentors-world/tests/layout-regressions.test.mjs` — cover countdown/pending behavior and both UI integrations.
- `artifacts/api-server/package.json` and `artifacts/mentors-world/package.json` — include the new focused tests in the existing test commands.

**How it works:** The API reads the saved timeout setting on the existing profile-authorized Live Trades request and uses the same persisted episode marker, event-history, creation-time, and execution-time fallback as reconciliation. A dashboard read never starts an episode timer; when no reliable start or setting is available, the UI says the deadline is unavailable and keeps the hold message. The browser countdown uses the server timestamp and monotonic local elapsed time. It never changes trade status; only the server's persisted timeout transition can change the visible state.

**Diagnostic — if this breaks, check:**
1. Run `pnpm --filter @workspace/api-server run test:dashboard` (12 passing) and `pnpm --filter @workspace/api-server run test:reconciliation` (49 passing).
2. Run `pnpm --filter @workspace/mentors-world run test:ui-layout` and `pnpm --filter @workspace/mentors-world run typecheck`; all UI checks and typecheck passed. The optional authenticated browser checks were skipped because no disposable signed-in session state was available.
3. Run `PORT=18772 BASE_PATH=/ pnpm --filter @workspace/mentors-world run build`; the production frontend build passed. The API workflow also rebuilt and restarted successfully.
4. API-wide typecheck still reports 98 legacy diagnostics in existing code; none point to the changed timeout helper, live-trades handler, or added API tests.
5. The Development API restart ran its existing read-only startup checks for the configured profile labeled “Kotak Neo - Production”; no order was sent and no Production data was changed. No publish occurred.

**Architecture Audit:** PASS
**Plan conformance:** MATCH
**Architecture conformance:** MATCH
**Evidence:** Accepted Task #445; reread `replit.md` and `docs/architecture/algorithm-trading.md` sections 5-7; reviewed the complete task diff; 12 Dashboard tests, 49 reconciliation tests, UI layout/countdown tests, frontend typecheck/build, successful Development API rebuild/restart, and `git diff --check`.
**Deviations:** None. The existing schema-backed timeout setting and episode records were reused; no schema, lifecycle, order, adapter, or Production behavior changed.
**Unresolved blockers:** None for the task scope. Signed-in visual verification was unavailable without a disposable session; API-wide typecheck retains the documented legacy diagnostics.
