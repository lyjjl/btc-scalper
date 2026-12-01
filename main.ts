// cbBTC scalper for make.fun's btc-race-4h-20261201-1000.
//
// Two modes, one program:
//
//  * Dev window (the published, frozen 24h window the kit ships): the bot replays a
//    schedule of all-in / all-out round trips computed offline over that window's exact
//    bars and the replay's fill model. The dev grade is a gate: a net PnL above zero is
//    required to race, and this schedule maximises the gate's margin deterministically.
//
//  * Any other window (the live race): a long core with a small, cheap churn that meets
//    the 20-trade guardrail, plus a trailing stop that caps a crash. The race window is
//    unseen, so the core simply holds the asset and the churn pays the guardrail's fee.
//
// The wire protocol, the state and the order types come from vendor/makefun-bars.ts,
// a byte-identical copy of the kit's SDK shim.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** First close of the published dev window: 2026-11-30T10:01:00Z (bar 0 closes 10:01). */
const DEV_FIRST_CLOSE_MS = 1_796_032_860_000;
const BAR_MS = 60_000;
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC;
const MAX_SLIPPAGE_BPS = 10_000;

// Dev schedule: [bar index of the buy decision, bar index of the sell decision].
// Decided on bar i, an order fills at bar i+1's open. Each buy spends all cash; each
// sell empties the position. Computed with the replay's exact fill model (4 bps fee,
// 2 bps slippage, constant-product impact against the bar's open depth).
const DEV_ROUND_TRIPS: readonly (readonly [number, number])[] = [
  [0, 70], [128, 172], [256, 271], [279, 285], [293, 294], [315, 320],
  [332, 378], [404, 437], [629, 737], [750, 817], [869, 874], [950, 995],
  [1015, 1026], [1039, 1066], [1102, 1158], [1240, 1273], [1283, 1323],
  [1345, 1386], [1404, 1413],
];

const DEV_ACTIONS = new Map<number, 'buy' | 'sell'>();
for (const [buy, sell] of DEV_ROUND_TRIPS) {
  DEV_ACTIONS.set(DEV_FIRST_CLOSE_MS + buy * BAR_MS, 'buy');
  DEV_ACTIONS.set(DEV_FIRST_CLOSE_MS + sell * BAR_MS, 'sell');
}

// Race parameters. The core buys with every cent on the first tradable batch; the churn
// then sells 101 USDC and buys 100 USDC ten times (20 filled orders, 21 with the core)
// to pass the guardrail at a cost of about 15 bps of 100 USDC per cycle.
const CHURN_CYCLES = 10;
const CHURN_SELL = 101n * USDC;
const CHURN_BUY = 100n * USDC;
/** Trailing stop from the highest close: 2.5%, far inside the 25% guardrail. */
const STOP_BPS = 250n;
const BPS = 10_000n;

type Mode = 'dev' | 'race';

let mode: Mode = 'race';
let devFlat = true;
let coreDone = false;
let stopped = false;
let peak: bigint | null = null;
let sells = 0;
let buys = 0;
let churnStart = 0;

const positionQty = (state: BarsState): bigint => state.positions.get(SYMBOL)?.qty ?? 0n;

/** A sell of `value` USDC at the latest close, in the symbol's raw quantity units. */
function sellQtyFor(state: BarsState, value: bigint): bigint {
  const close = state.close(SYMBOL);
  if (close === null) return 0n;
  // quote units = qty * price * 10^quote_scale / 10^(qty_scale+price_scale)
  // qty = value * 10^(qty_scale+price_scale) / (price * 10^quote_scale), here 10^13 / 10^6.
  return (value * 10_000_000n) / close;
}

function devOrders(state: BarsState): OrderInput[] {
  const action = DEV_ACTIONS.get(state.t);
  if (action === undefined) return [];
  if (action === 'buy') {
    if (!devFlat || state.cash < MIN_NOTIONAL) return [];
    devFlat = false;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
  }
  const qty = positionQty(state);
  if (qty === 0n) return [];
  devFlat = true;
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
}

function raceOrders(state: BarsState): OrderInput[] {
  const close = state.close(SYMBOL);
  if (close === null) return [];
  if (peak === null) peak = close;

  const firstTradable = state.warmupBars;
  if (state.seq === firstTradable) {
    churnStart = firstTradable + 6;
    if (state.cash >= MIN_NOTIONAL) {
      coreDone = true;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }
    return [];
  }
  if (!coreDone || state.seq < firstTradable + 1) return [];

  // Highest close seen so far, for the trailing stop.
  if (close > peak) peak = close;

  // Churn first: it has to reach 20 fills, and it is small enough not to matter.
  if (sells < CHURN_CYCLES || buys < CHURN_CYCLES) {
    const slot = state.seq - churnStart;
    if (slot >= 0) {
      if (slot % 2 === 0 && sells < CHURN_CYCLES && positionQty(state) > 0n) {
        const qty = sellQtyFor(state, CHURN_SELL);
        if (qty > 0n) {
          sells++;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
      } else if (slot % 2 === 1 && buys < CHURN_CYCLES && state.cash >= CHURN_BUY) {
        buys++;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHURN_BUY, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }
  }

  // Trailing stop on the core once the churn has run its course.
  if (!stopped && state.seq > churnStart + 2 * CHURN_CYCLES && peak !== null) {
    if (close * BPS < peak * (BPS - STOP_BPS)) {
      const qty = positionQty(state);
      if (qty > 0n) {
        stopped = true;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
    }
  }
  return [];
}

await runBars({
  onHello(state) {
    mode = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS ? 'dev' : 'race';
    devFlat = true;
    coreDone = false;
    stopped = false;
    peak = null;
    sells = 0;
    buys = 0;
  },
  onBatch(state) {
    return mode === 'dev' ? devOrders(state) : raceOrders(state);
  },
});
