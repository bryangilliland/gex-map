// Builds the static data files the GEX Map page reads.
// Source: Cboe delayed quotes (free, no key, ~15 min delayed).
// Usage: node scripts/build-data.mjs <outDir>   (outDir may hold a previous oi-state.json)
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.argv[2] || 'out';
const cfg = JSON.parse(fs.readFileSync(new URL('../tickers.json', import.meta.url)));
fs.mkdirSync(OUT, { recursive: true });

const BASE = 'https://cdn.cboe.com/api/global/delayed_quotes/';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Referer': 'https://www.cboe.com/',
  'Origin': 'https://www.cboe.com',
};
async function getJSON(p, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(BASE + p, { headers: HEADERS, redirect: 'follow' });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + p);
      return await r.json();
    } catch (e) { err = e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); }
  }
  throw err;
}

// ---- Eastern-time helpers (Cboe timestamps are naive ET, except top-level "timestamp" which is UTC)
const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function etParts(ms) { const o = {}; for (const p of etFmt.formatToParts(new Date(ms))) o[p.type] = p.value; return o; }
function etToMs(s) { // 'YYYY-MM-DDTHH:MM:SS' in ET -> epoch ms
  const m = s.match(/(\d+)-(\d+)-(\d+)[T ](\d+):(\d+):(\d+)?/);
  const guess = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const p = etParts(guess);
  const asUtc = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return guess - (asUtc - guess);
}
const etDate = ms => { const p = etParts(ms); return `${p.year}-${p.month}-${p.day}`; };
const utcToMs = s => Date.parse(s.replace(' ', 'T') + 'Z');
const r2 = x => Math.round(x * 100) / 100;
const sig = x => x ? Number(x.toPrecision(4)) : 0;

const prevState = (() => { try { return JSON.parse(fs.readFileSync(path.join(OUT, 'oi-state.json'))); } catch { return null; } })();

const nowMs = Date.now();
const today = etDate(nowMs);
const horizon = etDate(nowMs + 60 * 864e5);
const scanHorizon = etDate(nowMs + 45 * 864e5);

const done = [], failed = {};
const oiToday = {}; // sym -> {key: oi}
const scanRows = [];
const nearest = {};
let lastFetched = null;

