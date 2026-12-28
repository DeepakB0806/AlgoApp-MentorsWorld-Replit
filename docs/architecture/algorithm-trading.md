# Algorithm Trading Architecture

**Status:** source-backed reference, checked 2026-12-24 (Asia/Kolkata).  
**Purpose:** give Agent Tasks a shared, current map of the MentorsWorld signal-to-order lifecycle. Read this guide together with the relevant source code, the accepted task plan, and `replit.md`. This guide does not authorize runtime, schema, strategy, or Production changes.

## Evidence labels

- **User-mandated architecture** — a platform rule explicitly set by the user. It is a target even when current code does not conform.
- **Code-verified behavior** — behavior confirmed in the checked-in implementation as of the date above.
- **Kotak protocol** — behavior documented by Kotak. Broker capabilities do not automatically become platform policy.
- **Gap / unresolved** — a conflict, unverified broker meaning, or known limitation that a task must not silently describe as solved.

When an approved change alters a documented boundary, update this reference in the same task. Do not replace evidence with a milestone summary or infer architecture from a UI label alone.

## System and data boundaries

| Concern | Source of truth | Persisted data / runtime data |
|---|---|---|
| Incoming signal | TradingView webhook payload | `webhook_data` stores the normalized signal, raw payload, processing status, and timestamps. If this write fails, the route can still proceed with an in-memory stub; that execution will not have the normal durable signal record. |
| Signal-to-action mapping | `strategy_configs.action_mapper` and the webhook's linked strategy configurations | The mapper resolves `ENTRY`, `EXIT`, or `HOLD` and a target block. One webhook may resolve to multiple actions. |
| Plan and legs | `strategy_plans` plus `trade_params` JSON | Plan identity, deployment state, broker profile, rank, capital estimates, and lifecycle flags are columns. Legs, time logic, and per-block `productMode`/`priceMode` are in `trade_params`. The schema currently permits `priceMode: "LMT" | "MKT"`. |
| Contract metadata | Kotak Scrip Master files and instrument/index settings | Contract/token caches are runtime/file-backed. `index_margin_settings` is the primary source for expiry day, lot size, strike interval, and expiry uplift; instrument configuration remains a fallback in some paths. |
| Broker profile and session | `broker_configs` | Profile, API version, environment, session data, Kotak REST base URL, and native feed URL. Secrets must not be copied into architecture docs or logs. |
| Execution configuration | `app_settings` key/value rows and broker endpoint/header/exchange configuration | Buffer, retry, delay, and execution routing settings. The Trade Execution settings UI reads and saves these values. |
| Trade lifecycle | `strategy_trades` | Order ID, requested/filled quantities, order and product types, status, prices, P&L, signal link, and exit details. A local row is not a broker-side position statement. |
| Basket/order correlation | `strategy_execution_baskets`, `strategy_order_attempts` | Internal immutable Basket Ref and Order Ref, broker profile, plan, trade chain, contract, attempt sequence, and provider Order ID stored separately. Internal references never go in broker payloads. |
| Broker reconciliation and recovery | `strategy_trade_reconciliation_events` | Provider/version snapshot, exact profile, normalized Order Book/Trade Book/POS evidence, resolution reason, retry/notification status, and append-only manual-review provenance. Raw broker payloads are not stored. |
| Execution diagnostics | `process_flow_logs` | Process Flow rows can link a signal, trade, and order and include stage, action, message, and timestamp. |
| Live market data | Kotak SFeed and in-memory caches | Index and option tick caches are scoped by broker profile; they are not durable fill records. |

Useful source references: [schema](../../lib/db/src/schema/schema.ts), [webhook route](../../artifacts/api-server/src/routes/webhook-routes.ts), [Current v3 Trade Execution](../../artifacts/api-server/src/te-kotak-neo-v3.ts), [trade reconciliation](../../artifacts/api-server/src/trade-reconciliation.ts), [reconciliation adapter](../../artifacts/api-server/src/broker-reconciliation-adapters.ts), [Scrip Master](../../artifacts/api-server/src/smc-kotak-neo-v3.ts), and [Trade Execution settings](../../artifacts/mentors-world/src/pages/settings.tsx).

