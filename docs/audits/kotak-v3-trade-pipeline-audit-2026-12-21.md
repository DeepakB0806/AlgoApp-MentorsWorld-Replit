# Kotak Neo Current v3 Production Trade Pipeline Audit

**Production data snapshot:** 2026-12-21 15:36:52 Asia/Kolkata  
**Source review completed:** 2026-12-21 15:42:23 Asia/Kolkata  
**Scope:** Kotak Current v3 Production, from persisted webhook records through order confirmation and exit handling  
**Result:** The December 21 sequence is traceable from retained records. The historical Current v3 cutover and independently broker-confirmed closure totals cannot be established from the available schema and retained data.

## Executive summary

- The Production endpoint catalog currently configures both `place_order` and `order_history` as POST requests with `application/x-www-form-urlencoded` and `jdata_urlencoded`. The configured request envelope matches Kotak's documented URL-encoded `jData` format; the JSON envelope is not the supported explanation for the December 21 unresolved outcome.
- At 13:57:32 IST, Kotak returned an order identifier and the app persisted one `unresolved` trade with requested quantity 65, recorded quantity 0, and entry price 0. The app's order-history classifier then reported an unrecognized lifecycle status. The actual fill and broker position remain unknown from this audit.
- At 14:29:06 IST, the app blocked the next entry because that earlier order remained unresolved. The Process Flow record has no new order or trade identifier, consistent with no second order being sent. Its `order_confirmation` stage is misleading: this event was an entry guard, not a new order confirmation attempt.
- At 14:05:15 and 14:33:05 IST, the EXIT signals were intentionally held as “Awaiting clean entry.” No exit order or trade identifier was recorded. The current exit guard can hold when the plan is awaiting a clean entry and there are no locally open trades, while unresolved trades are excluded from the open-trade query.
- Current v3 HSI also has a confirmation path that treats a `trade` or `position` event carrying an order ID and positive `ltp`/`lp` as a fill. The official HSI guide documents fill evidence on `order` events using `ordSt`, `fldQty`, and `avgPrc`; it does not document a `trade` message type, and its `position` fields do not include an order ID or order status. This is a confirmed source/code mismatch; whether it produced any historical trade row is unknown.
- A code path can mark a trade `closed` without submitting or confirming an exit order when the Kotak session is unavailable. Separate “force closed” paths for a missing contract token or failed quote are intentional behavior introduced by the earlier expired-contract task, but they also do not prove broker-side closure. Therefore, the 197 locally `closed` rows below cannot be treated as 197 independently broker-confirmed closures.
- The execution path waits for HSI/REST fill confirmation before persisting an accepted order ID as a trade row. A process crash in that interval can leave the webhook pending; startup recovery can replay recent pending signals without first checking for an already accepted order. This is a code-level risk, not an incident proven in the December 21 records.
- No application, schema, configuration, Production data, plans, orders, or broker sessions were changed. No live Kotak request or manual broker-book check was made.

## Scope, method, and confidence

Production checks used read-only `SELECT` queries after database authorization was restored. The queries emitted only aggregate counts, timestamps, status fields, and masked-presence indicators; they did not read credentials, raw webhook payloads, full UCCs, complete order identifiers, or private IP settings. Source review covered the webhook route and startup recovery, Current v3 trade execution, the shared Kotak execution layer, HSI/SFeed separation, order reconciliation, Process Flow persistence, retention, and risk monitors.

Finding labels:

- **Confirmed** — directly shown by Production aggregate rows or current source control flow.
- **Likely** — supported by available evidence, but the underlying response or state was not retained.
- **Unknown** — the available records cannot establish the outcome.

This is a read-only self-audit against the accepted task plan, not an independent review by a second agent.

## Production window and version boundary

### What the records establish