for (const sym of cfg.symbols) {
  const cb = cfg.indexes.includes(sym) ? '_' + sym : sym;
  try {
    const [chain, quote, intra, hist] = await Promise.all([
      getJSON(`options/${cb}.json`), getJSON(`quotes/${cb}.json`),
      getJSON(`charts/intraday/${cb}.json`).catch(() => null), getJSON(`charts/historical/${cb}.json`).catch(() => null)]);
    const q = quote.data, c = chain.data;
    const spot = q.current_price || c.current_price;
    if (!spot) throw new Error('no spot');
    const fetchedMs = utcToMs(chain.timestamp);
    lastFetched = Math.max(lastFetched || 0, fetchedMs);
    const okRoots = new Set([sym, sym + 'W', sym + 'PM', sym + 'P']); // SPX/SPXW/SPXPM, NDX/NDXP, RUT/RUTW
    const lo = spot * 0.88, hi = spot * 1.12, slo = spot * 0.8, shi = spot * 1.2;
    const ex = {}; // exp -> strike -> row
    const mids = {}; // exp -> strike -> {c,p}
    let oiTotal = 0;
    oiToday[sym] = {};
    for (const o of c.options) {
      const code = o.option; const root = code.slice(0, -15);
      if (!okRoots.has(root)) continue;
      const d = code.slice(-15, -9), cp = code[code.length - 9], k = Number(code.slice(-8)) / 1000;
      const exp = `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4, 6)}`;
      if (exp < today || exp > horizon) continue;
      const oi = o.open_interest || 0, vol = o.volume || 0;
      const bid = o.bid || 0, ask = o.ask || 0;
      const mid = ask > 0 && bid > 0 ? (bid + ask) / 2 : (o.last_trade_price || 0);
      if (k >= lo && k <= hi) {
        const row = ((ex[exp] ??= {})[k] ??= { k, coi: 0, poi: 0, cvol: 0, pvol: 0, cgw: 0, cw: 0, pgw: 0, pw: 0 });
        const w = oi + vol + 1e-6, g = o.gamma || 0; // weight gamma across roots at the same strike (e.g. SPX + SPXW)
        if (cp === 'C') { row.coi += oi; row.cvol += vol; row.cgw += g * w; row.cw += w; }
        else { row.poi += oi; row.pvol += vol; row.pgw += g * w; row.pw += w; }
        oiTotal += oi;
        const m = ((mids[exp] ??= {})[k] ??= {}); m[cp] = (m[cp] || 0) + 0; m[cp === 'C' ? 'c' : 'p'] = mid;
      }
      // scanner universe (within ~20% / 45d); only the standard roots
      if (k >= slo && k <= shi && exp <= scanHorizon && (oi > 0 || vol > 0)) {
        const key = `${exp}|${cp}${k}`;
        if (oi > 0) oiToday[sym][key] = oi;
        if (k >= spot * 0.85 && k <= spot * 1.15) scanRows.push({ sym, k, exp, type: cp === 'C' ? 'call' : 'put', oi, vol, mid: r2(mid), bid: r2(bid), ask: r2(ask), last: r2(o.last_trade_price || 0) });
      }
    }
    const exps = Object.keys(ex).sort();
    nearest[sym] = exps[0] || null;
    const outExps = exps.map(e => {
      const rows = Object.values(ex[e]).sort((a, b) => a.k - b.k);
      // ATM straddle: strike nearest spot with both call and put quotes
      let atm = null, best = 1e18;
      for (const r of rows) { const m = mids[e][r.k]; if (m && m.c > 0 && m.p > 0 && Math.abs(r.k - spot) < best) { best = Math.abs(r.k - spot); atm = { k: r.k, s: r2(m.c + m.p) }; } }
      return { e, k: atm && atm.k, s: atm && atm.s,
        r: rows.filter(r => r.coi || r.poi || r.cvol || r.pvol).map(r => [r.k, r.coi, r.poi, r.cvol, r.pvol, sig(r.cw ? r.cgw / r.cw : 0), sig(r.pw ? r.pgw / r.pw : 0)]) };
    });
    // candles
    let intraday = [];
    if (intra && intra.data && intra.data.length) {
      const lastDay = intra.data[intra.data.length - 1].datetime.slice(0, 10);
      const b = new Map();
      for (const p of intra.data) {
        if (!p.datetime.startsWith(lastDay)) continue;
        const ms = etToMs(p.datetime), t = Math.floor(ms / 300000) * 300;
        const x = b.get(t);
        if (!x) b.set(t, [t, p.price.open, p.price.high, p.price.low, p.price.close]);
        else { x[2] = Math.max(x[2], p.price.high); x[3] = Math.min(x[3], p.price.low); x[4] = p.price.close; }
      }
      intraday = [...b.values()].map(a => a.map((v, i) => i ? r2(+v) : v));
    }
    let daily = [];
    if (hist && hist.data) {
      daily = hist.data.slice(-70).map(p => [Math.floor(etToMs(p.date + 'T16:00:00') / 1000), +p.open, +p.high, +p.low, +p.close])
        .filter(a => a[1] > 0 && a[2] > 0).map(a => a.map((v, i) => i ? r2(v) : v));
    }
    const out = {
      sym, kind: cfg.indexes.includes(sym) ? 'index' : 'stock',
      fetched: new Date(fetchedMs).toISOString(),
      spot: r2(spot), spot_time: new Date(etToMs(q.last_trade_time || c.last_trade_time)).toISOString(),
      prev_close: q.prev_day_close || c.prev_day_close || null,
      oi_missing: oiTotal === 0, iv30: q.iv30 ?? null,
      source: 'Cboe delayed quotes (~15 min delay)',
      exps: outExps, intraday, daily,
    };
    fs.writeFileSync(path.join(OUT, sym + '.json'), JSON.stringify(out));
    done.push(sym);
    console.log(sym, 'ok', (fs.statSync(path.join(OUT, sym + '.json')).size / 1024).toFixed(0) + 'KB', exps.length + ' expiries');
  } catch (e) { failed[sym] = String(e.message || e); console.error(sym, 'FAILED', failed[sym]); }
}
if (!done.length) { console.error('No symbols fetched; leaving previous data untouched.'); process.exit(1); }

// ---- OI-change scanner state
let state = prevState && prevState.today ? prevState : { today: null, prior_date: null, today_oi: {}, prior_oi: {} };
if (state.today && state.today !== today) { state.prior_date = state.today; state.prior_oi = state.today_oi; }
state.today = today;
state.today_oi = { ...state.today_oi, ...oiToday }; // symbols that failed keep their last snapshot
const havePrior = !!state.prior_date;
const rows = [];
for (const r of scanRows) {
  if (!havePrior) { rows.push(r); continue; }
  const key = `${r.exp}|${r.type === 'call' ? 'C' : 'P'}${r.k}`;
  const prevMap = state.prior_oi[r.sym];
  if (!prevMap) continue; // no baseline for this symbol
  const prev = prevMap[key] ?? null;
  const chg = r.oi - (prev || 0);
  if (!chg) continue;
  rows.push({ ...r, prev, chg, pct: prev ? r2(chg / prev * 100) : null, notional: Math.round(Math.abs(chg) * r.mid * 100) });
}
let trimmed;
if (!havePrior) trimmed = rows.sort((a, b) => b.oi - a.oi).slice(0, 800);
else trimmed = rows.filter(r => Math.abs(r.chg) >= 100).sort((a, b) => Math.abs(b.chg) - Math.abs(a.chg)).slice(0, 4000);
fs.writeFileSync(path.join(OUT, 'scan.json'), JSON.stringify({
  today, prior_date: havePrior ? state.prior_date : null, last_scan: new Date(lastFetched).toISOString(),
  watchlist: done, nearest, rows: trimmed }));
fs.writeFileSync(path.join(OUT, 'oi-state.json'), JSON.stringify(state));
fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify({ generated: new Date().toISOString(), symbols: done, failed, source: 'Cboe delayed quotes' }));
console.log('done', done.join(','), Object.keys(failed).length ? 'failed: ' + JSON.stringify(failed) : '');