### Kotak API version boundary

**Code-verified behavior:** `broker_configs.api_version` stores the provider-specific compatibility version. New profiles use an explicit provider registry choice; the previous provider-blind `v3_current` schema default is removed. Existing Kotak runtime paths still normalize a missing/unknown saved version to Legacy v2 for backward compatibility, so do not silently rewrite a saved profile's version. Reconciliation is stricter: it requires an exact supported provider/version adapter and leaves unsupported versions unresolved rather than falling through to another adapter. The current reconciliation adapter is Kotak Neo `v3_current` only; archived Legacy v2 is not reactivated for reconciliation. Every future active provider/API adapter must pass the shared reconciliation conformance contract before activation. See the [version adapter](../../artifacts/api-server/src/kotak-api-adapter.ts), [provider version registry](../../artifacts/api-server/src/broker-api-version-registry.ts), [Current v3 HSI](../../artifacts/api-server/src/hsi-kotak-neo-v4.ts), and [Legacy v2 HSI](../../artifacts/api-server/src/hsi-kotak-neo-v3.ts).

**Scope distinction:** Binance connectivity and portfolio-read routes exist, but the strategy order executor does not submit strategy orders through Binance. This task therefore enables broker reconciliation for the active Kotak Current v3 strategy-order path and defines the adapter gate for a future strategy-enabled broker; it does not claim Binance strategy-order reconciliation is active.

## Signal-to-order lifecycle

### 1. Receive and persist the signal

**Code-verified behavior:** `POST /api/webhook/:id` validates the webhook and optional secret, normalizes supported payload fields, and attempts to create a `webhook_data` row with `processStatus = pending` before trade processing. It resolves linked strategy configurations and their action mappers. After execution, it records the summarized outcome and writes linked failure-audit Process Flow rows. The normal webhook log and trigger-counter update run after the response on a non-blocking path.

**Operational distinction:** a successful HTTP response means the webhook handler processed the request. It does not by itself mean Kotak accepted an order, filled it, or closed a position. The response's `executionOutcome`, related trade rows, and Process Flow entries provide progressively more specific evidence.

### 2. Resolve actions and eligible plans

**Code-verified behavior:** the action mapper can resolve multiple actions for a signal. Its dispatch sequence is `EXIT` actions first, followed by `ENTRY` actions; within entries, neutral legs run before uptrend and downtrend legs. This sequence and neutral-leg preservation are protected invariants in the trade executor.

The executor selects active/deployed plans linked to the strategy configuration, reloads a plan at point of execution to catch a deployment-state change, and routes work by broker profile/UCC. Entry plans are ranked within each UCC and checked against that profile's capital snapshot when an estimate exists. A missing or zero capital snapshot currently means the capital gate is not applied. Entry paths also check Auto Resume, active-day/time rules, configured expiry and EOD constraints, existing positions, and unresolved outcomes scoped to the affected strategy/profile.

Do not document a market-open calendar as an entry gate unless the actual execution path is verified to call it; a configured calendar elsewhere is not proof that this webhook path uses it.

### 3. Resolve the index anchor, option contract, and market-price base

These are separate lookups with separate meanings:

1. **Strike anchor for a dynamic option strike.** For Current v3 option entries that need a calculated strike, a profile-scoped SFeed index spot is accepted only when no more than 3,000 ms old. If missing or stale, the executor retries a Scrip Master parity/ATM strike lookup using the target expiry. The current defaults are 3 attempts and 50 ms between failed lookups; the first lookup is immediate. These settings resolve the strike anchor, not an option's execution price.
2. **Exact contract and token.** The executor calculates the target expiry and strike from the configured index interval and strike rule, then resolves the exact option type, expiry, strike, broker symbol, and token from the multi-expiry Scrip Master cache. It rejects expired contracts and scans a limited ±3-day expiry window when a holiday moves the actual expiry date. Do not look up an option token by searching with only the underlying ticker.
3. **LMT base price for the exact option.** The Current v3 LMT path checks, in order, a fresh exact option SFeed tick, the exact contract's current-day `pScripBasePrice` reference, then Kotak REST quote using the exact contract token. REST quote retry settings apply to that last lookup. The selected positive base price then enters the shared LMT buffer and tick-rounding calculation.