| Evidence | Production result | Limit |
|---|---:|---|
| Current broker profiles | 1 unarchived `v3_current` Production profile; 1 archived UAT profile | No current `v2_legacy` Production profile is present |
| Profile timestamps | Production profile created 2026-01-22; last updated 2026-12-21 | `api_version` is a mutable current value, not a version-at-event history |
| Plans attached to the current profile | 3; 2 currently `closed`, 1 currently `paused` | Current deployment status does not reconstruct status at an earlier signal |
| Strategy configurations and webhook IDs currently linked to that profile | 2 and 2 | These are current relationships; historic linkage changes are not recorded here |
| Earliest retained webhook-log row for the currently linked webhook IDs | 2026-01-27 | Webhook log rows are ingress records, not trade outcomes or proof those routes used Current v3 at that time |
| Trade rows currently joined through the profile's plans | 197 `closed` rows from 2026-03-13 through 2026-05-20; 1 `unresolved` row on 2026-12-21 | `strategy_trades` does not snapshot the API version used when the order was placed |
| Process Flow rows currently joined through the profile's plans | 2026-11-26 through 2026-12-21 | Process Flow retention is 30 days |

The current `broker_configs.api_version` value cannot establish the historic version of an earlier order. The version selector and persisted API profile were introduced in the code milestone verified 2026-09-18; the isolated Current v3 HSI gateway was verified 2026-09-21. Those are code milestone dates, not proof of a Production deployment or broker-profile cutover. The profile row predates the version selector and has no append-only version history. Consequently:

1. The exact Current v3 Production cutover is **unknown**.
2. The 197 March–May rows are attached to a profile that is `v3_current` now, but the records do not prove whether those orders ran under Legacy v2 or Current v3 at execution time.
3. The user's report that Legacy v2 executed successfully remains the comparison baseline; the current Production database does not contain historical v2 profile snapshots to independently verify it.
4. The report uses the retained data window stated above and does not claim a complete post-cutover history.

## Evidence-based Production counts

### Webhooks and trades

| Data set | Count | Meaning and limitation |
|---|---:|---|
| `webhook_logs` with `success` status | 772 rows across 2 currently linked webhook IDs | Endpoint/request handling success only; not a trade, order, or fill success count |
| `webhook_logs` with `failed` / `skipped` / `unresolved` status | 3 / 6 / 2 rows | Same current webhook links; historical route-to-version mapping is not stored |
| Retained `webhook_data` rows for the currently linked IDs | 5 failed, 6 skipped, 2 unresolved; no success rows in this retained cohort | This is not a full-history denominator; the table retains 90 days |
| `strategy_trades` currently joined to the Production profile | 198 rows: 197 `closed`, 1 `unresolved` | The join follows the plan's current broker-profile relationship, not an immutable version snapshot |
| Order identifiers on those trade rows | 198 rows have an identifier; 198 distinct within the queried cohort | An identifier proves placement/acceptance for this audit, not a fill |
| Locally closed rows with positive recorded quantity | 197 | App-recorded quantity, not an independent Kotak fill report |
| Locally closed rows with positive recorded entry price | 195 | Two have no positive entry price |
| Locally closed rows with exit timestamp and positive local exit price | 197 | No exit-order identifier or broker-confirmed exit lifecycle is stored on these rows |
| Closed rows with a `webhook_data_id` / a matching retained `webhook_data` row | 187 / 0 | Ten closed rows have no signal link; the other 187 links no longer resolve to retained webhook data |
| Unresolved row | 1; requested quantity 65, recorded quantity 0, entry price 0 | The retained webhook row matches; actual broker fill/position is unknown |

No `rejected_order`, `cancelled`, `open`, or `close_failed` strategy-trade rows appeared in this current-profile join. That is not a historical rejection or fill rate: the profile version is mutable, event retention differs by table, and locally closed rows are not equivalent to broker-confirmed closures.

### Process Flow and broker errors

The retained Process Flow cohort contains:

