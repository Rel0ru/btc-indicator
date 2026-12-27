// Repo checks: syntax of every module and the page script, plus small behaviour tests. Run: node scripts/check.mjs
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

for (const f of ['src/worker.js', 'src/collector.js', 'src/features.js', 'src/model.js', 'src/sources.js', 'src/util.js', 'src/projection.js', 'src/projection-model.js', 'src/projector.js', 'scripts/build.mjs', 'scripts/download.mjs', 'scripts/seed_okx_bars.mjs', 'relay/deribit-relay.mjs'])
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
// projection: the live engine gives the same numbers as research/projection.py, which is what was tested
{ const { MODEL, readState, project, tCdf, tInv, trustFrom, daySums, etOffset, classic, CALLS, WINDOW_MIN } = await import('../src/projection.js');
  const F = JSON.parse(fs.readFileSync('scripts/projection-fixture.json', 'utf8')), at = s => Math.round((s - F.t0) / 60), near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
  let worst = 0;
  for (const c of F.cases) {
    const t = c.start + c.el * 60, L = c.L * 60, val = (a, s) => a[at(s)] ?? null;
    const alt = k => { let q = 0; for (let j = 0; j < 240; j++) q += Math.log(F[k][at(t) - j] / F[k][at(t) - j - 1]) ** 2; return { r: Math.log(F[k][at(t)] / F[k][at(t) - 1]), s: Math.sqrt(q / 240) }; };
    const src = { t, px: s => val(F.P, s), avg: s => val(F.A, s), rv: k => { let q = 0; for (let j = 0; j < k; j++) q += F.RV[at(t) - j]; return q / k; }, activity: k => c.activity[MODEL.act.indexOf(k)], alt: () => [alt('ETH'), alt('SOL')] };
    const S = readState(src), r = project(S, { start: c.start, end: c.start + L, strike: val(F.A, c.start) }, F.trust), id = `${c.L}m +${c.el}`;
    near(r.s / c.move, 1, 2e-3, id + ' expected move'); near(r.nu, c.nu, 1e-3, id + ' tail'); near(r.p0, c.p0, 1e-3, id + ' range chance'); near(r.p, c.p, 1e-3, id + ' chance');
    c.B.forEach((b, j) => near(r.B[j], b, 4e-3, `${id} part ${j}`)); worst = Math.max(worst, Math.abs(r.p - c.p));
    near(Object.values(r.parts).reduce((a, x) => a + x, 0), r.p - r.p0, 1e-9, id + ' parts sum to the shift');
    assert.ok(r.lo < r.mid && r.mid < r.hi);
  }
  { const sat = c => new Date((c.start + c.el * 60 - 5 * 3600) * 1000).getUTCDay() === 6; assert.ok(F.cases.some(sat) && !F.cases.every(sat), 'the fixture covers weekday and weekend'); }
  // the same prices mean smaller moves ahead on a Saturday than on a Wednesday
  { const s = day => { const t = Date.UTC(2026, 11, day, 17, 0) / 1000, S = readState({ t, px: x => (x <= t ? 50000 : null), avg: () => 50000, rv: () => 4e-7, activity: () => 0, alt: () => [] }); return project(S, { start: t - 300, end: t + 600, strike: 50000 }, F.trust); }, a = s(19), b = s(16); assert.ok(MODEL.week.length === 168 && MODEL.week[132] < 0.4 && MODEL.week[60] > 0.9 && a.nu < b.nu, 'weekly level and weekend shape'); }
  console.log(`projection: ${F.cases.length} cases match the tested model, largest difference ${(worst * 100).toFixed(3)} points`);
  near(tCdf(0, 4.5), 0.5, 1e-12, 't'); near(tCdf(2.015, 5), 0.95, 1e-4, 't'); near(tCdf(-1.533, 4), 0.1, 1e-4, 't'); near(tInv(0.9, 4), 1.533, 1e-3, 't inverse');
  assert.equal(etOffset(Date.UTC(2026, 11, 26, 3, 0) / 1000), -300); assert.equal(etOffset(Date.UTC(2026, 6, 4, 3, 0) / 1000), -240);
  // the final minute locks the average in: with every remaining second at the same price the call goes to certainty
  { const t0 = Date.UTC(2026, 11, 26, 3, 0) / 1000, end = t0 + 900, mk = (t, p) => ({ t, px: s => (s <= t && s > t - 200000 ? p(s) : null), avg: () => 50000, rv: () => 4e-7, activity: () => 0, alt: () => [] }), win = { start: t0, end, strike: 50000 };
    const up = [60, 45, 30, 15, 5, 1].map(l => project(readState(mk(end - l, () => 50004)), win, F.trust).p); up.reduce((a, b) => { assert.ok(b >= a - 1e-4, "certainty grows as the average locks in"); return b; }); assert.ok(up[0] > 0.6 && up[5] > 0.995);
    // 40 locked seconds far below the target beat a last-second jump above it
    assert.ok(project(readState(mk(end - 20, s => (s > end - 22 ? 50010 : 49960))), win, F.trust).p < 0.05);
    assert.equal(project(readState(mk(end, () => 50004)), win, F.trust), null); assert.equal(project(readState(mk(end - 60, () => 50004)), { ...win, strike: null }, F.trust), null);
    const r = classic(s => 50000 + ((s * 7919) % 13) - 6 + (s > end - 400 ? 30 : 0), end - 300, win); assert.ok(r > 0.5 && r < 1); }
  // trust: the prior without evidence; evidence that a lean works raises its weight, evidence against it lowers it
  { const none = trustFrom([]); none.forEach((x, i) => near(x, MODEL.prior[i], 1e-9, 'prior')); let sd = 3; const rnd2 = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
    const day = k => daySums(Array.from({ length: 9000 }, () => { const x = (rnd2() - .5) * .6, p = 1 / (1 + Math.exp(-k * x)); return { h: '15m', p0: .5, B: [x, 0, 0, 0, 0, 0, 0, 0], up: rnd2() < p ? 1 : 0 }; }));
    assert.ok(trustFrom([day(1.2), day(1.2)])[0] > 0.7); assert.ok(trustFrom([day(-.5), day(-.5)])[0] < 0.35);
    const w = trustFrom(MODEL.seed.map(([, n, H, g]) => ({ n, H, g }))); near(Math.max(...w.map((x, i) => Math.abs(x - F.trust[i]))), 0, 2e-3, 'trust from the shipped days'); }
  for (const [h, els] of Object.entries(CALLS)) assert.ok(els.every(e => e < WINDOW_MIN[h])); }
