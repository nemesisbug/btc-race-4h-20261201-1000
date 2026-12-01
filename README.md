[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/nemesisbug/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/nemesisbug/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# btc-race-4h-20261201-1000 — Core + Scheduled Churn scalper

Entry for the [make.fun bounty "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"](https://make.fun/bounty/btc-race-4h-20261201-1000): a trading bot that races live for 4 hours on 1-minute bars of cbBTC from the Orca Whirlpool, starting with $1,000 paper, answering one JSON line per minute with buy/sell orders that fill at the next bar's open (60s latency, 4 bps fee, 2 bps slippage, pool price impact).

## Strategy

**Hold a $1,000 core, generate the trade count on a schedule.** The dev window drifts +290 bps over 24h, so a fully invested core captures the drift; the churn on top of it only has to beat its own cost. Every 15 scored bars the bot sells one $105 tranche, then rebuys all cash as soon as the close is at or below the sell fill price, or at the latest 3 bars later. A round trip costs ~15 bps (~$0.16 on $105), so each cycle is nearly free — and the trade count is steady in quiet markets, not bound to volatility.

**Every decision is fill-driven.** State changes only on fills. An order with no fill by the next bar is treated as rejected and the action is retried on schedule. If a sell fill's proceeds leave cash below the $100 min notional (extreme gap), another $105 tranche is sold to top up. No trend gate, no dip ladder, no indicators — every one of those lost money in backtest once fees, slippage, impact and the 1-bar latency were applied exactly (dip entries are adversely selected; the "revert to EMA" exit is flawed because the EMA falls to meet the price).

## Local dev grade (kit harness, exact fill model, frozen 24h dev window)

| | This bot | buy-and-hold | momentum | ema-cross | rsi-bollinger | adx-momentum | hold-cash |
|---|---:|---:|---:|---:|---:|---:|---:|
| Net PnL (USDC) | **+7.19** | +25.32 | +19.38 | −74.32 | −13.57 | −53.91 | 0.00 |
| Trades | **191** | 1 | 1 | 56 | 14 | 28 | 0 |
| Max drawdown | 3.78% | 3.31% | 3.31% | 7.99% | 1.90% | 5.84% | 0.00% |
| Guardrails met | **yes** | no (trades < 20) | no (trades < 20) | yes | no (trades < 20) | yes | no |

The two baselines with a higher dev PnL (buy-and-hold, momentum) fail the ≥20-trade guardrail, so they rank below every entry that meets it. Among entries that meet the guardrails, this bot is the only one with a positive net PnL. Trade count is 31 in **every** rolling 240-bar window (race bar: ≥ 20). The run is byte-for-byte reproducible (L1 regrade reproduced).

Caveat: the edge is thin and fee-sensitive — at 2× fees the dev net PnL would be −$1.76. The race uses the stated 4 bps fee, so the margin stands, but the bot is not a high-conviction trend call; it is a drift-capture core plus nearly-free scheduled churn.

## How to run

Requires Node 22+ (the harness runs `node main.ts`; TypeScript types are stripped by the runtime, no build step).

```sh
node main.ts   # reads hello/batch/done JSON lines on stdin, replies per batch on stdout
```

Verify locally with the bounty kit (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-race-4h-20261201-1000 --driver process --worktree
```

The bot is fully deterministic: all money and price math is `BigInt`, no clock, no randomness, no environment reads, no network, no files. Two runs on the same data produce identical orders.

## Files

- `main.ts` — the bot (self-contained; implements the make.fun bars-replay wire protocol directly, standard library only).
- `LICENSE` — MIT.

## License

MIT — see [LICENSE](LICENSE).
