# Per-UCC Dashboard and Strategy Risk Audit

**Audit date:** 2026-12-17  
**Scope:** Read-only static code review and anonymized Development database aggregates. No application code, schema, database contents, broker settings, feeds, strategies, or trading state were changed.

## Executive conclusion

**The current design is not ready to provide isolated dashboards to multiple subscribers.** The backend does not persist a subscriber-to-broker/UCC ownership link, the main account endpoints choose a globally connected broker profile, and the shared SSE hub sends events to every connected client. Some routes require staff roles, but several authenticated read routes do not apply a per-user or per-UCC authorization check. This is a code-level access-boundary gap; no exploitation was attempted.

Dashboard P&L is also not reliably attributable to an individual strategy or contract: live strategy cards match broker positions by symbol only, and global quote caches/events use symbol only. The code handles NFO/BFO as F&O in the Dashboard, but MCX/CDS are not classified there. A separate restart issue can reinitialize TSL's entry baseline from a persisted high-water mark.

## Evidence and limits

- **Development database aggregates:** 2 broker profiles, 1 distinct UCC, 6 plans, 6 strategy trades, and 3 daily-P&L rows. Of the 6 plans, 3 have SL enabled, 2 have profit target enabled, and none have TSL enabled. The aggregate sample cannot prove cross-UCC behavior or validate a live TSL calculation. Values and identifiers were not returned.
- **Production database:** production read access was denied because this session lacks an authenticated production-database user. Production rows, schema state, latency, and trade reconciliation remain unverified.
- **Broker records:** I did not call a live broker account API or read live account/order values. Therefore this is not a broker-to-project reconciliation and does not establish numeric P&L accuracy or slippage.
- **Runtime latency:** the repository exposes code cadence, not measured end-to-end production p50/p95. Recommendations below separate those facts from measurements.

## Prioritized findings

### P0 — Subscriber/UCC isolation is not implemented end to end

- broker_configs stores a UCC but has no subscriber owner field. strategy_plans.created_by exists, but reads are not constrained by it and the plan's broker_config_id is not checked against a user-to-UCC grant.
- GET /api/positions, /api/orders, /api/holdings, and /api/portfolio-summary call findConnectedKotak() over all broker configs and use the first connected profile. They do not select a broker profile from the authenticated user's allowed UCC.
- The global API gate requires authentication for reads, but does not itself scope them to a user. For example, the broker read-access helper only checks that the request has an authenticated user; it does not check profile ownership. Strategy plan APIs are staff-gated, while the strategy-trades read route has no resource-level owner check. That does not provide a subscriber dashboard path.
- /api/sse/feed adds each response to one shared client set. broadcast() sends every event to every client, with no user, UCC, or broker-profile filter.

**Impact:** A future customer login cannot safely be treated as a separate UCC dashboard by UI filtering alone. Establish and enforce ownership on the server before exposing customer dashboard endpoints or customer-specific events.

### P1 — Symbol-only identity can mix quotes and misattribute strategy P&L

- The market-data cache uses symbol as its only key. getPrice() checks that cache before considering broker profile, exchange, or token. SFeed decodes richer contract identity, but passes only symbol and LTP into the cache, TSL, and SSE.
- Dashboard live prices are keyed by symbol. Strategy cards join broker positions to trades by symbol only, then sum each matched position into the plan card. If a symbol appears in more than one plan, each card can inherit the same position P&L. The join also omits broker profile/UCC, exchange, token, and order/trade identity.
- Dashboard F&O classification recognizes NFO/BFO but not MCX/CDS. Those configured segments fall into the non-F&O group. The audit did not validate actual live MCX/CDS samples.

**Recommendation:** use a canonical contract key containing at least brokerConfig/UCC scope, exchange, and instrument token (or a validated contract identifier), then join strategy trades to positions using order/plan and contract identity. Include source timestamp and freshness in the cache/event contract.

### P1 — TSL rehydration can replace the true entry baseline

