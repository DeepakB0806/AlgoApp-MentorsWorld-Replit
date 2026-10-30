import type { IStorage } from "./storage";
import type { ExchangeSetting } from "@workspace/db";

const LOG_PREFIX = "[MARKET-CAL]";
const CALENDAR_RETRY_MS = 60_000;

interface CalendarSnapshot {
  year: number;
  settings: Map<string, ExchangeSetting>;
  holidays: Map<string, Set<string>>;
}

export interface ExchangeSessionStatus {
  isOpen: boolean;
  known: boolean;
}

const snapshots = new WeakMap<IStorage, CalendarSnapshot>();
const pendingLoads = new WeakMap<IStorage, Promise<CalendarSnapshot | null>>();
const failedLoads = new WeakMap<IStorage, { year: number; retryAt: number }>();
const calendarChangeListeners = new Set<() => void>();

function currentISTYear(): number {
  return Number(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
  }).format(new Date()));
}

async function loadCalendarSnapshot(
  storage: IStorage,
  force = false,
): Promise<CalendarSnapshot | null> {
  const year = currentISTYear();
  const cached = snapshots.get(storage);
  if (!force && cached?.year === year) return cached;

  const failed = failedLoads.get(storage);
  if (!force && failed?.year === year && failed.retryAt > Date.now()) return null;

  const pending = pendingLoads.get(storage);
  if (!force && pending) return pending;

  if (force) {
    snapshots.delete(storage);
    failedLoads.delete(storage);
  }

  const load = (async () => {
    try {
      const [settings, holidays] = await Promise.all([
        storage.getExchangeSettings(),
        storage.getMarketHolidays(year),
      ]);
      const snapshot: CalendarSnapshot = {
        year,
        settings: new Map(settings.map((row) => [row.exchange.toUpperCase(), row])),
        holidays: new Map(),
      };
      for (const holiday of holidays) {
        if (!holiday.isTradingHoliday) continue;
        const key = holiday.exchange.toUpperCase();
        if (!snapshot.holidays.has(key)) snapshot.holidays.set(key, new Set());
        snapshot.holidays.get(key)!.add(holiday.date);
      }
      snapshots.set(storage, snapshot);
      failedLoads.delete(storage);
      return snapshot;
    } catch (err: any) {
      failedLoads.set(storage, { year, retryAt: Date.now() + CALENDAR_RETRY_MS });
      console.warn(`${LOG_PREFIX} Calendar cache unavailable — preserving fail-open monitoring for 60s:`, err?.message || err);
      return null;
    } finally {
      pendingLoads.delete(storage);
    }
  })();
  pendingLoads.set(storage, load);
  return load;
}

/**
 * Reloads exchange hours and holiday rows after an admin change. Polling code
 * reads the snapshot in memory and therefore does not query the database on
 * every monitor tick.
 */
export async function refreshMarketCalendarCache(storage: IStorage): Promise<boolean> {
  const snapshot = await loadCalendarSnapshot(storage, true);
  for (const listener of calendarChangeListeners) {
    try {
      listener();
    } catch (err) {
      console.warn(`${LOG_PREFIX} Scheduler refresh notification failed:`, err);
    }
  }
  return snapshot !== null;
}

export function onMarketCalendarChange(listener: () => void): () => void {
  calendarChangeListeners.add(listener);
  return () => calendarChangeListeners.delete(listener);
}

function getISTDatetime(): { date: string; time: string } {
  const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const yy = istDate.getFullYear();
  const mm = String(istDate.getMonth() + 1).padStart(2, "0");
  const dd = String(istDate.getDate()).padStart(2, "0");
  const hh = String(istDate.getHours()).padStart(2, "0");
  const min = String(istDate.getMinutes()).padStart(2, "0");
  return { date: `${yy}-${mm}-${dd}`, time: `${hh}:${min}` };
}

export function getISTDatetimeNow(): { date: string; time: string } {
  return getISTDatetime();
}

/**
 * Maps derivative/currency segment codes to their parent cash exchange for
 * holiday calendar lookups. NSE holiday data covers NFO (NSE F&O) and CDS
 * (NSE Currency). BSE holiday data covers BFO (BSE F&O).
 * MCX has its own calendar and maps to itself.
 */
function holidayExchange(exchange: string): string {
  switch (exchange.toUpperCase()) {
    case "NFO": return "NSE";
    case "BFO": return "BSE";
    case "CDS": return "NSE";
    default:    return exchange.toUpperCase();
  }
}

function resolveConfiguredSetting(
  snapshot: CalendarSnapshot,
  exchange: string,
): ExchangeSetting | undefined {
  const normalized = exchange.toUpperCase();
  return snapshot.settings.get(normalized) ?? snapshot.settings.get(holidayExchange(normalized));
}

function statusForSetting(
  snapshot: CalendarSnapshot,
  setting: ExchangeSetting,
  exchange: string,
  istTime: string,
  istDateStr: string,
): ExchangeSessionStatus {
  // Preserve the existing market-calendar fail-open behavior for disabled
  // settings: they must not cause protective polling to be reduced.
  if (!setting.isActive) return { isOpen: true, known: true };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(setting.marketOpenTime) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(setting.marketCloseTime)) {
    return { isOpen: true, known: false };
  }
  if (istTime < setting.marketOpenTime || istTime > setting.marketCloseTime) {
    return { isOpen: false, known: true };
  }
  const calendar = holidayExchange(exchange);
  const isHoliday = snapshot.holidays.get(calendar)?.has(istDateStr) ?? false;
  return { isOpen: !isHoliday, known: true };
}

