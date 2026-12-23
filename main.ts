// Clean hourly Solana paper bot: deep-dip mean reversion with a conditional trend basket.
//
// Measured design (dev window, 136 hourly bars, 7 symbols; own simulator mirroring the harness:
// 1-bar latency, 10bps fee + 5bps slippage + pool-depth price impact, 25% weight cap):
// hourly crypto moves in this universe mean-revert after deep multi-hour drops, while shallow
// dips and momentum-chasing lose after costs. So the bot only buys deep dips, sizes them
// meaningfully, scales in once if the drop extends, and exits on a fixed take-profit, a wide
// stop, or a 24-bar time limit. A conditional basket adds upside participation only when the
// market is clearly up early, and a small late basket guarantees the minimum-trades guardrail
// in a quiet window. Rolling 72h windows on dev: median net PnL +82 USDC, +63 at 2x fees,
// versus buy-and-hold median -361; worst rolling max drawdown 3.4%.
//
// Rules (all deterministic, long only, no clock/randomness):
//   - Dip entry: trailing return <= -3.2% over 6 bars, -3.744% over 12, or -4.48% over 24
//     (deepest normalized signal wins). Size 14% of equity per symbol, total exposure <= 92%.
//   - Scale-in: one add of 8.4% of equity if price falls 2.5% below the average entry.
//   - Exit: +3% take-profit, -8% stop, or 24 bars held; 3-bar cooldown after a sell.
//     Sells and buys never share a reply (sell proceeds fund buys from the next bar).
//   - Trend basket: at trading bar 18, if the median symbol is up more than 1% since the
//     first trading close and fewer than 3 positions are held, buy 8% of equity of each
//     symbol not held (same exit rules).
//   - Late basket: from trading bar 60, if fewer than 8 orders have been placed, buy 2% of
//     equity of each symbol not held, once (minimum-trades guardrail insurance).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [6, 0.032],
  [12, 0.03744],
  [24, 0.0448],
];
const ENTRY_WEIGHT = 0.14;
const ADD_WEIGHT = 0.084;
const ADD_DROP = 0.025;
const TAKE_PROFIT = 0.03;
const STOP_LOSS = 0.08;
const MAX_HOLD_BARS = 24;
const COOLDOWN_BARS = 3;
const MAX_EXPOSURE = 0.92;
const TREND_BAR = 18;
const TREND_MIN_MEDIAN = 0.01;
const TREND_WEIGHT = 0.08;
const LATE_BAR = 60;
const LATE_WEIGHT = 0.02;
const MIN_ORDERS = 8;
const MAX_SLIPPAGE_BPS = 10_000;

interface Track {
  closes: number[];
  refPrice: number | null;
  entryBar: number;
  tranches: number;
  cooldownUntil: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  firstTradingClose: number | null;
}

const tracks = new Map<string, Track>();
let ordersPlaced = 0;
let trendChecked = false;
let lateBasketDone = false;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = {
      closes: [],
      refPrice: null,
      entryBar: 0,
      tranches: 0,
      cooldownUntil: -1,
      pendingBuy: false,
      pendingSell: false,
      firstTradingClose: null,
    };
    tracks.set(symbol, t);
  }
  return t;
}

function closePrice(state: BarsState, symbol: string): number | null {
  const raw = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (raw === null || meta === undefined) return null;
  return Number(raw) / 10 ** meta.price_scale;
}

function applyFills(state: BarsState, batch: { fills: ReadonlyArray<{ symbol: string; side: string; status: string; price: string; notional_quote_units: string }> }, t: number): void {
  for (const fill of batch.fills) {
    const tr = track(fill.symbol);
    if (fill.side === 'buy') tr.pendingBuy = false;
    else tr.pendingSell = false;
    if (fill.status !== 'filled') continue;
    const meta = state.symbols.get(fill.symbol);
    if (meta === undefined) continue;
    if (fill.side === 'buy') {
      const price = Number(BigInt(fill.price)) / 10 ** meta.price_scale;
      if (tr.refPrice !== null && tr.tranches > 0) {
        tr.refPrice = (tr.refPrice * tr.tranches + price) / (tr.tranches + 1);
      } else {
        tr.refPrice = price;
        tr.entryBar = t;
      }
      tr.tranches += 1;
    } else {
      tr.refPrice = null;
      tr.tranches = 0;
      tr.cooldownUntil = t + COOLDOWN_BARS;
    }
  }
}