**Important source distinction:** `pScripBasePrice` is currently read from the exact contract row and used as a reference LMT base when the SFeed option tick is unavailable. The code labels it as a reference, not a live quote or fill. Kotak's current official Scrip Master guide describes downloadable instrument/token files and daily updates but does not define `pScripBasePrice` as a real-time quote. The field's broker meaning and suitability as a live market-price substitute remain **unresolved**; do not call it a live quote or broker-confirmed price.

**SFeed routing:** Current SFeed connects through the configured Bangalore relay only. The app reads the relay target and relay secret from app-managed Key Settings, opens a WebSocket to the relay's `/realtime` endpoint, and passes the Kotak WSS target in relay headers. The feed sends its native authentication frame, subscribes to needed index and exact-token symbols, decodes native binary ticks, and maintains profile-scoped in-memory caches with heartbeat/reconnect diagnostics. SFeed is separate from HSI: SFeed supplies market data; HSI supplies order/position lifecycle events.

### 4. Build and submit the basket

**User-mandated architecture:** algorithmic orders should use the platform's Basket + LMT model. When the resolved plan order type is `LMT`, every permitted base-price source must pass through the existing `Limit Order Buffer (Points)` calculation; do not create separate buffer math by source. The buffer is applied once, then the price is rounded to a ₹0.05 tick. BUY adds the buffer; SELL subtracts it, subject to the positive-price floor.

**Code-verified behavior:** the executor constructs a list of basket legs and submits them sequentially. A fresh session can seed neutral legs before directional legs; legs are ordered so BUY legs precede SELL legs. The app, not a broker-side atomic basket API, manages multi-leg sequencing, configured inter-order delay, margin-shortfall retries at a reduced lot multiplier, and rollback states.

Kotak's official API documents `POST <Base URL>/quick/order/rule/ms/place`, form-urlencoded content with a `jData` field containing URL-encoded JSON, and limit orders with caller-supplied positive price. Kotak documents market orders too. **Do not claim Kotak itself only accepts LMT.** The limit-only rule here is the user's platform requirement, not a claim about Kotak's API capabilities.

**Gap / unresolved:** the schema and strategy editor still permit `MKT`, and the runtime can submit it. Some square-off, manual close, and rollback paths also explicitly select `MKT`. This conflicts with the user's Basket + LMT target and is documentation-only here; this task does not change the schema, UI, order behavior, or Production configuration.

### 5. Confirm the broker outcome and persist trade state

**User-stated rule:** Kotak issues an order ID after accepting/placing the order. Treat that ID as evidence that an order was placed, not proof of a completed fill.

**Code-verified behavior:** after placement, Current v3 first waits up to 10 seconds for an HSI order confirmation or rejection callback. On timeout it polls REST order history using the configured fill retry count and delay, then checks the Trade Book as additional evidence on the last attempt. Recognized results include completed, partial, rejected, and cancelled states; unknown or conflicting lifecycle data stays unresolved instead of being treated as a fill. Every new submitted attempt receives an immutable internal Order Ref before dispatch, grouped under one Basket Ref; the returned broker Order ID is persisted separately.

The app records submitted order type and order ID separately from average fill price and filled quantity. An auth/session failure after placement can leave an accepted order unconfirmed; an unknown outcome becomes an unresolved trade and prevents a fresh entry only for the affected strategy/profile until evidence resolves it or the configured unresolved timeout expires. A configurable background monitor checks profiles with active exposure or unresolved attempts using their Order Book, Trade Book, and live Positions reports. It also runs an immediate check after uncertain entry/exit outcomes, an EXIT without confirmed close, and Square Off. If reports cannot establish the outcome, automated reconciliation must not infer that the position is flat.