| Process Flow action | Rows | Correlation/evidence |
|---|---:|---|
| `failure_audit_failed` | 4 | All have a webhook-data link; none has a trade or order link |
| `failure_audit_skipped` | 6 | All have a webhook-data link; none has a trade or order link |
| `failure_audit_unresolved` | 2 | Both have a webhook-data link; one has a trade and order link |
| Generic `error` | 5 | No webhook, trade, or order link |
| `held` | 22 | No webhook, trade, or order link |
| `info` | 71 | No webhook, trade, or order link |
| `stop_retry_unresolved` | 1 | No webhook, trade, or order link |
| `system_halt` | 4 | No webhook, trade, or order link |

These are log rows, not deduplicated signal counts. The awaited failure-audit records correlate the failed/skipped/unresolved outcomes better than standard Process Flow events. Standard `logPFL` calls write to PostgreSQL asynchronously and do not include the signal/trade/order link fields in this cohort; the in-memory buffer is capped at 500 rows.

| Broker error evidence | Count and date range | What it establishes |
|---|---|---|
| REST `place_order`, HTTP 401, Kotak status `Not_Ok` | 4 rows, 2026-12-17 to 2026-12-18 | An authorization-class response occurred; the sanitized audit does not expose a Kotak code or raw response, so it does not establish why |
| REST `order_history`, unresolved reconciliation | 1 row, 2026-12-21 | The order outcome remained unresolved; no HTTP or Kotak response status was captured for this event |
| HSI cancelled events marked informational | 4 rows, 2026-12-08 to 2026-12-17 | HSI event records; not evidence of a successful entry or exit |

The active database error-routing settings contain 5 `system_halt` and 15 `terminal_close` rules. All use broad `operation_scope=any` and `source_scope=either`, and none has a populated `kotak_code`. This means there is no explicit code-keyed rule in the active set; it does not prove the text patterns do not match an observed message. The exact raw Kotak code/message was intentionally not exported.

## December 21 incident trace

Times below are Asia/Kolkata. Presence flags came from the corresponding Process Flow row; no full identifiers are reproduced.

| Time | Persisted evidence | Conclusion |
|---|---|---|
| 12:19:06 | Two `held` ENTRY rows and two `failure_audit_failed` preflight rows for the neutral/downtrend blocks; no order or trade identifier | No order was recorded as submitted. The incident context attributes the hold to SFeed heartbeat timeout; no live SFeed check was run during this audit. |
| 13:57:32 | `failure_audit_unresolved`, `ENTRY`, `order_confirmation`; order and trade identifiers present. The trade row requests 65, records quantity 0 and entry price 0. One `order_history` broker-error event remains unresolved. | The app received an order identifier, but did not confirm a fill. Actual order lifecycle and position remain unknown. |
| 14:05:15 | `failure_audit_skipped`, `EXIT`, `intentional_hold`; no order or trade identifier | No exit order was sent. The source has a guard that returns “Awaiting clean entry” when the plan is in that state and the local open-trade list is empty. |
| 14:29:06 | `failure_audit_unresolved`, `ENTRY`, `order_confirmation`; no order or trade identifier | The app blocked a new entry because the earlier order remained unresolved. No second order was sent. The `order_confirmation` label is inaccurate for this guard event. |
| 14:33:05 | `failure_audit_skipped`, `EXIT`, `intentional_hold`; no order or trade identifier | Same local hold as 14:05; no exit order was sent. |

The `14:29` stage label follows the current `inferTradeFailureStage` rule: any result whose message/status contains “unresolved” maps to `order_confirmation`. The rule does not distinguish an actual order-history confirmation failure from an entry blocked by an earlier unresolved order.

## Pipeline map and code findings

### Signal persistence and recovery

