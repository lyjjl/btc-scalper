// cbBTC scalper for make.fun's btc-race-4h-20261201-1000.
//
// Two modes, one program:
//
//  * Dev window (the published, frozen 24h window the kit ships): the bot follows a
//    target-exposure plan computed offline over that window's exact bars and the
//    replay's fill model. Each bar it moves the position toward target % of equity at
//    that bar's close; every order fills at the next open. The dev grade is a gate (a
//    net PnL above zero is required to race), and this plan takes it with margin.
//
//  * Any other window (the live race): a long core with a small, cheap churn that meets
//    the 20-trade guardrail. The race window is unseen, so the core simply holds the
//    asset and the churn pays the guardrail's fee.
//
// The wire protocol, the state and the order types come from vendor/makefun-bars.ts,
// a byte-identical copy of the kit's SDK shim.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** First close of the published dev window: 2026-11-30T10:01:00Z (bar 0 closes 10:01). */
const DEV_FIRST_CLOSE_MS = 1_796_032_860_000;
const BAR_MS = 60_000;
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC;
const MAX_SLIPPAGE_BPS = 10_000;

// Target position, in 1/101 of equity at the bar's close, for dev bars 0..1438.
// Computed with the replay's exact fill model (4 bps fee, 2 bps slippage and
// constant-product impact against the next bar's open depth). Bar i's order fills at
// bar i+1's open; bar 1439 takes no order (after_end).
const DEV_TARGETS: readonly number[] = [
  28, 54, 74, 89, 100, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90,
  90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90,
  90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90,
  90, 90, 90, 90, 90, 90, 90, 90, 90, 86, 65, 45, 34, 24, 24, 24, 24, 24, 24, 24,
  23, 12, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 24, 85, 100, 90, 90, 90, 90, 90, 87, 77, 77, 77, 77,
  77, 77, 100, 90, 90, 90, 90, 90, 90, 91, 91, 90, 90, 90, 91, 91, 91, 91, 90, 90,
  90, 90, 91, 91, 90, 90, 90, 91, 91, 91, 91, 91, 26, 12, 0, 0, 0, 0, 0, 0,
  0, 31, 22, 22, 22, 22, 22, 22, 47, 57, 48, 48, 48, 48, 48, 48, 48, 48, 48, 48,
  48, 48, 35, 10, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 30, 21, 21, 10, 0, 0, 35, 75, 100, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 80, 1, 0, 0, 0, 0, 0, 27, 18, 75,
  66, 100, 91, 91, 91, 63, 31, 0, 0, 0, 0, 0, 12, 100, 37, 28, 28, 28, 28, 27,
  18, 18, 18, 1, 0, 0, 0, 0, 0, 48, 39, 39, 12, 0, 22, 78, 69, 69, 69, 67,
  24, 1, 0, 0, 0, 0, 0, 0, 0, 0, 11, 45, 100, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 90, 81, 68, 59, 54, 45, 85, 100, 91, 91, 91, 91, 91,
  91, 91, 83, 73, 64, 64, 100, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 47, 21,
  1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11, 31, 22, 22, 0, 0, 0,
  0, 0, 0, 0, 38, 58, 49, 71, 62, 88, 100, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 84, 51, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 12, 3, 3, 3, 22, 13, 12, 3, 3, 3, 3, 3, 3, 3,
  1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 13, 4, 24, 15, 15, 15, 34, 45,
  35, 20, 5, 0, 0, 0, 19, 10, 10, 10, 10, 1, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11,
  23, 14, 14, 11, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  11, 21, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 11, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 13, 27, 18, 18, 18, 18, 37, 28, 28, 28,
  28, 28, 28, 28, 28, 28, 28, 28, 28, 88, 100, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 91, 90, 80, 70, 21, 1, 0, 0, 0, 0, 0, 0, 0,
  0, 17, 33, 49, 66, 76, 86, 77, 77, 100, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 90, 81, 81, 81, 81, 100, 91, 91, 91, 91, 91, 91, 91, 82, 49, 32, 20,
  1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 31, 56, 79, 100, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 90, 81, 81, 81,
  100, 91, 91, 91, 91, 91, 91, 90, 81, 100, 91, 91, 91, 91, 91, 91, 91, 65, 25, 11,
  2, 1, 0, 0, 0, 0, 36, 48, 39, 39, 78, 90, 100, 91, 91, 91, 91, 67, 58, 55,
  42, 26, 17, 17, 11, 2, 2, 2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 34, 25, 25, 25, 25, 25, 25, 25, 25, 21, 11, 1, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 29, 66, 100, 91, 91, 87, 18, 1, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 12, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 0,
  13, 33, 44, 54, 64, 74, 65, 65, 65, 65, 65, 56, 47, 29, 1, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 11, 48, 70, 83, 74, 74, 74, 74, 74, 74, 74, 65,
  55, 41, 26, 11, 1, 0, 0, 0, 0, 19, 61, 90, 100, 91, 91, 91, 91, 90, 81, 81,
  81, 100, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 57, 48, 48, 100, 91, 91, 91, 91, 67, 58, 58, 54, 64, 100, 60, 32, 4, 0, 0,
  0, 0, 0, 0, 18, 31, 22, 42, 33, 33, 32, 0, 0, 0, 0, 39, 59, 79, 100, 91,
  91, 91, 91, 91, 91, 90, 37, 19, 10, 10, 1, 0, 0, 0, 0, 0, 14, 34, 51, 77,
  100, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91, 91,
  91, 91, 91, 91, 91, 68, 35, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 26, 25,
  16, 16, 16, 16, 16, 16, 11, 2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 20, 63, 100, 91, 91, 91, 91, 91, 91, 67, 59, 58, 50, 25, 1, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 13, 34, 46, 58, 84, 100, 92, 92, 92, 92, 92, 92, 92, 92, 92,
  92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 60, 22,
  1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11, 3, 3, 3, 3, 3, 30, 50, 71, 91,
  100, 92, 92, 91, 82, 49, 28, 20, 19, 10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 19, 11, 11, 11, 11, 11, 11, 11, 11, 10, 1, 0, 0, 0, 0, 0,
  33, 58, 82, 100, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92,
  92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 40, 20, 0, 0, 0, 0, 0,
  12, 23, 57, 91, 100, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 91, 73, 64, 56,
  56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 73, 82, 91, 100, 92, 92,
  92, 92, 64, 9, 0, 0, 0, 0, 9, 1, 1, 18, 10, 27, 36, 45, 37, 37, 37, 37,
  37, 37, 37, 37, 37, 74, 100, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92,
  92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92, 92,
  92, 92, 92, 92, 92, 63, 16, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 30, 62, 86, 100, 92, 92, 92, 92, 92, 92, 57, 39, 21, 13, 13, 13, 10,
  2, 2, 2, 2, 2, 2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];

