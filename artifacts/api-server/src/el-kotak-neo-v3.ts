// ═══════════════════════════════════════════════════════════════════════════════
// IMPORTS & CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════
import { db } from "./db";
import { isIP } from "node:net";
import { broker_api_endpoints, broker_exchange_maps, broker_headers } from "@workspace/db";
import type { BrokerConfig } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import TL from "./tl-kotak-neo-v3";
import { storage } from "./storage";
import { recordRestOrderFailure } from "./kotak-error-events";
import { normalizeKotakFailure, safeErrorMessage, type KotakFailure } from "./kotak-error-policy";
import { parseKotakOrderHistoryResponse, withKotakApiRequest } from "./kotak-order-reconciliation";

// ⚠️ SPECIAL INSTRUCTION: NO AI OR DEVELOPER IS PERMITTED TO UNLOCK, MODIFY, OR TAMPER WITH ANY 🔒 LOCKED BLOCK WITHOUT EXPLICIT, PRIOR AUTHORIZATION FROM THE USER.
// ⚠️ CODING RULE: Any task that requires modifying a 🔒 LOCKED BLOCK MUST (a) explicitly name the locked block in the task description, and (b) obtain the user's written permission before the block is opened. No exceptions.
//
// 📋 EL PERMANENT INVARIANTS — rules established through production incidents; never reverse without user sign-off:
//   [EL-1] executeRelayFetch always injects x-target-url and x-relay-secret headers — never bypass.
//   [EL-2] executeRequest is the single dispatch path — never add a second path that skips it.
//   [EL-3] authenticate is a strict two-step sequence: TOTP first, then MPIN. Kotak API enforces this — never swap or merge steps.
//   [EL-4] placeOrder / modifyOrder / cancelOrder must call TL.buildRequestPayload() before constructing the broker payload.

const BROKER_NAME = "kotak_neo_v3";
const LOG_PREFIX = "[EL]";
const LOGIN_BASE_URL = "https://mis.kotaksecurities.com";

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES & INTERFACES
// ═══════════════════════════════════════════════════════════════════════════════
interface EndpointEntry {
  id: number;
  category: string;
  endpointName: string;
  endpointPath: string;
  httpMethod: string;
  baseUrlType: string;
  contentType: string;
  bodyFormat: string;
  authType: string;
  description: string | null;
}

interface ExchangeMapEntry {
  universalCode: string;
  brokerCode: string;
}

interface HeaderEntry {
  authType: string;
  headerName: string;
  headerSource: string;
  headerValue: string;
}

interface ELStatus {
  isReady: boolean;
  brokerName: string;
  endpointCount: number;
  exchangeMapCount: number;
  headerCount: number;
  categories: string[];
  endpointNames: string[];
  lastLoadTime: string | null;
  lastLoadDurationMs: number | null;
  initError: string | null;
  tlReady: boolean;
}

interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  sessionExpired?: boolean;
  failure?: KotakFailure;
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXECUTION LAYER CLASS
// ═══════════════════════════════════════════════════════════════════════════════
class ExecutionLayer {
  // ─── Class Properties ──────────────────────────────────────────────────────
  private endpoints: EndpointEntry[] = [];
  private endpointsByCategory: Map<string, EndpointEntry[]> = new Map();
  private endpointByName: Map<string, EndpointEntry> = new Map();
  private exchangeMap: Map<string, string> = new Map();
  private reverseExchangeMap: Map<string, string> = new Map();
  private headersByAuthType: Map<string, HeaderEntry[]> = new Map();

  private ready = false;
  private lastLoadTime: string | null = null;
  private lastLoadDurationMs: number | null = null;
  private initError: string | null = null;
  private reloading = false;
  private reloadPromise: Promise<void> | null = null;