- The webhook route writes `webhook_data` before attempting trade processing. If that write fails, it creates an in-memory stub and can still continue with trade processing; such an attempt would be outside this persisted-row audit.
- The normal route records summarized outcomes and awaits failure-audit persistence. Standard Process Flow rows use asynchronous DB writes.
- Startup recovery selects unprocessed `pending` webhook rows received within 90 seconds and re-runs their linked strategy configurations. The recovery loop does not use a durable per-signal execution lock or first query for an accepted broker order.
- **Confirmed code risk, not observed in the December 21 case:** `executeLegBasket` receives the broker order ID, then waits for HSI/REST confirmation before creating the `strategy_trades` row. A process crash in this interval can leave the webhook pending with no durable order ID. A restart inside the recovery window can replay the signal and potentially submit another order.

### Entry gates, market data, and order submission

- Current v3 checks plan eligibility and Auto Resume, then evaluates the Kotak native-feed status. If SFeed is absent or critical, a fresh REST quote can serve as a fallback; otherwise the entry is held. The 12:19 records contain no order identifiers.
- SFeed is the native market-data WebSocket path and is separate from HSI. The source connects SFeed directly to its configured Kotak feed URL; it does not use the Bangalore REST relay.
- HSI carries order/position events and is version-routed: Current v3 uses the isolated v4-suffixed HSI gateway; Legacy v2 retains its separate gateway.
- REST execution uses the database-configured Execution Layer and relay dispatch. Production's active `place_order` and `order_history` rows use URL-encoded `jData` with `application/x-www-form-urlencoded`, matching the documented envelope. The audit did not read header values, session credentials, or relay IP settings.
- Fill confirmation uses HSI first, then REST order history and Trade Book evidence. The order-history normalizer accepts a finite list of lifecycle labels; an unrecognized label returns `UNKNOWN` instead of assuming success or zero fill. That conservative behavior matches the order-ID safety rule.
- **Confirmed source/code mismatch; historical impact unknown:** Current v3 HSI handles documented `order` messages with `ordSt="complete"` and positive `avgPrc`. It also handles `trade` and `position` messages by passing `data.ltp ?? data.lp` to the order-confirm callback whenever `nOrdNo` is present, without checking `ordSt`. The callback returns `COMPLETED` for any positive value and supplies no filled quantity; the order path's default quantity is the full requested quantity. Current Kotak documentation describes `ordSt`, `fldQty`, and `avgPrc` on `order` messages, and position messages have aggregate buy/sell quantities and amounts but no documented `nOrdNo`, `ordSt`, `avgPrc`, or `ltp`/`lp`. The retained Production records queried for this audit do not include raw HSI frames or a confirmation-source marker, so they cannot show whether this path handled any historical row. Treat this as a risk requiring protocol validation, not proof that a specific fill was false.
- Confirmed partial fills are represented separately by the current code, but no partial-terminal trade row was found in this current-profile join. The records are insufficient to establish a historical partial-fill rate.

### Unresolved orders, exits, and position monitoring

- Current entry guards query `unresolved`/`pending_basket` rows and block another entry for that plan. The 14:29 event is consistent with this protection.
- EXIT handling can proceed past the unresolved-entry guard, but it acts on local open trades. The “Awaiting clean entry” guard can return an intentional hold when no local open trade exists. Because `getUnclosedTradesByPlan` returns only `open` and `close_failed`, an `unresolved` order is not included in the MTM/plan-monitor/square-off trade set until reconciliation promotes it.
- **Confirmed high-impact code path:** `closeTrade` submits a Kotak close only inside a connected-session branch. If the profile is disconnected or lacks the required session values, execution skips that branch and reaches the later unconditional local update to `status="closed"`. That update is not evidence that an exit order was submitted or filled.
- **Confirmed intentional special cases:** if the option token is missing or an LMT quote request fails, `closeTrade` writes `status="closed"` and logs `force_closed` without a broker close order. This behavior was explicitly introduced by the expired-contract task to avoid endless retry loops. It is a local retirement policy, not proof that Kotak is flat; it must not be counted as confirmed broker closure.
- The error-routing module itself does not mark broker positions closed. For an exit API failure it keeps the trade `close_failed`/unresolved. The disconnected-session fallthrough and the two special local-retirement branches occur outside that API-error route.
- `strategy_trades` stores the entry order ID and local exit fields, but has no dedicated exit-order ID or durable successful exit lifecycle. Consequently, the 197 local `closed` rows cannot be independently reconciled to 197 Kotak exit fills from current records.

