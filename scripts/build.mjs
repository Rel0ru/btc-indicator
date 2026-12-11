// Backfill builder. Usage:
//   node scripts/build.mjs <dataDir> <outcomesDir> <liveStartSec> [--upload <baseUrl> <token>]
// 1. outcomes: 15m/1h from Kalshi KXBTC15M settlements (60-s BRTI averages at every 15-min mark), Polymarket US for
//    windows Kalshi lacks; 5m from Polymarket US. Up = settle >= strike, both in cents (ties go Up on both venues).
// 2. features at every 5-minute open from historical bars, with the same computeFeatures() the live collector runs.
// 3. walk-forward replay: for each UTC day, fit on windows that closed before the day began, predict the day.
// 4. optional upload to the collector's admin ingest endpoint.
import fs from 'node:fs';
import { bars, computeFeatures, BACKFILLABLE } from '../src/features.js';
import { fitKind, predict } from '../src/model.js';
import { H, upOf, round2 } from '../src/util.js';

const [dataDir, outDir, liveStartArg, flag, baseUrl, token] = process.argv.slice(2);
const LIVE0 = +liveStartArg;
const rd = n => JSON.parse(fs.readFileSync(`${dataDir}/${n}.json`, 'utf8'));
const jsonl = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

// ---------- outcomes ----------
const kavg = JSON.parse(fs.readFileSync(`${outDir}/k_avg.json`, 'utf8'));          // boundary -> {fs, ev}
const kv = b => { const v = kavg[b]; return v ? (v.ev ?? v.fs) : null; };
const pmRows = h => new Map(jsonl(`${outDir}/pm_${h}.jsonl`).filter(r => r.ptb != null && r.settle != null).map(r => [r.start, r]));
const windows = [];
for (const h of ['5m', '15m', '1h']) {
  const L = H[h], pm = pmRows(h), starts = new Set([...pm.keys()]);
  if (h !== '5m') for (const b of Object.keys(kavg)) if (+b % L === 0) starts.add(+b);
  for (const s of [...starts].sort((a, b) => a - b)) {
    if (s + L > LIVE0) continue;                       // live collection owns windows from the first live open
    const p = pm.get(s), ks = h !== '5m' ? kv(s) : null, ke = h !== '5m' ? kv(s + L) : null;
    const upPm = p ? upOf(p.ptb, p.settle) : null, upK = upOf(ks, ke);
    if (upPm != null && upK != null && upPm !== upK) console.error('venue mismatch', h, s, p.ptb, p.settle, ks, ke);
    const up = upK ?? upPm; if (up == null) continue;
    windows.push({ h, start: s, end: s + L, strike_pm: p ? p.ptb : null, settle_pm: p ? p.settle : null, strike_k: ks, settle_k: ke, up, up_src: upK != null ? 'kalshi' : 'pm', origin: 'backfill' });
  }
}
const cnt = {}; for (const w of windows) cnt[w.h] = (cnt[w.h] || 0) + 1;
console.log('windows', cnt);

// ---------- historical bars ----------
const series = {
  okx_c_spot: bars.okx(rd('okx_c_spot')), okx_c_swap: bars.okx(rd('okx_c_swap')), okx_c_eth: bars.okx(rd('okx_c_eth')), okx_c_sol: bars.okx(rd('okx_c_sol')),
  okx_c_mark: bars.okx(rd('okx_c_mark')), okx_c_index: bars.okx(rd('okx_c_index')),
  cb_btc: bars.coinbase(rd('cb_btc')), cb_usdt: bars.coinbase(rd('cb_usdt')), bfx_c: bars.bitfinex(rd('bfx_c')),
  upb_btc: bars.upbit(rd('upb_btc')), upb_usdt: bars.upbit(rd('upb_usdt')),
  yf_nq: bars.yahoo(rd('yf_nq')), yf_es: bars.yahoo(rd('yf_es')), yf_dxy: bars.yahoo(rd('yf_dxy')),
  drb_dvol: bars.deribitVol(rd('drb_dvol')),
};
for (const [k, v] of Object.entries(series)) { v.sort((a, b) => a.t - b.t); console.log('bars', k, v.length, v.length ? new Date(v[0].t * 1000).toISOString() : ''); }
const lower = (a, t, key = x => x.t) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (key(a[m]) < t) lo = m + 1; else hi = m; } return lo; };
const sliceBars = (a, from, to) => a.slice(lower(a, from), lower(a, to + 1));
// non-bar series, in the live response shapes
const bfxL = rd('bfx_long').sort((a, b) => a[0] - b[0]), bfxS = rd('bfx_short').sort((a, b) => a[0] - b[0]);
const okxFund = rd('okx_fund_hist'), hlFund = rd('hl_fund'), drbFund = rd('drb_fund').result;
const sliceDesc = (a, fromMs, toMs) => a.slice(lower(a, fromMs, x => x[0]), lower(a, toMs + 1, x => x[0])).reverse();

