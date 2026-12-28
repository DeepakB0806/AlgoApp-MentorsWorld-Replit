import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { getProtectedRouteInventory } from "./route-inventory.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = join(here, "..", "src");

const responsiveContracts = {
  "user-home.tsx": [
    "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
    "grid md:grid-cols-2 lg:grid-cols-4",
  ],
  "dashboard.tsx": ["overflow-x-auto", "flex-wrap", "sm:w-60"],
  "strategies.tsx": ["overflow-x-auto", "hidden sm:inline"],
  "webhooks.tsx": ["flex-wrap", "flex-col sm:flex-row"],
  "broker-api.tsx": ["overflow-x-auto", "flex-wrap", "grid-cols-1 sm:grid-cols-2"],
  "user-management.tsx": ["flex-wrap", "flex-col sm:flex-row"],
  "settings.tsx": ["overflow-x-auto", "flex-wrap", "grid-cols-1"],
};

async function readSource(relativePath) {
  return readFile(join(sourceRoot, relativePath), "utf8");
}

test("every authenticated page keeps the shared footer", async () => {
  const routes = await getProtectedRouteInventory();
  for (const { pageFile: fileName } of routes) {
    const source = await readSource(join("pages", fileName));
    assert.match(source, /import\s+\{\s*PageFooter\s*\}\s+from\s+"@\/components\/page-footer"/, fileName);
    assert.match(source, /<PageFooter\s*\/>/, `${fileName} must render PageFooter`);
  }
});

test("authenticated pages use the shared scroll shell", async () => {
  const shell = await readSource("components/authenticated-page-shell.tsx");
  assert.match(shell, /h-screen/);
  assert.match(shell, /h-dvh/);
  assert.match(shell, /min-h-0/);
  assert.match(shell, /overflow-y-auto/);
  assert.match(shell, /overscroll-y-contain/);
  assert.match(shell, /bg-background/);

  const routes = await getProtectedRouteInventory();
  for (const { pageFile: fileName } of routes) {
    const source = await readSource(join("pages", fileName));
    assert.match(
      source,
      /import\s+\{\s*AuthenticatedPageShell\s*\}\s+from\s+"@\/components\/authenticated-page-shell"/,
      `${fileName} must import the shared page shell`,
    );
    assert.match(source, /<AuthenticatedPageShell(?:\s[^>]*)?>/, `${fileName} must render the shared page shell`);
  }
});

test("trading halt banner stays visible above authenticated sticky headers", async () => {
  const app = await readSource("App.tsx");
  const shell = await readSource("components/authenticated-page-shell.tsx");
  const css = await readSource("index.css");

  assert.match(app, /data-testid="banner-trading-halted"/);
  assert.match(app, /fixed top-0 left-0 right-0 z-\[60\] h-14/);
  assert.match(app, /root\.dataset\.tradingHalted = "true"/);
  assert.match(shell, /data-authenticated-page-shell="true"/);
  assert.match(css, /html\[data-trading-halted="true"\]\s+\[data-authenticated-page-shell\]\s+header\.sticky\s*\{\s*top:\s*3\.5rem;/);
});

test("public home page owns a production-safe scroll shell", async () => {
  const source = await readSource("pages/home.tsx");

  assert.match(source, /data-testid="home-scroll-container"/);
  assert.match(source, /h-screen/);
  assert.match(source, /h-dvh/);
  assert.match(source, /min-h-0/);
  assert.match(source, /overflow-x-hidden/);
  assert.match(source, /overflow-y-auto/);
  assert.match(source, /overscroll-y-contain/);
  assert.match(source, /<header[^>]+sticky top-0/s);
  assert.match(source, /href="#how-it-works"/);
  assert.match(source, /id="how-it-works"/);
  assert.match(source, /<PageFooter\s*\/>/);
});

test("Broker API keeps its scroll-container marker", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /<AuthenticatedPageShell testId="broker-api-scroll-container">/);
});

test("Broker API provides a manual Kotak-observed IP diagnostic", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /Check IP seen by Kotak/);
  assert.match(source, /data-testid="button-check-kotak-ip"/);
  assert.match(source, /data-testid="select-kotak-ip-profile"/);
  assert.match(source, /\/api\/kotak-diagnostics\/client-ip/);
  assert.match(source, /This reports the IP for this request only/);
});

