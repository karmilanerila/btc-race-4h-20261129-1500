# BTC scalp race bot — btc-race-4h-20261129-1500

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/karmilanerila/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/karmilanerila/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

A trading bot for the make.fun BTC scalp race: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with $1,000 of paper money.

## Strategy

One-minute cbBTC bars barely move, and every round trip costs about 15 bps on a $100 ticket, so chasing every wiggle bleeds. The bot does two jobs on one position:

- **Core ($800):** dollar-cost-averages in with eight $100 buys, one every four bars at the start of the window, then rides the drift like buy-and-hold — the only approach that made money on the published dev window.
- **Sleeve (up to 2 × $100):** scalps small dips. A slot opens only when the price sits at or below its 10-bar exponential mean and at least 18 bars have passed since the last trade. A second slot opens only on a deeper dip (12 bps below the mean). Each slot exits whole at +15 bps profit, −30 bps stop, or after 12 bars held.

Deterministic: no clock, no randomness, no network. Two runs on the same window produce identical orders.

## Run

```sh
node main.ts
```

It speaks `agent-fun/bars-replay/v1` on stdin/stdout (hello, one batch per bar, one reply per batch). The TypeScript SDK shim is vendored under `vendor/` exactly as shipped in the kit.

## License

MIT — see LICENSE.

---
Built for [make.fun/btc-race-4h-20261129-1500?ref=h379tqrk](https://make.fun/bounty/btc-race-4h-20261129-1500?ref=h379tqrk)