// projector: the recorder, on a real SQLite database with synthetic one-second ticks
{ const { DatabaseSync } = await import('node:sqlite'), { Projector } = await import('../src/projector.js'), { H } = await import('../src/util.js'), { MODEL } = await import('../src/projection.js');
  const db = new DatabaseSync(':memory:'), sql = { exec(q, ...p) { const st = db.prepare(q); if (/^\s*select/i.test(q)) { const r = st.all(...p).map(x => ({ ...x })); return { toArray: () => r, one: () => { assert.equal(r.length, 1); return r[0]; } }; } st.run(...p); return { toArray: () => [] }; } };
  for (const q of ['CREATE TABLE brti (t INTEGER PRIMARY KEY, v REAL)', 'CREATE TABLE flow (m INTEGER, venue TEXT, n INTEGER, up INTEGER, c REAL, PRIMARY KEY (m, venue))', 'CREATE TABLE windows (h TEXT, start INTEGER, end INTEGER, strike_brti REAL, strike_pm REAL, up INTEGER, origin TEXT, PRIMARY KEY (h, start))']) sql.exec(q);
  const T0 = Date.UTC(2026, 11, 26, 2, 57) / 1000; let v = 50000, sd = 11; const rn = () => ((sd = (sd * 16807) % 2147483647) / 2147483647 - 0.5) * 2, ins = db.prepare('INSERT INTO brti VALUES (?,?)'), col = { sql, brti: [], quoteAt: h => ({ pm_bid: 0.48, pm_ask: 0.5, k_bid: h === '15m' ? 0.47 : null, k_ask: h === '15m' ? 0.49 : null }) };
  const tick = t => { v *= Math.exp(1.6e-4 * rn()); const x = Math.round(v * 100) / 100; ins.run(t * 1000, x); return [t * 1000, x]; };
  db.exec('BEGIN'); for (let t = T0 - 34 * 3600; t < T0; t++) { const r = tick(t); if (t >= T0 - 3 * 3600) col.brti.push(r); }
  for (let m = T0 - 1445 * 60; m < T0; m += 60) for (const [ve, n, c] of [['okx', 2400, null], ['byb', 2300, null], ['ox_eth', 9, 3000 * (1 + 4e-4 * rn())], ['ox_sol', 9, 100 * (1 + 4e-4 * rn())]]) sql.exec('INSERT INTO flow VALUES (?,?,?,1,?)', m, ve, n, c); db.exec('COMMIT');
  const P = new Projector(col), clock = Date.now; let nowS = T0; Date.now = () => nowS * 1000 + 500; P.boot(T0);
  assert.ok(P.mins.size >= 1990, 'minute history built from stored ticks: ' + P.mins.size); assert.deepEqual([P.trustInfo.live, P.trustInfo.days > 50], [0, true]); assert.ok(P.altVol['ETH-USDT'] > 0);
  const feed = t => { nowS = t; col.brti.push(tick(t)); P.onTrade('okx', t * 1000); P.onAlt('ETH-USDT', t * 1000, 3000); P.onTick(t); };
  for (let t = T0; t <= T0 + 18 * 60; t++) if (!(t > T0 + 9 * 60 - 5 && t < T0 + 9 * 60 + 25)) feed(t);        // a 29-s gap over the 03:06 minute mark
  const rows = (h, s) => sql.exec('SELECT * FROM proj WHERE h = ? AND start = ? ORDER BY el', h, s).toArray(), s15 = T0 + 180;
  assert.deepEqual(rows('15m', s15).map(r => r.el), [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14], 'one call per minute, none for the minute lost in the gap');
  assert.deepEqual(rows('1h', s15).map(r => r.el), [0, 5, 10, 15]); assert.equal(rows('5m', s15).length, 5);
  for (const r of rows('15m', s15)) { assert.ok(r.p > 0 && r.p < 1 && r.p0 > 0 && r.pc > 0 && JSON.parse(r.b).length === 8 && r.ver === MODEL.version && r.pm_bid === 0.48 && r.k_ask === 0.49); assert.equal(r.at - (s15 + r.el * 60) * 1000, 500, 'recorded when the minute mark arrives'); }
  const K = sql.exec('SELECT avg(v) a FROM brti WHERE t >= ? AND t < ?', (s15 - 60) * 1000, s15 * 1000).one().a; assert.ok(Math.abs(rows('15m', s15)[0].strike - K) < 0.0051, 'target is the 60-tick average before the open');
  assert.equal(P.px(T0 - 20 * 3600), sql.exec('SELECT v FROM brti WHERE t = ?', (T0 - 20 * 3600) * 1000).one().v, 'older prices come from the minute history');
  // a call is never rewritten
  { const before = JSON.stringify(rows('15m', s15)); P.cache = null; col.quoteAt = () => ({ pm_bid: 0.9, pm_ask: 0.91 }); P.recordCalls(s15 + 600); assert.equal(JSON.stringify(rows('15m', s15)), before); }
  const c = P.current(); assert.ok(!c.stale && c.windows['15m'].start === s15 + 900 && c.windows['15m'].p > 0 && c.readings.rsi > 0 && c.readings.rsi < 100); nowS += 60; assert.ok(P.current().stale, 'an old tick is reported as stale'); nowS -= 60;
  // outcome, record, and the daily trust update from settled calls
  P.onOutcome('15m', s15, 1); P.onOutcome('15m', s15, 0); assert.ok(rows('15m', s15).every(r => r.up === 1), 'the first outcome stands');
  const rec = P.record(), n = rec.rows.filter(r => r[0] === '15m').reduce((a, r) => a + r[5], 0); assert.equal(n, 14); const sc = rec.score.find(x => x.h === '15m' && x.hi === 15); assert.ok(sc.n === 5 && sc.mn === 5 && sc.b > 0 && sc.bc > 0);
  { const q = rows('15m', s15).filter(r => r.el < 5); assert.ok(Math.abs(sc.b - q.reduce((a, r) => a + (r.p - 1) ** 2, 0) / 5) < 1e-4 && Math.abs(sc.mb - 0.51 ** 2) < 1e-4 && sc.mside === 0, 'totals equal the calls they came from'); }
  assert.equal(P.recent('15m', 5).find(w => w.start === s15).calls.length, 14);
  { const d = Math.floor(T0 / 86400), t1 = P.trust.slice(); sql.exec('UPDATE proj SET up = 1 WHERE up IS NULL'); P.closeDays((d + 1) * 86400 + 3600); const r = sql.exec('SELECT * FROM proj_day WHERE live = 1').toArray(); assert.deepEqual([r.length, r[0].day], [1, d]); assert.ok(r[0].n > 15 && P.trustInfo.live === 1 && P.trust.some((x, i) => x !== t1[i])); P.closeDays((d + 1) * 86400 + 7200); assert.equal(sql.exec('SELECT count(*) n FROM proj_day WHERE live = 1').one().n, 1, 'a day is counted once'); }
  { const m = Math.floor(nowS / 60) * 60 + 600; col.ws = { okx: { since: (m + 20) * 1000 } }; P.onTrade('okx', (m + 30) * 1000); P.onTrade('okx', (m + 61) * 1000); assert.deepEqual([P.cnt.okx.has(m), P.cnt.okx.get(m + 60)], [false, 1], 'a half-covered minute is not counted'); P.onFlush('okx', m + 60, 0); assert.ok(!P.cnt.okx.has(m + 60)); }
  Date.now = clock; }
console.log('checks passed');