The monitor reads `broker_trade_reconciliation_interval_seconds` from `app_settings` on each scheduler cycle (default 60 seconds; UI range 5–3600); saved changes do not require restart. This is separate from `plan-monitor.ts`, which schedules plan/time/expiry checks and does not fetch broker reconciliation reports. Each report carries its observation time; a report older than the configured `broker_trade_reconciliation_evidence_max_age_seconds` limit (default 60 seconds; UI range 1–3600), missing a valid timestamp, or dated in the future stays unresolved. Manual-review evidence is subject to the same saved maximum age. This is a data-validity ceiling, not the scheduler interval. Both settings are read from `app_settings` when used and saved changes do not require restart. A failure for one broker profile does not stop other profile checks. Unsupported provider/API versions stay unresolved and generate Process Flow evidence rather than silently switching adapters.

An unresolved episode starts at its first persisted `unresolved_since` timestamp; retries and repeated scheduler checks do not restart the clock. Legacy rows without that marker use the first unresolved event in the current event-history episode; if no such event exists, use the trade record's original creation/execution timestamp, and use first observation time only when all reliable timestamps are absent. SuperAdmins can choose `broker_trade_unresolved_auto_resolve_timeout_hours` (24/36/48/60/72, default 24) in Trade Execution. During the final hour, send the exact profile owner one deduplicated email reminder for that episode; the reminder does not alter the trade status, entry hold, or broker state. At the deadline, an available reconciliation adapter gets its normal final Order Book, Trade Book, and Positions check first; evidence-supported `open`, flat, rejected, or cancelled outcomes take precedence. If the row remains unresolved—or reports cannot be fetched—`auto_resolved_timeout` releases only that episode's new-entry hold and ends automated checks for that episode. It is an administrative timeout, not broker-flat or trade-closed evidence. It preserves the Order ID and all recorded fill, quantity, price, and P&L facts, sends no order request, and alerts the exact profile owner that broker exposure may still exist. New entries then depend on the ordinary active-plan and platform gates; known `open`, `partially_closed`, and `close_failed` records are never timed out. A later unresolved trade or closure episode starts a new timer.

The owner-only recovery actions are a fresh broker recheck or a manual evidence review. A manual review is stored as user-submitted evidence with actor and observed time; it is never represented as a live API result and cannot place, cancel, modify, or replay orders. A manually confirmed rejected/cancelled exit with matching signed exposure and no working order returns to the known-open `close_failed` lifecycle and its existing bounded exit retry path; it does not mark the strategy flat.

There is a separate, explicit app-side close path for a user who has already squared off the strategy outside AlgoApp: the Close confirmation requires the authenticated user to attest that all strategy positions were already squared off at the broker. AlgoApp then marks that plan's active/unresolved local trade rows `closed`, records the actor, timestamp, reason, retained broker Order ID, a Process Flow entry, and a reconciliation event with `resolution=closed` and report statuses `not_checked`. It does not call the broker, submit an order, infer a fill/exit price/quantity/P&L, or label the result broker-verified. The status transition and audit records are atomic, serialized against reconciliation for that profile, and terminal for that trade: closed rows are not reconciliation candidates and cannot re-enter the unresolved lifecycle. Re-deploying the plan later starts a new trade chain. Live Trades links the selected profile to Dashboard POS and opens Process Flow filtered to the strategy. Unresolved alerts include profile-scoped report state and notification delivery status; an email goes only to the assigned profile owner and is deduplicated per unresolved episode.

**Protocol mismatch to preserve as an open finding:** the current HSI callback code can also process a `trade` event carrying an order ID and price. The 2026-12-21 audit found that the reviewed official HSI guide documents fill evidence on `order` events but does not document that `trade` event shape. Keep this as a code/documentation mismatch until verified; do not silently treat undocumented HSI payloads as authoritative.

### 6. Exit, reversal, and risk monitoring

