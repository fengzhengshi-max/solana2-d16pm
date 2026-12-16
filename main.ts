// Solana hourly bars paper-trading bot (bars-replay/v1). Long-only, deterministic, no network.
//
// Idea, sized for a 72-hour forward window that must beat an equal-weight buy-and-hold:
//  - Start with a diversified basket at partial exposure (60%): full exposure from bar one
//    just replicates buy-and-hold minus fees; zero exposure forfeits an up window. Partial
//    exposure plus fast add-ons (below) is the compromise.
//  - Every 12 bars, rotate into the top-3 symbols by risk-adjusted momentum
//    (blended 6h/18h return divided by hourly volatility), requiring price near/above its
//    EMA12, with inverse-volatility weights capped under the 25% weight cap. Total target
//    exposure follows the market regime (median 18h return across the universe).
//  - Between rotations: a 3.5% trailing stop per position cuts the left tail that makes
//    buy-and-hold lose; a confirmed up-move (median 6h return > +1.2%) tops exposure up
//    toward 90% in the current leaders so an up window is not missed waiting for rotation;
//    a sharp down-move (median 6h < -2.5%) sheds the weakest holding.
//  - Portfolio guard: equity 6% below its peak liquidates everything and cools down for
//    10 bars, keeping max drawdown far inside the 25% guardrail.
//  - Turnover is deliberately low (fees + slippage are ~15 bps a side): rotations are
//    12 bars apart and small top-ups below 2% of equity are skipped.
// Backtested on the kit dev window (rolling 72h windows): less churn, a tight trailing
// stop and partial initial exposure beat buy-and-hold in most windows, mainly by losing
// less in down windows while the add-on rule keeps up-window participation.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 150;
const INITIAL_EXPOSURE = 0.6;
const REBALANCE_EVERY = 12;
const TOP_K = 3;
const TRAILING_STOP = 0.035;
const DRAWDOWN_GUARD = 0.06;
const COOLDOWN_BARS = 10;

const history = new Map<string, number[]>();
const peakPrice = new Map<string, number>();
let peakEquity = 0;
let cooldownUntil = -1;
let tradableBars = 0;
let started = false;
let filledTrades = 0;

function ret(h: number[], n: number): number {
  if (h.length < 2) return 0;
  const back = Math.min(n, h.length - 1);
  return h[h.length - 1] / h[h.length - 1 - back] - 1;
}