  // ─── Init & Load ─────────────────────────────────────────────────────────
  async init(): Promise<void> {
    const start = Date.now();
    console.log(`${LOG_PREFIX} Initializing Execution Layer for ${BROKER_NAME}...`);

    try {
      const rawEndpoints = await db
        .select()
        .from(broker_api_endpoints)
        .where(eq(broker_api_endpoints.brokerName, BROKER_NAME));

      if (rawEndpoints.length === 0) {
        this.ready = false;
        this.initError = `No API endpoints found for ${BROKER_NAME}`;
        console.error(`${LOG_PREFIX} FAIL: ${this.initError}`);
        return;
      }

      this.endpoints = rawEndpoints.map((r) => ({
        id: r.id,
        category: r.category,
        endpointName: r.endpointName,
        endpointPath: r.endpointPath,
        httpMethod: r.httpMethod,
        baseUrlType: r.baseUrlType,
        contentType: r.contentType,
        bodyFormat: r.bodyFormat,
        authType: r.authType,
        description: r.description,
      }));

      const rawExchanges = await db
        .select()
        .from(broker_exchange_maps)
        .where(eq(broker_exchange_maps.brokerName, BROKER_NAME));

      if (rawExchanges.length === 0) {
        this.ready = false;
        this.initError = `No exchange mappings found for ${BROKER_NAME}`;
        console.error(`${LOG_PREFIX} FAIL: ${this.initError}`);
        return;
      }

      const rawHeaders = await db
        .select()
        .from(broker_headers)
        .where(and(eq(broker_headers.brokerName, BROKER_NAME), eq(broker_headers.isActive, true)));

      if (rawHeaders.length === 0) {
        this.ready = false;
        this.initError = `No header templates found for ${BROKER_NAME}`;
        console.error(`${LOG_PREFIX} FAIL: ${this.initError}`);
        return;
      }

      this.buildMaps(rawExchanges, rawHeaders);

      const elapsed = Date.now() - start;
      this.lastLoadTime = new Date().toISOString();
      this.lastLoadDurationMs = elapsed;
      this.initError = null;
      this.ready = true;

      const categories = [...this.endpointsByCategory.keys()];
      console.log(
        `${LOG_PREFIX} Ready — ${this.endpoints.length} endpoints, ${this.exchangeMap.size} exchanges, ${rawHeaders.length} headers, ${categories.length} categories [${categories.join(", ")}] loaded in ${elapsed}ms`,
      );
    } catch (error: any) {
      this.ready = false;
      this.initError = error.message;
      console.error(`${LOG_PREFIX} Init failed: ${error.message}`);
    }
  }

  // ─── Map Building ───────────────────────────────────────────────────────
  private buildMaps(
    rawExchanges: { universalCode: string; brokerCode: string }[],
    rawHeaders: { authType: string; headerName: string; headerSource: string; headerValue: string }[],
  ): void {
    this.endpointsByCategory.clear();
    this.endpointByName.clear();
    this.exchangeMap.clear();
    this.reverseExchangeMap.clear();
    this.headersByAuthType.clear();

    for (const ep of this.endpoints) {
      this.endpointByName.set(ep.endpointName, ep);
      if (!this.endpointsByCategory.has(ep.category)) {
        this.endpointsByCategory.set(ep.category, []);
      }
      this.endpointsByCategory.get(ep.category)!.push(ep);
    }

    for (const ex of rawExchanges) {
      this.exchangeMap.set(ex.universalCode, ex.brokerCode);
      this.reverseExchangeMap.set(ex.brokerCode, ex.universalCode);
    }

    for (const h of rawHeaders) {
      if (!this.headersByAuthType.has(h.authType)) {
        this.headersByAuthType.set(h.authType, []);
      }
      this.headersByAuthType.get(h.authType)!.push({
        authType: h.authType,
        headerName: h.headerName,
        headerSource: h.headerSource,
        headerValue: h.headerValue,
      });
    }
  }

  // ─── Reload ─────────────────────────────────────────────────────────────
  async ensureReady(): Promise<boolean> {
    if (this.ready) return true;
    console.warn(`${LOG_PREFIX} Auto-recovery: re-initializing after DB connection drop`);
    if (this.reloadPromise) {
      await this.reloadPromise;
    } else {
      await this.reload();
    }
    return this.ready;
  }

  async reload(): Promise<void> {
    if (this.reloading && this.reloadPromise) {
      await this.reloadPromise;
      return;
    }
    this.reloading = true;
    this.reloadPromise = (async () => {
      try {
        console.log(`${LOG_PREFIX} Reloading from database...`);
        await this.init();
      } finally {
        this.reloading = false;
        this.reloadPromise = null;
      }
    })();
    await this.reloadPromise;
  }

  // ─── Status & Diagnostics ────────────────────────────────────────────────
  isReady(): boolean {
    return this.ready;
  }

  getStatus(): ELStatus {
    return {
      isReady: this.ready,
      brokerName: BROKER_NAME,
      endpointCount: this.endpoints.length,
      exchangeMapCount: this.exchangeMap.size,
      headerCount: [...this.headersByAuthType.values()].reduce((sum, arr) => sum + arr.length, 0),
      categories: [...this.endpointsByCategory.keys()],
      endpointNames: this.endpoints.map((e) => e.endpointName),
      lastLoadTime: this.lastLoadTime,
      lastLoadDurationMs: this.lastLoadDurationMs,
      initError: this.initError,
      tlReady: TL.isReady(),
    };
  }