registerNewTrail() initializes hwm from persisted trade.highWaterMark when present, then assigns that value to both highWaterMark and entryPrice. After a restart, a trade whose high-water mark has moved away from its fill price can therefore calculate activation/lock profit and percentage-based trailing step from the wrong baseline. lockAchieved is also reset to false during rehydration and is not a persisted field. Dirty trail state is written on the configured flush interval, so an exit between state changes and the next flush can leave persisted trail state behind the last observed tick.

**Recommendation:** retain the immutable entry fill separately from high-water state; persist or deterministically reconstruct lock state; add restart tests for both BUY and SELL, including percentage TSL and a locked-profit state. This report does not alter the locked TSL implementation.

### P1 — Risk evaluation is fresher than polling-only but has stale/identity limits

- Plan MTM/SL/PT checks run on a nominal 5-second monitor cycle. Each open trade reads trade.price and quantity, computes BUY (LTP-entry)*qty or SELL (entry-LTP)*qty, and aggregates by plan.
- Amount SL/PT thresholds are multiplied by lotMultiplier; percentage thresholds use capital computed as the sum of entry price × quantity. The NFO/BFO guard skips zero or implausible spot-like option entry prices. Broker charges and tax are not included, so the result is gross P&L, not final net account profit.
- getPrice() considers symbol-only cache fresh for 2 seconds, then tries REST when broker config/exchange/token exist, then returns the cached value even if REST fails. No freshness timestamp is included in the Dashboard event to let the UI mark a stale quote.
- The monitor obtains the token from a symbol-only map and requests trades sequentially. The code shows a 5-second cadence but no measured end-to-end evaluation time under load.
- Schema SL/PT values are used first. JSON fallback runs only when both schema SL and PT are disabled; a partially populated schema/legacy JSON combination is not merged field by field.

**Recommendation:** scope every quote lookup to contract and broker profile, reject stale inputs for risk actions (with an explicit safe state), measure tick-to-evaluation and evaluation-to-order times, and compare gross strategy MTM with broker trade/position snapshots before calling it net P&L.

### P2 — Dashboard fields have mixed authorities and unclear fill semantics

- **Positions:** Kotak REST positions are normalized. Realized P&L uses buy/sell amounts when both are present, otherwise Kotak realized P&L; unrealized P&L uses urmtom or its alternate field; total is realized + unrealized. If the broker request is unavailable, the route falls back to database positions without a visible freshness marker.
- **Orders:** order book is mapped to one price using avgPrc || prc || price || pr. This can make an average fill and a submitted/order price indistinguishable. The UI displays it as a single price. A confirmed execution price should come from HSI fill confirmation where available, then be reconciled with REST order/trade history; pending/rejected orders must not be treated as fills.
- **Holdings and portfolio summary:** holdings and account totals use separate REST calls/field mappings. The portfolio summary independently combines limits, holdings, and positions, so it can disagree temporarily with the positions tab. The code-level fallbacks do not show an explicit stale/partial state.
- **Live Trades:** the Dashboard uses broker positions for P&L, not each strategy trade's stored P&L. Its plan aggregation is the symbol-only join described above. strategy_daily_pnl has plan/date totals, but this audit did not establish that those rows reconcile to broker fills or charges.

## Source choice by data type

| Data | Recommended primary | Reconcile/fallback | Reason and current caveat |
|---|---|---|---|
| Live contract LTP for display and risk | SFeed | REST quote only with explicit freshness; do not silently use stale data for a risk decision | SFeed is event-driven and feeds TSL immediately in current code. Current cache and events lose exchange/token/UCC identity and timestamp. Actual production latency was not measured. |
| Entry/exit fill price and order lifecycle | HSI order/trade events | REST order history/trade book reconciliation | HSI is the event channel for fills/rejections; it is not a replacement for continuous market quotes or a full account snapshot. |
| Positions, holdings, limits | REST snapshots | HSI for prompt order/position changes, followed by snapshot reconciliation | Snapshots are the appropriate completeness check. Existing endpoints currently select a global connected profile and may fall back to stored data without clear freshness. |
| Strategy SL/PT/MTM | SFeed ticks into the risk evaluator | Explicitly timestamped REST quote fallback and reconciliation | Tick-based evaluation is faster than waiting for a polling-only quote, but current risk monitor still checks plans every ~5 seconds and uses symbol-only identity. |
| Historical/realized P&L | Broker trade book/order history plus matched fills | Strategy trade records and daily aggregates as internal ledger | Positions are session snapshots and do not by themselves prove lifetime/net realized results, fees, or correct per-strategy attribution. |

