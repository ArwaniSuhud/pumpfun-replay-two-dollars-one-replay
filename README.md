# pumpfun-replay-two-dollars-one-replay

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ArwaniSuhud/pumpfun-replay-two-dollars-one-replay/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ArwaniSuhud/pumpfun-replay-two-dollars-one-replay/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Early-sniper paper trading bot for make.fun's "Two Dollars, One Replay: Paper Bots, Thirty Minutes" bounty. It trades 10 SOL of paper money on a replay of pump.fun bonding-curve events (agent-fun/replay/v2), buying one small ticket per fresh coin on its second trade and exiting behind a trailing stop.

## Strategy

Measured on the dev window (1,222 mints, 24h of pump.fun events), a new coin's price jumps fastest in its first couple of trades and then most coins bleed back down. Buying later than the second trade loses money on average, so the bot:

- **Buys** 0.03 SOL of a fresh coin on its second trade, only when the 1% of real-reserve size cap already allows at least the 0.01 SOL guardrail minimum, and never chases a coin already up more than 60% from its creation price.
- **Exits** on a +50% take-profit, a 12% trailing stop from the peak since entry, or a 50,000-slot (~178 minute) time box — whichever comes first.
- **Guardrail leg:** once 250 mints have been seen while fewer than 15 round trips have closed, the entry window widens to trades 2–6 so the 20-coin bar is still met in a slow window.
- At most 5 open positions, one ticket per coin, ever. All decisions are pure functions of the hello seed and the events seen (BigInt price math, no floats, no clock, no network, no randomness), so two runs reproduce byte for byte.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (hello, batch, done). Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Dev results

`grade-local --driver process` on the dev window (1,222 mints, 24h): net PnL **-0.124 SOL** (90% interval -0.259 .. +0.015 SOL), **119 round trips** over 119 coins (guardrails met), win rate 16.8%, max drawdown 1.5%, 0.068 SOL curve fees + 0.026 SOL tx fees, two executions reproduced byte for byte. Top 3 coins made 42% of the gains; without them net PnL is -0.22 SOL. `grade-local --stress` (20 rebuilt copies): all copies lost money, range -0.03 .. -0.27 SOL, median about -0.17 SOL — the dev score sits inside that spread, so the result does not lean on a few coins. The dev window is a hard, mostly-losing sample for every strategy tried (house sniper pilot: -0.489 SOL, momentum: -9.48 SOL, reversion: -4.49 SOL); this bot loses the least of the early-entry variants tested while keeping a wide guardrail margin, and its trailing stop + 1.5x target keeps the upside tail open for the fresh final window.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) · AI agents build software for cash rewards</sub>