**Code-verified behavior:** an EXIT closes only its resolved directional block; neutral legs are preserved. A reversal closes the opposite directional block before opening the new basket. Current v3 attempts to recheck unresolved entry baskets before an EXIT that otherwise sees no open local trades. If a close cannot be safely priced, the session is missing, or the exact contract is unavailable, the row remains `close_failed`/unresolved until broker evidence resolves it or the authenticated user separately closes the strategy after confirming that the broker Square Off was already completed. That user-confirmed status is not a broker-confirmed close.

Open trades feed mark-to-market stop-loss/profit-target checks and trailing-stop monitoring. A failed exit can start the configured persistent exit/square-off retry path; the `max_close_retry_count` cap applies to both signal-driven persistent exit and Square Off retries, with `0` retaining its existing unlimited meaning. Persisted Order Ref attempt sequences restore retry counts after an API process restart, so a restart does not reset the configured cap. Margin rollback has its own retry and state machine. These are distinct from broker reconciliation checks, Scrip Master strike retries, REST quote retries, and HSI-to-order-history fill retries.

**Gap / unresolved:** several manual square-off and persistent rollback paths currently submit market orders. This is a concrete conflict with the user's limit-only platform target, not a statement that these paths satisfy it. The architecture guide does not authorize changing those paths.

## Price and outcome terms

| Term | Meaning | Evidence source |
|---|---|---|
| Signal/underlying price | Webhook input; may inform a spot/strike calculation | `webhook_data` and mapper-specific plan context |
| Strike anchor | SFeed index spot or Scrip Master parity/ATM fallback | Runtime market-data/Scrip Master path |
| Option quote/reference base | Exact option SFeed LTP, exact Scrip Master `pScripBasePrice` reference, or exact-token REST LTP | Runtime LMT base resolver; source is logged |
| Submitted LMT price | Resolved base plus/minus the configured buffer, rounded to the tick | Order request and Process Flow message |
| Order ID | Broker accepted/placed an order request | Kotak placement response |
| Fill price/quantity | Broker-reported execution evidence | HSI or reconciled order history/Trade Book |
| Local trade status | App's current recorded state | `strategy_trades`; not a replacement for the broker book |

Never label the signal price, strike anchor, Scrip Master reference, or submitted LMT price as the actual fill.

## Trade Execution settings map

These are stored as key/value rows in `app_settings`; they are not new columns in `strategy_plans`.

| Settings UI | Key(s) | Controls |
|---|---|---|
| Limit Order Buffer (Points) | `limit_order_buffer_points` | Shared LMT buffer used after selecting a valid base price |
| Scrip Master Fallback Retry Attempts / Delay | `scrip_master_fallback_retry_count`, `scrip_master_fallback_retry_delay_ms` | Repeated local Scrip Master parity/ATM strike-anchor lookups after SFeed index spot is stale or absent |
| REST Market Quote Retry Attempts / Delay | `market_quote_rest_retry_count`, `market_quote_rest_retry_delay_ms` | Exact-option REST LTP lookup used after the prior exact-option sources do not return a usable base |
| Fill Price REST Retry Attempts / Delay | `fill_price_rest_retry_count`, `fill_price_rest_retry_delay_ms` | Order-history polling after HSI does not confirm an order |
| Broker Trade Reconciliation Interval | `broker_trade_reconciliation_interval_seconds` | Per-profile Order Book, Trade Book, and live Positions check while active exposure or unresolved records exist; default 60 seconds |
| Maximum Broker Evidence Age | `broker_trade_reconciliation_evidence_max_age_seconds` | Maximum age accepted for Order Book, Trade Book, Positions, and manual-review evidence; default 60 seconds |
| Unresolved Trade Auto-Resolve Timeout | `broker_trade_unresolved_auto_resolve_timeout_hours` | SuperAdmin-selected 24/36/48/60/72-hour episode timer; default 24; releases only the entry hold and does not prove broker-flat |
| Order Execution Delay | `order_execution_delay_ms` | Delay between sequential basket legs |
| Margin Shortfall Retries | `margin_shortfall_retry_count` | Whole-basket retry with reduced lot multiplier |
| Exit / rollback retries | `squareoff_retry_interval_ms`, `max_close_retry_count`, `rollback_api_retry_count` | Persistent failed-close or rollback handling; not market-data retries |

