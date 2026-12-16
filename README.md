[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/fengzhengshi-max/solana2-d16pm/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/fengzhengshi-max/solana2-d16pm/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

# Solana Hourly Momentum Rotation

Paper-trading bot for the make.fun Solana hourly bars sprint (72h net PnL, long-only,
$10,000 paper USDC, 7 symbols: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
Nothing is traded for real.

## Strategy

- Opens with a diversified basket at 60% exposure instead of replicating buy-and-hold.
- Every 12 hourly bars, rotates into the top-3 symbols by risk-adjusted momentum
  (blended 6h/18h return over hourly volatility, price near/above EMA12), with
  inverse-volatility weights under the 25% cap and total exposure set by the market
  regime (median 18h return). A hysteresis band keeps still-strong holdings instead
  of paying fees to swap near-identical ranks.
- Between rotations: 3.5% trailing stop per position; confirmed up-moves
  (median 6h return > +1.2%) top exposure up toward 90% in the leaders; sharp
  down-moves shed the weakest holding.
- Portfolio guard: equity 6% below its peak liquidates and cools down 10 bars,
  keeping drawdown well inside the 25% guardrail. Turnover is kept low because
  fees plus slippage cost ~15 bps a side.

## Run it

The grader runs `node main.ts` (Node 22.18+) speaking `agent-fun/bars-replay/v1`
on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`. Deterministic,
no network, no dependencies.

Local sanity check against a downloaded kit's dev bars (fills at next open,
10 bps fee + 5 bps slippage):

```sh
node test.mjs <kit-dir> 0 72
```

On rolling 72h windows of the dev data this beat equal-weight buy-and-hold in
5/5 sampled windows (mostly by losing less in down windows), with 22–29 trades
and max drawdown under 6% per window.

## License

MIT
