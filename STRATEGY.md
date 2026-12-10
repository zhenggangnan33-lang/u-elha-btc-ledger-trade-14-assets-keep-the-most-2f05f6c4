# Paroli Ledger — strategy

A trend-following bot for the BTC Ledger bounty. It starts with 1 BTC of
paper money and trades ETH, SOL and RAY against BTC on 15-minute candles,
paying a 0.3% fee per trade. The score is final BTC times (1 − worst
drawdown), so the bot is built to ride uptrends, sit out downtrends, and
never give back much when it is wrong.

## The idea

The bot can only be long an asset or flat in BTC — there is no short. So
the whole game is: be long when the asset is rising against BTC, be in BTC
when it is not. Every rule below serves that, and the drawdown term of the
score is what keeps the rules tight.

## Per-asset state

For each of ETH, SOL and RAY the bot tracks, from the closes it has seen:

- EMA21 and EMA100 (seeded on the first close).
- The last 60 closes, for fresh-high detection.
- Whether it holds the asset, the fill open of the entry, the highest close
  since entry, how many pyramid adds it took, and the step of the last add.
- The order decided on the previous line, so it knows what filled.

It also mirrors the ledger exactly in integers (BTC balance, quantities,
pending fills), so it only orders what it can pay for: a buy is shrunk to
what the balance covers, and never below the 20% minimum.

## Entry

An asset is bought only when all of these hold:

1. More than 100 closes have been seen (warm-up: the averages must settle).
2. EMA21 is above EMA100 — the asset trends up against BTC.
3. The close rides above EMA21 and clears its own 20-bar high — a breakout
   inside the uptrend, not a drift through a flat range.

Size is 25% of total holdings, or 45% when another asset broke out within
the last 8 steps: a broad rally across assets is stronger evidence than a
lone breakout, so it earns more size. After two consecutive losing round
trips the size halves; after three it quarters (never below 20%). A win
resets the streak.

## Pyramiding

While holding, a fresh 60-bar high adds 20% of holdings, at most twice per
position and at least 8 steps apart. Winners get bigger; the adds stop as
soon as the trend stops making new highs.

## Exits

A position is sold in full (100%) when any of these fires:

- Hard stop: the close falls 2.5% below the entry fill.
- Trailing stop: the close falls 5% below the highest close since entry.
- Trend flip: EMA21 falls back below EMA100.

The trailing stop is deliberately loose (5%): 15-minute crypto noise is
about 1%, so a tighter stop gets shaken out of real trends and pays the
0.3% fee for nothing. The hard stop and the trend flip are the backstops
for a real reversal.

## What it does not do

- No shorts, no leverage, no lookahead: every decision uses only closes
  already sent on its own lines.
- No randomness, no clock, no network: two runs on the same candles give
  the same decisions on every line.
- No trading in the warm-up, and no order it cannot pay for.

## Practice result

On the practice window (Dec 1–4 2026, 288 steps × 3 assets) the bot
scores **1.0445 BTC**: final **1.0631 BTC**, worst drawdown **1.75%**,
7 filled trades (ETH 3, RAY 4, SOL 0), 0 rejected decisions. The house
momentum baseline scores 0.621 BTC on the same window. On the
time-reversed window (a downtrend) it scores 0.984 BTC: it sits mostly
in BTC and gives back under 1%. A flat first half scores 1.016 and a
rally second half 1.172, so the bot rides rallies and does not bleed in
flat or falling markets.
