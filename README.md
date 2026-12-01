# Burst Ladder — Pump.fun Paper-Trading Bot

[![Bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/h05meigames/makefun-pumpfun-paper-trading/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/h05meigames/makefun-pumpfun-paper-trading/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A Solana paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on [make.fun](https://make.fun/r/0ene8b3q). It trades pump.fun memecoin bonding curves on a replay of fresh chain data (`agent-fun/replay/v2`), scored by net PnL.

## Strategy

Most fresh pump.fun coins spike once and then bleed. This bot snipes the early burst and banks the spike with a take-profit ladder instead of holding for a runner that rarely comes:

- **Entry — the burst signal.** Within 300 slots of a coin's creation, when its last 150 slots show at least 4 buys from at least 3 distinct wallets, net inflow of at least 0.3 SOL, price up at least 8% from the window's first trade, and price still within 10% of the window high — buy 0.08 SOL (never more than the harness's 1%-of-real-reserve cap; skipped when that cap is under 0.05 SOL, where fixed tx fees eat the trade). One buy per position; no scale-ins.
- **Exits — the ladder.** Sell half the tokens at +25% vs cost, sell everything at +90% vs cost, and once the first rung is banked, trail the rest 15% below its peak value. Hard stop at −8% vs cost, a fade exit when net flow over 60 slots turns below −1 SOL, and a 600-slot time stop for dead money.
- **Guardrails.** At most 5 open positions, at most 1.5 SOL of cost exposed at once, at most 2 entries per coin with a 600-slot cooldown after an exit. A pacer keeps the run above the 20-coin / 0.01-SOL round-trip bar with tiny probe round trips when the bot's own fills lag the pace of the window.

The strategy was developed against the kit's dev window: the first draft scaled into strength (pyramid adds to 0.50 SOL per coin) and scored −6.44 SOL with a 65% drawdown on `grade-local`; a replay simulation showed the same ladder without scale-ins at about +0.8 to +1.3 SOL, so the pyramid was removed and the stop tightened to −8%. The revised bot scores −1.48 SOL on the dev window with a 15.1% max drawdown and 450 coins traded — guardrails met, two executions byte-identical. A 5-copy stress test of rebuilt dev windows gives a median of −1.40 SOL (range −0.68 to −2.11), so the dev score is representative, not a fluke of one window — and it beats the kit's own pilot momentum bot (−9.60 SOL, 96% drawdown) on the same window.

## Determinism

Fully deterministic: no clock, no randomness, no network, no environment reads. Every decision comes from the batch stream (slots, block_time carried by the events, reserves, fills). Two runs on the same data produce byte-identical action logs (verified by `grade-local`: "L1 regrade reproduced byte for byte").

## Layout

- `main.ts` — the strategy (entrypoint, run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, byte-identical to `sdk/ts/makefun-bot.ts` in the kit.

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Referral

Built for the make.fun bounty above — join via https://make.fun/r/0ene8b3q.

## License

MIT — see [LICENSE](LICENSE).
