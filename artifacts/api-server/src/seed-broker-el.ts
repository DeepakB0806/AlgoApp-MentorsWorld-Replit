// ═══════════════════════════════════════════════════════════════════════════════
// IMPORTS & CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════
import { db } from "./db";
import { broker_api_endpoints, broker_exchange_maps, broker_headers, broker_field_mappings, universal_fields } from "@workspace/db";
import { eq, and } from "drizzle-orm";

const BROKER_NAME = "kotak_neo_v3";
const LOG_PREFIX = "[EL-Seed]";

// ═══════════════════════════════════════════════════════════════════════════════
// COMPLIANCE CHECKS
// Ensures headers, endpoints, field mappings, and exchange codes are correct
// ═══════════════════════════════════════════════════════════════════════════════
async function ensureCompliance(): Promise<string[]> {
  const fixes: string[] = [];

  const existingHeaders = await db.select().from(broker_headers).where(eq(broker_headers.brokerName, BROKER_NAME));
  const headerKeys = new Set(existingHeaders.map(h => `${h.authType}::${h.headerName}`));

  if (!headerKeys.has("consumer_key_only::Authorization")) {
    await db.insert(broker_headers).values({ brokerName: BROKER_NAME, authType: "consumer_key_only", headerName: "Authorization", headerSource: "config_field", headerValue: "consumerKey", sortOrder: 1 });
    fixes.push("added consumer_key_only::Authorization header");
  }

  if (!headerKeys.has("session::accept")) {
    await db.insert(broker_headers).values({ brokerName: BROKER_NAME, authType: "session", headerName: "accept", headerSource: "static", headerValue: "application/json", sortOrder: 0 });
    fixes.push("added session::accept header");
  }

  if (!headerKeys.has("session::neo-fin-key")) {
    await db.insert(broker_headers).values({ brokerName: BROKER_NAME, authType: "session", headerName: "neo-fin-key", headerSource: "static", headerValue: "neotradeapi", sortOrder: 5 });
    fixes.push("added session::neo-fin-key header");
  }

  if (!headerKeys.has("session::Authorization")) {
    await db.insert(broker_headers).values({ brokerName: BROKER_NAME, authType: "session", headerName: "Authorization", headerSource: "config_field", headerValue: "consumerKey", sortOrder: 4, isActive: false });
    fixes.push("added session::Authorization header (inactive)");
  }

  const sessionAuth = existingHeaders.find(h => h.authType === "session" && h.headerName === "Authorization");
  if (sessionAuth && sessionAuth.isActive) {
    await db.update(broker_headers)
      .set({ isActive: false })
      .where(and(eq(broker_headers.brokerName, BROKER_NAME), eq(broker_headers.authType, "session"), eq(broker_headers.headerName, "Authorization")));
    fixes.push("deactivated session::Authorization header");
  }

  const existingEndpoints = await db.select().from(broker_api_endpoints).where(eq(broker_api_endpoints.brokerName, BROKER_NAME));
  const quotesEp = existingEndpoints.find(e => e.endpointName === "quotes");
  if (quotesEp && quotesEp.authType !== "consumer_key_only") {
    await db.update(broker_api_endpoints)
      .set({ authType: "consumer_key_only" })
      .where(and(eq(broker_api_endpoints.brokerName, BROKER_NAME), eq(broker_api_endpoints.endpointName, "quotes")));
    fixes.push("updated quotes auth_type → consumer_key_only");
  }

  const scripEp = existingEndpoints.find(e => e.endpointName === "scrip_master_file_paths");
  if (scripEp && scripEp.authType !== "consumer_key_only") {
    await db.update(broker_api_endpoints)
      .set({ authType: "consumer_key_only" })
      .where(and(eq(broker_api_endpoints.brokerName, BROKER_NAME), eq(broker_api_endpoints.endpointName, "scrip_master_file_paths")));
    fixes.push("updated scrip_master_file_paths auth_type → consumer_key_only");
  }

  const modifyFields = await db.select().from(broker_field_mappings)
    .where(and(eq(broker_field_mappings.brokerName, BROKER_NAME), eq(broker_field_mappings.category, "order_modify")));
  const modifyFieldCodes = new Set(modifyFields.map(f => f.fieldCode));

  const vdField = modifyFields.find(f => f.fieldCode === "vd" && f.universalFieldName === "validity");
  if (vdField) {
    await db.update(broker_field_mappings)
      .set({ fieldCode: "rt" })
      .where(eq(broker_field_mappings.id, vdField.id));
    fixes.push("updated order_modify validity field_code vd → rt");
  }

  if (!modifyFieldCodes.has("pf")) {
    await db.insert(broker_field_mappings).values({
      brokerName: BROKER_NAME, category: "order_modify", fieldCode: "pf", fieldName: "pf",
      fieldType: "Y | N", fieldDescription: "Portfolio Flag", direction: "request",
      endpoint: "{baseUrl}/quick/order/vr/modify", universalFieldName: "priceFillFlag",
      matchStatus: "matched", defaultValue: "N", isRequired: false, sortOrder: 29, isActive: true
    });
    fixes.push("added order_modify pf field");
  }

  if (!modifyFieldCodes.has("mp")) {
    await db.insert(broker_field_mappings).values({
      brokerName: BROKER_NAME, category: "order_modify", fieldCode: "mp", fieldName: "mp",
      fieldType: "string", fieldDescription: "Market Protection", direction: "request",
      endpoint: "{baseUrl}/quick/order/vr/modify", universalFieldName: "marketProtection",
      matchStatus: "matched", defaultValue: "0", isRequired: false, sortOrder: 30, isActive: true
    });
    fixes.push("added order_modify mp field");
  }

  const cdsExchange = await db.select().from(broker_exchange_maps)
    .where(and(eq(broker_exchange_maps.brokerName, BROKER_NAME), eq(broker_exchange_maps.universalCode, "CDS")));
  if (cdsExchange.length > 0 && cdsExchange[0].brokerCode === "cds_fo") {
    await db.update(broker_exchange_maps)
      .set({ brokerCode: "cde_fo" })
      .where(and(eq(broker_exchange_maps.brokerName, BROKER_NAME), eq(broker_exchange_maps.universalCode, "CDS")));
    fixes.push("fixed CDS exchange code cds_fo → cde_fo");
  }

  // Force-correct NFO and BFO broker codes to match Kotak's actual scrip master filenames.
  // Kotak returns nse_fo.csv for NFO and bse_fo.csv for BFO — if these are wrong in the DB
  // the SMC keyword match fails silently. Update unconditionally so stale rows are corrected.
  const nfoExchange = await db.select().from(broker_exchange_maps)
    .where(and(eq(broker_exchange_maps.brokerName, BROKER_NAME), eq(broker_exchange_maps.universalCode, "NFO")));
  if (nfoExchange.length > 0 && nfoExchange[0].brokerCode !== "nse_fo") {
    await db.update(broker_exchange_maps)
      .set({ brokerCode: "nse_fo" })
      .where(and(eq(broker_exchange_maps.brokerName, BROKER_NAME), eq(broker_exchange_maps.universalCode, "NFO")));
    fixes.push(`fixed NFO exchange code ${nfoExchange[0].brokerCode} → nse_fo`);
  }

  const bfoExchange = await db.select().from(broker_exchange_maps)
    .where(and(eq(broker_exchange_maps.brokerName, BROKER_NAME), eq(broker_exchange_maps.universalCode, "BFO")));
  if (bfoExchange.length > 0 && bfoExchange[0].brokerCode !== "bse_fo") {
    await db.update(broker_exchange_maps)
      .set({ brokerCode: "bse_fo" })
      .where(and(eq(broker_exchange_maps.brokerName, BROKER_NAME), eq(broker_exchange_maps.universalCode, "BFO")));
    fixes.push(`fixed BFO exchange code ${bfoExchange[0].brokerCode} → bse_fo`);
  }

  const existingUF = await db.select().from(universal_fields).where(eq(universal_fields.fieldName, "priceFillFlag"));
  if (existingUF.length === 0) {
    await db.insert(universal_fields).values({
      fieldName: "priceFillFlag", displayName: "Price Fill Flag", category: "order",
      dataType: "string", description: "Flag for price fill behavior", isActive: true
    });
    fixes.push("added universal field priceFillFlag");
  }

  const placeFields = await db.select().from(broker_field_mappings)
    .where(and(eq(broker_field_mappings.brokerName, BROKER_NAME), eq(broker_field_mappings.category, "order_place")));

  const esField = placeFields.find(f => f.fieldCode === "es" && f.universalFieldName === "exchangeSegment");
  if (esField) {
    await db.update(broker_field_mappings)
      .set({ universalFieldName: "exchange", matchStatus: "matched" })
      .where(eq(broker_field_mappings.id, esField.id));
    fixes.push("fixed order_place es: exchangeSegment → exchange");
  }

  const pcField = placeFields.find(f => f.fieldCode === "pc" && f.universalFieldName === "productCode");
  if (pcField) {
    await db.update(broker_field_mappings)
      .set({ universalFieldName: "productType", matchStatus: "matched" })
      .where(eq(broker_field_mappings.id, pcField.id));
    fixes.push("fixed order_place pc: productCode → productType");
  }

  const ORDER_PLACE_DEFAULTS: Record<string, string> = {
    pr: "0", pt: "MKT", rt: "DAY", am: "NO",
    dq: "0", mp: "0", pf: "N", tp: "0", pc: "MIS",
  };
  const TX_TYPE_ALLOWED = "B=BUY,S=SELL";

  for (const field of placeFields) {
    if (field.direction === "request") {
      const expectedDefault = ORDER_PLACE_DEFAULTS[field.fieldCode];
      if (expectedDefault && field.defaultValue !== expectedDefault) {
        await db.update(broker_field_mappings)
          .set({ defaultValue: expectedDefault })
          .where(eq(broker_field_mappings.id, field.id));
        fixes.push(`set order_place ${field.fieldCode} default → ${expectedDefault}`);
      }
      if (field.fieldCode === "tt" && field.allowedValues !== TX_TYPE_ALLOWED) {
        await db.update(broker_field_mappings)
          .set({ allowedValues: TX_TYPE_ALLOWED })
          .where(eq(broker_field_mappings.id, field.id));
        fixes.push(`set order_place tt allowed_values → ${TX_TYPE_ALLOWED}`);
      }
      if (field.fieldType !== "string" && field.fieldType !== "B | S" && field.fieldType !== "YES | NO") {
        await db.update(broker_field_mappings)
          .set({ fieldType: "string" })
          .where(eq(broker_field_mappings.id, field.id));
        fixes.push(`set order_place ${field.fieldCode} fieldType → string (Kotak requires all jData values as strings)`);
      }
    }
  }

  const pendingWithValidUF = await db.select().from(broker_field_mappings)
    .where(and(eq(broker_field_mappings.brokerName, BROKER_NAME), eq(broker_field_mappings.matchStatus, "pending")));
  const allUF = await db.select().from(universal_fields);
  const ufNames = new Set(allUF.map(u => u.fieldName));
  for (const f of pendingWithValidUF) {
    if (f.universalFieldName && ufNames.has(f.universalFieldName)) {
      await db.update(broker_field_mappings)
        .set({ matchStatus: "matched" })
        .where(eq(broker_field_mappings.id, f.id));
      fixes.push(`auto-matched ${f.category}::${f.fieldCode}`);
    }
  }

  return fixes;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ENDPOINT / EXCHANGE / HEADER SEEDING
// Seeds initial data if tables are empty, adds missing endpoints
// ═══════════════════════════════════════════════════════════════════════════════
export async function ensureBrokerEndpoints(): Promise<{ endpoints: number; exchanges: number; headers: number }> {
  const complianceFixes = await ensureCompliance();
  if (complianceFixes.length > 0) {
    console.log(`${LOG_PREFIX} Applied ${complianceFixes.length} compliance fixes: ${complianceFixes.join(', ')}`);
  }

  const existingEndpoints = await db.select().from(broker_api_endpoints).where(eq(broker_api_endpoints.brokerName, BROKER_NAME));
  const existingExchanges = await db.select().from(broker_exchange_maps).where(eq(broker_exchange_maps.brokerName, BROKER_NAME));
  const existingHeaders = await db.select().from(broker_headers).where(eq(broker_headers.brokerName, BROKER_NAME));

  const existingEndpointNames = new Set(existingEndpoints.map(e => e.endpointName));
  const missingEndpoints: { brokerName: string; category: string; endpointName: string; endpointPath: string; httpMethod: string; baseUrlType: string; contentType: string; bodyFormat: string; authType: string; description: string; sortOrder: number }[] = [];
  if (existingEndpoints.length > 0 && !existingEndpointNames.has("scrip_master_file_paths")) {
    missingEndpoints.push({ brokerName: BROKER_NAME, category: "data_get", endpointName: "scrip_master_file_paths", endpointPath: "/script-details/1.0/masterscrip/file-paths", httpMethod: "GET", baseUrlType: "trading", contentType: "application/json", bodyFormat: "none", authType: "consumer_key_only", description: "Get scrip master file download URLs", sortOrder: 16 });
  }
  if (existingEndpoints.length > 0 && !existingEndpointNames.has("get_client_ip")) {
    missingEndpoints.push({ brokerName: BROKER_NAME, category: "data_get", endpointName: "get_client_ip", endpointPath: "/login/1.0/get-client-ip", httpMethod: "GET", baseUrlType: "login", contentType: "application/json", bodyFormat: "none", authType: "session", description: "Get Kotak-observed client IP for relay diagnostics", sortOrder: 17 });
  }
  if (missingEndpoints.length > 0) {
    const added = await db.insert(broker_api_endpoints).values(missingEndpoints).returning();
    console.log(`${LOG_PREFIX} Added ${added.length} missing endpoints: ${added.map(e => e.endpointName).join(', ')}`);
  }

  if (existingEndpoints.length > 0 && existingExchanges.length > 0 && existingHeaders.length > 0) {
    console.log(`${LOG_PREFIX} Already populated (${existingEndpoints.length} endpoints, ${existingExchanges.length} exchanges, ${existingHeaders.length} headers)`);
    return { endpoints: existingEndpoints.length, exchanges: existingExchanges.length, headers: existingHeaders.length };
  }

  let endpointCount = 0;
  let exchangeCount = 0;
  let headerCount = 0;

  if (existingEndpoints.length === 0) {
    const endpoints = [
      { brokerName: BROKER_NAME, category: "auth", endpointName: "totp_login", endpointPath: "/login/1.0/tradeApiLogin", httpMethod: "POST", baseUrlType: "login", contentType: "application/json", bodyFormat: "json", authType: "consumer_key", description: "TOTP Login - Step 1 of authentication", sortOrder: 1 },
      { brokerName: BROKER_NAME, category: "auth", endpointName: "mpin_validate", endpointPath: "/login/1.0/tradeApiValidate", httpMethod: "POST", baseUrlType: "login", contentType: "application/json", bodyFormat: "json", authType: "consumer_key_with_view", description: "MPIN Validate - Step 2 of authentication", sortOrder: 2 },
      { brokerName: BROKER_NAME, category: "order_place", endpointName: "place_order", endpointPath: "/quick/order/rule/ms/place", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Place regular order", sortOrder: 3 },
      { brokerName: BROKER_NAME, category: "order_modify", endpointName: "modify_order", endpointPath: "/quick/order/vr/modify", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Modify existing order", sortOrder: 4 },
      { brokerName: BROKER_NAME, category: "order_cancel", endpointName: "cancel_order", endpointPath: "/quick/order/cancel", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Cancel regular order", sortOrder: 5 },
      { brokerName: BROKER_NAME, category: "order_cancel", endpointName: "exit_cover_order", endpointPath: "/quick/order/co/exit", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Exit cover order", sortOrder: 6 },
      { brokerName: BROKER_NAME, category: "order_cancel", endpointName: "exit_bracket_order", endpointPath: "/quick/order/bo/exit", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Exit bracket order", sortOrder: 7 },
      { brokerName: BROKER_NAME, category: "order_history", endpointName: "order_history", endpointPath: "/quick/order/history", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Get order history by order number", sortOrder: 8 },
      { brokerName: BROKER_NAME, category: "data_get", endpointName: "order_book", endpointPath: "/quick/user/orders", httpMethod: "GET", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "none", authType: "session", description: "Get order book", sortOrder: 9 },
      { brokerName: BROKER_NAME, category: "data_get", endpointName: "trade_book", endpointPath: "/quick/user/trades", httpMethod: "GET", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "none", authType: "session", description: "Get trade book", sortOrder: 10 },
      { brokerName: BROKER_NAME, category: "positions", endpointName: "positions", endpointPath: "/quick/user/positions", httpMethod: "GET", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "none", authType: "session", description: "Get current positions", sortOrder: 11 },
      { brokerName: BROKER_NAME, category: "holdings", endpointName: "holdings", endpointPath: "/portfolio/v1/holdings", httpMethod: "GET", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "none", authType: "session", description: "Get portfolio holdings", sortOrder: 12 },
      { brokerName: BROKER_NAME, category: "margin", endpointName: "check_margin", endpointPath: "/quick/user/check-margin", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Check margin requirement", sortOrder: 13 },
      { brokerName: BROKER_NAME, category: "limits", endpointName: "limits", endpointPath: "/quick/user/limits", httpMethod: "POST", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "jdata_urlencoded", authType: "session", description: "Get available funds/limits", sortOrder: 14 },
      { brokerName: BROKER_NAME, category: "quotes", endpointName: "quotes", endpointPath: "/script-details/1.0/quotes/neosymbol/{exchange}|{token}/all", httpMethod: "GET", baseUrlType: "trading", contentType: "application/x-www-form-urlencoded", bodyFormat: "none", authType: "consumer_key_only", description: "Get live quotes", sortOrder: 15 },
      { brokerName: BROKER_NAME, category: "data_get", endpointName: "scrip_master_file_paths", endpointPath: "/script-details/1.0/masterscrip/file-paths", httpMethod: "GET", baseUrlType: "trading", contentType: "application/json", bodyFormat: "none", authType: "consumer_key_only", description: "Get scrip master file download URLs", sortOrder: 16 },
      { brokerName: BROKER_NAME, category: "data_get", endpointName: "get_client_ip", endpointPath: "/login/1.0/get-client-ip", httpMethod: "GET", baseUrlType: "login", contentType: "application/json", bodyFormat: "none", authType: "session", description: "Get Kotak-observed client IP for relay diagnostics", sortOrder: 17 },
    ];
    const inserted = await db.insert(broker_api_endpoints).values(endpoints).returning();
    endpointCount = inserted.length;
    console.log(`${LOG_PREFIX} Seeded ${endpointCount} endpoints`);
  }

  if (existingExchanges.length === 0) {
    const exchanges = [
      { brokerName: BROKER_NAME, universalCode: "NSE", brokerCode: "nse_cm", description: "NSE Cash Market" },
      { brokerName: BROKER_NAME, universalCode: "BSE", brokerCode: "bse_cm", description: "BSE Cash Market" },
      { brokerName: BROKER_NAME, universalCode: "NFO", brokerCode: "nse_fo", description: "NSE Futures & Options" },
      { brokerName: BROKER_NAME, universalCode: "BFO", brokerCode: "bse_fo", description: "BSE Futures & Options" },
      { brokerName: BROKER_NAME, universalCode: "MCX", brokerCode: "mcx_fo", description: "MCX Commodity Futures" },
      { brokerName: BROKER_NAME, universalCode: "CDS", brokerCode: "cde_fo", description: "Currency Derivatives" },
    ];
    const inserted = await db.insert(broker_exchange_maps).values(exchanges).returning();
    exchangeCount = inserted.length;
    console.log(`${LOG_PREFIX} Seeded ${exchangeCount} exchange mappings`);
  }

  if (existingHeaders.length === 0) {
    const headers = [
      { brokerName: BROKER_NAME, authType: "consumer_key", headerName: "Authorization", headerSource: "config_field", headerValue: "consumerKey", sortOrder: 1 },
      { brokerName: BROKER_NAME, authType: "consumer_key", headerName: "neo-fin-key", headerSource: "static", headerValue: "neotradeapi", sortOrder: 2 },
      { brokerName: BROKER_NAME, authType: "consumer_key", headerName: "Content-Type", headerSource: "static", headerValue: "application/json", sortOrder: 3 },
      { brokerName: BROKER_NAME, authType: "consumer_key_with_view", headerName: "Authorization", headerSource: "config_field", headerValue: "consumerKey", sortOrder: 1 },
      { brokerName: BROKER_NAME, authType: "consumer_key_with_view", headerName: "neo-fin-key", headerSource: "static", headerValue: "neotradeapi", sortOrder: 2 },
      { brokerName: BROKER_NAME, authType: "consumer_key_with_view", headerName: "Content-Type", headerSource: "static", headerValue: "application/json", sortOrder: 3 },
      { brokerName: BROKER_NAME, authType: "consumer_key_with_view", headerName: "Auth", headerSource: "config_field", headerValue: "viewToken", sortOrder: 4 },
      { brokerName: BROKER_NAME, authType: "consumer_key_with_view", headerName: "sid", headerSource: "config_field", headerValue: "sidView", sortOrder: 5 },
      { brokerName: BROKER_NAME, authType: "session", headerName: "accept", headerSource: "static", headerValue: "application/json", sortOrder: 0 },
      { brokerName: BROKER_NAME, authType: "session", headerName: "Sid", headerSource: "config_field", headerValue: "sessionId", sortOrder: 1 },
      { brokerName: BROKER_NAME, authType: "session", headerName: "Auth", headerSource: "config_field", headerValue: "accessToken", sortOrder: 2 },
      { brokerName: BROKER_NAME, authType: "session", headerName: "Content-Type", headerSource: "static", headerValue: "application/x-www-form-urlencoded", sortOrder: 3 },
      { brokerName: BROKER_NAME, authType: "session", headerName: "Authorization", headerSource: "config_field", headerValue: "consumerKey", sortOrder: 4, isActive: false },
      { brokerName: BROKER_NAME, authType: "session", headerName: "neo-fin-key", headerSource: "static", headerValue: "neotradeapi", sortOrder: 5 },
      { brokerName: BROKER_NAME, authType: "consumer_key_only", headerName: "Authorization", headerSource: "config_field", headerValue: "consumerKey", sortOrder: 1 },
    ];
    const inserted = await db.insert(broker_headers).values(headers).returning();
    headerCount = inserted.length;
    console.log(`${LOG_PREFIX} Seeded ${headerCount} header templates`);
  }

  return { endpoints: endpointCount || existingEndpoints.length, exchanges: exchangeCount || existingExchanges.length, headers: headerCount || existingHeaders.length };
}
