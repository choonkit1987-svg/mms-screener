// Options agent tests: Black-Scholes, implied volatility, chain handling and the trade idea.
//   node test/options.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bs, ncdf, impliedVol, probBeyond, histVol, ivRank, prepExpiry, atmIV, pickExpiry, analyzeOptions, stockView, compactChain, quoteMid } from '../src/options.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('  ok', name); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b}`);

test('normal CDF', () => { near(ncdf(0), 0.5, 1e-7); near(ncdf(1.96), 0.975, 1e-4); near(ncdf(-1), 0.158655, 1e-5); });

test('Black-Scholes matches textbook values and put-call parity', () => {
  // Hull: S=100, K=100, T=1, r=5%, sigma=20% -> call 10.4506, put 5.5735
  near(bs('C', 100, 100, 1, 0.05, 0.2).price, 10.4506, 1e-3); near(bs('P', 100, 100, 1, 0.05, 0.2).price, 5.5735, 1e-3);
  // the worked example given to the user: S=100, K=105, 30 days, 4.5%, 30% -> call 1.67, put 6.29
  near(bs('C', 100, 105, 30 / 365, 0.045, 0.3).price, 1.674, 2e-3); near(bs('P', 100, 105, 30 / 365, 0.045, 0.3).price, 6.287, 2e-3);
  for (const [S, K, T, r, s, q] of [[50, 60, 0.3, 0.03, 0.5, 0.02], [200, 150, 0.1, 0.05, 0.25, 0]]) {
    const c = bs('C', S, K, T, r, s, q).price, p = bs('P', S, K, T, r, s, q).price;
    near(c - p, S * Math.exp(-q * T) - K * Math.exp(-r * T), 1e-6, 'parity');
  }
  const g = bs('C', 100, 100, 0.5, 0.04, 0.3);
  assert.ok(g.delta > 0.5 && g.delta < 0.65 && g.gamma > 0 && g.theta < 0 && g.vega > 0);
  near(bs('P', 100, 100, 0.5, 0.04, 0.3).delta, g.delta - 1, 1e-9);
  assert.equal(bs('C', 120, 100, 0, 0.04, 0.3).price, 20); // at expiry: intrinsic value
});

test('implied volatility round-trips and rejects impossible prices', () => {
  for (const s of [0.12, 0.35, 0.9]) for (const K of [80, 100, 125]) for (const type of ['C', 'P']) {
    const p = bs(type, 100, K, 45 / 365, 0.04, s, 0.01).price;
    if (p > 0.02) near(impliedVol(type, p, 100, K, 45 / 365, 0.04, 0.01), s, 2e-3, `${type}${K}`);
  }
  assert.equal(impliedVol('C', 19, 120, 100, 0.2, 0.04), null); // below intrinsic
});

test('probability, historical volatility, IV rank, expiry choice', () => {
  near(probBeyond(100, 100, 1, 0.2, 0, 0, 1) + probBeyond(100, 100, 1, 0.2, 0, 0, -1), 1, 1e-9);
  assert.ok(probBeyond(100, 120, 14 / 365, 0.3, 0, 0, 1) < 0.05);
  // closes with exactly ±1% alternating moves -> ~16% annual volatility
  const closes = [100]; for (let i = 1; i <= 60; i++) closes.push(closes[i - 1] * (i % 2 ? 1.01 : 1 / 1.01));
  near(histVol(closes, 20), 0.01 * Math.sqrt(252), 0.01);
  assert.equal(histVol([1, 2], 20), null);
  const h = Array.from({ length: 30 }, (_, i) => ['d' + i, 0.2 + i * 0.01]);
  near(ivRank(h, 0.2).rank, 0, 1e-9); near(ivRank(h, 0.49).rank, 1, 1e-9); assert.equal(ivRank(h.slice(0, 5), 0.3).rank, null);
  const now = Date.UTC(2026, 11, 24), d = k => Math.floor((now + k * 864e5) / 1000);
  assert.equal(pickExpiry([d(2), d(9), d(30), d(58)], now, 30), d(30));
  assert.equal(pickExpiry([d(2), d(9), d(30), d(58)], now, 40, 21, 75), d(30));
  assert.equal(pickExpiry([d(1)], now, 30), null);
});