const opens = [...new Set(windows.map(w => w.start))].filter(t => t % 300 === 0).sort((a, b) => a - b);
const snaps = new Map();
let t0 = Date.now();
for (const T of opens) {
  const b = {}; for (const [k, v] of Object.entries(series)) b[k] = sliceBars(v, T - 310 * 60, T);
  const raw = {
    okx_fund_hist: { data: okxFund.data.filter(x => +x.fundingTime <= T * 1000).slice(0, 6) },
    hl_fund: hlFund.filter(x => x.time >= (T - 12 * 3600) * 1000 && x.time <= T * 1000),
    bfx_long: sliceDesc(bfxL, (T - 125 * 60) * 1000, T * 1000), bfx_short: sliceDesc(bfxS, (T - 125 * 60) * 1000, T * 1000),
    drb_fund: { result: drbFund.filter(x => x.timestamp >= (T - 12 * 3600) * 1000 && x.timestamp <= T * 1000) },
  };
  const f = computeFeatures(T, raw, { bars: b });
  const keep = {}; for (const [k, v] of Object.entries(f)) if (BACKFILLABLE.test(k) || k === 'spot' || k === 'sig1m') keep[k] = v;
  snaps.set(T, keep);
}
console.log('features', snaps.size, 'in', (Date.now() - t0) / 1000, 's');
// coverage report
const cov = {}; for (const f of snaps.values()) for (const [k, v] of Object.entries(f)) { cov[k] ||= 0; if (Number.isFinite(v)) cov[k]++; }
console.log('coverage', Object.entries(cov).map(([k, v]) => `${k}:${(v / snaps.size * 100).toFixed(0)}`).join(' '));