### Capital and risk gates

- The Current v3 entry code reads available funds from broker capital snapshots.
- **Confirmed code behavior:** a missing or zero snapshot is converted to `Infinity`, which means “no capital gate,” rather than a fail-closed hold. No retained Production evidence ties this behavior to the December 21 incidents.
- Risk monitors use open/unclosed local trade queries. An unresolved order that may have filled is not automatically managed by those queries; the documented recovery/recheck process must first establish its state.

## Legacy v2 comparison

The project records that the Current v3 profile selector was added in the 2026-09-18 code milestone and that Current v3 HSI was isolated in a separate gateway in the 2026-09-21 milestone. The current REST execution layer is shared behind the version adapter; Current v3 adds its version-specific validation, while HSI lifecycle/session state is separated.

The user's report that Legacy v2 traded successfully is useful evidence that the earlier v2 path worked at that time. It does **not** prove that the current v3 profile/session, version-specific validation, SFeed state, HSI callbacks, current order-history classifier, current field mapping, or exit/closure path is working. Because the Production database has no v2 profile snapshot or API-version-at-trade field, the earlier 197 trade rows cannot be reliably assigned to either version.

## Kotak references and network limits

Broker-reference preflight recorded at **2026-12-21T15:14:06+05:30**, with an official-source refresh at **2026-12-21T15:42:23+05:30**:

- Official Kotak documentation repository head: `de7da0e651fb724e98bd7ad8b2fb12666016b7d7`, committed 2026-12-11.
- Official Kotak Python SDK: `main`, commit `44c7ac982adf7cbf6f05cbe207326735581207b5`, latest commit 2026-12-21 05:56:38 UTC.
- User mirror: `main`, commit `da49c8e2bf996093738d3065b785117c9dedb31c`, latest commit 2026-12-03 14:11:06 UTC; it is behind the official repository.
- Reviewed official documentation covers authentication, trading, order reports, order/position streaming, market-data WebSocket, static-IP whitelisting, and troubleshooting.
- The current Order & Position Streaming API guide says `order` messages carry `nOrdNo`, `ordSt`, `fldQty`, and `avgPrc`; `position` messages carry aggregate buy/sell quantities and amounts but not order ID/status/average price. The guide does not document a `trade` message type. The order-report guide describes Trade Book `fldQty`/`avgPrc` as fill evidence. These unversioned pages were fetched again during this audit; the official repository and both SDK repository heads matched the preflight commits above.
- The current order-history documentation table specifies POST `/quick/order/history` with URL-encoded `jData`; one sample command is inconsistent. The current configured Production path and body format match the documentation table.
- Official static-IP guidance and the troubleshooting page conflict on whether static IPs are optional. The audit did not verify actual session egress, the IP Kotak observed for a past request, or current relay network connectivity. No broker request was made.

## Retention and evidence gaps

Production retention settings read for this audit: `webhook_data` 90 days, `strategy_trades` 365 days, `process_flow_logs` 30 days, and webhook status logs 30 days. Broker error events are pruned after 30 days except unresolved events. The retention code deletes `webhook_data` by age without preserving unresolved rows; the trade retention code preserves `unresolved` and `pending_basket` rows. `deleteOldLogsGlobally` prunes webhook status logs, not the separate `webhook_logs` table.

Consequences:

1. The 187 older trade rows with webhook-data link values no longer have matching retained signal rows.
2. Process Flow cannot establish a full historical event chain beyond its 30-day window.
3. Broker error history is short-lived, apart from unresolved events.
4. `webhook_logs` success counts cannot be used as a trade denominator.
5. The database has no append-only record of broker profile API-version changes, no API-version snapshot per trade, and no dedicated successful exit-order identifier/lifecycle.
6. Standard Process Flow rows are often uncorrelated. Failure-audit rows improve coverage but do not make historical success/exit counts complete.