test("Kotak IP history uses the responsive log-viewer pattern", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /\/api\/kotak-diagnostics\/client-ip\/history/);
  assert.match(source, /data-testid="button-open-kotak-ip-history"/);
  assert.match(source, /data-testid="button-refresh-kotak-ip-history"/);
  assert.match(source, /data-testid="button-expand-kotak-ip-history"/);
  assert.match(source, /data-testid="button-export-kotak-ip-history"/);
  assert.match(source, /data-testid="table-kotak-ip-history"/);
  assert.match(source, /data-testid="empty-kotak-ip-history"/);
  assert.match(source, /Each IP belongs to its own check request/);
});

test("Dashboard shows snapshot fetch ages and SFeed tick freshness", async () => {
  const source = await readSource("pages/dashboard.tsx");
  assert.match(source, /data-testid="dashboard-data-freshness"/);
  assert.match(source, /holdingsQuery\.dataUpdatedAt/);
  assert.match(source, /positionsQuery\.dataUpdatedAt/);
  assert.match(source, /ordersQuery\.dataUpdatedAt/);
  assert.match(source, /liveTradesQuery\.dataUpdatedAt/);
  assert.match(source, /data-testid="badge-live-price-age"/);
  assert.match(source, /getFreshLivePrices\(livePriceTicks, clock\)/);
});

test("Dashboard trade recovery exposes Basket and Order Refs, scoped reports, and direct recovery links", async () => {
  const panel = await readSource("components/trade-recovery-panel.tsx");
  const dashboard = await readSource("pages/dashboard.tsx");
  const brokerApi = await readSource("pages/broker-api.tsx");

  assert.match(panel, /Basket Ref \/ Order Ref/);
  assert.match(panel, /attempt\.basketRef/);
  assert.match(panel, /attempt\.blockCode.*attempt\.optionType.*attempt\.strikeKey/s);
  assert.match(panel, /Open this profile in Dashboard POS/);
  assert.match(panel, /Open this strategy in Process Flow/);
  assert.match(panel, /notificationStatus/);
  assert.match(panel, /One-hour timeout reminder email/);
  assert.match(panel, /event\.triggerSource !== "timeout_warning"/);
  assert.match(panel, /Auto-resolved by timeout — broker state unverified/);
  assert.match(panel, /automated reconciliation stopped for this episode/i);
  assert.match(panel, /UnresolvedTimeoutDisplay/);
  assert.match(panel, /unresolvedTimeoutsByTradeId\[trade\.id\]/);
  assert.match(panel, /Resolved — In Trade/);
  assert.match(panel, /Resolved — Ready/);
  assert.match(panel, /Exit order attempts/);
  assert.match(panel, /configured cap/);
  assert.match(panel, /within the currently configured evidence freshness window in Trade Execution \(default 60 seconds\)/);
  assert.match(dashboard, /exitRetryPolicy/);
  assert.match(dashboard, /unresolvedTimeoutsByTradeId=\{data\.unresolvedTimeoutsByTradeId \?\? \{\}\}/);
  assert.match(dashboard, /get\("brokerConfigId"\)/);
  assert.match(brokerApi, /processFlowPlanId/);
  assert.match(brokerApi, /initialPlanId=\{initialProcessFlowPlanId\}/);
});