// a Yahoo-style chain priced from Black-Scholes at a known volatility, with a 2% bid/ask spread
function fakeChain(S, iv, days, now, r = 0.04) {
  const expirationDate = Math.floor((now + days * 864e5) / 1000);
  const T = ((expirationDate * 1000 + 20 * 3600e3) - now) / 864e5 / 365, calls = [], puts = [];
  for (let K = Math.round(S * 0.7); K <= S * 1.3; K += 5) for (const [type, arr] of [['C', calls], ['P', puts]]) {
    const p = bs(type, S, K, T, r, iv).price; if (p < 0.05) continue;
    arr.push({ strike: K, bid: +(p * 0.99).toFixed(2), ask: +(p * 1.01).toFixed(2), lastPrice: p, openInterest: 800, volume: type === 'C' ? 300 : 150, impliedVolatility: iv });
  }
  return { expirationDate, calls, puts };
}

test('prepExpiry + analyzeOptions recover the volatility and build a sensible trade', () => {
  const now = Date.UTC(2026, 11, 24, 23), S = 200, r = 0.04;
  const exps = [prepExpiry(fakeChain(S, 0.3, 30, now), S, r, 0, now), prepExpiry(fakeChain(S, 0.3, 44, now), S, r, 0, now)];
  near(atmIV(exps[0], S), 0.3, 0.01);
  const closes = Array.from({ length: 61 }, (_, i) => 180 + i / 3 + (i % 2 ? 2 : -2));
  const view = { bias: 'up', source: 'MMS', target: 230, stop: 190, why: 'test' };
  const a = analyzeOptions(view, { S, r, closes, exps, ivHist: [], regime: { label: 'Neutral' }, now });
  near(a.iv30, 0.3, 0.01); near(a.move2w, 0.3 * Math.sqrt(14 / 365), 0.005);
  assert.ok(a.pcVol > 0.4 && a.pcVol <= 0.5); assert.ok(a.liquidity === 'Good' || a.liquidity === 'Fair');
  const id = a.idea;
  assert.equal(id.kind, 'Buy call'); assert.equal(id.legs.length, 1);
  near(Math.abs(id.legs[0].delta), 0.6, 0.12);
  near(id.breakeven, id.legs[0].K + id.debit, 0.02);
  assert.ok(id.atTarget > id.debit && id.atStop < id.debit, 'gains at the target, loses at the stop');
  assert.ok(id.pBreakeven > 0.2 && id.pBreakeven < 0.6);
  assert.match(id.text, /Break-even/);
  // earnings before expiry -> the cost is capped with a spread and a warning is shown
  const e = analyzeOptions(view, { S, r, closes, exps, earnings: now + 10 * 864e5, now });
  assert.equal(e.idea.kind, 'Bull call spread'); assert.equal(e.idea.legs[1].side, 'sell');
  assert.ok(e.idea.maxGain > 0 && e.idea.legs[1].K >= 225); assert.ok(e.idea.warn.some(w => /Earnings/.test(w)));
  // bearish view -> puts; bearish regime warns on calls
  const d = analyzeOptions({ bias: 'down', source: 'Agent Desk', target: 180, stop: 208 }, { S, r, closes, exps, now });
  assert.equal(d.idea.kind, 'Buy put'); assert.ok(d.idea.legs[0].delta < 0);
  assert.ok(analyzeOptions(view, { S, r, closes, exps, regime: { label: 'Bearish' }, now }).idea.warn.some(w => /regime is bearish/.test(w)));
  assert.equal(analyzeOptions(null, { S, r, closes, exps, now }).idea.kind, 'none');
  assert.equal(a.quoteMode, 'live');
  // market closed: bid = ask = 0, recent last trades only -> still analysed, flagged
  const closed = c => ({ ...c, calls: c.calls.map(o => ({ ...o, bid: 0, ask: 0, lastTradeDate: now / 1000 - 7200 })), puts: c.puts.map(o => ({ ...o, bid: 0, ask: 0, lastTradeDate: now / 1000 - 7200 })) });
  const ce = [prepExpiry(closed(fakeChain(S, 0.3, 30, now)), S, r, 0, now), prepExpiry(closed(fakeChain(S, 0.3, 44, now)), S, r, 0, now)];
  const cl = analyzeOptions(view, { S, r, closes, exps: ce, now });
  assert.equal(cl.quoteMode, 'last'); near(cl.iv30, 0.3, 0.01); assert.ok(cl.idea.warn.some(w => /No live bid\/ask/.test(w)));
  const cc = compactChain(exps[1], S);
  assert.ok(cc.rows.length > 10 && cc.rows.every(x => x[0] >= S * 0.75 && x[0] <= S * 1.25));
});

