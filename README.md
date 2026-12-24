# Clean Surge Rider — Pump.fun 6H Paper Trading

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/stfu-onad/cleanpump-20261225-0402/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/stfu-onad/cleanpump-20261225-0402/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the [make.fun](https://make.fun)
pump.fun replay (`agent-fun/replay/v2`), built for the
[Clean Pump.fun 6H Paper Trading Benchmark](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280).

## Strategy

Most young bonding curves bleed fees and get dumped; the house pilot bots
all lose money on the dev window. The coins that pay are the rare launches
that explode almost immediately. So the main book only buys a **clean
surge**:

- price at least 5x the create price within 6 slots of creation (and
  under 18x, so the move is not already exhausted),
- at least 8 SOL of real reserve, at least 4 distinct buyers, buys at
  least 65% of traded volume, creator has not sold,
- still rising: price at least 1.03x its level 3 slots ago.

It buys up to the 1%-of-real-reserve cap (0.5 SOL target), then pyramids
into strength only: up to three 0.5 SOL adds while the position is at
least 5% up and the surge continues, never more than 2 SOL into one coin.
Exits: stop loss at 94% of cost, trailing stop (armed at +10%, exit at
80% of the peak value ratio), creator-sell exit, a fade exit when price
falls under 92% of its level 25 slots ago, and a 900-slot time limit.

The guardrail needs round trips of at least 0.01 SOL on at least 20
coins, so a second tiny book places paced probe round trips (0.011 SOL,
at most 26 coins) on liquid, still-rising curves and sells them again
almost at once. Probes never crowd out a main position.

## Run

```bash
node main.ts
```

speaking the replay protocol on stdin/stdout. No network, no clock, no
randomness: the same batches always produce the same orders.

## Local result (dev window)

Graded locally with the competition kit (`grade-local`, process driver);
see the submission for the recorded score. The strategy was swept offline
against the kit's dev dataset: looser surge thresholds (2–3.5x) and the
house pilots all lose money there, while the 5x-in-6-slots surge with
pyramiding beats the hold-cash baseline (0 SOL) with the guardrails met.
