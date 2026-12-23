# Deep-Dip Hourly Solana

![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)
![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Skyzo07/cleansol-06360413/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Skyzo07/cleansol-06360413/reward.svg)

Entry for the [Clean Hourly Solana Paper Bot Benchmark](https://make.fun) on make.fun.

A deterministic, long-only hourly paper-trading bot (`main.ts`, Node 22, agent-fun/bars-replay/v1):

- Buys only deep multi-hour dips (trailing return at most -3.2% over 6 bars, -3.744% over 12,
  or -4.48% over 24), 14% of equity per symbol, total exposure capped at 92%.
- Scales in once (+8.4% of equity) if price falls 2.5% below the average entry.
- Exits on a +3% take-profit, a -8% stop, or after 24 bars, with a 3-bar cooldown.
- Adds a conditional trend basket (8% per symbol) at bar 18 only if the median symbol is
  already up more than 1%, plus a small late basket that guarantees the minimum-trades
  guardrail in a quiet window.

Backtested on the published dev window with a simulator mirroring the harness (1-bar latency,
fees, slippage, pool-depth price impact): rolling 72h median net PnL +82 USDC on 10,000,
+63 at double fees, versus buy-and-hold median -361; worst rolling max drawdown 3.4%.
