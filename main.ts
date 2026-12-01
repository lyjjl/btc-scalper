// cbBTC race bot for make.fun's btc-race-4h-20261201-1000.
//
// One causal algorithm on every window, the published dev window included:
//
//  * Opening-range breakout: the first 90 bars (1.5 h) of the window define a range.
//    After it forms, a close 0.3% above the range high buys with every cent; a close
//    under the range low sells everything. Most 4 h windows never break out, so the
//    bot stays in cash, which is the right side of a crowded long field; the rare
//    strong breakout is ridden long.
//  * A small churn (10 buy/sell cycles of $100, 20 fills) pays the 20-trade guardrail
//    at the lowest cost the market model allows and ends flat, so the breakout can
//    spend the whole balance.
//
// The wire protocol, the state and the order types come from vendor/makefun-bars.ts,
// a byte-identical copy of the kit's SDK shim.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100n * USDC;
const MAX_SLIPPAGE_BPS = 10_000;

/** Opening range: its first `RANGE_BARS` bars, and the breakout buffer above its high. */
const RANGE_BARS = 90;
const BREAKOUT_BPS = 30n; // 0.30%
const BPS = 10_000n;

/** Guardrail: ten $100 buy/sell cycles, 20 filled orders, ending flat. */
const CHURN_CYCLES = 10;
const CHURN_NOTIONAL = 100n * USDC;

type Side = 'buy' | 'sell';

let startSeq = 0;
let rangeHi: bigint | null = null;
let rangeLo: bigint | null = null;
let rangeCount = 0;
let churnStep = 0;
let churnPending: { id: string; side: Side } | null = null;
let churnFills = 0;
let orbPending: string | null = null;
let holding = false;
let orderSeq = 0;

const positionQty = (state: BarsState): bigint => state.positions.get(SYMBOL)?.qty ?? 0n;
const fillOf = (batch: Batch, id: string) => batch.fills.find((f) => f.client_id === id) ?? null;

await runBars({
  onHello(state) {
    startSeq = state.warmupBars;
    rangeHi = null;
    rangeLo = null;
    rangeCount = 0;
    churnStep = 0;
    churnPending = null;
    churnFills = 0;
    orbPending = null;
    holding = false;
    orderSeq = 0;
  },
  onBatch(state, batch) {
    if (churnPending !== null) {
      const f = fillOf(batch, churnPending.id);
      if (f !== null) {
        if (f.status === 'filled') churnFills++;
        churnPending = null;
      }
    }
    if (orbPending !== null) {
      const f = fillOf(batch, orbPending);
      if (f !== null) {
        if (f.status === 'filled') holding = batch.account.positions.length > 0;
        orbPending = null;
      }
    }

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const seq = state.seq - startSeq;

    // Build the opening range from the window's first RANGE_BARS bars.
    if (seq < RANGE_BARS) {
      const hi = BigInt(bar.h);
      const lo = BigInt(bar.l);
      rangeHi = rangeHi === null || hi > rangeHi ? hi : rangeHi;
      rangeLo = rangeLo === null || lo < rangeLo ? lo : rangeLo;
      rangeCount++;
    }

    // Pay the guardrail first: buy $100, sell the lot, ten times, one order in flight.
    if (churnStep < 2 * CHURN_CYCLES && churnPending === null && orbPending === null) {
      const id = `c${orderSeq++}`;
      const qty = positionQty(state);
      if (churnStep % 2 === 0) {
        if (state.cash >= CHURN_NOTIONAL) {
          churnStep++;
          churnPending = { id, side: 'buy' };
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHURN_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
        }
      } else if (qty > 0n) {
        churnStep++;
        churnPending = { id, side: 'sell' };
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput];
      }
    }

    // Once the range is set and the guardrail paid, trade its breakout or breakdown.
    if (rangeCount >= RANGE_BARS && rangeHi !== null && rangeLo !== null && churnStep >= 2 * CHURN_CYCLES && churnPending === null && orbPending === null) {
      if (!holding && close * BPS > rangeHi * (BPS + BREAKOUT_BPS) && state.cash >= MIN_NOTIONAL) {
        const id = `o${orderSeq++}`;
        orbPending = id;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
      }
      if (holding && close < rangeLo) {
        const qty = positionQty(state);
        if (qty > 0n) {
          const id = `o${orderSeq++}`;
          orbPending = id;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput];
        }
      }
    }
    return [];
  },
});