// ---------- walk-forward replay (model 'base') ----------
const preds = [], lastSpec = {};
for (const h of ['5m', '15m', '1h']) {
  const rows = windows.filter(w => w.h === h && snaps.has(w.start)).map(w => ({ start: w.start, end: w.end, up: w.up, origin: 'backfill', feats: snaps.get(w.start) }));
  if (!rows.length) continue;
  let day = Math.floor(rows[0].start / 86400) * 86400 + 86400, spec = null, nPred = 0;
  const last = rows[rows.length - 1].start;
  t0 = Date.now();
  for (; day <= last; day += 86400) {
    const train = rows.filter(r => r.end <= day);
    for (const kind of ['base', 'base_px']) {
      spec = fitKind(train, kind, day);
      if (!spec) continue;
      (lastSpec[h] ||= {})[kind] = spec;
      for (const r of rows) if (r.start >= day && r.start < day + 86400) { const pr = predict(spec, r.feats); preds.push({ h, start: r.start, model: kind, issued_at: r.start * 1000, p: pr.p, info: pr.info, origin: 'replay' }); nPred++; }
    }
  }
  // score
  const up = new Map(rows.map(r => [r.start, r.up]));
  for (const kind of ['base', 'base_px']) {
    const ps = preds.filter(p => p.h === h && p.model === kind), sp = lastSpec[h] && lastSpec[h][kind];
    let br = 0, ll = 0, hit = 0; for (const p of ps) { const y = up.get(p.start); br += (p.p - y) ** 2; ll += -(y ? Math.log(p.p) : Math.log(1 - p.p)); hit += (p.p >= 0.5) === (y === 1); }
    console.log(h, kind, 'replay n', ps.length, 'brier', (br / ps.length).toFixed(5), 'logloss', (ll / ps.length).toFixed(5), 'hit', (hit / ps.length).toFixed(4), 'lambda', sp && sp.lambda, 'feats', sp && sp.names.length, 'cvLL', sp && sp.cvLL.toFixed(5), 'cvBase', sp && sp.cvBaseLL.toFixed(5), (Date.now() - t0) / 1000 + 's');
    if (sp) console.log('   top', sp.names.map((k, j) => [k, sp.beta[j + 1]]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 12).map(([k, v]) => k + ':' + v.toFixed(3)).join(' '));
  }
}
// ---------- walk-forward replay of the market-anchored model (15m, anchored to Kalshi's price 60 s after the open) ----------
{
  const { marketMid } = await import('../src/util.js');
  const kc = new Map(jsonl(`${outDir}/k_candles.jsonl`).filter(r => r['60']).map(r => [r.start, marketMid({ k_bid: r['60'][0], k_ask: r['60'][1] })]));
  const rows = windows.filter(w => w.h === '15m' && snaps.has(w.start) && kc.get(w.start) != null).map(w => ({ start: w.start, end: w.end, up: w.up, origin: 'backfill', feats: snaps.get(w.start), mkt: kc.get(w.start) }));
  const mk = new Map(rows.map(r => [r.start, r]));
  for (const kind of ['mkt60', 'mkt60_px']) {
    let spec = null, passes = 0;
    if (rows.length) for (let day = Math.floor(rows[0].start / 86400) * 86400 + 86400; day <= rows[rows.length - 1].start; day += 86400) {
      spec = fitKind(rows.filter(r => r.end <= day), kind, day);
      if (!spec) continue;
      if (spec.beats) passes++;
      for (const r of rows) if (r.start >= day && r.start < day + 86400) { const pr = predict(spec, r.feats, r.mkt); if (pr) preds.push({ h: '15m', start: r.start, model: kind, issued_at: r.start * 1000, p: pr.p, info: pr.info, origin: 'replay' }); }
    }
    let bm = 0, bk = 0; const ps = preds.filter(p => p.model === kind);
    for (const p of ps) { const r = mk.get(p.start); bm += (p.p - r.up) ** 2; bk += (r.mkt - r.up) ** 2; }
    console.log('15m', kind, 'replay n', ps.length, 'brier', (bm / ps.length).toFixed(5), 'market(+60s)', (bk / ps.length).toFixed(5), 'days passing the 2-SE gate', passes, 'last lambda', spec && spec.lambda, 'beats', spec && spec.beats, 'cvEdge', spec && spec.cvEdge && spec.cvEdge.toFixed(5), '±', spec && spec.cvEdgeSE && spec.cvEdgeSE.toFixed(5));
    if (spec) console.log('   top', spec.names.map((k, j) => [k, spec.beta[j + 1]]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 8).map(([k, v]) => k + ':' + v.toFixed(3)).join(' '));
  }
}
fs.writeFileSync(`${outDir}/built.json`, JSON.stringify({ windows, snaps: [...snaps].map(([t, feats]) => ({ t, feats, origin: 'backfill' })), preds }));

// ---------- upload ----------
if (flag === '--upload') {
  const post = async body => { for (let a = 0; a < 5; a++) { const r = await fetch(baseUrl + '/api/admin/ingest', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (r.ok) return r.json(); console.error('ingest', r.status, (await r.text()).slice(0, 200)); await new Promise(r => setTimeout(r, 2000)); } throw new Error('ingest failed'); };
  const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
  for (const c of chunk(windows, 2000)) await post({ windows: c });
  for (const c of chunk([...snaps].map(([t, feats]) => ({ t, feats, origin: 'backfill' })), 500)) await post({ snaps: c });
  for (const c of chunk(preds, 2000)) await post({ preds: c });
  console.log('uploaded', windows.length, snaps.size, preds.length);
}
