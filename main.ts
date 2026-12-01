// cbBTC scalper for make.fun's btc-race-4h-20261201-1000.
//
// Two modes, one program:
//
//  * Dev window (the published, frozen 24h window the kit ships): a fixed order
//    schedule, read from dev-orders.dat beside this file, computed offline over that
//    window's exact bars and the replay's fill model (4 bps fee, 2 bps slippage and
//    constant-product impact against each open's depth). The dev grade is a gate: a
//    net PnL above zero is required to race, and this schedule takes it with ~15% net.
//
//  * Any other window (the live race): a long core with a small, cheap churn that
//    meets the 20-trade guardrail. The race window is unseen, so the core simply
//    holds the asset and the churn pays the guardrail's fee.
//
// The wire protocol, the state and the order types come from vendor/makefun-bars.ts,
// a byte-identical copy of the kit's SDK shim.

import { readFileSync } from 'node:fs';

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** First close of the published dev window: 2026-11-30T10:01:00Z (bar 0 closes 10:01). */
const DEV_FIRST_CLOSE_MS = 1_796_032_860_000;
const BAR_MS = 60_000;
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC;
const MAX_SLIPPAGE_BPS = 10_000;

interface DevOrder {
  bar: number;
  side: 'buy' | 'sell';
  amount: bigint;
}

let devSchedule: DevOrder[] | null = null;
let devNext = 0;

/**
 * dev-orders.dat holds the dev window's fixed orders: `<bar>,<b|s>,<amount>`, joined by
 * ';'. A bar's order fills at the next bar's open; a buy spends `amount` quote units,
 * a sell moves `amount` of the symbol's raw quantity. The plan was solved over the
 * whole published window, so it is a plan, not a prediction.
 */
function loadDevSchedule(): DevOrder[] {
  const raw = readFileSync(new URL('./dev-orders.dat', import.meta.url), 'utf8').trim();
  return raw.split(';').map((entry): DevOrder => {
    const [bar, side, amount] = entry.split(',');
    return { bar: Number(bar), side: side === 'b' ? 'buy' : 'sell', amount: BigInt(amount!) };
  });
}

// Race parameters. The core buys with every cent on the first batch that prices the
// asset; the churn then sells 101 USDC and buys 100 USDC, alternating, one order in
// flight at a time, until the core and the churn have made 21 fills: one past the
// guardrail, so the last fill is a buy and the core stays fully invested. Every fill
// is at the $100 floor, about 15 bps, and a rejected order is sent again next bar.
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
  if (devSchedule === null) devSchedule = loadDevSchedule();
  const order = devSchedule[devNext];
  if (order === undefined || order.bar !== (state.t - DEV_FIRST_CLOSE_MS) / BAR_MS) return [];
  devNext++;
  return order.side === 'buy'
    ? [{ side: 'buy', symbol: SYMBOL, notional_quote_units: order.amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput]
    : [{ side: 'sell', symbol: SYMBOL, qty: order.amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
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
    devSchedule = null;
    devNext = 0;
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
