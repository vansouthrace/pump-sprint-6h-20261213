# Pump Sprint 6h — Selective Broad-Flow Momentum

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![make.fun rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/vansouthrace/pump-sprint-6h-20261213/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![make.fun reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/vansouthrace/pump-sprint-6h-20261213/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun.
The bot starts with 10 SOL of paper money and trades pump.fun bonding curves
on the house replay (`agent-fun/replay/v2`): it reads the `hello` line, then
answers every `batch` with one reply of `orders`, keyed to that batch's slot.

## Strategy

Most pump.fun curves die. The edge is refusing almost all of them and leaving
the rest mechanically:

- **Entry — strong launches only.** Young curves (12–1800 slots old) with real
  SOL depth (4–72 SOL real reserve), at least 8 distinct buyers in the last
  450 slots, buy volume at least 68% of flow, at least 1.5 SOL net inflow,
  and price up 8–135% over the window but not vertical in the last 120 slots.
  Flow must still be live in the most recent 120 slots.
- **Anti-paint vetoes.** A single wallet over 45% of buy volume, or the curve
  creator selling in the last 900 slots, vetoes the entry outright.
- **Sizing.** Conviction-scaled (~0.25–0.44 SOL on the strongest setups),
  hard-capped by the house rule of 1% of real reserve per mint per reply,
  at most 5 open positions and 2 new entries per batch. No re-entries:
  an exited mint is banned, fresh curves are plentiful.
- **Exits — mechanical.** Hard take-profit at +42%, trailing stop 12 points
  off any peak above +18%, stop-loss at −16%, flow-death exit when sellers
  overwhelm buyers, a 750-slot time stop for dead money, and a 2400-slot
  hard cap. The bot flattens itself in the last 10 minutes of the window.
- **Capital preservation.** A drawdown brake halves size past 10% drawdown
  and cuts it to probe size past 20%, far ahead of the 50% guardrail.
- **Guardrail pacing.** The 20-distinct-mint round-trip bar is tracked
  against elapsed window time; filters relax in three steps only if the
  count falls behind pace, and relaxed entries are tiny probes so qualifying
  never costs real PnL.

## Why this shape wins a 6-hour sprint

Fees are roughly 1.25% per side plus a fixed transaction fee, so churn is a
tax: every weak mint traded must first earn back about 2.5% before it helps.
Selectivity is therefore the strategy, not a preference. The 1%-of-reserve
cap also means position size is earned by curve depth — the bot only gets
to bet meaningfully where real SOL has already validated the launch. Exits
are deliberately asymmetric: winners are trailed rather than capped early,
losers are cut at −16% or on flow death, and dead positions recycle their
slot within minutes so the five position slots keep hunting fresh launches
across the full six hours.

## Running

`main.ts` is the entrypoint, zero dependencies, erasable TypeScript for
Node 22.18+:

```sh
node main.ts
```

It speaks newline-delimited JSON on stdin/stdout and is fully deterministic:
no clock, no environment, no randomness — every decision derives from slot
numbers and event timestamps in the batch stream, so both grading executions
produce identical action logs.

## License

MIT — see [LICENSE](LICENSE).