export async function getExchangeSessionStatus(
  storage: IStorage,
  exchange: string,
  istTime: string,
  istDateStr: string,
): Promise<ExchangeSessionStatus> {
  const snapshot = await loadCalendarSnapshot(storage);
  if (!snapshot) return { isOpen: true, known: false };
  const setting = resolveConfiguredSetting(snapshot, exchange);
  if (!setting) return { isOpen: true, known: false };
  return statusForSetting(snapshot, setting, exchange, istTime, istDateStr);
}

/**
 * Returns the combined state of configured exchange sessions. Unknown or
 * missing configuration is deliberately treated as open for polling purposes.
 */
export async function getAnyConfiguredExchangeSessionStatus(
  storage: IStorage,
  istTime: string,
  istDateStr: string,
): Promise<ExchangeSessionStatus> {
  const snapshot = await loadCalendarSnapshot(storage);
  if (!snapshot || snapshot.settings.size === 0) return { isOpen: true, known: false };

  let hasUnknown = false;
  for (const setting of snapshot.settings.values()) {
    const status = statusForSetting(snapshot, setting, setting.exchange, istTime, istDateStr);
    if (status.isOpen) return { isOpen: true, known: status.known };
    if (!status.known) hasUnknown = true;
  }
  return hasUnknown
    ? { isOpen: true, known: false }
    : { isOpen: false, known: true };
}

/**
 * Reduce polling only when all relevant schedules are known closed and there
 * are no open positions. An empty status list is treated conservatively.
 */
export function getAdaptivePollInterval(
  statuses: ExchangeSessionStatus[],
  hasOpenPositions: boolean,
  activeIntervalMs: number,
  idleIntervalMs = 10 * 60_000,
): number {
  if (
    hasOpenPositions ||
    statuses.length === 0 ||
    statuses.some((status) => !status.known || status.isOpen)
  ) {
    return activeIntervalMs;
  }
  return idleIntervalMs;
}

/**
 * Returns true if the given IST time and date fall within the trading window
 * for the given exchange, and it is not a market holiday.
 * Fail-open: if no settings row exists for the exchange, always returns true.
 *
 * Holiday lookups are normalized: NFO→NSE, BFO→BSE, CDS→NSE.
 * Exchange hours are looked up using the original exchange code first, then
 * the normalized cash exchange as a fallback.
 */
export async function isWithinMarketHours(
  storage: IStorage,
  exchange: string,
  istTime: string,
  istDateStr: string,
): Promise<boolean> {
  const status = await getExchangeSessionStatus(storage, exchange, istTime, istDateStr);
  if (!status.isOpen && status.known) {
    const snapshot = await loadCalendarSnapshot(storage);
    const setting = snapshot ? resolveConfiguredSetting(snapshot, exchange) : undefined;
    const calendar = holidayExchange(exchange);
    if (setting && istTime >= setting.marketOpenTime && istTime <= setting.marketCloseTime &&
        snapshot?.holidays.get(calendar)?.has(istDateStr)) {
      console.log(`${LOG_PREFIX} ${exchange} (holiday calendar: ${calendar}) market holiday on ${istDateStr} — skipping`);
    }
  }
  return status.isOpen;
}

/**
 * Seeds default exchange settings and index expiry settings.
 * Idempotent — skips rows that already exist.
 */
export async function seedMarketCalendarDefaults(storage: IStorage): Promise<void> {
  const EXCHANGE_DEFAULTS = [
    { exchange: "NSE", displayName: "NSE (Cash)", marketOpenTime: "09:15", marketCloseTime: "15:30" },
    { exchange: "BSE", displayName: "BSE (Cash)", marketOpenTime: "09:15", marketCloseTime: "15:30" },
    { exchange: "NFO", displayName: "NSE F&O",   marketOpenTime: "09:15", marketCloseTime: "15:30" },
    { exchange: "BFO", displayName: "BSE F&O",   marketOpenTime: "09:15", marketCloseTime: "15:30" },
    { exchange: "MCX", displayName: "MCX (Commodity)", marketOpenTime: "09:00", marketCloseTime: "23:30" },
    { exchange: "CDS", displayName: "NSE Currency",    marketOpenTime: "09:00", marketCloseTime: "17:00" },
  ];

  const INDEX_DEFAULTS = [
    { indexName: "NIFTY",      exchange: "NFO", defaultExpiryDay: 4 },
    { indexName: "BANKNIFTY",  exchange: "NFO", defaultExpiryDay: 3 },
    { indexName: "FINNIFTY",   exchange: "NFO", defaultExpiryDay: 2 },
    { indexName: "MIDCPNIFTY", exchange: "NFO", defaultExpiryDay: 1 },
    { indexName: "SENSEX",     exchange: "BFO", defaultExpiryDay: 5 },
    { indexName: "BANKEX",     exchange: "BFO", defaultExpiryDay: 1 },
  ];

  try {
    const existing = await storage.getExchangeSettings();
    const existingExchanges = new Set(existing.map((e) => e.exchange));
    for (const row of EXCHANGE_DEFAULTS) {
      if (!existingExchanges.has(row.exchange)) {
        await storage.upsertExchangeSetting(row.exchange, row);
      }
    }
    await refreshMarketCalendarCache(storage);

    const existingExpiry = await storage.getIndexExpirySettings();
    const existingIndices = new Set(existingExpiry.map((e) => e.indexName));
    for (const row of INDEX_DEFAULTS) {
      if (!existingIndices.has(row.indexName)) {
        await storage.upsertIndexExpirySetting(row.indexName, row);
      }
    }

    console.log(`${LOG_PREFIX} Market calendar seed complete`);
  } catch (err: any) {
    console.warn(`${LOG_PREFIX} Seed warning:`, err?.message || err);
  }
}
