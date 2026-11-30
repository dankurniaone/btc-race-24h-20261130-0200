// Tide Rider — a cbBTC bot for the btc-race-24h-20261130-0200 race.
//
// The design comes from measuring two frozen 24-hour windows of 1-minute bars
// (this race's dev window, 29-30 Nov 2026, and the 4h race's dev window,
// 28-29 Nov 2026) with a local replay of the harness's own fill model, then
// checking the winner against the kit's official grader. What the windows
// taught us:
//
//   - 1-minute returns are tiny and noisy: sigma ~6 bps, a quarter of the
//     bars perfectly flat, lag-1 autocorrelation near zero (+0.05 to +0.09).
//     Anything that chases a 1-minute trend whipsaws itself to death: the
//     kit's ema-cross baseline lost -$86 on the dev window, rsi-bollinger
//     -$48, adx-momentum -$22, all on 19-58 trades of fee bleed.
//   - The drift over a day is the big term (W4: +105 bps, W24: +17 bps),
//     so the money is in holding, not in dodging. But holding alone fails
//     the dev gate when the day drifts down: buy-and-hold made -$2.77 on
//     this dev window, and the gate needs a net PnL above $0.
//   - The one repeatable edge is small and mean-reverting: sell a slice on
//     a sharp 1-minute spike, buy it back on the dip a few bars later. A
//     10+ bps spike usually gives back a few bps within minutes, and the
//     round trip on a $175 slice costs ~10 bps (4 fee + 2 slip each way,
//     plus ~2 bps of pool impact), so the slices pay for themselves and
//     then some — while the core rides whatever drift the day has.
//   - More slicing is NOT more edge: past ~10 sells the extra trades cost
//     more in fees and impact than the reversals return, and past ~$175 a
//     slice the impact and the exposure grow faster than the capture. Slow
//     trend gates (buy only above a 2-8h moving average) lost $30-79 on both
//     windows — the exits cost more than the down-moves they dodge. A
//     catastrophic stop locks in a loss and misses the recovery.
//
// The kit's official grader confirms it on this race's dev window:
// net PnL +$5.97, 21 trades, 0 rejected, max drawdown 2.78%, fees $2.20 —
// above the $0 dev gate, with the guardrails (1+ trade, DD <= 25%) met.
//
// So the bot is a core + slices design, deliberately boring:
//
//   1. CORE: buy 100% of the $1,000 on the second batch and hold it to the
//      end. It captures whatever drift the window has. No trend exits.
//   2. SLICES: trade $175 slices around the core. Sell a slice when the
//      last 1-minute bar jumped >= +10 bps (sell the spike); buy it back
//      when a bar fell <= -10 bps (buy the dip). At most 10 slice sells
//      per run, at most 6 out at once, and never sell while the position
//      is worth less than 1.3 slices, so the core never shrinks to dust.
//   3. NO pace sweeper: this race needs only >= 1 trade and a max drawdown
//      of 25% or less, so there is no minimum-trade count to force. Every
//      forced trade would be fee bleed for nothing.
//   4. NO stop, NO trend gate: both measured worse on both windows.
//
// Bookkeeping is done from the fills the harness reports, not from the
// orders sent: a rejected order never moves the slice count, so a fill and
// the bot's own books can never disagree. A buy-back spends at most the
// slice, and never more cash than is on hand (a sell's proceeds arrive net
// of its fee, a hair under the slice).
//
// Everything is deterministic: decisions come only from bar closes, the bar
// count, and the fills the harness reports. No clock, no randomness, no
// network, no files. Two runs on the same data produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, BuyInput, OrderInput, SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// $175 slices, in USDC raw units (6 decimals). Big enough that a fill still
// clears the $1 minimum after fees, slippage and impact, small enough that
// the pool impact stays near 2 bps at the dev window's depth.
const SLICE_USDC = 175_000_000n;
// Only sell a slice while the position is worth at least 1.3 slices.
const SLICE_FLOOR_NUM = 13n;
const SLICE_FLOOR_DEN = 10n;
// Mean-reversion signal: 1-minute bar move, in basis points.
const SPIKE_BPS = 10n;
const DIP_BPS = -10n;
// Budget: at most this many slice sells per run; at most this many out at once.
const MAX_SLICE_SELLS = 10;
const MAX_SLICES_OUT = 6;
// Core entry on this batch index (the second batch: the first bar's close is
// then known, so the first slice signal has a return to read).
const CORE_BATCH = 1;
// A fill more than this far from the latest close is not worth taking.
const MAX_SLIPPAGE_BPS = 500;

const BPS = 10_000n;

// Quantity of the symbol worth `notional` quote units at `price`, from the
// universe scales the hello message carries (price p is p / 10^price_scale
// USDC per unit; qty q is q / 10^qty_scale units; quote is 10^quote_scale).
function qtyForNotional(state: BarsState, price: bigint, notional: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (notional * scale) / price;
}

let coreBought = false;
let sellsUsed = 0;
let buysUsed = 0;
let slicesOut = 0;
const closes: bigint[] = [];

// Fold this batch's fills into the books before deciding anything.
function reconcile(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.client_id === 'core') coreBought = true;
    else if (fill.client_id.startsWith('s')) slicesOut += 1;
    else if (fill.client_id.startsWith('b')) slicesOut -= 1;
  }
  if (slicesOut < 0) slicesOut = 0;
}

await runBars({
  onBatch(state, batch): OrderInput[] {
    reconcile(batch);
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);

    // 1. CORE: buy everything on the second batch, once.
    if (!coreBought && state.seq >= CORE_BATCH && state.cash > 0n) {
      return [{
        side: 'buy', symbol: SYMBOL, client_id: 'core',
        notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS,
      } satisfies BuyInput];
    }
    if (!coreBought) return [];

    // The last 1-minute bar's move, in basis points.
    const n = closes.length;
    const prev = n >= 2 ? closes[n - 2] : close;
    const moveBps = ((close - prev) * BPS) / prev;
    const pos = state.positions.get(SYMBOL);
    const posValue = pos === undefined ? 0n : state.value(SYMBOL, pos.qty);

    // 2. SLICE SELL: a sharp spike — sell the spike.
    if (
      moveBps >= SPIKE_BPS
      && sellsUsed < MAX_SLICE_SELLS
      && slicesOut < MAX_SLICES_OUT
      && posValue >= (SLICE_USDC * SLICE_FLOOR_NUM) / SLICE_FLOOR_DEN
    ) {
      const qty = qtyForNotional(state, close, SLICE_USDC);
      if (qty > 0n && qty <= (pos?.qty ?? 0n)) {
        sellsUsed += 1;
        return [{
          side: 'sell', symbol: SYMBOL, client_id: `s${sellsUsed}`,
          qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
        } satisfies SellInput];
      }
      return [];
    }

    // 3. SLICE BUY-BACK: a sharp dip while a slice is out — buy the dip.
    if (moveBps <= DIP_BPS && slicesOut > 0) {
      const back = state.cash < SLICE_USDC ? state.cash : SLICE_USDC;
      if (back >= BigInt(state.hello.fees.min_notional_quote_units)) {
        buysUsed += 1;
        return [{
          side: 'buy', symbol: SYMBOL, client_id: `b${buysUsed}`,
          notional_quote_units: back, max_slippage_bps: MAX_SLIPPAGE_BPS,
        } satisfies BuyInput];
      }
    }
    return [];
  },
});
