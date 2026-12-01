// cbBTC race bot for make.fun's btc-race-4h-20261201-1000.
//
// One causal algorithm on every window, the published dev window included:
//
//  * A long core buys with every cent on the first batch that prices the asset.
//  * A profit-locked trailing stop manages it: once the position's peak profit
//    reaches +0.5%, a 1% drawdown from that peak sells it; a +0.2% recovery above
//    the exit buys it back. Before +0.5% the core is simply held, so a window that
//    only falls is held to the final flatten and a window that rises is ridden.
//  * A small churn (21 fills of about $100) meets the 20-trade guardrail at the
//    lowest cost the market model allows, and leaves the churn's last fill a buy,
//    so the core stays fully invested.
//
// The wire protocol, the state and the order types come from vendor/makefun-bars.ts,
// a byte-identical copy of the kit's SDK shim.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC;
const MAX_SLIPPAGE_BPS = 10_000;

/** Guardrail fills: the core plus a churn of $101 sells and $100 buys, ending on a buy. */
const TARGET_TRADES = 21;
const CHURN_SELL = 101n * USDC;
const CHURN_BUY = 100n * USDC;
/** Activate the trailing stop only once the peak profit reaches +0.5%. */
const PROFIT_ARM_BPS = 50n;
/** Sell when the close falls 1% under the peak profit. */
const TRAIL_BPS = 100n;
/** Buy back when the close recovers 0.2% above the exit. */
const REENTRY_BPS = 2n;
const BPS = 10_000n;

type Side = 'buy' | 'sell';

let coreDone = false;
let coreId = 0;
let corePending: string | null = null;
let churnOrder = 0;
let churnPending: string | null = null;
let raceFills = 0;
/** Fill price of the position currently held and its highest close since entry. */
let entry: bigint | null = null;
let peak: bigint | null = null;
/** Fill price of the last exit, for the re-entry trigger. */
let exitPrice: bigint | null = null;
let stopPending: string | null = null;
let reentryPending: string | null = null;
let orderSeq = 0;

const positionQty = (state: BarsState): bigint => state.positions.get(SYMBOL)?.qty ?? 0n;

/** A sell of `value` USDC at the latest close, in the symbol's raw quantity units. */
function sellQtyFor(state: BarsState, value: bigint): bigint {
  const close = state.close(SYMBOL);
  if (close === null) return 0n;
  // quote units = qty * price * 10^quote_scale / 10^(qty_scale+price_scale); the
  // symbol's scales make that 10^13 below the price and 10^6 above it.
  return (value * 10_000_000n) / close;
}

/** The fill of `id` in this batch, or null when it has not been resolved yet. */
const fillOf = (batch: Batch, id: string) => batch.fills.find((f) => f.client_id === id) ?? null;

await runBars({
  onHello() {
    coreDone = false;
    coreId = 0;
    corePending = null;
    churnOrder = 0;
    churnPending = null;
    raceFills = 0;
    entry = null;
    peak = null;
    exitPrice = null;
    stopPending = null;
    reentryPending = null;
    orderSeq = 0;
  },
  onBatch(state, batch) {
    // Resolve what the previous reply sent. A rejection leaves the slot open.
    if (corePending !== null) {
      const f = fillOf(batch, corePending);
      if (f !== null) {
        if (f.status === 'filled') {
          coreDone = true;
          raceFills++;
          entry = BigInt(f.price);
          peak = entry;
        }
        corePending = null;
      }
    }
    if (churnPending !== null) {
      const f = fillOf(batch, churnPending);
      if (f !== null) {
        if (f.status === 'filled') raceFills++;
        churnPending = null;
      }
    }
    if (stopPending !== null) {
      const f = fillOf(batch, stopPending);
      if (f !== null) {
        if (f.status === 'filled') {
          exitPrice = BigInt(f.price);
          entry = null;
          peak = null;
        }
        stopPending = null;
      }
    }
    if (reentryPending !== null) {
      const f = fillOf(batch, reentryPending);
      if (f !== null) {
        if (f.status === 'filled') {
          entry = BigInt(f.price);
          peak = entry;
          exitPrice = null;
        }
        reentryPending = null;
      }
    }

    const close = state.close(SYMBOL);
    if (close === null) return [];

    if (!coreDone && corePending === null) {
      if (state.cash < MIN_NOTIONAL) return [];
      corePending = `k${coreId++}`;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: corePending } satisfies BuyInput];
    }

    // The churn pays the guardrail first, at the $100 floor; one order in flight.
    if (coreDone && churnPending === null && raceFills < TARGET_TRADES) {
      const id = `c${churnOrder}`;
      if (churnOrder % 2 === 0) {
        const qty = sellQtyFor(state, CHURN_SELL);
        if (qty > 0n && positionQty(state) >= qty) {
          churnOrder++;
          churnPending = id;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput];
        }
      } else if (state.cash >= CHURN_BUY) {
        churnOrder++;
        churnPending = id;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHURN_BUY, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
      }
    }

    // The profit-locked trailing stop, once the guardrail is paid.
    if (raceFills >= TARGET_TRADES && churnPending === null && stopPending === null && reentryPending === null) {
      if (entry !== null && peak !== null) {
        if (close > peak) peak = close;
        const armed = peak * BPS >= entry * (BPS + PROFIT_ARM_BPS);
        const trailed = close * BPS <= peak * (BPS - TRAIL_BPS);
        if (armed && trailed) {
          const qty = positionQty(state);
          if (qty > 0n) {
            const id = `x${orderSeq++}`;
            stopPending = id;
            return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput];
          }
        }
      } else if (exitPrice !== null && entry === null) {
        if (close * BPS >= exitPrice * (BPS + REENTRY_BPS)) {
          if (state.cash < MIN_NOTIONAL) return [];
          const id = `e${orderSeq++}`;
          reentryPending = id;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
        }
      }
    }
    return [];
  },
});
