import assert from "node:assert/strict";
import test from "node:test";
import type { IStorage } from "../src/storage";
import {
  getAdaptivePollInterval,
  getAnyConfiguredExchangeSessionStatus,
  getExchangeSessionStatus,
  getISTDatetimeNow,
  isWithinMarketHours,
  refreshMarketCalendarCache,
} from "../src/market-calendar";

const ACTIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 10 * 60_000;

function makeStorage(
  settings: Array<Record<string, any>>,
  holidays: Array<Record<string, any>> = [],
  shouldFail = false,
): IStorage {
  return {
    getExchangeSettings: async () => {
      if (shouldFail) throw new Error("database unavailable");
      return settings as any;
    },
    getMarketHolidays: async () => {
      if (shouldFail) throw new Error("database unavailable");
      return holidays as any;
    },
  } as unknown as IStorage;
}

test("exchange schedule distinguishes open and closed times using cached settings", async () => {
  const storage = makeStorage([
    { exchange: "NSE", marketOpenTime: "09:15", marketCloseTime: "15:30", isActive: true },
  ]);
  await refreshMarketCalendarCache(storage);

  assert.deepEqual(await getExchangeSessionStatus(storage, "NSE", "10:00", "2026-10-30"), {
    isOpen: true,
    known: true,
  });
  assert.deepEqual(await getExchangeSessionStatus(storage, "NSE", "16:00", "2026-10-30"), {
    isOpen: false,
    known: true,
  });
  assert.equal(await isWithinMarketHours(storage, "NSE", "16:00", "2026-10-30"), false);
});

test("NFO holiday lookup uses the NSE calendar", async () => {
  const today = getISTDatetimeNow().date;
  const storage = makeStorage(
    [{ exchange: "NFO", marketOpenTime: "09:15", marketCloseTime: "15:30", isActive: true }],
    [{ exchange: "NSE", date: today, isTradingHoliday: true }],
  );
  await refreshMarketCalendarCache(storage);

  assert.deepEqual(await getExchangeSessionStatus(storage, "NFO", "10:00", today), {
    isOpen: false,
    known: true,
  });
});

test("overlapping sessions keep polling active while any configured exchange is open", async () => {
  const storage = makeStorage([
    { exchange: "NSE", marketOpenTime: "09:15", marketCloseTime: "15:30", isActive: true },
    { exchange: "MCX", marketOpenTime: "09:00", marketCloseTime: "23:30", isActive: true },
  ]);
  await refreshMarketCalendarCache(storage);

  const combined = await getAnyConfiguredExchangeSessionStatus(storage, "18:00", "2026-10-30");
  assert.deepEqual(combined, { isOpen: true, known: true });
  assert.equal(getAdaptivePollInterval([combined], false, ACTIVE_POLL_MS), ACTIVE_POLL_MS);
});

test("all known-closed sessions back off, while open positions retain the active cadence", () => {
  const closed = { isOpen: false, known: true };
  assert.equal(getAdaptivePollInterval([closed], false, ACTIVE_POLL_MS), IDLE_POLL_MS);
  assert.equal(getAdaptivePollInterval([closed], true, ACTIVE_POLL_MS), ACTIVE_POLL_MS);
  assert.equal(getAdaptivePollInterval([], false, ACTIVE_POLL_MS), ACTIVE_POLL_MS);
});

test("refreshing the calendar makes changed exchange hours effective immediately", async () => {
  const settings = [
    { exchange: "NSE", marketOpenTime: "09:15", marketCloseTime: "15:30", isActive: true },
  ];
  const storage = makeStorage(settings);
  await refreshMarketCalendarCache(storage);
  assert.equal(
    (await getExchangeSessionStatus(storage, "NSE", "16:00", "2026-10-30")).isOpen,
    false,
  );

  settings[0].marketCloseTime = "17:00";
  await refreshMarketCalendarCache(storage);
  assert.deepEqual(await getExchangeSessionStatus(storage, "NSE", "16:00", "2026-10-30"), {
    isOpen: true,
    known: true,
  });
});

test("missing or unavailable schedule data preserves fail-open behavior and polling cadence", async () => {
  const missing = makeStorage([]);
  await refreshMarketCalendarCache(missing);
  const missingStatus = await getExchangeSessionStatus(missing, "NSE", "02:00", "2026-10-30");
  assert.deepEqual(missingStatus, { isOpen: true, known: false });
  assert.equal(await isWithinMarketHours(missing, "NSE", "02:00", "2026-10-30"), true);
  assert.equal(getAdaptivePollInterval([missingStatus], false, ACTIVE_POLL_MS), ACTIVE_POLL_MS);

  const unavailable = makeStorage([], [], true);
  assert.equal(await refreshMarketCalendarCache(unavailable), false);
  const unavailableStatus = await getExchangeSessionStatus(unavailable, "NSE", "02:00", "2026-10-30");
  assert.deepEqual(unavailableStatus, { isOpen: true, known: false });
  assert.equal(getAdaptivePollInterval([unavailableStatus], false, ACTIVE_POLL_MS), ACTIVE_POLL_MS);
});

test("inactive exchange settings do not reduce protective polling", async () => {
  const storage = makeStorage([
    { exchange: "NSE", marketOpenTime: "09:15", marketCloseTime: "15:30", isActive: false },
  ]);
  await refreshMarketCalendarCache(storage);
  const status = await getExchangeSessionStatus(storage, "NSE", "02:00", "2026-10-30");
  assert.deepEqual(status, { isOpen: true, known: true });
  assert.equal(getAdaptivePollInterval([status], false, ACTIVE_POLL_MS), ACTIVE_POLL_MS);
});