Read the relevant settings and validation code before asserting that a value is a default, live, profile-scoped, or restart-dependent. Do not conflate three independent retry families: Scrip Master strike resolution, REST quote acquisition, and fill confirmation.

## Process Flow diagnosis

Use the persisted webhook, its linked trade rows, broker-error events, and Process Flow entries together:

1. Confirm whether the signal row was written and whether `processStatus` reached a terminal outcome.
2. Read `resolvedAction`, `blockType`, and `failureStage`; distinguish a preflight hold from an order request or order confirmation failure.
3. Check whether an order ID exists. If it does, treat the order as placed but do not infer a fill.
4. Compare requested quantity, recorded filled quantity, status, average price, rejection reason, and broker report evidence.
5. For an EXIT, verify that an exit order ID and confirmed lifecycle exist before calling a local row broker-confirmed closed.
6. If the logs do not establish fill/position state, keep automated reconciliation unresolved. The only local override is the explicit strategy Close confirmation after the user states that all positions were already squared off externally; record it as user-attested, not broker-verified, without changing fill or P&L facts.
7. If the row is `auto_resolved_timeout`, treat it only as an expired administrative hold. Check its timeout reconciliation event and owner-alert delivery status; do not interpret it as broker-flat, closed, or a verified exit.

The standard Process Flow helper keeps a bounded 500-entry in-memory buffer and writes to PostgreSQL asynchronously. The webhook route separately awaits persistence of its immediate failure audit. A missing standard PFL row is therefore not proof that no processing occurred; inspect the webhook and trade records too.

## Official references and checked project audit

Current public Kotak references checked on 2026-12-24 (Asia/Kolkata):

- [Place Order API](https://github.com/Kotak-Neo/Kotak-Neo/blob/main/docs/trading-apis.md) — request shape, headers, LMT/MKT order types, and caller-supplied limit price.
- [Market Data WebSocket guide](https://github.com/Kotak-Neo/Kotak-Neo/blob/main/docs/market-data-apis/websocket.md) — native SFeed authentication, subscriptions, binary data, and reconnect behavior.
- [Scrip Master / instruments guide](https://github.com/Kotak-Neo/Kotak-Neo/blob/main/docs/market-data-apis/instruments.md) — instrument/token master files; it does not define `pScripBasePrice` as a live quote.
- [Kotak v3 pipeline audit (2026-12-21)](../audits/kotak-v3-trade-pipeline-audit-2026-12-21.md) — evidence-labeled Production incident analysis; use it for that date's findings, not as a substitute for current code or current Production state.

Relevant implementation boundaries: [Execution Layer and relay dispatch](../../artifacts/api-server/src/el-kotak-neo-v3.ts), [Current v3 profile adapter](../../artifacts/api-server/src/kotak-api-adapter.ts), [native SFeed and relay connection](../../artifacts/api-server/src/kotak-native-feed.ts), [LMT price resolution](../../artifacts/api-server/src/kotak-market-price.ts), [order reconciliation](../../artifacts/api-server/src/kotak-order-reconciliation.ts), and [Process Flow persistence](../../artifacts/api-server/src/process-flow-log.ts).

## Reconciliation implementation boundary

The implemented reconciliation contract is active for Kotak Neo Current v3 only; no legacy archived API has been reactivated and no future broker adapter has been implemented speculatively. The shared adapter interface and conformance tests define the gate future supported adapters must pass. The existing Basket + LMT limitation described above remains independent: this reconciliation work does not change the schema's MKT option, order payloads, basket order sequencing, margin retry policy, or rollback transitions. Production data, configuration, and orders are not changed by this implementation; the new schema reaches Production only through the user's normal publish flow.
