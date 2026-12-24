// Options agent — prices US stock options and turns each stock's MMS / Agent Desk view into an options idea.
//
//   Pricing : Black-Scholes with dividend yield (European formula; US stock options are American, so deep
//             in-the-money puts and calls just before a dividend can be worth a little more than shown)
//   Data    : Yahoo Finance option chains (free, about 15 minutes delayed during trading hours). Yahoo needs a
//             session cookie + "crumb", which yahooSession() gets the same way a browser does.
//   Output  : one row per stock (implied volatility, expected move, IV rank, put/call ratio, earnings risk,
//             a suggested contract or spread with its break-even and payoff at the MMS target / stop)
//
// Nothing here is advice: an option can lose 100% of what was paid, quickly.

// ---------- maths ----------
const SQ2PI = Math.sqrt(2 * Math.PI);
export const npdf = x => Math.exp(-x * x / 2) / SQ2PI;
// standard normal CDF (Abramowitz–Stegun 7.1.26 via erf, error < 1.5e-7)
export function ncdf(x) {
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

// Black-Scholes price and Greeks. type 'C' or 'P'; T in years; r, q, sigma as decimals (0.045 = 4.5%).
// theta is per calendar day, vega per 1 volatility point (0.01), rho per 1% rate move.
export function bs(type, S, K, T, r, sigma, q = 0) {
  const call = type === 'C';
  if (!(S > 0 && K > 0)) return null;
  if (!(T > 0) || !(sigma > 0)) {
    const v = Math.max(0, call ? S - K : K - S);
    return { price: v, delta: v > 0 ? (call ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0, rho: 0, d1: null, d2: null, pITM: v > 0 ? 1 : 0 };
  }
  const sT = sigma * Math.sqrt(T), d1 = (Math.log(S / K) + (r - q + sigma * sigma / 2) * T) / sT, d2 = d1 - sT;
  const dq = Math.exp(-q * T), dr = Math.exp(-r * T);
  const price = call ? S * dq * ncdf(d1) - K * dr * ncdf(d2) : K * dr * ncdf(-d2) - S * dq * ncdf(-d1);
  const delta = call ? dq * ncdf(d1) : dq * (ncdf(d1) - 1);
  const gamma = dq * npdf(d1) / (S * sT);
  const vega = S * dq * npdf(d1) * Math.sqrt(T) / 100;
  const theta = (-S * dq * npdf(d1) * sigma / (2 * Math.sqrt(T)) + (call ? -r * K * dr * ncdf(d2) + q * S * dq * ncdf(d1) : r * K * dr * ncdf(-d2) - q * S * dq * ncdf(-d1))) / 365;
  const rho = (call ? K * T * dr * ncdf(d2) : -K * T * dr * ncdf(-d2)) / 100;
  return { price, delta, gamma, theta, vega, rho, d1, d2, pITM: call ? ncdf(d2) : ncdf(-d2) };
}

// implied volatility from a market price (bisection, robust); null when the price is below intrinsic value
export function impliedVol(type, price, S, K, T, r, q = 0) {
  if (!(price > 0 && S > 0 && K > 0 && T > 0)) return null;
  const intrinsic = Math.max(0, type === 'C' ? S * Math.exp(-q * T) - K * Math.exp(-r * T) : K * Math.exp(-r * T) - S * Math.exp(-q * T));
  if (price <= intrinsic + 1e-9) return null;
  let lo = 0.005, hi = 5;
  if (bs(type, S, K, T, r, hi, q).price < price) return null;
  for (let k = 0; k < 80; k++) {
    const mid = (lo + hi) / 2;
    if (bs(type, S, K, T, r, mid, q).price > price) hi = mid; else lo = mid;
    if (hi - lo < 1e-5) break;
  }
  return (lo + hi) / 2;
}

// chance the price finishes above (dir=1) or below (dir=-1) a level at time T, using the implied volatility
// (risk-neutral, lognormal — the market's view, not a forecast)
export function probBeyond(S, X, T, sigma, r = 0, q = 0, dir = 1) {
  if (!(T > 0 && sigma > 0)) return dir > 0 ? +(S > X) : +(S < X);
  const d2 = (Math.log(S / X) + (r - q - sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
  return dir > 0 ? ncdf(d2) : ncdf(-d2);
}

// historical (realised) volatility, annualised, from closes
export function histVol(closes, n) {
  const c = closes.filter(x => x > 0);
  if (c.length < n + 1) return null;
  const r = [];
  for (let i = c.length - n; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1) * 252);
}

// IV rank: where today's IV sits in its own past-year range (0 = lowest, 1 = highest)
export function ivRank(hist, iv, minObs = 20) {
  const v = hist.map(x => x[1]).filter(Number.isFinite);
  if (v.length < minObs || !Number.isFinite(iv)) return { rank: null, pct: null, n: v.length };
  const lo = Math.min(...v, iv), hi = Math.max(...v, iv);
  return { rank: hi > lo ? (iv - lo) / (hi - lo) : 0.5, pct: v.filter(x => x < iv).length / v.length, n: v.length };
}

// ---------- chain helpers ----------
const DAY = 864e5;
const r2 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);

// mid price we trust: a two-sided quote, else a last trade from the past 3 days
export function quoteMid(o, now = Date.now()) {
  if (o.bid > 0 && o.ask > 0 && o.ask >= o.bid) return { mid: (o.bid + o.ask) / 2, spread: (o.ask - o.bid) / ((o.bid + o.ask) / 2), src: 'quote' };
  if (o.lastPrice > 0 && o.lastTradeDate && now - o.lastTradeDate * 1000 < 3 * DAY) return { mid: o.lastPrice, spread: null, src: 'last' };
  return null;
}

// normalise one Yahoo expiry: {exp (unix s), calls, puts} -> {exp, date, T, dte, rows:[{K, C:{...}, P:{...}}]}
export function prepExpiry(chain, S, r, q, now = Date.now()) {
  const expMs = chain.expirationDate * 1000 + 20 * 3600e3; // options stop trading 4 pm New York on expiry day (≈ 20:00-21:00 UTC)
  const T = Math.max(0.5, (expMs - now) / DAY) / 365, dte = Math.max(0, Math.round((expMs - now) / DAY));
  const byK = new Map();
  for (const [type, list] of [['C', chain.calls || []], ['P', chain.puts || []]]) {
    for (const o of list) {
      const K = o.strike; if (!(K > 0)) continue;
      const m = quoteMid(o, now);
      let iv = m ? impliedVol(type, m.mid, S, K, T, r, q) : null;
      if (iv == null && o.impliedVolatility > 0.03 && o.impliedVolatility < 5) iv = o.impliedVolatility; // Yahoo's own figure as a fallback
      const g = iv ? bs(type, S, K, T, r, iv, q) : null;
      const row = byK.get(K) || { K };
      row[type] = { bid: o.bid || 0, ask: o.ask || 0, last: o.lastPrice || 0, mid: m ? m.mid : null, spread: m ? m.spread : null, src: m ? m.src : null, iv, oi: o.openInterest || 0, vol: o.volume || 0, delta: g?.delta ?? null, theta: g?.theta ?? null, gamma: g?.gamma ?? null, vega: g?.vega ?? null };
      byK.set(K, row);
    }
  }
  const rows = [...byK.values()].sort((a, b) => a.K - b.K);
  return { exp: chain.expirationDate, date: new Date(chain.expirationDate * 1000).toISOString().slice(0, 10), T, dte, rows };
}

// at-the-money implied volatility: average of call and put IV at the two strikes around the price
export function atmIV(ex, S) {
  const near = [...ex.rows].sort((a, b) => Math.abs(a.K - S) - Math.abs(b.K - S)).slice(0, 2);
  const v = near.flatMap(x => [x.C?.iv, x.P?.iv]).filter(x => x > 0.03 && x < 5);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

// straddle at the strike nearest the price: what the market charges for a move either way
export function atmStraddle(ex, S) {
  const x = [...ex.rows].sort((a, b) => Math.abs(a.K - S) - Math.abs(b.K - S))[0];
  return x?.C?.mid && x?.P?.mid ? { K: x.K, price: x.C.mid + x.P.mid } : null;
}

// pick the expiry closest to `target` days within [min, max] (else the closest overall with dte >= min)
export function pickExpiry(dates, now, target, min = 7, max = 120) {
  const d = dates.map(e => ({ e, dte: (e * 1000 + 20 * 3600e3 - now) / DAY })).filter(x => x.dte >= min);
  if (!d.length) return null;
  const inside = d.filter(x => x.dte <= max);
  return (inside.length ? inside : d).sort((a, b) => Math.abs(a.dte - target) - Math.abs(b.dte - target))[0].e;
}

const liquid = o => o && o.mid > 0 && o.src === 'quote' && (o.spread ?? 1) <= 0.25;

// contract nearest a target delta (|delta|) that has a usable quote
export function byDelta(ex, type, target) {
  const c = ex.rows.map(x => x[type] && { K: x.K, ...x[type] }).filter(o => o && o.delta != null && o.mid > 0);
  if (!c.length) return null;
  const good = c.filter(liquid);
  return (good.length ? good : c).sort((a, b) => Math.abs(Math.abs(a.delta) - target) - Math.abs(Math.abs(b.delta) - target))[0];
}
// contract with the strike nearest a price level
export function byStrike(ex, type, level, dir = 0) {
  let c = ex.rows.map(x => x[type] && { K: x.K, ...x[type] }).filter(o => o && o.mid > 0);
  if (dir > 0) c = c.filter(o => o.K >= level * 0.98); else if (dir < 0) c = c.filter(o => o.K <= level * 1.02);
  return c.sort((a, b) => Math.abs(a.K - level) - Math.abs(b.K - level))[0] || null;
}

// ---------- the agent ----------
// view: { bias: 'up'|'down'|null, why, target, stop, source } from the MMS screener / Agent Desk
// ctx : { S, r, q, closes, exps: [prepExpiry...] (near-30-day first, then the trade expiry), earnings (ms) ,
//         ivHist: [[date, iv]], regime: {label}, horizonDays (calendar days the MMS / desk call covers) }
export function analyzeOptions(view, ctx) {
  const { S, r, q = 0, closes = [], exps, earnings = null, ivHist = [], regime = null, horizonDays = 14, now = Date.now() } = ctx;
  const e30 = exps[0], et = exps[1] || exps[0];
  const iv30 = atmIV(e30, S), ivT = atmIV(et, S) ?? iv30;
  const hv20 = histVol(closes, 20), hv60 = histVol(closes, Math.min(60, closes.length - 1));
  const rk = ivRank(ivHist, iv30);
  const out = {
    S: r2(S), r: r4(r), q: r4(q), iv30: r4(iv30), hv20: r4(hv20), hv60: r4(hv60), ivhv: iv30 && hv60 ? r2(iv30 / hv60) : null,
    ivRank: r4(rk.rank), ivPct: r4(rk.pct), ivObs: rk.n,
    exp30: { date: e30.date, dte: e30.dte }, expT: { date: et.date, dte: et.dte },
    move2w: iv30 ? r4(iv30 * Math.sqrt(horizonDays / 365)) : null,                 // ±1 standard deviation, ~68% of outcomes
    moveExp: iv30 ? r4(iv30 * Math.sqrt(e30.T)) : null,
    straddle: (s => s && { K: s.K, price: r2(s.price), pct: r4(s.price / S) })(atmStraddle(e30, S)),
  };
  // put/call ratios over the fetched expiries
  let cv = 0, pv = 0, co = 0, po = 0;
  for (const ex of new Set(exps)) for (const x of ex.rows) { cv += x.C?.vol || 0; pv += x.P?.vol || 0; co += x.C?.oi || 0; po += x.P?.oi || 0; }
  out.pcVol = cv ? r2(pv / cv) : null; out.pcOI = co ? r2(po / co) : null; out.oi = co + po; out.volume = cv + pv;
  // earnings before the trade expiry: option prices usually drop sharply right after the report ("IV crush")
  if (earnings) {
    const days = Math.round((earnings - now) / DAY);
    out.earnings = { date: new Date(earnings).toISOString().slice(0, 10), days, beforeExpiry: days >= -1 && earnings <= et.exp * 1000 + DAY };
  }
  // cheap / expensive volatility
  const ivLevel = rk.rank != null ? (rk.rank <= 0.3 ? 'low' : rk.rank >= 0.6 ? 'high' : 'normal') : out.ivhv != null ? (out.ivhv <= 1.05 ? 'low' : out.ivhv >= 1.35 ? 'high' : 'normal') : null;
  out.ivLevel = ivLevel;
  out.ivWhy = rk.rank != null ? `IV rank ${Math.round(rk.rank * 100)} (0 = cheapest, 100 = dearest in the past year)` : out.ivhv != null ? `options price ${out.ivhv.toFixed(2)}× the stock's actual 60-day swings (IV rank needs ${Math.max(0, 20 - rk.n)} more days of history)` : 'not enough quotes';

  // liquidity of the whole chain near the money
  const nearRows = et.rows.filter(x => Math.abs(x.K / S - 1) < 0.1);
  const spreads = nearRows.flatMap(x => [x.C?.spread, x.P?.spread]).filter(x => x != null);
  out.spreadMed = spreads.length ? r4(spreads.sort((a, b) => a - b)[Math.floor(spreads.length / 2)]) : null;
  out.liquidity = out.oi >= 5000 && (out.spreadMed ?? 1) <= 0.08 ? 'Good' : out.oi >= 500 && (out.spreadMed ?? 1) <= 0.2 ? 'Fair' : 'Thin';
  // live two-sided quotes, or only last trades (outside US trading hours Yahoo shows bid = ask = 0)
  const sides = nearRows.flatMap(x => [x.C, x.P]).filter(Boolean);
  out.live = sides.length ? r4(sides.filter(o => o.src === 'quote').length / sides.length) : 0;
  out.quoteMode = out.live >= 0.3 ? 'live' : 'last';

  out.view = view ? { bias: view.bias, why: view.why, source: view.source, entry: r2(view.entry), target: r2(view.target), stop: r2(view.stop) } : null;
  out.idea = idea(view, { S, r, q, et, ivT, ivLevel, out, regime, horizonDays });
  return out;
}

function leg(o, type, side = 'buy') {
  return { side, type, K: o.K, bid: r2(o.bid), ask: r2(o.ask), mid: r2(o.mid), iv: r4(o.iv), delta: r4(o.delta), theta: r4(o.theta), oi: o.oi, vol: o.vol, spread: r4(o.spread) };
}

// value of the position after `days` calendar days if the stock is at price X (same IV)
function valueAt(legs, X, et, r, q, days, iv) {
  const T = Math.max(0, et.T - days / 365);
  return legs.reduce((a, l) => a + (l.side === 'buy' ? 1 : -1) * bs(l.type, X, l.K, T, r, l.iv || iv, q).price, 0);
}

function idea(view, { S, r, q, et, ivT, ivLevel, out, regime, horizonDays }) {
  if (!view?.bias) return { kind: 'none', title: 'No directional idea', text: 'Neither the MMS screener nor the Agent Desk has a clear up or down call on this stock, so no option trade is suggested. The prices and calculator below still work for your own idea.' };
  const up = view.bias === 'up', type = up ? 'C' : 'P', dir = up ? 1 : -1;
  const target = view.target > 0 ? view.target : S * (1 + dir * (out.move2w || 0.06));
  const stop = view.stop > 0 ? view.stop : S * (1 - dir * (out.move2w || 0.06) / 2);
  const main = byDelta(et, type, 0.6);
  if (!main) return { kind: 'none', title: 'No usable quotes', text: 'The option chain has no usable prices for this expiry.' };
  const legs = [leg(main, type)];
  let kind = up ? 'Buy call' : 'Buy put';
  // expensive options or a near target: cap the cost with a spread that sells the strike at the target
  const far = byStrike(et, type, target, dir);
  if ((ivLevel === 'high' || out.earnings?.beforeExpiry) && far && far.K !== main.K && (up ? far.K > main.K : far.K < main.K)) {
    legs.push(leg(far, type, 'sell')); kind = up ? 'Bull call spread' : 'Bear put spread';
  }
  const debit = legs.reduce((a, l) => a + (l.side === 'buy' ? 1 : -1) * l.mid, 0);
  if (!(debit > 0)) return { kind: 'none', title: 'No usable quotes', text: 'The quotes for this expiry do not give a sensible price.' };
  const width = legs.length > 1 ? Math.abs(legs[1].K - legs[0].K) : null;
  const breakeven = up ? legs[0].K + debit : legs[0].K - debit;
  const iv = ivT || legs[0].iv;
  const atTarget = valueAt(legs, target, et, r, q, horizonDays, iv), atStop = valueAt(legs, stop, et, r, q, Math.min(5, horizonDays), iv);
  const flat = valueAt(legs, S, et, r, q, horizonDays, iv);
  const pBE = probBeyond(S, breakeven, et.T, iv, r, q, dir), pTarget = probBeyond(S, target, horizonDays / 365, iv, r, q, dir);
  const warn = [];
  if (view.entry > 0 && (up ? S < view.entry : S > view.entry)) warn.push(`The ${view.source} setup has not triggered yet: the course enters only when the stock trades ${up ? 'above' : 'below'} $${(+view.entry).toFixed(2)} (now $${S.toFixed(2)}). Prices here are for today; recheck them on the trigger day.`);
  if (out.earnings?.beforeExpiry) warn.push(`Earnings on ${out.earnings.date} fall before expiry: option prices usually drop sharply right after the report, even if the stock moves your way.`);
  if (up && regime && ['Bearish', 'Caution'].includes(regime.label)) warn.push(`The market regime is ${regime.label.toLowerCase()} (S&P 500 / Nasdaq / Dow): long calls are fighting the index trend.`);
  if (!up && regime?.label === 'Bullish') warn.push('The market regime is bullish: puts are fighting the index trend.');
  if (out.liquidity === 'Thin' || (legs[0].spread ?? 1) > 0.15) warn.push(`Wide bid/ask spread (${legs[0].spread != null ? Math.round(legs[0].spread * 100) + '%' : 'no two-sided quote'}): use a limit order near the mid price, or skip it.`);
  if (out.quoteMode === 'last') warn.push('No live bid/ask quotes (the US market was closed when this ran): prices are last trades, which can be hours old and out of line with each other. Check live quotes before trading.');
  if (out.ivLevel === 'high' && legs.length === 1) warn.push('Options are expensive right now: buying them outright needs a bigger move to pay off.');
  return {
    kind, title: `${kind} — ${et.date} expiry (${et.dte} days)`, legs,
    debit: r2(debit), cost: r2(debit * 100), maxLoss: r2(debit * 100), maxGain: width != null ? r2((width - debit) * 100) : null,
    breakeven: r2(breakeven), bePct: r4(breakeven / S - 1),
    target: r2(target), stop: r2(stop), horizonDays,
    atTarget: r2(atTarget), retTarget: r4(atTarget / debit - 1), atStop: r2(atStop), retStop: r4(atStop / debit - 1), retFlat: r4(flat / debit - 1),
    pBreakeven: r4(pBE), pTarget: r4(pTarget), delta: r4(legs.reduce((a, l) => a + (l.side === 'buy' ? 1 : -1) * l.delta, 0)),
    thetaDay: r2(legs.reduce((a, l) => a + (l.side === 'buy' ? 1 : -1) * (l.theta || 0), 0) * 100),
    warn,
    text: `${legs.length > 1 ? `Buy the ${legs[0].K} and sell the ${legs[1].K} ${up ? 'call' : 'put'}` : `Buy the ${legs[0].K} ${up ? 'call' : 'put'} (delta ${Math.abs(legs[0].delta).toFixed(2)}, in the money so it moves closely with the stock)`} for about $${debit.toFixed(2)} a share ($${(debit * 100).toFixed(0)} per contract). Break-even at expiry $${breakeven.toFixed(2)}. If the stock reaches the ${view.source} target of $${target.toFixed(2)} within ${horizonDays} days the position is worth about $${atTarget.toFixed(2)} (${atTarget >= debit ? '+' : ''}${Math.round((atTarget / debit - 1) * 100)}%); at the stop of $${stop.toFixed(2)} about $${atStop.toFixed(2)} (${Math.round((atStop / debit - 1) * 100)}%).`,
  };
}

// the stock's directional view from the MMS screener (valid setup first) and the Agent Desk
export function stockView(mms, desk) {
  if (mms && mms.valid && !['EXTENDED', 'BROKEN'].includes(mms.status) && mms.lv && (mms.st === 2 || mms.st === 4)) {
    const up = mms.st === 2;
    return { bias: up ? 'up' : 'down', source: 'MMS', target: mms.lv.tg, stop: mms.lv.s, entry: mms.lv.e,
      why: `MMS Stage ${mms.st} ${up ? 'buy' : 'short'} setup (${mms.status.toLowerCase()}), entry ${mms.lv.e}, stop ${mms.lv.s}, target ${mms.lv.tg}` };
  }
  const call = desk?.tech?.call, plan = desk?.risk?.plan;
  if (call === 'Uptrend' || call === 'Downtrend') {
    const up = call === 'Uptrend', S = desk.close, mv = desk.tech.move || 0.06;
    return { bias: up ? 'up' : 'down', source: 'Agent Desk', target: plan?.target ?? S * (1 + (up ? 1 : -1) * mv), stop: plan?.stop ?? S * (1 - (up ? 1 : -1) * mv / 2),
      why: `Agent Desk 2-week call: ${call.toLowerCase()} (${Math.round(desk.tech.p * 100)}% chance to beat the average stock), portfolio manager ${desk.pm?.rating || 'n/a'}` };
  }
  return null;
}

// ---------- Yahoo option data ----------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const HOSTS = ['https://query2.finance.yahoo.com', 'https://query1.finance.yahoo.com'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function yahooSession() {
  let cookie = '';
  for (const u of ['https://fc.yahoo.com/', 'https://finance.yahoo.com/quote/SPY/options/']) {
    try {
      const res = await fetch(u, { headers: { 'User-Agent': UA }, redirect: 'manual' });
      const set = res.headers.getSetCookie?.() || [res.headers.get('set-cookie')].filter(Boolean);
      cookie = set.map(c => c.split(';')[0]).filter(c => /^(A1|A3|B|GUC|A1S)=/.test(c)).join('; ');
      if (cookie) break;
    } catch { /* try the next page */ }
  }
  for (const h of HOSTS) {
    try {
      const res = await fetch(`${h}/v1/test/getcrumb`, { headers: { 'User-Agent': UA, Cookie: cookie } });
      const crumb = (await res.text()).trim();
      if (res.ok && crumb && !crumb.includes('<') && crumb.length < 40) return { cookie, crumb };
    } catch { /* next host */ }
  }
  throw new Error('could not open a Yahoo session (no crumb)');
}

export async function yahooOptions(sess, sym, date = null, { tries = 3 } = {}) {
  let last;
  for (let k = 0; k < tries; k++) {
    const h = HOSTS[k % HOSTS.length];
    try {
      const res = await fetch(`${h}/v7/finance/options/${encodeURIComponent(sym)}?crumb=${encodeURIComponent(sess.crumb)}${date ? '&date=' + date : ''}`, { headers: { 'User-Agent': UA, Cookie: sess.cookie, Accept: 'application/json' } });
      if (res.status === 404) throw Object.assign(new Error('no options'), { status: 404 });
      if (res.status === 401 && k === 0) { Object.assign(sess, await yahooSession()); continue; } // crumb expired
      if (!res.ok) { last = new Error(`HTTP ${res.status}`); last.status = res.status; await sleep(1500 * (k + 1)); continue; }
      const j = await res.json(), x = j?.optionChain?.result?.[0];
      if (!x) throw Object.assign(new Error('no options'), { status: 404 });
      return x;
    } catch (e) { if (e.status === 404) throw e; last = e; await sleep(1000 * (k + 1)); }
  }
  throw last;
}

// fetch what one stock needs: the ~30-day expiry and the trade expiry (~40 days, 21-75)
export async function fetchStock(sess, sym, now = Date.now()) {
  const first = await yahooOptions(sess, sym);
  const quote = first.quote || {}, dates = first.expirationDates || [];
  if (!dates.length) throw Object.assign(new Error('no listed options'), { status: 404 });
  const want = [pickExpiry(dates, now, 30, 7, 75), pickExpiry(dates, now, 40, 21, 75)].filter(Boolean);
  const chains = new Map();
  for (const c of first.options || []) chains.set(c.expirationDate, c);
  for (const e of new Set(want)) if (!chains.has(e)) { const x = await yahooOptions(sess, sym, e); for (const c of x.options || []) chains.set(c.expirationDate, c); }
  return { quote, dates, chains: want.map(e => chains.get(e)).filter(Boolean) };
}

// compact chain for the page: strikes within ±25% of the price
export function compactChain(ex, S) {
  const pick = o => o ? [r2(o.bid), r2(o.ask), r2(o.mid), r4(o.iv), r4(o.delta), o.oi, o.vol] : null;
  return { date: ex.date, dte: ex.dte, rows: ex.rows.filter(x => Math.abs(x.K / S - 1) <= 0.25).map(x => [x.K, pick(x.C), pick(x.P)]) };
}