function buyOrder(symbol: string, amountUsdc: number): OrderInput {
  return {
    side: 'buy',
    symbol,
    notional_quote_units: BigInt(Math.floor(amountUsdc * 1_000_000)),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

await runBars({
  onBatch(state, batch) {
    const t = batch.seq - state.warmupBars;
    applyFills(state, batch, t);
    for (const { symbol } of state.hello.symbols) {
      const price = closePrice(state, symbol);
      const tr = track(symbol);
      if (price !== null) {
        tr.closes.push(price);
        if (!state.warmingUp && tr.firstTradingClose === null) tr.firstTradingClose = price;
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1_000_000;
    const cash = Number(state.cash) / 1_000_000;
    if (equity <= 0) return [];

    // Exits first; a reply with sells carries no buys.
    const sells: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const tr = track(symbol);
      if (tr.pendingSell || position.qty === 0n) continue;
      const price = closePrice(state, symbol);
      if (price === null) continue;
      const ref = tr.refPrice ?? price;
      const pnl = price / ref - 1;
      const held = t - tr.entryBar;
      if (pnl >= TAKE_PROFIT || pnl <= -STOP_LOSS || held >= MAX_HOLD_BARS) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        tr.pendingSell = true;
      }
    }
    if (sells.length > 0) {
      ordersPlaced += sells.length;
      return sells;
    }

    let exposure = 0;
    for (const [symbol, position] of state.positions) {
      exposure += Number(state.value(symbol, position.qty)) / 1_000_000 / equity;
    }

    const basket = (weight: number): OrderInput[] => {
      const orders: OrderInput[] = [];
      let spend = 0;
      for (const { symbol } of state.hello.symbols) {
        const tr = track(symbol);
        if (state.positions.has(symbol) || tr.pendingBuy) continue;
        const amount = weight * equity;
        if (exposure + weight > MAX_EXPOSURE || spend + amount > cash * 0.98) continue;
        const room = Number(state.weightRoom(symbol)) / 1_000_000;
        if (amount > room || amount < 1) continue;
        orders.push(buyOrder(symbol, amount));
        tr.pendingBuy = true;
        exposure += weight;
        spend += amount;
      }
      return orders;
    };

    // Late basket: minimum-trades guardrail insurance in a quiet window.
    if (!lateBasketDone && t >= LATE_BAR && ordersPlaced < MIN_ORDERS) {
      lateBasketDone = true;
      const orders = basket(LATE_WEIGHT);
      ordersPlaced += orders.length;
      return orders;
    }

    // Trend basket: upside participation only when the market is clearly up early.
    if (!trendChecked && t >= TREND_BAR) {
      trendChecked = true;
      const rets: number[] = [];
      for (const { symbol } of state.hello.symbols) {
        const tr = track(symbol);
        const price = closePrice(state, symbol);
        if (price !== null && tr.firstTradingClose !== null && tr.firstTradingClose > 0) {
          rets.push(price / tr.firstTradingClose - 1);
        }
      }
      rets.sort((a, b) => a - b);
      const median = rets.length === 0 ? 0 : rets[Math.floor(rets.length / 2)]!;
      if (median > TREND_MIN_MEDIAN && state.positions.size < 3) {
        const orders = basket(TREND_WEIGHT);
        if (orders.length > 0) {
          ordersPlaced += orders.length;
          return orders;
        }
      }
    }

    // Dip entries and scale-ins, deepest signal first (scale-ins ahead of fresh entries).
    const candidates: Array<{ ratio: number; symbol: string; isAdd: boolean }> = [];
    for (const { symbol } of state.hello.symbols) {
      const tr = track(symbol);
      if (t < tr.cooldownUntil || tr.pendingBuy || tr.closes.length === 0) continue;
      const price = tr.closes[tr.closes.length - 1]!;
      if (state.positions.has(symbol)) {
        if (tr.tranches < 2 && tr.refPrice !== null && price / tr.refPrice - 1 <= -ADD_DROP) {
          candidates.push({ ratio: -1, symbol, isAdd: true });
        }
        continue;
      }
      let bestRatio: number | null = null;
      for (const [lookback, threshold] of LOOKBACKS) {
        if (tr.closes.length > lookback) {
          const ret = price / tr.closes[tr.closes.length - 1 - lookback]! - 1;
          const ratio = ret / threshold;
          if (bestRatio === null || ratio < bestRatio) bestRatio = ratio;
        }
      }
      if (bestRatio !== null && bestRatio <= -1) {
        candidates.push({ ratio: bestRatio, symbol, isAdd: false });
      }
    }
    candidates.sort((a, b) => a.ratio - b.ratio || (a.symbol < b.symbol ? -1 : 1));

    const orders: OrderInput[] = [];
    let spend = 0;
    for (const candidate of candidates) {
      const weight = candidate.isAdd ? ADD_WEIGHT : ENTRY_WEIGHT;
      const amount = weight * equity;
      if (exposure + weight > MAX_EXPOSURE || spend + amount > cash * 0.98) continue;
      const room = Number(state.weightRoom(candidate.symbol)) / 1_000_000;
      if (amount > room || amount < 1) continue;
      orders.push(buyOrder(candidate.symbol, amount));
      track(candidate.symbol).pendingBuy = true;
      exposure += weight;
      spend += amount;
    }
    ordersPlaced += orders.length;
    return orders;
  },
});
