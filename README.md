[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/zhenggangnan33-lang/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/zhenggangnan33-lang/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# Paroli Ledger

A trend-following bot for [BTC Ledger: Trade 3 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4). It starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles, scored on final BTC times (1 − worst drawdown).

## Run it

```sh
node main.ts < candles.ndjson
```

The bot reads one closed candle per line on stdin (`{"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"}`, prices in pBTC) and answers each line with one decision (`{"action":"hold"}` or `{"action":"buy","pct":N}` / `{"action":"sell","pct":N}`), then exits at end of input. Node 22 or later, no dependencies.

## How it decides

See [STRATEGY.md](STRATEGY.md). In short: buy a breakout (close above EMA21 and its own 20-bar high) while EMA21 sits above EMA100; pyramid into winners on fresh 60-bar highs; exit in full on a 2.5% hard stop, a 5% trailing stop, or a trend flip; size up when the breakout is broad across assets and size down after consecutive losses.

## Practice result

Practice window (Dec 1–4 2026, 288 steps × 3 assets): score **1.0445 BTC** — final 1.0631 BTC, worst drawdown 1.75%, 7 trades (ETH 3, RAY 4, SOL 0). The house momentum baseline scores 0.621 BTC on the same window.

---

<sub>Entered on [make.fun](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) — BTC Ledger: Trade 3 Assets, Keep the Most BTC.</sub>
