// Repo checks: syntax of every module and the page script, plus small behaviour tests. Run: node scripts/check.mjs
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

for (const f of ['src/worker.js', 'src/collector.js', 'src/features.js', 'src/model.js', 'src/sources.js', 'src/util.js', 'scripts/build.mjs', 'scripts/download.mjs', 'scripts/seed_okx_bars.mjs', 'relay/deribit-relay.mjs'])
  execFileSync(process.execPath, ['--check', f], { stdio: 'inherit' });
const html = fs.readFileSync('public/index.html', 'utf8'), m = html.match(/<script>([\s\S]*?)<\/script>/);
fs.writeFileSync('/tmp/btc-indicator-inline.js', m[1]);
execFileSync(process.execPath, ['--check', '/tmp/btc-indicator-inline.js'], { stdio: 'inherit' });

const { pmSlug, kTicker, kxbtcdEvent, upOf } = await import('../src/util.js');
const { computeFeatures, closed, bars } = await import('../src/features.js');
const { fitKind, predict, newData, addRow, fitData } = await import('../src/model.js');

// window naming, matching btc-window's conventions
const t = Date.UTC(2026, 11, 10, 20, 0) / 1000;
assert.equal(pmSlug('15m', t), 'cpc-btc-updown-15m-2026-12-10-2000z');
assert.equal(kTicker(t + 900), 'KXBTC15M-26DEC101515-15');
assert.equal(kxbtcdEvent(t + 3600), 'KXBTCD-26DEC1016');
// settlement rule: settle >= strike in cents, ties go Up
assert.equal(upOf(100.004, 100.0), 1); assert.equal(upOf(100.01, 100.0), 0); assert.equal(upOf(null, 1), null);

// only bars that closed by T are used
const okx = { data: [[String((t) * 1000), '1', '1', '1', '1', '1'], [String((t - 60) * 1000), '2', '2', '2', '2', '1']] };
assert.deepEqual(closed(bars.okx(okx), t).map(b => b.t), [t - 60]);

// features from synthetic OKX bars: a steady uptrend gives positive return z-scores
const T = t, rows = [];
for (let i = 300; i >= 1; i--) { const ts = T - i * 60, px = 50000 * Math.exp(0.0001 * (300 - i) + 0.0005 * Math.sin(i)); rows.push([String(ts * 1000), px, px * 1.0002, px * 0.9998, px, 10]); }
const raw = { okx_c_spot: { data: rows.slice().reverse() } };
const f = computeFeatures(T, raw, {});
assert.ok(f.b_r60z > 0 && f.b_r240z > 0, 'uptrend z-scores positive');
assert.equal(f.c_us_cash, 1);            // 15:00 ET on a Thursday
assert.equal(f.p_usdt, null);            // no USDT/USD source: missing, not -10000
assert.equal(f.d_okx_basis_d60, null);

// model: recovers a planted signal and stays near 0.5 on noise
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const data = []; for (let i = 0; i < 3000; i++) { const a = rnd() * 2 - 1, b = rnd() * 2 - 1; data.push({ start: T - (3000 - i) * 300, up: rnd() < 1 / (1 + Math.exp(-1.5 * a)) ? 1 : 0, feats: { b_r5z: a, b_r15z: b } }); }
const spec = fitKind(data, 'base_px', T);
assert.ok(spec && spec.beta[1 + spec.names.indexOf('b_r5z')] > 0.5, 'planted signal found');
assert.ok(Math.abs(spec.beta[1 + spec.names.indexOf('b_r15z')]) < 0.2, 'noise feature shrunk');
const p = predict(spec, { b_r5z: 1, b_r15z: 0 }).p; assert.ok(p > 0.6 && p < 0.9);
// the primary (off-market) model never sees BTC's own price path
assert.deepEqual(fitKind(data, 'base', T).names, []);
// columnar path gives the same model as the row path
{ const D = newData(['b_r15z', 'b_r5z'], data.length); for (const r of data) addRow(D, r.start, r.up, false, r.feats);
  const s2 = fitData(D, 'base_px', T); assert.deepEqual(s2.names, spec.names); assert.ok(Math.abs(s2.beta[1] - spec.beta[1]) < 1e-9); }