test('quote handling and the stock view', () => {
  const now = Date.now();
  assert.equal(quoteMid({ bid: 1, ask: 1.2 }).mid, 1.1);
  assert.equal(quoteMid({ bid: 0, ask: 0, lastPrice: 2, lastTradeDate: now / 1000 - 3600 }, now).src, 'last');
  assert.equal(quoteMid({ bid: 0, ask: 0, lastPrice: 2, lastTradeDate: now / 1000 - 30 * 864e2 }, now), null);
  const v = stockView({ valid: true, status: 'READY', st: 2, lv: { e: 101, s: 95, tg: 113 } }, null);
  assert.equal(v.bias, 'up'); assert.equal(v.target, 113);
  assert.equal(stockView({ valid: true, status: 'EXTENDED', st: 2, lv: {} }, null), null);
  const dv = stockView(null, { close: 50, tech: { call: 'Downtrend', p: 0.42, move: 0.08 }, pm: { rating: 'Underweight' }, risk: {} });
  assert.equal(dv.bias, 'down'); near(dv.target, 46, 1e-9);
  assert.equal(stockView(null, { tech: { call: 'No clear trend' } }), null);
});

test('real Yahoo chains (24 Dec 2026, market closed) parse into a full analysis', () => {
  const X = JSON.parse(fs.readFileSync(new URL('./fixtures/yahoo-options-sample.json', import.meta.url)));
  const un = a => a.map(([strike, bid, ask, lastPrice, lastTradeDate, openInterest, volume, impliedVolatility]) => ({ strike, bid, ask, lastPrice, lastTradeDate, openInterest, volume, impliedVolatility }));
  const now = Date.UTC(2026, 11, 24, 5, 40), closes = Array.from({ length: 61 }, (_, i) => 100 * (1 + 0.02 * Math.sin(i)));
  for (const [t, bias, kind] of [['AMD', 'up', 'C'], ['SRE', 'down', 'P']]) {
    const x = X[t], S = x.quote.regularMarketPrice, q = x.quote.dividendYield / 100;
    const exps = x.chains.map(c => prepExpiry({ ...c, calls: un(c.calls), puts: un(c.puts) }, S, 0.037, q, now));
    const a = analyzeOptions({ bias, source: 'test', target: S * (bias === 'up' ? 1.1 : 0.9), stop: S * (bias === 'up' ? 0.95 : 1.05), entry: bias === 'down' ? S * 0.96 : null }, { S, r: 0.037, q, closes, exps, now });
    assert.ok(a.iv30 > 0.1 && a.iv30 < 1.5, `${t} iv ${a.iv30}`);
    assert.equal(a.quoteMode, 'last');
    assert.equal(a.idea.legs[0].type, kind);
    if (bias === 'down') assert.ok(a.idea.warn.some(w => /not triggered/.test(w)));
  }
});

console.log(`options tests passed: ${n}`);
