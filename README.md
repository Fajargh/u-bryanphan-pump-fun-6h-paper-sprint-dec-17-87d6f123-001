# Second-Wave Rider

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-001/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-001/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`): 10 SOL of paper money, at most
five open positions, orders capped at 1% of a curve's real SOL reserve, two
slots of latency, and roughly 95+30 bps of curve fees on each side.

## Strategy

The launch candle is a trap — bundled snipers and the creator's own wallets
make the first seconds look like demand. This bot waits for the second wave:
a curve at least ~45 seconds old that already holds several SOL of real
reserve from many distinct buyers, is still being bought much harder than it
is sold over the last two minutes, has risen enough to prove demand but not
so far that the move is exhausted, sits near its peak price, and shows no
creator exit and no single wallet carrying the book.

Stakes stay small (0.08 SOL at the selective tier, usually bound by the
1%-of-reserve cap) because round-trip fees run about two and a half percent
before slippage and churn is what kills these bots. One entry per coin, a
hard stop at an estimated −12%, three quarters of the position sold into the
first +22% pop, a trailing stop on the remainder, plus flow-flip, dead-tape,
creator-exit, and time stops so a stalled coin cannot park one of the five
position slots.

The guardrail wants a round trip of at least 0.01 SOL on at least 20 coins
with max drawdown under 50%. If filled coins fall behind the pace a
six-hour window needs, the entry gate relaxes in two stages and the stake
shrinks with it, so quota trades stay cheap insurance.

On the kit's dev window (`grade-local`, process driver) this configuration
finished at about **+0.065 SOL** net PnL over 30 coins / 30 round trips,
win rate ~57%, max drawdown ~0.6%, guardrails met. The dev window is one
sample, not a forecast.

## Run

The grader runs the entrypoint directly; there is nothing to install:

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol over stdin/stdout via the
vendored SDK shim in `vendor/makefun-bot.ts`. Deterministic: no randomness,
no wall clock, no network — decisions read only the hello/batch/orders
stream, with ties broken by mint address.

## Layout

- `main.ts` — the strategy
- `vendor/makefun-bot.ts` — the kit's bot SDK shim, vendored unchanged
- `.makefun/owner.json` — the wallet claiming this repository

<sub>Entered on [make.fun](https://make.fun/?ref=8cvj6bwy&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