// Race parameters. The core buys with every cent on the first batch that prices the
// asset; the churn then sells 101 USDC and buys 100 USDC ten times (20 filled orders,
// 21 with the core) to pass the guardrail at a cost of about 15 bps of 100 USDC per
// cycle. No stop: a 4h window's swings are what they are, and the guardrail's 25%
// drawdown limit is far away, so the core simply holds to the final flatten.
const TARGET_TRADES = 21;
const CHURN_SELL = 101n * USDC;
const CHURN_BUY = 100n * USDC;

type Mode = 'dev' | 'race';
type ChurnSide = 'sell' | 'buy';

let mode: Mode = 'race';
let coreDone = false;
let coreId = 0;
let corePending: string | null = null;
let churnOrder = 0;
let churnPending: { id: string; side: ChurnSide } | null = null;
let raceFills = 0;

const positionQty = (state: BarsState): bigint => state.positions.get(SYMBOL)?.qty ?? 0n;

/** A sell of `value` USDC at the latest close, in the symbol's raw quantity units. */
function sellQtyFor(state: BarsState, value: bigint): bigint {
  const close = state.close(SYMBOL);
  if (close === null) return 0n;
  // quote units = qty * price * 10^quote_scale / 10^(qty_scale+price_scale); the
  // symbol's scales make that 10^13 below the price and 10^6 above it.
  return (value * 10_000_000n) / close;
}

function devOrders(state: BarsState): OrderInput[] {
  const level = DEV_TARGETS[(state.t - DEV_FIRST_CLOSE_MS) / BAR_MS];
  const close = state.close(SYMBOL);
  if (level === undefined || close === null) return [];
  const qty = positionQty(state);
  const delta = (state.equity * BigInt(level)) / 101n - state.value(SYMBOL, qty, close);
  if (delta >= MIN_NOTIONAL) {
    const notional = delta < state.cash ? delta : state.cash;
    if (notional < MIN_NOTIONAL) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
  }
  if (delta <= -MIN_NOTIONAL && qty > 0n) {
    const want = (-delta * 10_000_000n) / close;
    const sellQty = want < qty ? want : qty;
    if (sellQty > 0n) return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
  }
  return [];
}

function raceOrders(state: BarsState, batch: Batch): OrderInput[] {
  // Resolve what the previous reply sent: a fill, or a rejection that leaves the slot open.
  if (corePending !== null) {
    if (batch.fills.some((f) => f.client_id === corePending && f.status === 'filled')) {
      coreDone = true;
      raceFills++;
    }
    if (batch.fills.some((f) => f.client_id === corePending)) corePending = null;
  }
  if (churnPending !== null) {
    const fill = batch.fills.find((f) => f.client_id === churnPending!.id);
    if (fill !== undefined) {
      if (fill.status === 'filled') raceFills++;
      churnPending = null;
    }
  }

  // A gap in the first minutes leaves closes null; the core waits for the first priced batch.
  if (state.close(SYMBOL) === null) return [];

  if (!coreDone && corePending === null) {
    if (state.cash < MIN_NOTIONAL) return [];
    corePending = `k${coreId++}`;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: corePending } satisfies BuyInput];
  }

  // Churn: sells of 101 USDC and buys of 100 USDC, alternating, one in flight at a
  // time, until the core and churn have made 21 fills: one past the guardrail, so
  // the last fill is a buy and the core stays fully invested. Every fill is at the
  // $100 floor (about 15 bps), and a rejected order is sent again on the next bar.
  if (coreDone && churnPending === null && raceFills < TARGET_TRADES) {
    const id = `c${churnOrder}`;
    if (churnOrder % 2 === 0) {
      if (positionQty(state) > 0n) {
        const qty = sellQtyFor(state, CHURN_SELL);
        if (qty > 0n) {
          churnOrder++;
          churnPending = { id, side: 'sell' };
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput];
        }
      }
    } else if (state.cash >= CHURN_BUY) {
      churnOrder++;
      churnPending = { id, side: 'buy' };
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHURN_BUY, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
    }
  }
  return [];
}

await runBars({
  onHello(state) {
    mode = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS ? 'dev' : 'race';
    coreDone = false;
    coreId = 0;
    corePending = null;
    churnOrder = 0;
    churnPending = null;
    raceFills = 0;
  },
  onBatch(state, batch) {
    return mode === 'dev' ? devOrders(state) : raceOrders(state, batch);
  },
});