### Code-derived cadence, not measured latency

- Dashboard buffers incoming SFeed price events to React state every 500 ms.
- The SSE service also invalidates snapshot queries with a periodic refresh event every 15 seconds.
- Plan MTM checks start at a nominal 5-second interval; adaptive scheduling can change this.
- Market-data REST fallback treats a cache entry younger than 2 seconds as fresh. TSL has a separate stale-feed fallback; neither produces a measured production latency distribution in this audit.

## Segment and instrument coverage

| Segment | Adapter / strategy support visible in code | Dashboard classification | Verified from live sample? |
|---|---|---|---|
| NSE cash | Exchange mapping exists | Non-F&O | No |
| BSE cash | Exchange mapping exists | Non-F&O | No |
| NFO | Exchange mapping and option contract handling exist | F&O | No |
| BFO | Exchange mapping and option contract handling exist | F&O | No |
| MCX | Exchange mapping and calendar support exist | Non-F&O in this Dashboard split | No |
| CDS | Exchange mapping and calendar support exist | Non-F&O in this Dashboard split | No |

This establishes code paths only, not that every instrument class or account has working subscriptions. A segment-by-segment test needs a permitted broker sample and matched SFeed tokens.

## Recommended implementation order (not performed)

1. **Define subscriber ownership:** add an explicit user-to-broker-profile ownership relation. A minimal schema option is nullable broker_configs.owner_user_id varchar(36) REFERENCES users(id) plus an index on owner_user_id; keep it nullable during an approved mapping/backfill, then require it for subscriber-owned active profiles only after all active records have verified owners. Do not infer ownership from UCC text or created_by. Keep super-admin access as an explicit bypass/audit path.
2. **Enforce the scope server-side:** every dashboard, plan/trade, broker-profile and SSE path must authorize the resolved user against the requested profile/UCC. Scope storage queries and stream subscriptions before returning data; UI filters are not an authorization boundary.
3. **Use contract-safe keys:** quote cache, live events, TSL lookup and Dashboard matching should include broker profile/UCC + exchange + token/contract, and preserve event timestamps and sequence/freshness information.
4. **Correct reporting semantics:** separate average fill, submitted/limit price, filled quantity, and order status; attribute strategy P&L using matched trades/positions instead of symbol-only joins; show gross/net and stale/partial labels distinctly.
5. **Protect risk decisions:** preserve immutable entry fill through restarts; verify TSL amount/percentage, long/short, partial-fill, multiplier and restart cases; add freshness/latency telemetry and reconcile with broker snapshots before changing thresholds.
6. **Validate before release:** use anonymized, authorized samples for each subscriber and each enabled segment in both environments; verify a user can only read their own UCC and cannot receive another UCC's SSE updates. Production verification requires authenticated read-only database access and an authorized broker sample.

### Proposed schema migration/verification scope (proposal only)

No schema changes were made. If owner_user_id is approved, add it nullable with a foreign key to the existing auth users table and an index; backfill only from an explicit user-approved ownership mapping; run read-only counts for active broker profiles with missing owners and plans whose broker profile owner differs from plan access; then make it required for subscriber-owned active profiles after those checks pass. Preserve team/super-admin operations separately. No migration or backfill was run.

## Verification status

- Static route, schema, data-access, Dashboard, SFeed, HSI, MTM, and TSL paths were reviewed.
- Development database inspection was aggregate-only and read-only.
- Production and live broker reconciliation were not available, so no production accuracy or latency claim is made.
- No runtime tests, build, database writes, live orders, or deployment actions were performed because this audit made no application-code changes.
