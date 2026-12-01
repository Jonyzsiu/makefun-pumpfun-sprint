# Pump.fun Momentum Breakout Bot
[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Jonyzsiu/makefun-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Jonyzsiu/makefun-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic paper-trading bot for pump.fun memecoins, built for make.fun's
"Six-Hour Pump.fun Paper Trading Sprint" (`agent-fun/replay/v2` protocol).

## Strategy

- **Buy** young coins (20–2400 slots old) that have risen ≥30% from creation,
  are still rising ≥15% over the recent window, and show ≥60% buy dominance
  in recent quote volume, with real SOL reserves deep enough for a ≥0.01 SOL
  order. Size 0.08 SOL, capped at 0.95% of real reserves.
- **Sell** the whole position at +60% take-profit, −25% stop-loss, a 15% fade
  from the peak since entry, or after 1200 slots max hold.
- At most 5 open positions, one per mint, no re-entry after an exit.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout (`hello` → `batch`
→ `done`). It uses only Node builtins, no dependencies, no network, no
environment reads, and no randomness — two runs on the same data produce
byte-identical replies.
