#!/usr/bin/env node
// Options scan — runs after the daily US scan (and on demand for one ticker from the Options page).
//   node src/run-options.js               every US stock in the Agent Desk list (S&P 500, Nasdaq-100, Dow 30, watchlist)
//   node src/run-options.js --ticker PLTR one stock -> docs/options/data/lookup/PLTR.json
// Reads : docs/agents/data/us.json (Agent Desk rows, market regime), docs/data/all.json + docs/watch/data/all.json (MMS setups)
// Writes: docs/options/data/us.json, docs/options/data/chains.json, data/options/iv-history.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { yahooSession, fetchStock, prepExpiry, analyzeOptions, stockView, compactChain } from './options.js';
import { yahooBars, pool } from './sources.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs/options/data');
const IVH = path.join(ROOT, 'data/options/iv-history.json');
const readJSON = (f, d = null) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); } catch { return d; } };
const nyDate = (ms = Date.now()) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const log = console.log;

async function riskFree() {
  try { const { bars } = await yahooBars('^IRX', { range: '1mo' }); const c = bars.at(-1)?.c; if (c > 0 && c < 20) return c / 100; } catch { /* fall back */ }
  return 0.04;
}

async function analyseOne(sess, t, { desk, mms, regime, r, ivHist, closes }) {
  const now = Date.now();
  const { quote, chains } = await fetchStock(sess, t, now);
  const S = quote.regularMarketPrice || desk?.close;
  if (!(S > 0) || !chains.length) throw new Error('no price or chain');
  const q = Math.max(0, Math.min(0.15, (quote.dividendYield || 0) / 100 || quote.trailingAnnualDividendYield || 0));
  const exps = chains.map(c => prepExpiry(c, S, r, q, now));
  let earnings = [quote.earningsTimestampStart, quote.earningsTimestamp].map(x => x * 1000).find(x => x > now - 864e5) || null;
  if (!earnings && desk?.risk?.nextReport) earnings = Date.parse(desk.risk.nextReport + 'T21:00:00Z');
  const view = stockView(mms, desk);
  const res = analyzeOptions(view, { S, r, q, closes, exps, earnings, ivHist: ivHist[t] || [], regime, horizonDays: 14, now });
  return {
    row: { t, n: desk?.n || quote.longName || quote.shortName || t, sec: desk?.sec || '', close: desk?.close ?? null, chg5: desk?.chg5 ?? null,
      mmsSt: mms?.st ?? null, mmsStatus: mms?.valid ? mms.status : null, deskCall: desk?.tech?.call ?? null, rating: desk?.pm?.rating ?? null, ...res },
    chain: compactChain(exps[1] || exps[0], S),
  };
}

async function main() {
  const ai = process.argv.indexOf('--ticker');
  const one = ai > 0 ? String(process.argv[ai + 1] || '').trim().toUpperCase() : (process.env.OPT_TICKER || '').trim().toUpperCase();
  if (one && !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(one)) { log(`not a ticker: ${one}`); process.exit(1); }

  const desk = readJSON('docs/agents/data/us.json', { rows: [] });
  const deskRows = new Map(desk.rows.filter(x => !x.skip).map(x => [x.t, x]));
  const mms = new Map();
  for (const f of ['docs/data/all.json', 'docs/watch/data/all.json']) for (const x of readJSON(f, { rows: [] }).rows) if (!mms.has(x.t)) mms.set(x.t, x);
  const regime = desk.regime?.label ? { label: desk.regime.label, score: desk.regime.score } : null;
  const ivHist = readJSON('data/options/iv-history.json', {});
  const r = await riskFree();
  log(`options: risk-free rate ${(r * 100).toFixed(2)}% (13-week T-bill), market regime ${regime?.label || 'n/a'}`);
  const sess = await yahooSession();
  log('options: Yahoo session ready');
  const asOf = nyDate();
  fs.mkdirSync(OUT, { recursive: true });

  if (one) {
    let closes = deskRows.get(one)?.spark;
    if (!closes) { try { closes = (await yahooBars(one, { range: '6mo' })).bars.map(b => b.c); } catch { closes = []; } }
    const res = await analyseOne(sess, one, { desk: deskRows.get(one), mms: mms.get(one), regime, r, ivHist, closes });
    fs.mkdirSync(path.join(OUT, 'lookup'), { recursive: true });
    fs.writeFileSync(path.join(OUT, 'lookup', `${one.replace(/[^A-Z0-9.\-]/g, '')}.json`), JSON.stringify({ asOf, generatedAt: new Date().toISOString(), r, regime, ...res }));
    log(`options: ${one} done — IV ${(res.row.iv30 * 100).toFixed(1)}%, idea: ${res.row.idea.kind}`);
    return;
  }

  const list = [...deskRows.values()].filter(x => x.close >= 5).map(x => x.t);
  const rows = [], chains = {}, failed = [];
  let errors = 0, done = 0;
  await pool(list, 4, async t => {
    if (errors > 60 && rows.length < errors) return; // Yahoo is refusing us: stop early, keep yesterday's page
    try {
      const res = await analyseOne(sess, t, { desk: deskRows.get(t), mms: mms.get(t), regime, r, ivHist, closes: deskRows.get(t).spark || [] });
      rows.push(res.row); chains[t] = res.chain;
    } catch (e) { failed.push([t, e.message]); if (e.status !== 404) errors++; }
    if (++done % 50 === 0) log(`  ${done}/${list.length} (${rows.length} ok, ${failed.length} failed)`);
  });
  log(`options: ${rows.length}/${list.length} stocks analysed, ${failed.length} without usable option data`);
  const status = { asOf, generatedAt: new Date().toISOString(), ok: rows.length, total: list.length, failed: failed.length, sample: failed.slice(0, 15) };
  fs.writeFileSync(path.join(OUT, 'status.json'), JSON.stringify(status));
  if (rows.length < Math.max(20, list.length * 0.3)) { log('options: too few stocks analysed — keeping the previous page'); process.exitCode = rows.length ? 0 : 1; return; }

  rows.sort((a, b) => a.t.localeCompare(b.t));
  // IV history for IV rank (one reading per trading day, one year kept)
  for (const x of rows) if (x.iv30) { const h = (ivHist[x.t] ||= []).filter(p => p[0] !== asOf); h.push([asOf, x.iv30]); ivHist[x.t] = h.slice(-252); }
  fs.mkdirSync(path.dirname(IVH), { recursive: true });
  fs.writeFileSync(IVH, JSON.stringify(ivHist));
  const counts = rows.reduce((a, x) => { a[x.idea.kind] = (a[x.idea.kind] || 0) + 1; return a; }, {});
  fs.writeFileSync(path.join(OUT, 'us.json'), JSON.stringify({ asOf, generatedAt: status.generatedAt, source: 'Yahoo Finance option chains (delayed)', r, regime, deskAsOf: desk.asOf, counts, failed: failed.map(f => f[0]), rows }));
  fs.writeFileSync(path.join(OUT, 'chains.json'), JSON.stringify({ asOf, chains }));
  log(`options: ideas ${JSON.stringify(counts)}`);
}

main().catch(e => { console.error('options scan failed:', e.message); process.exit(1); });