test("strategy trade recovery remains available without a broker Order ID or requested quantity", async () => {
  const source = await readSource("components/broker-linking.tsx");
  assert.match(source, /badge-unresolved-trade-\$\{plan\.id\}/);
  assert.match(source, /button-resolve-strategy-trades-\$\{plan\.id\}/);
  assert.match(source, /const recoveryProfileIds = \[\.\.\.new Set/);
  assert.match(source, /linkedBroker\?\.ownerUserId === user\.id/);
  assert.match(source, /apiRequest\("POST", "\/api\/dashboard\/trade-reconciliation\/recheck"/);
  const sectionStart = source.indexOf("section-unresolved-trades-");
  const sectionEnd = source.indexOf("section-auto-resolved-timeout-", sectionStart);
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart);
  const section = source.slice(sectionStart, sectionEnd);
  const buttonStart = section.indexOf("data-testid={`button-resolve-trade");
  const buttonEnd = section.indexOf("</Button>", buttonStart);
  assert.ok(buttonStart >= 0 && buttonEnd > buttonStart);
  const button = section.slice(buttonStart, buttonEnd);
  assert.match(button, /onClick=\{\(\) => resolveTradeMutation\.mutate\(t\.id\)\}/);
  assert.match(button, /"Resolve"/);
  assert.doesNotMatch(button, /t\.orderId|requestedQuantity/);
  assert.match(section, /latestAttempt\?\.platformOrderRef/);
  assert.match(section, /Last broker check/);
  assert.match(section, /latestEvent\?\.notificationStatus/);
  assert.match(section, /One-hour timeout reminder/);
  assert.match(section, /event\.triggerSource !== "timeout_warning"/);
  assert.match(source, /UnresolvedTimeoutDisplay/);
  assert.match(source, /unresolvedTimeoutsByTradeId\?\.\[t\.id\]/);
  assert.match(source, /\/api\/dashboard\/trade-reconciliation\/recheck/);
  assert.match(source, /profileOwnerUserId=\{brokerConfigs\.find/);
});

test("Development Dashboard capture previews before upload and reports capture failures", async () => {
  const source = await readSource("pages/dashboard.tsx");
  const prepareStart = source.indexOf("const handlePrepareCapture");
  const shareStart = source.indexOf("const handleShareCapture");
  const shareEnd = source.indexOf("\n  useEffect(", shareStart);
  assert.ok(prepareStart >= 0 && shareStart > prepareStart && shareEnd > shareStart);
  const prepareHandler = source.slice(prepareStart, shareStart);
  const shareHandler = source.slice(shareStart, shareEnd);

  assert.match(source, /const canShareCapture = import\.meta\.env\.DEV && user\?\.role === "super_admin"/);
  assert.match(source, /data-agent-capture-root/);
  assert.match(prepareHandler, /await import\("html2canvas"\)/);
  assert.match(prepareHandler, /setCapturePreviewUrl\(URL\.createObjectURL\(image\)\)/);
  assert.match(prepareHandler, /setCaptureDialogOpen\(true\)/);
  assert.doesNotMatch(prepareHandler, /fetch\s*\(/, "Preparing a capture must not upload it");
  assert.match(prepareHandler, /toast\.error\(/, "Capture failures must be visible to the user");

  assert.match(source, /Review Dashboard capture/);
  assert.match(source, /Confirm and share/);
  assert.match(shareHandler, /fetch\("\/api\/agent-ui-viewer\/captures"/);
  assert.match(shareHandler, /body: captureImage/);
  assert.match(shareHandler, /toast\.error\(/, "Upload failures must be visible to the user");
  assert.doesNotMatch(source, /document\.cookie|localStorage|sessionStorage/);
});

test("TOTP setup explains the experimental logo URL parameter", async () => {
  const ui = await readSource("pages/totp-setup.tsx");
  const authRoutes = await readFile(
    join(here, "../../../artifacts/api-server/src/replit_integrations/auth/routes.ts"),
    "utf8",
  );
  const totpUri = await readFile(
    join(here, "../../../artifacts/api-server/src/replit_integrations/auth/totp-uri.ts"),
    "utf8",
  );

  assert.match(ui, /@\/assets\/images\/mw-logo\.png/);
  assert.match(ui, /experimental link to the MentorsWorld logo/);
  assert.match(authRoutes, /generateTotpUri\(user\.email \|\| "user", secret, getBaseUrlFromRequest\(req\)\)/);
  assert.match(totpUri, /uri\.searchParams\.set\("image", logoUrl\)/);
  assert.match(totpUri, /new URL\("\/mw-logo\.png", base\)/);
});

test("dummy logo QR test is exposed only in Development and is clearly disposable", async () => {
  const app = await readSource("App.tsx");
  const page = await readSource("pages/totp-logo-test.tsx");
  const authRoutes = await readFile(
    join(here, "../../../artifacts/api-server/src/replit_integrations/auth/routes.ts"),
    "utf8",
  );

  assert.match(app, /import\.meta\.env\.DEV && \([\s\S]*path="\/totp-logo-test"/);
  assert.match(page, /This QR is not an app account/);
  assert.match(page, /Delete the test token/);
  assert.match(page, /payload\.variants\.map/);
  assert.match(authRoutes, /const issuers = \[TOTP_ISSUER, "mentorsworld\.org"\]/);
  assert.match(authRoutes, /if \(process\.env\.NODE_ENV === "development"\) \{\s*app\.get\("\/api\/dev\/totp-logo-test"/);
  assert.match(authRoutes, /const dummySecret = "JBSWY3DPEHPK3PXP"/);
});

test("login explains that the designated SuperAdmin must use local sign-in", async () => {
  const ui = await readSource("pages/login.tsx");
  assert.match(ui, /local_auth_required/);
  assert.match(ui, /MentorsWorld password and required two-factor verification/);
});

test("continuing after enrollment reloads auth before protected navigation", async () => {
  const ui = await readSource("pages/totp-setup.tsx");
  assert.match(ui, /window\.location\.assign\(`\$\{import\.meta\.env\.BASE_URL\}user-home`\)/);
  assert.doesNotMatch(ui, /navigate\("\/user-home"\)/);
});

test("Archived broker profiles moved from Broker API to the Kotak archive section", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const settings = await readSource("pages/settings.tsx");
  const card = await readSource("components/archived-broker-profiles-card.tsx");

  assert.doesNotMatch(source, /Archived broker profiles|ArchivedBrokerConfigCard|section-archived-broker-profiles/);
  assert.match(source, /activeBrokerConfigs\.length === 0/);
  assert.match(source, /Settings → Other Settings → Archived Broker API → Kotak/);
  assert.match(settings, /<ArchivedBrokerProfilesCard\s*\/>/);
  assert.match(settings, /data-testid="panel-archived-broker-api-kotak"/);
  assert.match(card, /queryKey: \["\/api\/broker-configs", "includeArchived"\]/);
  assert.match(card, /\/api\/broker-configs\?includeArchived=true/);
  assert.match(card, /data-testid="section-archived-broker-profiles"/);
  assert.match(card, /aria-expanded=\{expanded\}/);
  assert.match(card, /data-testid=\{`button-restore-broker-\$\{config\.id\}`\}/);
  assert.match(card, /apiRequest\("POST", `\/api\/broker-configs\/\$\{config\.id\}\/restore`\)/);
});

test("Legacy v2 archive details start collapsed while archive and restore actions stay visible", async () => {
  const source = await readSource("components/legacy-v2-archive-card.tsx");
  const cardStart = source.indexOf("export function LegacyV2ArchiveCard()");
  assert.notEqual(cardStart, -1, "LegacyV2ArchiveCard must exist");
  const card = source.slice(cardStart);

  assert.match(card, /const \[detailsExpanded, setDetailsExpanded\] = useState\(false\)/);
  assert.match(card, /data-testid="button-toggle-legacy-v2-details"/);
  assert.match(card, /aria-expanded=\{detailsExpanded\}/);
  assert.match(card, /aria-controls="legacy-v2-archive-details"/);
  assert.match(card, /<CardContent id="legacy-v2-archive-details" hidden=\{!detailsExpanded\}/);
  assert.match(card, /data-testid="button-archive-kotak-legacy-v2"/);
  assert.match(card, /data-testid="button-restore-kotak-legacy-v2"/);
});

test("Legacy v2 archive card is no longer shown on Broker API", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /useLegacyV2ArchiveState/);
  assert.doesNotMatch(source, /<LegacyV2ArchiveCard\s*\/>/);
});

test("Settings nests the archived Kotak card under Other Settings", async () => {
  const source = await readSource("pages/settings.tsx");
  assert.match(source, /data-testid="nav-other-settings"[\s\S]*?Other Settings/);
  assert.match(source, /data-testid="nav-archived-broker-api"[\s\S]*?Archived Broker API/);
  assert.match(source, /data-testid="nav-archived-broker-api-kotak"[\s\S]*?Kotak/);
  assert.match(source, /setActiveSection\("archived-broker-api-kotak"\)/);
  assert.match(source, /<ArchivedBrokerProfilesCard\s*\/>/);
  assert.match(source, /<LegacyV2ArchiveCard\s*\/>/);
  assert.match(source, /data-testid="panel-archived-broker-api-kotak"/);
});

test("Trading Execution keeps REST market quote retries separate from fill retries", async () => {
  const source = await readSource("pages/settings.tsx");
  assert.match(source, /Scrip Master Fallback Retry Attempts/);
  assert.match(source, /Scrip Master Fallback Retry Delay \(ms\)/);
  assert.match(
    source,
    /When the SFeed index spot is stale or unavailable, the first Scrip Master fallback lookup runs immediately\. If it fails, wait this many milliseconds between failed Scrip Master fallback lookups, up to the configured attempt count\./,
  );
  assert.doesNotMatch(source, /Saving this setting takes effect on the next signal/);
  assert.match(source, /scrip_master_fallback_retry_count/);
  assert.match(source, /scrip_master_fallback_retry_delay_ms/);
  assert.match(source, /does not use a Scrip Master base price as the option's live LMT quote/);
  assert.match(source, /REST Market Quote Retry Attempts/);
  assert.match(source, /REST Market Quote Retry Delay/);
  assert.match(source, /market_quote_rest_retry_count/);
  assert.match(source, /market_quote_rest_retry_delay_ms/);
  assert.match(source, /fill_price_rest_retry_count/);
  assert.match(source, /HSI and order-history fill confirmation/);
});

test("Trade Execution exposes the live broker reconciliation interval separately from plan monitoring", async () => {
  const source = await readSource("pages/settings.tsx");
  assert.match(source, /Broker Trade Reconciliation Interval/);
  assert.match(source, /broker_trade_reconciliation_interval_seconds/);
  assert.match(source, /Default 60 seconds/);
  assert.match(source, /without a restart/);
  assert.match(source, /separate from the plan\/expiry monitor/i);
  assert.match(source, /Maximum Broker Evidence Age/);
  assert.match(source, /broker_trade_reconciliation_evidence_max_age_seconds/);
  assert.match(source, /Order Book, Trade Book, and Positions reports—and evidence entered during manual review/);
  assert.match(source, /valid range 1–3600 seconds/);
  assert.match(source, /broker_trade_unresolved_auto_resolve_timeout_hours/);
  assert.match(source, /Unresolved Trade Auto-Resolve Timeout/);
  assert.match(source, /Default 24 hours/);
  assert.match(source, /This is an administrative timeout, not proof the broker is flat/);
});

test("Broker API health cards keep separate Kotak API version visibility", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /status-by-version/);
  assert.match(source, /history-by-version/);
  assert.match(source, /Legacy v2/);
  assert.match(source, /Current v3/);
  assert.match(source, /data-testid=\{`panel-\$\{prefix\}`\}/);
});

test("Broker API hides Legacy v2 while archived and restores it after restore", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const archiveCard = await readSource("components/legacy-v2-archive-card.tsx");
  const healthStart = source.indexOf("function VersionedGatewayStatusCard(");
  const healthEnd = source.indexOf("\ntype SFeedHeartbeatStatus", healthStart);
  assert.notEqual(healthStart, -1, "VersionedGatewayStatusCard must exist");
  assert.notEqual(healthEnd, -1, "VersionedGatewayStatusCard boundary must exist");
  const healthCard = source.slice(healthStart, healthEnd);
  assert.match(
    healthCard,
    /const visibleGatewayVersions = legacyV2Unavailable\s*\?\s*gatewayVersions\.filter\(apiVersion => apiVersion === "v3_current"\)\s*:\s*gatewayVersions/,
  );
  assert.match(source, /const showLegacyV2Option = !legacyV2Unavailable/);
  assert.match(source, /\{showLegacyV2Option && \(/);
  assert.match(source, /showLegacyV2Option \? "sm:grid-cols-2" : "sm:grid-cols-1"/);
  assert.match(source, /<VersionedGatewayStatusCard gateway="hsi" legacyV2Unavailable=\{legacyV2Unavailable\} \/>/);
  assert.match(archiveCard, /Restore Legacy v2/);
});

test("Broker API shows HSI-parity SFeed diagnostics without exposing feed credentials", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /function SFeedHealthCard\(\)/);
  assert.match(source, /SFeed server address:/);
  assert.match(source, /feed\.feedServer/);
  assert.match(source, /heartbeatLabel\(feed\.heartbeatStatus\)/);
  assert.match(source, /Last Market Tick/);
  assert.match(source, /Last Disconnected At/);
  assert.match(source, /Reconnect Attempts/);
  assert.match(source, /Connection History/);
  assert.match(source, /Reconnect SFeed/);
  assert.match(source, /Kotak SFeed \(URL hidden\)/);
  assert.match(source, /auto-refreshes every 10s/);
  assert.match(source, /Market data healthy/);
  assert.match(source, /Heartbeat healthy; no fresh tick/);
  assert.match(source, /Subscription Requests/);
  assert.match(source, /Subscriptions Confirmed/);
  assert.match(source, /<SFeedHealthCard \/>/);
  assert.doesNotMatch(source, /<VersionedGatewayStatusCard gateway="hsm" \/>/);
});

test("Broker API shows saved credential states and reveals saved values on demand", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const routes = await readFile(join(here, "../../../artifacts/api-server/src/routes/broker-routes.ts"), "utf8");
  const security = await readFile(join(here, "../../../artifacts/api-server/src/routes/broker-config-security.ts"), "utf8");

  assert.match(source, /function CredentialSaveBadge/);
  assert.match(source, /required credentials saved/);
  assert.match(source, /Saved badges show what is stored/);
  assert.match(source, /button-toggle-credential-/);
  assert.match(source, /visible \? "text" : "password"/);
  assert.match(source, /<EyeOff className="h-4 w-4" \/>/);
  assert.match(source, /Entered · not saved/);
  assert.match(source, /cache: "no-store"/);
  assert.match(routes, /\/api\/broker-configs\/:id\/credentials\/:field/);
  assert.match(routes, /if \(!requireSuperAdmin\(req, res\)\) return;/);
  assert.match(routes, /Cache-Control.*no-store, no-cache, private/);
  assert.match(security, /isRevealableBrokerCredentialField/);
  assert.match(security, /"consumerId"/);
});

test("WebSocket Test Harness uses SFeed status and keeps HSM credentials out of the demo", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const harnessStart = source.indexOf("function KotakTestHarnessCard(");
  const harnessEnd = source.indexOf("\ntype EngineStep", harnessStart);
  assert.notEqual(harnessStart, -1);
  assert.notEqual(harnessEnd, -1);
  const harness = source.slice(harnessStart, harnessEnd);
  const demo = await readFile(join(here, "../../../artifacts/api-server/public/kotak-test/demo.html"), "utf8");
  const monitor = await readFile(join(here, "../../../artifacts/api-server/public/kotak-test/sfeed-monitor.js"), "utf8");
  const adminRoutes = await readFile(join(here, "../../../artifacts/api-server/src/routes/admin-routes.ts"), "utf8");

  assert.match(harness, /probe-result-sfeed/);
  assert.match(harness, /probe-result-hsi/);
  assert.match(harness, /HSI · ORDER-EVENT CONNECTION/);
  assert.match(harness, /hsi\/status-by-version/);
  assert.match(harness, /HSI server address:/);
  assert.match(harness, /text-harness-hsi-route/);
  assert.match(harness, /Last one-shot diagnostic:/);
  assert.match(harness, /Last heartbeat:/);
  assert.match(harness, /Last disconnected:/);
  assert.match(harness, /const \[isHarnessExpanded, setIsHarnessExpanded\] = useState\(true\)/);
  assert.match(harness, /button-toggle-websocket-test-harness/);
  assert.match(harness, /aria-expanded=\{isHarnessExpanded\}/);
  assert.match(harness, /hidden=\{!isHarnessExpanded\}/);
  assert.match(harness, /target: "hsi"/);
  assert.match(harness, /Uses the existing server connection; no extra socket is opened/);
  assert.match(harness, /Connection route:/);
  assert.match(harness, /Bangalore relay only/);
  assert.doesNotMatch(harness, /hsm/i);
  assert.match(demo, /Kotak SFeed Test Harness/);
  assert.doesNotMatch(demo, /hsm|hslib|accessToken|sessionId/i);
  assert.match(monitor, /\/api\/kotak-native-feed\/status/);
  assert.doesNotMatch(adminRoutes, /\/api\/admin\/broker-credentials\/active/);
});

test("SFeed card uses a generic title and keeps saved profile names in expanded details", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const start = source.indexOf("function SFeedHealthCard()");
  const end = source.indexOf("\nfunction ", start + 1);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const card = source.slice(start, end);
  const header = card.slice(0, card.indexOf("{expanded && <CardContent"));
  assert.match(header, /SFeed Connection Health/);
  assert.doesNotMatch(header, /Kotak Neo SFeed Connection Health|feed\.brokerProfileName/);
  assert.equal((card.match(/\{feed\.brokerProfileName \|\| "Unnamed Kotak profile"\}/g) ?? []).length, 1);
  assert.match(card, /data-testid=\{`text-sfeed-\$\{feed\.brokerConfigId\}-summary`\}[\s\S]*?\{connectionLabel\(feed\)\}/);
  assert.match(card, /<p className="font-semibold text-sm break-words \[overflow-wrap:anywhere\]">\{feed\.brokerProfileName \|\| "Unnamed Kotak profile"\}<\/p>/);
  assert.doesNotMatch(card, /versionLabel|feed\.apiVersion/);
  assert.match(card, /key=\{feed\.brokerConfigId\}/);
  assert.match(card, /feeds\.length === 0/);
});

test("HSI and SFeed collapsed health headers share a compact responsive layout", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const hsiStart = source.indexOf("function VersionedGatewayStatusCard(");
  const sfeedStart = source.indexOf("function SFeedHealthCard()");
  const sfeedEnd = source.indexOf("\nfunction ", sfeedStart + 1);
  assert.notEqual(hsiStart, -1);
  assert.notEqual(sfeedStart, -1);
  assert.notEqual(sfeedEnd, -1);

  const hsiHeader = source.slice(hsiStart, source.indexOf("\ntype SFeedHeartbeatStatus", hsiStart));
  const sfeedCard = source.slice(sfeedStart, sfeedEnd);
  const sfeedHeader = sfeedCard.slice(0, sfeedCard.indexOf("{expanded && <CardContent"));

  for (const [name, header] of [["HSI", hsiHeader], ["SFeed", sfeedHeader]]) {
    assert.match(header, /flex flex-wrap items-center justify-between gap-2/, `${name} header must wrap on narrow screens`);
    assert.match(header, /flex min-w-0 flex-1 items-center gap-3/, `${name} title block must be allowed to shrink`);
    assert.match(header, /ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end/, `${name} status and chevron must share a responsive row`);
  }

  assert.match(sfeedHeader, /feeds\.map\(\(feed, index\)/);
  assert.match(sfeedHeader, /connectionLabel\(feed\)/);
  assert.match(sfeedHeader, /data-testid=\{`text-sfeed-\$\{feed\.brokerConfigId\}-summary`\}/);
  assert.doesNotMatch(sfeedHeader, /feed\.brokerProfileName/);
  assert.match(sfeedHeader, /aria-label=\{summary\}/);
  assert.doesNotMatch(sfeedHeader, /<Badge[^>]+data-testid="badge-sfeed-summary"/);
});

test("Scrip Master download uses the safe saved-credential flag", async () => {
  const source = await readSource("pages/broker-api.tsx");
  const cardStart = source.indexOf("function ScripMasterCard(");
  const cardEnd = source.indexOf("\ninterface PFLPlan", cardStart);
  assert.notEqual(cardStart, -1, "ScripMasterCard must exist");
  assert.notEqual(cardEnd, -1, "ScripMasterCard boundary must exist");
  const card = source.slice(cardStart, cardEnd);

  assert.match(card, /kotakConfigs\.find\(c => c\.hasConsumerKey\)/);
  assert.match(card, /disabled=\{isDownloading \|\| !selectedConfig\?\.hasConsumerKey\}/);
  assert.match(card, /!selectedConfig\?\.hasConsumerKey/);
  assert.match(card, /Configure a Kotak Neo broker profile first/);
  assert.doesNotMatch(card, /(?:c|selectedConfig)\??\.consumerKey/);
});

test("shared styles do not introduce a global scroll lock", async () => {
  const css = await readFile(join(sourceRoot, "index.css"), "utf8");
  assert.doesNotMatch(css, /(?:html|body|#root)[^{]*\{[^}]*overflow(?:-[xy])?\s*:\s*(?:hidden|clip)/s);

  const html = await readFile(join(sourceRoot, "..", "index.html"), "utf8");
  assert.match(html, /name="viewport"[^>]+content="[^"]*width=device-width/);
});

test("representative pages retain their responsive layout contracts", async () => {
  const routes = await getProtectedRouteInventory();
  const routePageFiles = new Set(routes.map(({ pageFile }) => pageFile));
  assert.deepEqual(
    new Set(Object.keys(responsiveContracts)),
    routePageFiles,
    "Every protected route must have an explicit responsive contract",
  );

  for (const [fileName, requiredClasses] of Object.entries(responsiveContracts)) {
    const source = await readSource(join("pages", fileName));
    for (const requiredClass of requiredClasses) {
      assert.match(
        source,
        new RegExp(requiredClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        `${fileName} is missing responsive contract: ${requiredClass}`,
      );
    }
  }
});

test("Key Settings allow Super Admin reveal and copy with collapsible Relay and Mailjet groups", async () => {
  const source = await readSource("pages/settings.tsx");
  const keySettings = await readSource("lib/key-settings.ts");
  const transferPanel = await readSource("components/key-settings-transfer-panel.tsx");
  const transferCrypto = await readSource("lib/key-settings-transfer.ts");
  const keySettingsSources = `${source}\n${keySettings}`;

  assert.match(source, /"key-settings"/);
  assert.match(source, /data-testid="nav-key-settings"/);
  assert.ok(
    source.indexOf('data-testid="nav-key-settings"') > source.indexOf('data-testid="nav-archived-broker-api-kotak"'),
    "Key Settings should be a sibling menu below Other Settings, not a submenu item",
  );
  assert.match(source, /\?\s*\[\{ label: "Settings" \}, \{ label: "Key Settings" \}\]/);
  assert.match(source, /data-testid="card-key-settings"/);
  assert.match(keySettingsSources, /RELAY_SECRET_KEY/);
  assert.match(keySettingsSources, /MAILJET_API_KEY/);
  assert.match(keySettingsSources, /MAILJET_SECRET_KEY/);
  assert.match(keySettingsSources, /RELAY_TARGET_URL/);
  assert.match(keySettingsSources, /RELAY_PUBLIC_IP/);
  assert.match(keySettings, /Relay Public IP[\s\S]*outbound egress IP/);
  assert.match(keySettings, /name: "RELAY_TARGET_URL"[\s\S]*?name: "RELAY_SECRET_KEY"/);
  assert.match(source, /type=\{visibleInputValues\[setting\.name\] \? "text" : "password"\}/);
  assert.match(source, /Saved values load from the database[\s\S]*?masked by default/);
  assert.match(source, /key-settings\/reveal-all/);
  assert.match(source, /id: "relay" as const/);
  assert.match(source, /id: "mailjet" as const/);
  assert.match(source, /aria-expanded=\{isExpanded\}/);
  assert.match(source, /hidden=\{!isExpanded\}/);
  assert.match(source, /status-key-settings-api-restart-required/);
  assert.match(source, /requiresApiRestart \|\|/);
  assert.match(source, /button-reveal-key-setting-/);
  assert.match(source, /button-copy-key-setting-/);
  assert.match(source, /read only from the[\s\S]*?Key Settings database table/);
  assert.match(source, /same-named Replit Secrets are ignored/);
  assert.doesNotMatch(source, /Using Replit Secrets|remain as fallback/);
  assert.match(source, /Saved values are shown masked/);
  assert.match(source, /\{isSuperAdmin && \(/);
  assert.match(source, /KeySettingsTransferPanel/);
  assert.match(transferPanel, /button-export-key-settings/);
  assert.match(transferPanel, /button-import-key-settings/);
  assert.match(transferPanel, /The passphrase is never sent to the server/);
  assert.match(transferCrypto, /AES-256-GCM/);
  assert.match(transferCrypto, /PBKDF2-SHA-256/);
});

test("Kotak IP diagnostics show relay comparison status in results and saved history", async () => {
  const source = await readSource("pages/broker-api.tsx");
  assert.match(source, /status-kotak-relay-ip-comparison/);
  assert.match(source, /Relay Public IP comparison:/);
  assert.match(source, /ipComparisonLabel\(entry\.comparisonStatus\)/);
  assert.match(source, /<th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">Schema match status<\/th>/);
  assert.match(source, /Schema match status/);
  assert.match(source, /"Schema match status"/);
  assert.match(source, /comparisonStatus: KotakIpComparisonStatus/);
});

test("Process Flow Log includes SuperAdmin audits and highlights failures in red", async () => {
  const source = await readSource("pages/broker-api.tsx");

  assert.match(source, /Process Flow Log[\s\S]*?Persisted execution steps and correlated trade-failure audits/);
  assert.match(source, /api\/admin\/trade-failure-audits\?limit=50/);
  assert.match(source, /enabled: isSuperAdmin/);
  assert.match(source, /const auditEntries = isSuperAdmin \? auditQuery\.data\?\.audits \|\| \[\] : \[\]/);
  assert.match(source, /auditError=\{isSuperAdmin && auditQuery\.isError\}/);
  assert.match(source, /data-failure=\{isFailureEntry\(log\.actionTaken\) \? "true" : "false"\}/);
  assert.match(source, /bg-red-500\/5 border-l-2 border-l-red-500/);
  assert.match(source, /failure audit skipped/);
  assert.match(source, /Failure details/);
  assert.match(source, /Broker Error Evidence/);
  assert.doesNotMatch(source, /function TradeFailureAuditCard/);
  assert.doesNotMatch(source, /\{isSuperAdmin && <TradeFailureAuditCard \/>}/);
});