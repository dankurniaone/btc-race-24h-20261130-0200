[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/competitions/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/dankurniaone/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/competitions/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/dankurniaone/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/competitions/btc-race-24h-20261130-0200)

# Tide Rider — a cbBTC bot for [btc-race-24h-20261130-0200](https://make.fun/competitions/btc-race-24h-20261130-0200)

A make.fun bounty entry. The bot trades Coinbase Wrapped BTC (cbBTC) against
USDC on 1-minute on-chain bars, starting with $1,000 of paper money, for the
highest net PnL over the 24-hour race window.

## Strategy

Core + slices, deliberately boring. Two frozen 24-hour windows of 1-minute
bars showed that 1-minute trend-following whipsaws itself to death (the kit's
ema-cross baseline lost -$86 on the dev window) while the day's drift is the
big term — so the bot holds, and scalps the noise around the hold:

1. **Core:** buy 100% of the $1,000 on the second batch and hold it to the
   end. No trend exits.
2. **Slices:** trade $175 slices around the core. Sell a slice when the last
   1-minute bar jumped 10 bps or more; buy it back when a bar fell 10 bps or
   more. At most 10 slice sells per run, at most 6 out at once, and never
   sell while the position is worth less than 1.3 slices.
3. **No pace sweeper:** this race needs only 1 trade and a max drawdown of
   25% or less, so no trade count is forced. No stop and no trend gate:
   both measured worse on both dev windows.

Bookkeeping runs off the fills the harness reports, not the orders sent, so
a rejected order never moves the slice count. Everything is deterministic:
decisions come only from bar closes, the bar count, and the fills reported.
No clock, no randomness, no network, no files.

## Files

- `main.ts` — the bot (Node 22, standard library only, plus the vendored shim)
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 SDK shim, copied byte-for-byte

## Dev grade

Run the kit's official grader from the unpacked kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

The entry races only if its latest dev grade made a net PnL above $0 after
every fee; on the race window it must make at least 1 trade with a maximum
drawdown of 25% or less.