function hourlyVol(h: number[]): number {
  const from = Math.max(1, h.length - 18);
  const rs: number[] = [];
  for (let i = from; i < h.length; i++) rs.push(Math.log(h[i] / h[i - 1]));
  if (rs.length < 3) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

function emaGap(h: number[], n = 12): number {
  if (h.length === 0) return 0;
  const k = 2 / (n + 1);
  let ema = h[0];
  for (let i = 1; i < h.length; i++) ema += k * (h[i] - ema);
  return h[h.length - 1] / ema - 1;
}

interface Signal { symbol: string; score: number; trend: number; r6: number; r18: number; vol: number }

function signals(symbols: string[]): Signal[] {
  return symbols.map((symbol) => {
    const h = history.get(symbol) ?? [];
    const vol = hourlyVol(h);
    const r6 = ret(h, 6);
    const r18 = ret(h, 18);
    return { symbol, score: (0.55 * r6 + 0.45 * r18) / (vol * Math.sqrt(6) + 0.002), trend: emaGap(h), r6, r18, vol };
  }).sort((a, b) => b.score - a.score);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const h = history.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      if (h.length > 96) h.shift();
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    tradableBars++;

    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    const held = symbols.filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
    for (const s of held) {
      const px = Number(state.close(s));
      peakPrice.set(s, Math.max(peakPrice.get(s) ?? px, px));
    }
    for (const s of [...peakPrice.keys()]) if (!held.includes(s)) peakPrice.delete(s);

    const minNotional = Number(state.hello.fees.min_notional_quote_units) / quoteScale;
    const orders: OrderInput[] = [];
    const sellAll = (symbol: string) => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    let cashLeft = cash;
    const buyUsd = (symbol: string, usd: number) => {
      const room = Number(state.weightRoom(symbol)) / quoteScale;
      const spend = Math.min(usd, cashLeft * 0.995, room * 0.99);
      if (spend < Math.max(minNotional, 1)) return;
      cashLeft -= spend;
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend * quoteScale)), max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    // Portfolio drawdown guard first: it overrides everything else.
    if (held.length > 0 && equity < peakEquity * (1 - DRAWDOWN_GUARD) && tradableBars > cooldownUntil) {
      for (const s of held) sellAll(s);
      cooldownUntil = tradableBars + COOLDOWN_BARS;
      peakEquity = equity;
      return orders;
    }
    if (tradableBars <= cooldownUntil) return [];

    // First tradable bar: diversified partial-exposure basket.
    if (!started) {
      started = true;
      const slice = (equity * INITIAL_EXPOSURE) / Math.max(symbols.length, 1);
      for (const s of symbols) buyUsd(s, slice);
      return orders;
    }

    const sig = signals(symbols);
    const bySymbol = new Map(sig.map((s) => [s.symbol, s]));
    const med6 = median(sig.map((s) => s.r6));
    const med18 = median(sig.map((s) => s.r18));

    // Trailing stops, checked every bar.
    const stopped = new Set<string>();
    for (const s of held) {
      const px = Number(state.close(s));
      const peak = peakPrice.get(s) ?? px;
      if (px < peak * (1 - TRAILING_STOP)) { sellAll(s); stopped.add(s); }
    }
    if (orders.length > 0 && tradableBars % REBALANCE_EVERY !== 0) return orders;

    if (tradableBars % REBALANCE_EVERY === 0) {
      const exposure = med18 > 0 ? 0.96 : med18 > -0.03 ? 0.7 : 0.4;
      const want = sig.filter((s) => s.score > 0 && s.trend > -0.005 && !stopped.has(s.symbol))
        .slice(0, med18 < -0.03 ? 2 : TOP_K);
      // Hysteresis: a held symbol still ranked in the top 5 with a positive score is
      // kept (just not topped up) instead of paying two fee legs to swap it for a
      // near-identical rank. Only clear losers are sold at rotation.
      const rank = new Map(sig.map((s, i) => [s.symbol, i]));
      const keepSet = new Set(want.map((s) => s.symbol));
      for (const s of held) {
        const sigS = bySymbol.get(s);
        if (sigS && sigS.score > 0 && sigS.trend > -0.01 && (rank.get(s) ?? 99) < 5) keepSet.add(s);
      }
      for (const s of held) if (!keepSet.has(s) && !stopped.has(s)) sellAll(s);
      const invVolTotal = want.reduce((a, s) => a + 1 / s.vol, 0);
      for (const s of want) {
        const target = Math.min(0.24, (exposure * (1 / s.vol)) / invVolTotal) * equity;
        const current = Number(state.value(s.symbol, state.positions.get(s.symbol)?.qty ?? 0n)) / quoteScale;
        if (target - current > equity * 0.02) buyUsd(s.symbol, target - current);
      }
      return orders;
    }

    // Between rotations: confirm-and-add in up moves, shed the weakest in sharp drops.
    const invested = equity - cash;
    if (tradableBars % 3 === 0 && med6 > 0.012 && invested < equity * 0.9) {
      for (const s of sig.filter((x) => x.score > 0 && !stopped.has(x.symbol)).slice(0, 2)) {
        const current = Number(state.value(s.symbol, state.positions.get(s.symbol)?.qty ?? 0n)) / quoteScale;
        buyUsd(s.symbol, Math.min(equity * 0.24 - current, equity * 0.12));
      }
    } else if (med6 < -0.025 && held.length > 1) {
      // Hourly on purpose: in a fast slide, shedding the weakest holding each bar
      // de-risks faster than the 12-bar rotation, and dev-window tests preferred it.
      const weakest = held.filter((s) => !stopped.has(s))
        .sort((a, b) => (bySymbol.get(a)?.score ?? 0) - (bySymbol.get(b)?.score ?? 0))[0];
      if (weakest) sellAll(weakest);
    }

    // Guardrail insurance: at least 8 trades. The opening basket normally covers this;
    // if fills were rejected, place small buys well before a 72-bar window could end.
    if (tradableBars === 40 && filledTrades + orders.length < 8) {
      for (const s of sig.slice(0, 3)) buyUsd(s.symbol, Math.max(minNotional * 2, equity * 0.015));
    }
    return orders;
  },
});