  // ─── Exchange Mapping ───────────────────────────────────────────────────
  mapExchange(universalCode: string | null | undefined): string {
    if (!universalCode) return "nse_fo";
    return this.exchangeMap.get(universalCode.toUpperCase()) || universalCode.toLowerCase();
  }

  reverseMapExchange(brokerCode: string | null | undefined): string {
    if (!brokerCode) return "NFO";
    return this.reverseExchangeMap.get(brokerCode) || brokerCode.toUpperCase();
  }

  // ─── URL / Header / Body Helpers ─────────────────────────────────────────
  private getEndpoint(name: string): EndpointEntry | null {
    return this.endpointByName.get(name) || null;
  }

  private buildHeaders(
    authType: string,
    configFields: Record<string, string | null>,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    const templates = this.headersByAuthType.get(authType) || [];

    for (const t of templates) {
      if (t.headerSource === "static") {
        headers[t.headerName] = t.headerValue;
      } else if (t.headerSource === "config_field") {
        const value = configFields[t.headerValue];
        if (value) {
          headers[t.headerName] = value;
        }
      }
    }

    return headers;
  }

  private buildHeadersForEndpoint(
    endpoint: EndpointEntry,
    configFields: Record<string, string | null>,
  ): Record<string, string> {
    const headers = this.buildHeaders(endpoint.authType, configFields);
    if (!headers["Content-Type"] && !headers["content-type"] && endpoint.httpMethod !== "GET") {
      headers["Content-Type"] = endpoint.contentType;
    }
    return headers;
  }

  private resolveUrl(endpoint: EndpointEntry, baseUrl?: string | null): string {
    if (endpoint.baseUrlType === "login") {
      return `${LOGIN_BASE_URL}${endpoint.endpointPath}`;
    }
    if (baseUrl) {
      return `${baseUrl}${endpoint.endpointPath}`;
    }
    return endpoint.endpointPath;
  }

  private formatBody(
    bodyFormat: string,
    data: Record<string, any>,
  ): { body: string | URLSearchParams; contentType?: string } | null {
    if (bodyFormat === "none") return null;

    if (bodyFormat === "json") {
      return { body: JSON.stringify(data) };
    }

    if (bodyFormat === "jdata_urlencoded") {
      const stringified: Record<string, string> = {};
      for (const [k, v] of Object.entries(data)) {
        if (v === undefined || v === null) continue;
        stringified[k] = String(v);
      }
      return { body: new URLSearchParams({ jData: JSON.stringify(stringified) }).toString() };
    }

    return { body: JSON.stringify(data) };
  }

  // 🔒 LOCKED BLOCK START — EL relay dispatch: executeRelayFetch + executeRequest are the sole network dispatch chain; never bypass or add a parallel path [EL-1, EL-2]
  // ─── Bangalore Relay ─────────────────────────────────────────────────────
  private async executeRelayFetch(targetUrl: string, options: RequestInit): Promise<Response> {
    const RELAY_URL = process.env.RELAY_TARGET_URL;
    const RELAY_SECRET = process.env.RELAY_SECRET_KEY;

    if (!RELAY_URL || !RELAY_SECRET) {
      throw new Error("CRITICAL: RELAY_TARGET_URL or RELAY_SECRET_KEY missing from environment.");
    }

    const relayOptions: RequestInit = {
      ...options,
      headers: {
        ...(options.headers as Record<string, string>),
        "x-target-url": targetUrl,
        "x-relay-secret": RELAY_SECRET,
      },
    };

    return withKotakApiRequest(() => fetch(RELAY_URL, relayOptions));
  }

  // ─── Request Execution ──────────────────────────────────────────────────
  private async executeRequest(
    endpoint: EndpointEntry,
    headers: Record<string, string>,
    baseUrl?: string | null,
    body?: Record<string, any>,
    responseInfo?: { httpStatus: number | null },
  ): Promise<any> {
    const url = this.resolveUrl(endpoint, baseUrl);

    const fetchOptions: RequestInit = {
      method: endpoint.httpMethod,
      headers,
    };

    if (body && endpoint.httpMethod !== "GET") {
      const formatted = this.formatBody(endpoint.bodyFormat, body);
      if (formatted) {
        fetchOptions.body = formatted.body;
      }
    }

    const response = await this.executeRelayFetch(url, fetchOptions);
    // User-authorized #361: additive metadata only; preserve sole relay dispatch.
    if (responseInfo) responseInfo.httpStatus = response.status;
    return response.json();
  }
  // 🔒 LOCKED BLOCK END

