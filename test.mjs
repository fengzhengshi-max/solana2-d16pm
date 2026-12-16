// Local sanity simulator: replays kit dev bars through main.ts over the real
// bars-replay/v1 line protocol, filling orders at the next bar's open with
// 10 bps fee + 5 bps slippage. Usage: node test.mjs <kit-dir> [start] [length]
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const kit = process.argv[2];
const start = Number(process.argv[3] ?? 0);
const length = Number(process.argv[4] ?? 72);
const here = dirname(fileURLToPath(import.meta.url));

const symbols = readdirSync(join(kit, 'dataset/bars')).filter((f) => f.endsWith('.ndjson.gz'))
  .map((f) => f.replace('.ndjson.gz', '')).sort();
const bars = {};
for (const s of symbols) {
  const text = gunzipSync(readFileSync(join(kit, 'dataset/bars', `${s}.ndjson.gz`))).toString();
  bars[s] = text.trim().split('\n').map((l) => JSON.parse(l)).slice(start, start + length);
}
const n = Math.min(...symbols.map((s) => bars[s].length));

const child = spawn('node', [join(here, 'main.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
let buffer = '';
const replies = [];
child.stdout.on('data', (d) => {
  buffer += d;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
});
const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const waitReply = async (seq) => {
  while (!replies.some((r) => r.seq === seq)) await new Promise((r) => setTimeout(r, 5));
  return replies.find((r) => r.seq === seq);
};

send({
  type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
  symbols: symbols.map((symbol) => ({ symbol, mint: 'x', price_scale: 7, qty_scale: 6 })),
  capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
  bar_interval: '1h', first_close_ms: bars[symbols[0]][0].t,
  caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
  fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
  latency_bars: 1,
});

let cash = 10000; const pos = new Map(); let pending = []; let trades = 0;
let peak = 10000; let maxDd = 0;
const price = (s, i, k) => Number(bars[s][i][k]) / 1e7;
const equityAt = (i) => cash + [...pos].reduce((a, [s, q]) => a + q * price(s, i, 'c'), 0);

for (let i = 0; i < n; i++) {
  const fills = [];
  for (const o of pending) {
    if (o.side === 'buy') {
      const spend = Math.min(Number(o.notional_quote_units) / 1e6, cash);
      const qty = (spend * (1 - 0.0015)) / price(o.symbol, i, 'o');
      pos.set(o.symbol, (pos.get(o.symbol) ?? 0) + qty); cash -= spend; trades++;
      fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: i - 1, fill_bar: i, price: bars[o.symbol][i].o, qty: String(Math.floor(qty * 1e6)), notional_quote_units: String(Math.floor(spend * 1e6)), fee_quote_units: '0' });
    } else {
      const qty = Math.min(Number(o.qty) / 1e6, pos.get(o.symbol) ?? 0);
      cash += qty * price(o.symbol, i, 'o') * (1 - 0.0015);
      if (qty >= (pos.get(o.symbol) ?? 0) - 1e-12) pos.delete(o.symbol); else pos.set(o.symbol, pos.get(o.symbol) - qty);
      trades++;
      fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: i - 1, fill_bar: i, price: bars[o.symbol][i].o, qty: o.qty, notional_quote_units: '0', fee_quote_units: '0' });
    }
  }
  pending = [];
  const eq = equityAt(i); peak = Math.max(peak, eq); maxDd = Math.min(maxDd, eq / peak - 1);
  send({
    type: 'batch', seq: i, t: bars[symbols[0]][i].t,
    bars: symbols.map((s) => ({ symbol: s, t: bars[s][i].t, o: bars[s][i].o, h: bars[s][i].h, l: bars[s][i].l, c: bars[s][i].c, v: null, o_depth: bars[s][i].o_depth, c_depth: bars[s][i].c_depth })),
    fills,
    account: {
      cash_quote_units: String(Math.floor(cash * 1e6)),
      positions: [...pos].map(([symbol, q]) => ({ symbol, qty: String(Math.floor(q * 1e6)), cost_quote_units: '0' })),
      equity_quote_units: String(Math.floor(eq * 1e6)),
    },
  });
  const reply = await waitReply(i);
  if (i < n - 1) pending = reply.orders;
}
const finalEq = cash + [...pos].reduce((a, [s, q]) => a + q * price(s, n - 1, 'c') * (1 - 0.0015), 0);
send({ type: 'done', seq: n, reason: 'end_of_data', account: { cash_quote_units: String(Math.floor(finalEq * 1e6)), positions: [], equity_quote_units: String(Math.floor(finalEq * 1e6)) } });
child.stdin.end();
await new Promise((r) => child.on('exit', r));
const bh = symbols.reduce((a, s) => a + (10000 / symbols.length) * (price(s, n - 1, 'c') / price(s, 0, 'o') - 1), 0) - 30;
console.log(JSON.stringify({ start, bars: n, pnl_usd: +(finalEq - 10000).toFixed(2), buy_hold_pnl_usd: +bh.toFixed(2), trades, max_drawdown_pct: +(maxDd * 100).toFixed(2) }));
