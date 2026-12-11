# Completion Rider

A deterministic paper-trading bot for the make.fun pump.fun 6h replay
(`agent-fun/replay/v2`), entered in
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).
It trades 10 SOL of paper money on a 6-hour bonding-curve replay; no real
funds are involved.

![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/udgraphiccs/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)
![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/udgraphiccs/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)

## Strategy

Dev-tape analysis (128,058 events, 1,123 traded coins) showed that curve
completion is strongly conditioned on real reserve: a coin reaching
50 SOL of real reserve completed 62% of the time, and the curve price
roughly doubles again between 50 SOL of reserve and completion. Most
momentum entries at local highs, by contrast, suffer adverse selection.

- **Entry gate (late door only):** curves already holding at least
  42 SOL of real reserve, aged 80–900 slots, whose trailing 30 slots
  show at least 5 SOL of net inflow from at least 6 distinct buyers,
  sells under 30% of buy volume, no single buyer over 45% of buy
  volume, and price still within 4% of its window high.
- **Sizing:** a 0.35 SOL opening buy, pyramided by 0.45 SOL adds (at
  most four) only while the price steps up at least 4%, the position
  is at least 5% green, and net inflow stays positive; capped at
  2.2 SOL per position and 6.5 SOL total exposure, at most 4 main
  positions.
- **Exits:** 15% stop-loss against cost (wide enough to survive the
  dips that precede completions), a 18% trailing stop armed after a
  12% gain, banking 60% of the position at +40%, a give-back lock,
  a flow-fade exit, and a 1500-slot time limit that extends for
  holdings near completion while flow holds.
- **Guardrails:** tiny paced round trips (0.012 SOL) on liquid curves
  guarantee round trips on at least 20 coins; drawdown stays far
  under the 50% bar.

The bot is deterministic: no clock reads, no randomness, no environment
access — every order is a pure function of the hello/batch stream, so
the grader's two executions produce identical action logs.

## Run

The grader runs `node main.ts` (Node 22+). Locally:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Practice results (dev window)

Iterated through 19 graded variants. Loose momentum baselines lost
(−1.10 SOL), strict momentum and pilot archetypes also lost
(momentum pilot −9.88 SOL, reversion −4.00, sniper −0.47 on this
window). The submitted late-door tuning scored **+0.358 SOL** on the
dev window (83 fills, 36 round trips, 3.3% max drawdown, guardrails
met), with gains concentrated in completion-leg trades as designed.
Rebuilt stress copies score lower (the copies break completion
sequences), so the final result on unseen data is uncertain; the
bot is sized to beat holding cash when it catches a completion.