// Deribit option rows get Black-76 greeks; futures basis uses the nearest future at least 7 days out
{ const { black76 } = await import('../src/util.js'); const g = black76(50000, 50000, 0.6, 7 / 365, 'C'); assert.ok(g.delta > 0.5 && g.delta < 0.53 && g.gamma > 0);
  const f2 = computeFeatures(T, { drb_perp: { result: { funding_8h: 0.0001, mark_price: 100.1, index_price: 100 } }, drb_dvol: { result: { data: [[(T - 120) * 1000, 70, 70, 70, 70], [(T - 60) * 1000, 71, 71, 71, 71], [T * 1000, 99, 99, 99, 99]] } } }, {});
  assert.equal(f2.d_drb_fund, 1); assert.ok(Math.abs(f2.d_drb_basis - 10) < 1e-6); assert.equal(f2.v_dvol, 71); }
// market-anchored model: with no information beyond the market it returns the market price; with a planted
// off-market signal it moves away from the market and its validation says it beats it
{ const rows0 = [], rows1 = [];
  for (let i = 0; i < 2000; i++) {
    const m = 0.3 + 0.4 * rnd(), a = rnd() * 2 - 1, L = Math.log(m / (1 - m));
    rows0.push({ start: T - (2000 - i) * 300, origin: 'live', mkt: m, up: rnd() < m ? 1 : 0, feats: { d_okx_fund: a } });
    rows1.push({ start: T - (2000 - i) * 300, origin: 'live', mkt: m, up: rnd() < 1 / (1 + Math.exp(-(L + 1.2 * a))) ? 1 : 0, feats: { d_okx_fund: a } });
  }
  const s0 = fitKind(rows0, 'mkt', T), s1 = fitKind(rows1, 'mkt', T);
  assert.ok(!s0.beats && Math.abs(predict(s0, { d_okx_fund: 1 }, 0.42).p - 0.42) < 0.005);
  assert.ok(!s1.noEdge && s1.beats && predict(s1, { d_okx_fund: 1 }, 0.5).p > 0.6);
  assert.equal(predict(s1, { d_okx_fund: 1 }, null), null);           // no market price, no anchored call
  const { predictAll } = await import('../src/model.js'); assert.equal(predictAll({}, {}, 0.37).mkt.p, 0.37);
  const { marketMid } = await import('../src/util.js');
  assert.ok(Math.abs(marketMid({ pm_bid: 0.40, pm_ask: 0.42 }) - 0.41) < 1e-12); assert.ok(Math.abs(marketMid({ pm_bid: 0.01, pm_ask: 0.99, k_bid: 0.5, k_ask: 0.52 }) - 0.51) < 1e-12); assert.equal(marketMid({ pm_bid: 0.01, pm_ask: 0.99 }), null); }
// confirmation gate: provisional until CONFIRM_N later adjusting calls; confirmed only with an edge of 2 SE
{ const { gateStatus, CONFIRM_N } = await import('../src/model.js');
  const mk = (n, good) => Array.from({ length: n }, (_, i) => { const y = i % 2, m = 0.5; return { m, y, p: good ? (y ? 0.6 : 0.4) : (y ? 0.45 : 0.55) }; });
  assert.equal(gateStatus(mk(CONFIRM_N - 1, true)).status, 'provisional');
  assert.equal(gateStatus(mk(CONFIRM_N, true)).status, 'confirmed');
  assert.equal(gateStatus(mk(CONFIRM_N, false)).status, 'not holding');
  assert.equal(gateStatus([]).status, 'provisional'); }
console.log('checks passed');