  // 🔒 LOCKED BLOCK START — EL authenticate: TOTP→MPIN two-step is enforced by Kotak API; never swap, merge, or skip either step [EL-3]
  // ─── Authentication (TOTP + MPIN two-step) ──────────────────────────────
  async authenticate(
    config: BrokerConfig,
    totp: string,
  ): Promise<ApiResponse<{ viewToken: string; sidView: string; sessionToken: string; sidSession: string; baseUrl: string; dataCenter?: string | null; feedUrl?: string | null }>> {
    if (!this.ready) {
      const recovered = await this.ensureReady();
      if (!recovered) {
        return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };
      }
    }

    try {
      const totpEndpoint = this.getEndpoint("totp_login");
      if (!totpEndpoint) {
        return { success: false, error: "totp_login endpoint not configured in database" };
      }

      const totpHeaders = this.buildHeadersForEndpoint(totpEndpoint, {
        consumerKey: config.consumerKey,
      });

      const totpBody = TL.isReady()
        ? TL.translateRequest("auth", {
            mobileNumber: config.mobileNumber,
            ucc: config.ucc,
            totp: totp,
          }).payload
        : { mobileNumber: config.mobileNumber, ucc: config.ucc, totp };

      const totpData = await this.executeRequest(totpEndpoint, totpHeaders, null, totpBody);

      if (!totpData?.data?.token || !totpData?.data?.sid) {
        return {
          success: false,
          error: totpData?.message || totpData?.error || "TOTP validation failed",
        };
      }

      const viewToken = totpData.data.token;
      const sidView = totpData.data.sid;

      const mpinEndpoint = this.getEndpoint("mpin_validate");
      if (!mpinEndpoint) {
        return { success: false, error: "mpin_validate endpoint not configured in database" };
      }

      const mpinHeaders = this.buildHeadersForEndpoint(mpinEndpoint, {
        consumerKey: config.consumerKey,
        viewToken,
        sidView,
      });

      const mpinBody = TL.isReady()
        ? TL.translateRequest("auth", { mpin: config.mpin }).payload
        : { mpin: config.mpin };

      const mpinData = await this.executeRequest(mpinEndpoint, mpinHeaders, null, mpinBody);
      const mpinResponseData = mpinData?.data;
      const feedUrlFieldPresent = !!mpinResponseData
        && Object.prototype.hasOwnProperty.call(mpinResponseData, "feedUrl");
      const feedUrlUsable = typeof mpinResponseData?.feedUrl === "string"
        && mpinResponseData.feedUrl.trim().length > 0;
      const sidFieldPresent = !!mpinResponseData
        && Object.prototype.hasOwnProperty.call(mpinResponseData, "sid");
      console.info("[Kotak EL] MPIN response field presence", JSON.stringify({
        feedUrlFieldPresent,
        feedUrlUsable,
        sidFieldPresent,
      }));

      if (!mpinData?.data?.token || !mpinData?.data?.sid || !mpinData?.data?.baseUrl) {
        return {
          success: false,
          error: mpinData?.message || mpinData?.error || "MPIN validation failed",
        };
      }

      return {
        success: true,
        data: {
          viewToken,
          sidView,
          sessionToken: mpinData.data.token,
          sidSession: mpinData.data.sid,
          baseUrl: mpinData.data.baseUrl,
          dataCenter: mpinData.data.dataCenter || null,
          feedUrl: feedUrlUsable ? mpinResponseData.feedUrl.trim() : null,
        },
        message: "Authentication successful - Trading session established",
      };
    } catch (error: any) {
      return {
        success: false,
        error: error.message || "Authentication error",
      };
    }
  }
  // 🔒 LOCKED BLOCK END

  // 🔒 LOCKED BLOCK START — EL order management: placeOrder/modifyOrder/cancelOrder must each call TL.buildRequestPayload() before constructing broker payload [EL-4]
  // ─── Order Management (place, modify, cancel) ───────────────────────────
  async placeOrder(
    config: BrokerConfig,
    universalParams: Record<string, any>,
  ): Promise<ApiResponse<{ orderNo: string }>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    const responseInfo = { httpStatus: null as number | null };
    try {
      const endpoint = this.getEndpoint("place_order");
      if (!endpoint) return { success: false, error: "place_order endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      let body: Record<string, any>;
      if (TL.isReady()) {
        const result = TL.buildRequestPayload("order_place", universalParams, true);
        body = result.payload;
        if (result.unmapped.length > 0) {
          console.warn(`${LOG_PREFIX} placeOrder unmapped fields: [${result.unmapped.join(", ")}]`);
        }
      } else {
        body = universalParams;
      }

      const data = await this.executeRequest(endpoint, headers, config.baseUrl, body, responseInfo);

      if (data?.nOrdNo && (responseInfo.httpStatus ?? 0) < 400 && !data?.emsg && !data?.errMsg && String(data?.stat).toLowerCase() !== "not_ok") {
        return {
          success: true,
          data: { orderNo: data.nOrdNo },
          message: `Order placed successfully. Order No: ${data.nOrdNo}`,
        };
      }

      const failure = await recordRestOrderFailure(storage, config, "place_order", data, responseInfo.httpStatus, "Order placement failed");
      return {
        success: false,
        error: failure.errorMessage, failure,
        sessionExpired: this.isSessionError(data),
      };
    } catch (error: any) {
      const failure = await recordRestOrderFailure(storage, config, "place_order", null, responseInfo.httpStatus, "Order placement transport/response error; broker outcome unconfirmed");
      return { success: false, error: failure.errorMessage, failure };
    }
  }

  async modifyOrder(
    config: BrokerConfig,
    universalParams: Record<string, any>,
  ): Promise<ApiResponse<{ orderNo: string }>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    const responseInfo = { httpStatus: null as number | null };
    try {
      const endpoint = this.getEndpoint("modify_order");
      if (!endpoint) return { success: false, error: "modify_order endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      let body: Record<string, any>;
      if (TL.isReady()) {
        const result = TL.buildRequestPayload("order_modify", universalParams, true);
        body = result.payload;
      } else {
        body = universalParams;
      }

      const data = await this.executeRequest(endpoint, headers, config.baseUrl, body, responseInfo);

      if (data?.nOrdNo && (responseInfo.httpStatus ?? 0) < 400 && !data?.emsg && !data?.errMsg && String(data?.stat).toLowerCase() !== "not_ok") {
        return {
          success: true,
          data: { orderNo: data.nOrdNo },
          message: `Order modified successfully. Order No: ${data.nOrdNo}`,
        };
      }

      const failure = await recordRestOrderFailure(storage, config, "modify_order", data, responseInfo.httpStatus, "Order modification failed", String(universalParams.orderNo ?? "") || undefined);
      return { success: false, error: failure.errorMessage, failure };
    } catch (error: any) {
      const failure = await recordRestOrderFailure(storage, config, "modify_order", null, responseInfo.httpStatus, "Order modification transport/response error");
      return { success: false, error: failure.errorMessage, failure };
    }
  }

  async cancelOrder(
    config: BrokerConfig,
    orderNo: string,
    orderType: "regular" | "cover" | "bracket" = "regular",
    afterMarketOrder = false,
  ): Promise<ApiResponse> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    const responseInfo = { httpStatus: null as number | null };
    try {
      const endpointName =
        orderType === "cover" ? "exit_cover_order" :
        orderType === "bracket" ? "exit_bracket_order" :
        "cancel_order";

      const endpoint = this.getEndpoint(endpointName);
      if (!endpoint) return { success: false, error: `${endpointName} endpoint not configured` };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      let body: Record<string, any>;
      if (TL.isReady()) {
        const result = TL.buildRequestPayload("order_cancel", {
          orderNo,
          afterMarketOrder: afterMarketOrder ? "YES" : "NO",
        });
        body = result.payload;
      } else {
        body = { on: orderNo, am: afterMarketOrder ? "YES" : "NO" };
      }

      const data = await this.executeRequest(endpoint, headers, config.baseUrl, body, responseInfo);

      if ((responseInfo.httpStatus ?? 0) < 400 && !data?.errMsg && !data?.emsg && String(data?.stat).toLowerCase() === "ok") {
        return { success: true, message: `Order ${orderNo} cancelled successfully` };
      }

      const failure = await recordRestOrderFailure(storage, config, "cancel_order", data, responseInfo.httpStatus, "Order cancellation failed", orderNo);
      return { success: false, error: failure.errorMessage, failure };
    } catch (error: any) {
      const failure = await recordRestOrderFailure(storage, config, "cancel_order", null, responseInfo.httpStatus, "Order cancellation transport/response error", orderNo);
      return { success: false, error: failure.errorMessage, failure };
    }
  }
  // 🔒 LOCKED BLOCK END

  // ─── Data Retrieval (orderBook, tradeBook, positions, holdings, history) ─
  async getOrderBook(config: BrokerConfig): Promise<ApiResponse<unknown[]>> {
    return this.executeGetRequest(config, "order_book", "data_get");
  }

  async getTradeBook(config: BrokerConfig): Promise<ApiResponse<unknown[]>> {
    return this.executeGetRequest(config, "trade_book", "data_get");
  }

  async getPositions(config: BrokerConfig): Promise<ApiResponse<unknown[]>> {
    return this.executeGetRequest(config, "positions", "positions");
  }

  async getHoldings(config: BrokerConfig): Promise<ApiResponse<unknown[]>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint("holdings");
      if (!endpoint) return { success: false, error: "holdings endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      const data = await this.executeRequest(endpoint, headers, config.baseUrl);

      if (data?.error && Array.isArray(data.error)) {
        const errorMsg = data.error[0]?.message || "Unknown error";
        const errorCode = data.error[0]?.code;
        return {
          success: false,
          error: errorMsg,
          sessionExpired: errorCode === 401 || errorMsg.toLowerCase().includes("invalid session"),
        };
      }

      const items = this.extractArray(data);
      if (TL.isReady() && items.length > 0) {
        const translated = items.map((item: Record<string, any>) =>
          TL.translateResponse("holdings", item).payload,
        );
        return { success: true, data: translated };
      }

      return { success: true, data: items };
    } catch (error: any) {
      return { success: false, error: error.message || "Holdings error" };
    }
  }

  async getQuote(
    config: BrokerConfig,
    exchange: string,
    token: string,
    retryOptions: { retryCount?: number; retryDelayMs?: number } = {},
  ): Promise<{ success: boolean; ltp?: number; error?: string }> {
    if (!this.ready && !(await this.ensureReady())) {
      return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };
    }

    const endpoint = this.getEndpoint("quotes");
    if (!endpoint) return { success: false, error: "quotes endpoint not configured" };

    const headers = this.buildHeadersForEndpoint(endpoint, {
      accessToken: config.accessToken,
      sessionId: config.sessionId,
      consumerKey: config.consumerKey,
    });

    const url = `${config.baseUrl}/script-details/1.0/quotes/neosymbol/${exchange}|${token}/all`;

    const requestedRetryCount = Number.isFinite(retryOptions.retryCount)
      ? Math.trunc(retryOptions.retryCount!)
      : 3;
    const retryCount = Math.min(5, Math.max(1, requestedRetryCount));
    const requestedRetryDelayMs = Number.isFinite(retryOptions.retryDelayMs)
      ? Math.trunc(retryOptions.retryDelayMs!)
      : 1_000;
    const retryDelayMs = Math.min(30_000, Math.max(0, requestedRetryDelayMs));
    const keywords = ["ltp", "lastPrice", "last_price", "last_traded_price", "LTP"];
    let lastError = "";
    for (let attempt = 1; attempt <= retryCount; attempt++) {
      try {
        const res = await this.executeRelayFetch(url, { method: "GET", headers });
        if (res.status === 401 || res.status === 403) {
          return { success: false, error: `API auth error: ${res.status} ${res.statusText}` };
        }
        if (!res.ok) {
          throw new Error(`API error: ${res.status} ${res.statusText}`);
        }
        const data = await res.json();
        // RECURSIVE DEEP SEARCH FOR LTP (Resilient against API shape-shifts)
        const ltpValue = this.findKeyDeep(data, keywords);
        if (ltpValue !== undefined && ltpValue !== null) {
          const ltp = Number(ltpValue);
          if (Number.isFinite(ltp) && ltp > 0) return { success: true, ltp };
        }
        throw new Error("Quote response did not contain a valid positive LTP");
      } catch (err: any) {
        lastError = err.message || String(err);
        if (attempt < retryCount) {
          console.log(`${LOG_PREFIX} Quote retry attempt ${attempt + 1}/${retryCount} for ${exchange}|${token} after ${retryDelayMs}ms`);
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }
    }

    return { success: false, error: `Quote fetch failed after ${retryCount} attempt(s). Last error: ${lastError}` };
  }

  async getOrderHistory(
    config: BrokerConfig,
    orderNo: string,
  ): Promise<ApiResponse<unknown[]>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint("order_history");
      if (!endpoint) return { success: false, error: "order_history endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      let body: Record<string, any>;
      if (TL.isReady()) {
        const result = TL.buildRequestPayload("order_history", { orderNo });
        body = result.payload;
      } else {
        body = { nOrdNo: orderNo };
      }

      const responseInfo = { httpStatus: null as number | null };
      const data = await this.executeRequest(endpoint, headers, config.baseUrl, body, responseInfo);
      const parsed = parseKotakOrderHistoryResponse(data, orderNo);
      if (!parsed.success) {
        const failure = normalizeKotakFailure(
          data,
          "order_history",
          responseInfo.httpStatus,
          parsed.error,
          [config.accessToken, config.sessionId, config.consumerKey],
        );
        const error = safeErrorMessage(failure.errorMessage, [
          config.accessToken,
          config.sessionId,
          config.consumerKey,
        ]);
        return { success: false, error, failure: { ...failure, errorMessage: error } };
      }
      return { success: true, data: parsed.rows };
    } catch (error: any) {
      const safeError = safeErrorMessage(error?.message || "Order history error", [
        config.accessToken,
        config.sessionId,
        config.consumerKey,
      ]);
      return { success: false, error: safeError };
    }
  }

  // ─── Margin & Limits ────────────────────────────────────────────────────
  async checkMargin(
    config: BrokerConfig,
    universalParams: Record<string, any>,
    bypassTL = false,
  ): Promise<ApiResponse<unknown>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint("check_margin");
      if (!endpoint) return { success: false, error: "check_margin endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      let body: Record<string, any>;
      if (!bypassTL && TL.isReady()) {
        const result = TL.buildRequestPayload("margin", universalParams);
        body = result.payload;
      } else {
        body = universalParams;
      }

      const data = await this.executeRequest(endpoint, headers, config.baseUrl, body);
      return { success: true, data };
    } catch (error: any) {
      return { success: false, error: error.message || "Margin check error" };
    }
  }

  async getLimits(
    config: BrokerConfig,
    exchange = "ALL",
    segment = "ALL",
    product = "ALL",
  ): Promise<ApiResponse<unknown>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint("limits");
      if (!endpoint) return { success: false, error: "limits endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      let body: Record<string, any>;
      if (TL.isReady()) {
        const result = TL.buildRequestPayload("limits", {
          exchange,
          segment,
          productType: product,
        });
        body = result.payload;
      } else {
        body = { exch: exchange, seg: segment, prod: product };
      }

      const data = await this.executeRequest(endpoint, headers, config.baseUrl, body);
      return { success: true, data };
    } catch (error: any) {
      return { success: false, error: error.message || "Limits error" };
    }
  }

  // ─── Quotes ─────────────────────────────────────────────────────────────
  async getQuotes(
    config: BrokerConfig,
    exchange: string,
    token: string,
  ): Promise<ApiResponse<unknown>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint("quotes");
      if (!endpoint) return { success: false, error: "quotes endpoint not configured" };

      const resolvedPath = endpoint.endpointPath
        .replace("{exchange}", exchange)
        .replace("{token}", token);

      const headers = this.buildHeadersForEndpoint(endpoint, {
        consumerKey: config.consumerKey,
      });

      const url = config.baseUrl
        ? `${config.baseUrl}${resolvedPath}`
        : resolvedPath;

      const response = await this.executeRelayFetch(url, { method: "GET", headers });
      const data = await response.json();

      return { success: true, data };
    } catch (error: any) {
      return { success: false, error: error.message || "Quotes error" };
    }
  }

  // ─── Scrip Master ───────────────────────────────────────────────────────
  async getScripMasterFilePaths(
    config: BrokerConfig,
  ): Promise<ApiResponse<any>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint("scrip_master_file_paths");
      if (!endpoint) return { success: false, error: "scrip_master_file_paths endpoint not configured" };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      const url = config.baseUrl
        ? `${config.baseUrl}${endpoint.endpointPath}`
        : endpoint.endpointPath;

      const response = await this.executeRelayFetch(url, { method: "GET", headers });
      const data = await response.json();

      return { success: true, data };
    } catch (error: any) {
      return { success: false, error: error.message || "Scrip master file paths error" };
    }
  }

  // ─── Connectivity Test ──────────────────────────────────────────────────
  async testConnectivity(consumerKey?: string): Promise<ApiResponse> {
    try {
      const totpEndpoint = this.getEndpoint("totp_login");
      if (!totpEndpoint) {
        return { success: false, error: "totp_login endpoint not configured in database" };
      }

      const url = this.resolveUrl(totpEndpoint);

      const headers = this.buildHeadersForEndpoint(totpEndpoint, {
        consumerKey: consumerKey || null,
      });

      const response = await this.executeRelayFetch(url, {
        method: totpEndpoint.httpMethod,
        headers,
        body: JSON.stringify({ mobileNumber: "", ucc: "", totp: "" }),
      });

      if (response.status < 500) {
        return { success: true, message: "Kotak Neo API servers are reachable" };
      }

      return { success: false, error: `Server returned status ${response.status}` };
    } catch (error: any) {
      return {
        success: false,
        error: error.message || "Network error",
        message: "Unable to reach Kotak Neo API servers",
      };
    }
  }

  async getKotakObservedIp(config: BrokerConfig): Promise<ApiResponse<{
    ip?: string;
    kotakTime?: string | null;
    httpStatus: number | null;
    kotakCode?: string | null;
  }>> {
    if (!this.ready && !(await this.ensureReady())) {
      return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };
    }

    const endpoint = this.getEndpoint("get_client_ip");
    if (!endpoint) return { success: false, error: "get_client_ip endpoint not configured" };
    if (!config.consumerKey || !config.accessToken || !config.sessionId) {
      return { success: false, error: "A connected Kotak session with required credentials is needed." };
    }

    const responseInfo = { httpStatus: null as number | null };
    const secrets = [config.consumerKey, config.accessToken, config.sessionId];
    try {
      const body = await this.executeRequest(endpoint, {
        Authorization: config.consumerKey,
        Sid: config.sessionId,
        Auth: config.accessToken,
        accept: "application/json",
      }, null, undefined, responseInfo);
      const ipValue = body?.data?.[0]?.ip;
      const ip = typeof ipValue === "string" ? ipValue.trim() : "";
      const kotakTimeValue = body?.data?.[0]?.time;
      const kotakTime = typeof kotakTimeValue === "string" ? kotakTimeValue.slice(0, 80) : null;
      const kotakCode = body?.stCode === undefined || body?.stCode === null
        ? null
        : safeErrorMessage(String(body.stCode), secrets);
      if (
        responseInfo.httpStatus !== null &&
        responseInfo.httpStatus >= 200 &&
        responseInfo.httpStatus < 300 &&
        isIP(ip)
      ) {
        return {
          success: true,
          data: { ip, kotakTime, httpStatus: responseInfo.httpStatus, kotakCode },
        };
      }

      const brokerMessage = body?.errMsg ?? body?.message ?? body?.errorMessage;
      return {
        success: false,
        error: safeErrorMessage(
          brokerMessage ?? `Kotak did not return a valid client IP (HTTP ${responseInfo.httpStatus ?? "unknown"}).`,
          secrets,
        ),
        data: { httpStatus: responseInfo.httpStatus, kotakCode },
      };
    } catch (error: any) {
      return {
        success: false,
        error: safeErrorMessage(error?.message || "Kotak IP check failed.", secrets),
        data: { httpStatus: responseInfo.httpStatus },
      };
    }
  }

  // ─── Response Helpers ───────────────────────────────────────────────────
  private async executeGetRequest(
    config: BrokerConfig,
    endpointName: string,
    tlCategory: string,
  ): Promise<ApiResponse<unknown[]>> {
    if (!this.ready && !(await this.ensureReady())) return { success: false, error: `EL not ready: ${this.initError || "initialization failed"}` };

    try {
      const endpoint = this.getEndpoint(endpointName);
      if (!endpoint) return { success: false, error: `${endpointName} endpoint not configured` };

      const headers = this.buildHeadersForEndpoint(endpoint, {
        accessToken: config.accessToken,
        sessionId: config.sessionId,
        consumerKey: config.consumerKey,
      });

      const data = await this.executeRequest(endpoint, headers, config.baseUrl);
      const items = this.extractArray(data);

      if (TL.isReady() && items.length > 0) {
        const translated = items.map((item: Record<string, any>) =>
          TL.translateResponse(tlCategory, item).payload,
        );
        return { success: true, data: translated };
      }

      return { success: true, data: items };
    } catch (error: any) {
      return { success: false, error: error.message || `${endpointName} error` };
    }
  }

  /**
   * Recursively searches a JSON tree for an array of possible keywords.
   * Provides resilience against structural shifts and keyword renaming.
   */
  private findKeyDeep(obj: any, targetKeys: string[]): any {
    if (obj === null || typeof obj !== "object") return undefined;

    // 1. Check if any of our target keywords exist at this level
    for (const key of targetKeys) {
      if (key in obj && obj[key] !== null && obj[key] !== undefined) {
        return obj[key];
      }
    }

    // 2. Recursively search all nested values (objects and arrays)
    for (const val of Object.values(obj)) {
      const found = this.findKeyDeep(val, targetKeys);
      if (found !== undefined) return found;
    }

    return undefined;
  }

  private extractArray(data: any): any[] {
    if (Array.isArray(data)) return data;
    if (data?.data && Array.isArray(data.data)) return data.data;
    if (data?.stat === "Ok" && data?.result && Array.isArray(data.result)) return data.result;
    if (data?.equityHoldings && Array.isArray(data.equityHoldings)) return data.equityHoldings;
    if (data?.holdings && Array.isArray(data.holdings)) return data.holdings;
    return [];
  }

  private isSessionError(data: any): boolean {
    if (!data) return false;
    if (data.error && Array.isArray(data.error)) {
      const code = data.error[0]?.code;
      const msg = data.error[0]?.message || "";
      return code === 401 || msg.toLowerCase().includes("invalid session");
    }
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SINGLETON EXPORT
// ═══════════════════════════════════════════════════════════════════════════════
const EL = new ExecutionLayer();

export default EL;
export { ExecutionLayer };
export type { ELStatus, ApiResponse };
