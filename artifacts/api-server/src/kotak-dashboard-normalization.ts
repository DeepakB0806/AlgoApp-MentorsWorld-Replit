import type { Holding, Order, Position } from "@workspace/db";

type RawRecord = Record<string, unknown>;

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function optional(value: number | undefined): number | null {
  return value === undefined ? null : value;
}

export function normalizeKotakHolding(raw: RawRecord): Holding {
  const quantity = firstNumber(raw.quantity, raw.qty) ?? 0;
  const averagePrice = firstNumber(raw.averagePrice, raw.avgPrice) ?? 0;
  const currentPrice = firstNumber(raw.closingPrice);
  const previousClose = firstNumber(raw.prevDayLtp);
  const investedValue = firstNumber(raw.holdingCost)
    ?? averagePrice * quantity;
  const currentValue = firstNumber(raw.mktValue)
    ?? (currentPrice === undefined ? undefined : currentPrice * quantity);
  const totalPnl = firstNumber(raw.unrealisedGainLoss)
    ?? (currentValue === undefined ? undefined : currentValue - investedValue);
  const todayPnl = currentPrice !== undefined && previousClose !== undefined && previousClose > 0
    ? (currentPrice - previousClose) * quantity
    : undefined;

  return {
    trading_symbol: String(raw.symbol ?? raw.displaySymbol ?? raw.trading_symbol ?? raw.tradingSymbol ?? ""),
    quantity,
    average_price: averagePrice,
    current_price: optional(currentPrice),
    current_value: optional(currentValue),
    invested_value: investedValue,
    pnl: optional(totalPnl),
    pnl_percent: totalPnl !== undefined && investedValue > 0 ? (totalPnl / investedValue) * 100 : null,
    // Do not trust undocumented todayPnl fields; derive from Kotak's documented prior-day LTP.
    today_pnl: optional(todayPnl),
    today_pnl_percent: previousClose !== undefined && previousClose > 0 && currentPrice !== undefined
      ? ((currentPrice - previousClose) / previousClose) * 100
      : null,
    prev_close: previousClose !== undefined && previousClose > 0 ? previousClose : null,
  };
}

export function normalizeKotakPosition(raw: RawRecord): Position {
  const buyQty = firstNumber(raw.flBuyQty, raw.buyQuantity, raw.buyQty);
  const sellQty = firstNumber(raw.flSellQty, raw.sellQuantity, raw.sellQty);
  const quantity = firstNumber(raw.qty, raw.quantity)
    ?? (buyQty !== undefined && sellQty !== undefined ? buyQty - sellQty : 0);
  const buyAmount = firstNumber(raw.buyAmt) ?? 0;
  const sellAmount = firstNumber(raw.sellAmt) ?? 0;
  const carryBuyQty = firstNumber(raw.cfBuyQty) ?? 0;
  const carrySellQty = firstNumber(raw.cfSellQty) ?? 0;
  const carryBuyAmount = firstNumber(raw.cfBuyAmt) ?? 0;
  const carrySellAmount = firstNumber(raw.cfSellAmt) ?? 0;
  const totalBuyQty = buyQty ?? 0;
  const totalSellQty = sellQty ?? 0;
  const buyAvg = carryBuyQty + totalBuyQty > 0
    ? (carryBuyAmount + buyAmount) / (carryBuyQty + totalBuyQty)
    : 0;
  const sellAvg = carrySellQty + totalSellQty > 0
    ? (carrySellAmount + sellAmount) / (carrySellQty + totalSellQty)
    : 0;
  // Kotak's current Positions contract does not define realised/unrealised P&L
  // fields. Do not treat undocumented response keys or turnover as P&L.
  const realised: number | undefined = undefined;
  const unrealised: number | undefined = undefined;
  const total = realised !== undefined && unrealised !== undefined ? realised + unrealised : undefined;

  return {
    trading_symbol: String(raw.trdSym ?? raw.tradingSymbol ?? raw.trading_symbol ?? raw.symbol ?? ""),
    exchange: String(raw.exSeg ?? raw.exchange ?? ""),
    product_type: String(raw.prod ?? raw.productType ?? raw.product_type ?? "NRML"),
    quantity,
    buy_avg: buyAvg,
    sell_avg: sellAvg,
    ltp: null,
    option_type: String(raw.optTp ?? raw.optionType ?? raw.option_type ?? "") || undefined,
    strike_price: firstNumber(raw.stkPrc, raw.strikePrice, raw.strike_price),
    expiry: String(raw.expDt ?? raw.expiryDisplay ?? raw.expiry ?? raw.exp ?? "") || undefined,
    pnl: optional(total),
    realised_pnl: optional(realised),
    unrealised_pnl: optional(unrealised),
    instrument_type: String(raw.type ?? raw.instType ?? "") || undefined,
    token: String(raw.tok ?? raw.tknNo ?? "") || undefined,
    timestamp: String(raw.hsUpTm ?? raw.updatedAt ?? raw.lastUpdatedTime ?? "") || undefined,
  };
}

export function normalizeKotakOrder(raw: RawRecord): Order {
  return {
    order_id: String(raw.orderNo ?? raw.order_id ?? raw.nOrdNo ?? raw.ordNo ?? ""),
    trading_symbol: String(raw.tradingSymbol ?? raw.trading_symbol ?? raw.trdSym ?? raw.ts ?? ""),
    exchange: String(raw.exchange ?? raw.exSeg ?? raw.es ?? ""),
    transaction_type: String(raw.transactionType ?? raw.transaction_type ?? raw.tt ?? ""),
    order_type: String(raw.priceType ?? raw.order_type ?? raw.pt ?? raw.orderType ?? ""),
    quantity: firstNumber(raw.quantity, raw.qt) ?? 0,
    price: firstNumber(raw.avgPrc, raw.prc, raw.price, raw.pr) ?? 0,
    status: String(raw.status ?? raw.stat ?? raw.ordSt ?? "").toUpperCase(),
    timestamp: String(raw.ordDtTm ?? raw.ordEntTm ?? raw.hsUpTm ?? raw.exCfmTm ?? raw.timestamp ?? raw.plDate ?? raw.time ?? raw.ordTm ?? ""),
    rejection_reason: String(raw.rejRsn ?? raw.rejReason ?? raw.rej_reason ?? raw.rjBy ?? raw.reason ?? ""),
    product: String(raw.prd ?? raw.prod ?? raw.productType ?? raw.product ?? ""),
  };
}