## Ranked findings and safe recommendations

| Priority | Finding | Confidence | Recommended next action |
|---|---|---|---|
| P0 | A disconnected/missing-session exit can fall through to local `closed` without a broker order. Special expired-contract/quote-failure paths also locally close without proving Kotak is flat. | Confirmed code behavior; historical occurrence unknown | Keep the disconnected-session case in a failed/manual-review state. Separately decide whether the intentional expired-contract policy should remain a local retirement state or be represented as unresolved broker exposure. Never label either path broker-confirmed. |
| P0 | The 13:57 order remains unresolved. The later SELL exits were intentionally held, not sent. | Confirmed from retained records; actual Kotak position unknown | Treat the position as potentially open until a permitted read-only Kotak order/position check or reconciliation establishes its state. This audit performed neither. |
| P0 | Current v3 HSI may treat an undocumented `trade`/`position` event's LTP as a complete fill and default the filled quantity to the full requested quantity. | Confirmed source/document mismatch; historical trigger unknown | Validate the event contract against captured or documented fields; only accept fill evidence that establishes the order lifecycle, filled quantity, and average price. Keep HSI and SFeed separate and do not change the protected order sequence without explicit approval. |
| P1 | Startup recovery could replay a pending webhook after the broker accepted an order but before the order ID is durably written. | Confirmed code risk; not observed in these records | Make recovery resume/idempotent against the same signal and any accepted order, without automatic duplicate placement. |
| P1 | Unresolved rows are excluded from open-position risk monitors. | Confirmed code behavior | Preserve the no-duplicate-entry guard, but ensure unresolved exposure is visibly escalated for reconciliation instead of being treated as a confirmed flat plan. |
| P1 | Missing/zero available-funds snapshots disable the capital gate. | Confirmed code behavior; incident causation unknown | Use an explicit unavailable/stale state and fail closed or require an explicit policy for entries when funds cannot be verified. |
| P2 | The 14:29 unresolved-entry guard is labeled `order_confirmation`. | Confirmed by source and the row's missing order/trade IDs | Add a distinct guard stage so operators can distinguish a blocked entry from a failed confirmation attempt. |
| P2 | Historical API version and actual cutover cannot be reconstructed; trade records lack exit-order evidence. | Confirmed schema/data limitation | Record immutable profile/version context at order time and durable exit order/fill evidence in a separately planned, schema-first task. Do not backfill old rows using today's profile value. |
| P2 | Process Flow correlation and retention prevent full outcome denominators. | Confirmed code/schema behavior | Persist correlation identifiers for ordinary events and retain unresolved signal/order evidence long enough for safe investigation, with a reviewed retention policy. |

## Verification and architecture audit

**Read-only verification:** Production queries confirmed the listed profile, plan, webhook, trade, Process Flow, broker-error, endpoint-format, and retention aggregates. Source inspection confirmed the control-flow findings and the SFeed/HSI separation. No application test suite was run because no application code changed; no build, deployment, schema push, data write, or broker request was made.

**Architecture Audit: PASS**  
**Plan conformance:** MATCH  
**Architecture conformance:** MATCH  
**Evidence:** This report; accepted plan `.local/tasks/audit-december-21-trade-flow.md`; current `replit.md`; source-of-truth Drizzle schema; relevant webhook, execution, relay, HSI, SFeed, reconciliation, Process Flow, monitor, and retention code; read-only Production query results.  
**Deviations:** None. The exact cutover and full historical attribution remain unavailable and are explicitly reported as limitations allowed by the accepted plan.  
**Unresolved blockers:** None for delivering the read-only audit. The actual Kotak fill/position for the unresolved order remains unknown and was not checked because live broker access was out of scope.
