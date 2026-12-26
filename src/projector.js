// Runs the projection inside the Collector: keeps the minute history it needs, answers /api/projection, records a call at
// fixed minutes of every window next to the market's price, scores settled calls and re-estimates the trust weights daily.
// Calls are written once (INSERT OR IGNORE) at the moment they are made and never changed; only their outcome is filled in.
import { H, HORIZONS, round2, marketMid } from './util.js';
import { MODEL, CALLS, readState, project, trustFrom, daySums, classic } from './projection.js';

const KEEP_MIN = 2000;                         // minutes of history: the EMA 21 on 15-minute candles needs about 28 hours
const VENUES = ['okx', 'byb'];
const LEFT = { '5m': [[5, 4], [3, 2], [1, 1]], '15m': [[15, 11], [10, 7], [6, 4], [3, 2], [1, 1]], '1h': [[60, 40], [35, 20], [15, 6], [5, 1]] };   // as in research/backtest.py
const BINS = [0.5, 0.55, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99, 1];

export const PROJECTION_SCHEMA = [
  // m: minute end (s). c: index at m. a: settlement average ending at m. rv: sum of squared 5-s log returns over the minute
  'CREATE TABLE IF NOT EXISTS mins (m INTEGER PRIMARY KEY, c REAL, a REAL, rv REAL)',
  `CREATE TABLE IF NOT EXISTS proj (h TEXT, start INTEGER, el INTEGER, at INTEGER, ver TEXT, strike REAL, px REAL, p REAL, p0 REAL, pc REAL, b TEXT,
     pm_bid REAL, pm_ask REAL, k_bid REAL, k_ask REAL, up INTEGER, PRIMARY KEY (h, start, el))`,
  // running totals of settled calls by horizon, minutes left (bucket start) and confidence bin, so the record never scans proj
  `CREATE TABLE IF NOT EXISTS proj_sum (h TEXT, hi INTEGER, bin INTEGER, n INTEGER, said REAL, won REAL, b REAL, b0 REAL, bc REAL, mn INTEGER, mb1 REAL, mb REAL, mside REAL, PRIMARY KEY (h, hi, bin))`,
  // evidence for the trust weights, one row per UTC day (live = 0: from the backtest shipped with the model)
  'CREATE TABLE IF NOT EXISTS proj_day (ver TEXT, day INTEGER, n INTEGER, stat TEXT, live INTEGER, PRIMARY KEY (ver, day))',
];

export class Projector {
  constructor(col) {
    this.col = col; this.sql = col.sql; this.ver = MODEL.version;
    for (const s of PROJECTION_SCHEMA) this.sql.exec(s);
    this.mins = new Map(); this.cnt = { okx: new Map(), byb: new Map() }; this.altPx = { 'ETH-USDT': [], 'SOL-USDT': [] }; this.altVol = {};
    this.lastMin = 0; this.trust = null; this.cache = null;
  }

  // ---------------- history ----------------
  boot(nowSec) {
    const from = Math.floor(nowSec / 60) * 60 - KEEP_MIN * 60;
    for (const r of this.sql.exec('SELECT m, c, a, rv FROM mins WHERE m >= ?', from).toArray()) this.mins.set(r.m, r);
    let lo = null; for (let m = from; m < nowSec - 60; m += 60) if (!this.mins.has(m)) { lo = m; break; }
    if (lo != null) for (let a = lo; a < nowSec; a += 6 * 3600) this.fillMinutes(a, Math.min(a + 6 * 3600, nowSec));
    for (const r of this.sql.exec("SELECT m, venue, n FROM flow WHERE venue IN ('okx','byb') AND m >= ? AND up = 1", nowSec - 1445 * 60).toArray()) this.cnt[r.venue].set(r.m, r.n);
    this.loadAltVol(nowSec); this.loadTrust(nowSec);
  }

  // minute rows for every minute that ends in (a, b], from the stored ticks
  fillMinutes(a, b) {
    a = Math.floor(a / 60) * 60; b = Math.floor(b / 60) * 60; if (b <= a) return;
    const t = this.sql.exec('SELECT t, v FROM brti WHERE t >= ? AND t <= ? ORDER BY t', (a - 60) * 1000, b * 1000).toArray();
    let i = 0; const px = new Map(); for (const r of t) px.set(Math.round(r.t / 1000), r.v);
    const at = s => { for (let k = 0; k <= 10; k++) { const v = px.get(s - k); if (v != null) return v; } return null; };
    for (let m = a + 60; m <= b; m += 60) {
      const c = at(m); if (c == null) continue;
      let sum = 0, n = 0; for (let s = m - 60; s < m; s++) { const v = px.get(s); if (v != null) { sum += v; n++; } }
      let rv = 0, k = 0, prev = at(m - 60); for (let s = m - 55; s <= m; s += 5) { const v = at(s); if (v != null && prev != null) { rv += Math.log(v / prev) ** 2; k++; } prev = v ?? prev; }
      const row = { m, c, a: n >= 55 ? sum / n : null, rv: k >= 10 ? rv * 12 / k : null };
      this.mins.set(m, row); this.sql.exec('INSERT OR REPLACE INTO mins (m, c, a, rv) VALUES (?,?,?,?)', m, c, row.a, row.rv);
    }
  }

  loadAltVol(nowSec) {                         // per-minute volatility of ETH and SOL over the last 4 hours
    for (const [inst, venue] of [['ETH-USDT', 'ox_eth'], ['SOL-USDT', 'ox_sol']]) {
      const r = this.sql.exec('SELECT m, c FROM flow WHERE venue = ? AND m >= ? AND c IS NOT NULL ORDER BY m', venue, nowSec - 241 * 60).toArray(); let q = 0, n = 0;
      for (let i = 1; i < r.length; i++) if (r[i].m - r[i - 1].m === 60) { q += Math.log(r[i].c / r[i - 1].c) ** 2; n++; }
      this.altVol[inst] = n >= 60 ? Math.sqrt(q / n) : null;
    }
  }

  // ---------------- stream hooks ----------------
  // trades per minute; a minute that began before the venue's socket connected is left out, or it would look quiet
  onTrade(venue, tMs) {
    const m = Math.floor(tMs / 60000) * 60, c = this.cnt[venue], s = this.col.ws && this.col.ws[venue]; if (s && s.since > m * 1000) return;
    c.set(m, (c.get(m) || 0) + 1);
  }
  onAlt(inst, tMs, px) {
    const a = this.altPx[inst], s = Math.floor(tMs / 1000); if (!a || !(px > 0)) return;
    if (a.length && a[a.length - 1][0] >= s) a[a.length - 1][1] = px; else a.push([s, px]);
    while (a.length && a[0][0] < s - 150) a.shift();
  }
  // ticks added in bulk (reconnect history): rebuild the minutes they touch
  onHistory(loSec, hiSec) { if (hiSec > loSec) this.fillMinutes(loSec - 60, Math.min(hiSec + 60, this.lastTick())); }
  // a new live tick: close the minute it completes and make the calls due at that minute
  onTick(sec) {
    const M = Math.floor(sec / 60) * 60; if (M <= this.lastMin) return;
    const first = !this.lastMin; this.lastMin = M;
    this.fillMinutes(M - 120, M);
    if (first || sec - M > 10) return;         // too late for this minute's calls
    this.recordCalls(M);
  }
  lastTick() { const b = this.col.brti; return b.length ? Math.floor(b[b.length - 1][0] / 1000) : 0; }

  // ---------------- data access for the engine ----------------
  tick(s) {                                    // last tick at or before second s (at most 30 s older); undefined before the kept ticks
    const a = this.col.brti, hi = a.length - 1, ms = s * 1000; if (hi < 0 || ms < a[0][0]) return undefined;
    let i = Math.max(0, Math.min(hi, hi - Math.round((a[hi][0] - ms) / 1000)));
    while (i < hi && a[i + 1][0] <= ms) i++; while (i > 0 && a[i][0] > ms) i--;
    return ms - a[i][0] <= 30000 ? a[i][1] : null;
  }
  px(s) { const v = this.tick(s); if (v !== undefined) return v; const m = Math.floor(s / 60) * 60, r = this.mins.get(m) || this.mins.get(m - 60); return r ? r.c : null; }
  avg(e) {
    const a = this.col.brti;
    if (a.length && (e - 60) * 1000 >= a[0][0]) {
      const hi = a.length - 1; let i = Math.max(0, Math.min(hi, hi - Math.round((a[hi][0] - e * 1000) / 1000))), sum = 0, n = 0;
      while (i < hi && a[i + 1][0] < e * 1000) i++;
      for (; i >= 0 && a[i][0] >= (e - 60) * 1000; i--) if (a[i][0] < e * 1000) { sum += a[i][1]; n++; }
      if (n >= 55) return sum / n;
    }
    const r = this.mins.get(e); return r && r.a != null ? r.a : null;
  }
  source(t) {
    const self = this, L = []; for (let j = 0; j <= 720; j++) { const v = self.px(t - 5 * j); L.push(v > 0 ? Math.log(v) : null); }
    const recent = k => { let q = 0, n = 0; for (let j = 0; j < 12 * k; j++) if (L[j] != null && L[j + 1] != null) { q += (L[j] - L[j + 1]) ** 2; n++; } return n >= 9.6 * k ? q * 12 / n : null; };
    const rv = k => {
      if (k <= 60) return recent(k);
      const r60 = recent(60), e0 = Math.floor((t - 3600) / 60) * 60; let q = 0, n = 0;
      for (let j = 0; j < k - 60; j++) { const r = self.mins.get(e0 - 60 * j); if (r && r.rv != null) { q += r.rv; n++; } }
      return r60 != null && n >= 0.7 * (k - 60) ? (60 * r60 + (k - 60) * q / n) / k : null;
    };
    // trades per minute over k minutes ending at t against the 24-h mean, averaged over the venues, then put on the
    // scale the model was trained on (Binance trade counts)
    const cur = Math.floor(t / 60) * 60, f = (t - cur) / 60;
    const base = v => { let q = 0, n = 0; for (let j = 1; j <= 1440; j++) { const c = self.cnt[v].get(cur - 60 * j); if (c != null) { q += c; n++; } } return n >= 600 ? q / n : null; };
    const bases = Object.fromEntries(VENUES.map(v => [v, base(v)]));
    const activity = (k, past) => {
      const o = [];
      for (const v of VENUES) {
        if (!(bases[v] > 0)) continue; const c = self.cnt[v]; let q = 0, w = 0;
        const add = (m, wt, whole) => { const x = c.get(m); if (x != null && wt > 0) { q += whole ? x * wt : x; w += wt; } };
        add(cur, f, false); for (let j = 1; j < k; j++) add(cur - 60 * j, 1, true); add(cur - 60 * k, 1 - f, true);
        if (w >= 0.5 * k) o.push(Math.log(Math.max(q / w, 0.5)) - Math.log(Math.max(bases[v], 1)));
      }
      if (!o.length) return null; const [, a, b] = MODEL.bridge.find(x => x[0] === k);
      return a + b * (o.reduce((s, x) => s + x, 0) / o.length - Math.log(past));
    };
    const alt = () => Object.keys(self.altPx).map(inst => {
      const a = self.altPx[inst], at = s => { for (let i = a.length - 1; i >= 0; i--) if (a[i][0] < s) return s - a[i][0] <= 30 ? a[i][1] : null; return null; };
      const x = at(t), y = at(t - 60); return x && y && self.altVol[inst] ? { r: Math.log(x / y), s: self.altVol[inst] } : null;
    });
    return { t, px: s => (s > t ? null : self.px(s)), avg: e => self.avg(e), rv, activity, alt };
  }

  // ---------------- calls ----------------
  strike(h, start, t) {                        // own BRTI average; the official target when the average is incomplete
    const a = start <= t ? this.avg(start) : null; if (a != null) return round2(a);
    const w = this.sql.exec('SELECT strike_pm, strike_brti FROM windows WHERE h = ? AND start = ?', h, start).toArray()[0]; return w ? w.strike_pm ?? w.strike_brti ?? null : null;
  }
  state(t) { if (!this.cache || this.cache.t !== t) this.cache = { t, S: readState(this.source(t)) }; return this.cache.S; }
  weights() { return this.trust || (this.loadTrust(this.lastTick() || Date.now() / 1000), this.trust); }

  recordCalls(M) {
    const S = this.state(M); if (!S) return; const now = Date.now(), src = s => (s > M ? null : this.px(s));
    for (const h of HORIZONS) {
      const L = H[h], start = Math.floor(M / L) * L, el = (M - start) / 60; if (!CALLS[h].includes(el)) continue;
      const strike = this.strike(h, start, M), win = { start, end: start + L, strike }, r = project(S, win, this.weights()); if (!r) continue;
      const q = this.col.quoteAt(h, start), pc = classic(src, M, win);
      this.sql.exec('INSERT OR IGNORE INTO proj (h, start, el, at, ver, strike, px, p, p0, pc, b, pm_bid, pm_ask, k_bid, k_ask) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        h, start, el, now, this.ver, strike, S.P, r.p, r.p0, pc, JSON.stringify(r.B.map(x => +x.toPrecision(7))), q.pm_bid ?? null, q.pm_ask ?? null, q.k_bid ?? null, q.k_ask ?? null);
      // the outcome job works from the windows table; the snapshot normally creates the row, this covers a missed one
      this.sql.exec("INSERT OR IGNORE INTO windows (h, start, end, strike_brti, origin) VALUES (?,?,?,?,'live')", h, start, start + L, strike);
    }
  }
  // the official result of a window: fill it in and add its calls to the totals, once
  onOutcome(h, start, up) {
    const calls = this.sql.exec('SELECT el, p, p0, pc, pm_bid, pm_ask, k_bid, k_ask FROM proj WHERE h = ? AND start = ? AND up IS NULL', h, start).toArray(); if (!calls.length) return;
    this.sql.exec('UPDATE proj SET up = ? WHERE h = ? AND start = ? AND up IS NULL', up, h, start); this.rec = null;
    const sum = new Map(), sq = x => (x - up) ** 2;
    for (const c of calls) {
      const left = H[h] / 60 - c.el, [hi] = LEFT[h].find(([a, b]) => left <= a && left >= b), said = Math.max(c.p, 1 - c.p); let bin = 0; while (bin < BINS.length - 2 && said >= BINS[bin + 1]) bin++;
      const m = marketMid(c), v = [1, said, (c.p >= 0.5) === (up === 1) ? 1 : 0, sq(c.p), sq(c.p0), sq(c.pc ?? c.p), m == null ? 0 : 1, m == null ? 0 : sq(c.p), m == null ? 0 : sq(m), m == null ? 0 : (m >= 0.5) === (up === 1) ? 1 : 0], k = hi + '|' + bin, a = sum.get(k);
      if (a) v.forEach((x, i) => { a[i] += x; }); else sum.set(k, v);
    }
    const cols = ['n', 'said', 'won', 'b', 'b0', 'bc', 'mn', 'mb1', 'mb', 'mside'];
    for (const [k, v] of sum) { const [hi, bin] = k.split('|').map(Number); this.sql.exec(`INSERT INTO proj_sum (h, hi, bin, ${cols.join(', ')}) VALUES (?,?,?,${cols.map(() => '?').join(',')}) ON CONFLICT(h, hi, bin) DO UPDATE SET ${cols.map(x => `${x} = ${x} + excluded.${x}`).join(', ')}`, h, hi, bin, ...v); }
  }

  // each minute: housekeeping
  onMinute(nowSec) {
    this.loadAltVol(nowSec);
    const keep = Math.floor(nowSec / 60) * 60 - (KEEP_MIN + 60) * 60; for (const m of this.mins.keys()) { if (m >= keep) break; this.mins.delete(m); }
    for (const v of VENUES) for (const m of this.cnt[v].keys()) { if (m >= nowSec - 1450 * 60) break; this.cnt[v].delete(m); }
    if (Math.floor(nowSec / 60) % 60 === 20) this.closeDays(nowSec);
  }
  // the same for a minute in which the socket dropped
  onFlush(venue, m, covered) { if (this.cnt[venue] && !covered) this.cnt[venue].delete(m); }

  // ---------------- trust ----------------
  closeDays(nowSec) {
    const today = Math.floor(nowSec / 86400), done = new Set(this.sql.exec('SELECT day FROM proj_day WHERE ver = ? AND live = 1', this.ver).toArray().map(r => r.day)); let added = 0;
    for (let d = today - 5; d < today; d++) {
      if (done.has(d) || nowSec < (d + 1) * 86400 + 1800) continue;
      const rows = []; let open = 0;
      for (const h of HORIZONS) for (const r of this.sql.exec('SELECT p0, b, up FROM proj WHERE h = ? AND ver = ? AND start >= ? AND start < ?', h, this.ver, d * 86400 - H[h], (d + 1) * 86400 - H[h]).toArray()) { if (r.up == null) open++; else rows.push({ h, p0: r.p0, B: JSON.parse(r.b), up: r.up }); }
      if (!rows.length || (open > 0 && nowSec < (d + 1) * 86400 + 4 * 3600)) continue;
      const s = daySums(rows); this.sql.exec('INSERT OR REPLACE INTO proj_day (ver, day, n, stat, live) VALUES (?,?,?,?,1)', this.ver, d, s.n, JSON.stringify({ H: s.H.map(x => +x.toPrecision(7)), g: s.g.map(x => +x.toPrecision(7)) })); added++;
    }
    if (added || Math.floor(nowSec / 3600) % 24 === 0) this.loadTrust(nowSec);
  }
  loadTrust(nowSec) {
    if (!this.sql.exec('SELECT count(*) n FROM proj_day WHERE ver = ? AND live = 0', this.ver).one().n)
      for (const [day, n, Hs, g] of MODEL.seed) this.sql.exec('INSERT OR IGNORE INTO proj_day (ver, day, n, stat, live) VALUES (?,?,?,?,0)', this.ver, day, n, JSON.stringify({ H: Hs, g }));
    const today = Math.floor(nowSec / 86400), rows = this.sql.exec('SELECT day, n, stat, live FROM proj_day WHERE ver = ? AND day >= ? AND day < ? ORDER BY day', this.ver, today - MODEL.trustDays, today).toArray();
    this.trust = trustFrom(rows.map(r => ({ n: r.n, ...JSON.parse(r.stat) }))); this.trustInfo = { days: rows.length, live: rows.filter(r => r.live).length };
  }

  // ---------------- API ----------------
  current() {
    const now = Date.now(), t = this.lastTick(), out = { now, t, ver: this.ver, trainedFrom: MODEL.trainedFrom, stale: !t || now / 1000 - t > 15, trust: this.weights().map(x => +x.toFixed(3)), trustNames: MODEL.trustNames, trustInfo: this.trustInfo, windows: {} };
    const S = t ? this.state(t) : null; if (!S || out.stale) return out;
    const r4 = x => +x.toFixed(4);
    out.px = S.P; out.move15 = +(S.P * S.sig * Math.sqrt(14.33)).toFixed(2);
    out.readings = { rsi: S.raw.rsi == null ? null : +(50 + 50 * S.raw.rsi).toFixed(1), streak: S.raw.streak, boll: S.raw.boll == null ? null : +S.raw.boll.toFixed(2), ema: S.raw.ema == null ? null : +S.raw.ema.toFixed(2), alt: S.raw.alt == null ? null : +S.raw.alt.toFixed(2), strength: +S.strength.toFixed(2), evening: S.evening, weekend: S.weekend };
    for (const h of HORIZONS) {
      const L = H[h], start = Math.floor(t / L) * L, win = { start, end: start + L, strike: this.strike(h, start, t) }, r = project(S, win, this.weights()), q = this.col.quoteAt(h, start);
      out.windows[h] = { ...win, left: win.end - t, ...(r ? { p: r4(r.p), p0: r4(r.p0), z: +r.z.toFixed(2), mid: round2(r.mid), lo: round2(r.lo), hi: round2(r.hi), locked: r.locked, parts: Object.fromEntries(Object.entries(r.parts).map(([k, v]) => [k, r4(v)])) } : {}), pm: [q.pm_bid, q.pm_ask], k: h === '15m' ? [q.k_bid, q.k_ask] : null, mkt: marketMid(q) };
    }
    return out;
  }

  // settled calls: said vs came true by time left and confidence, and squared error next to the market and btc-window's formula
  record() {
    if (this.rec) return this.rec;
    const all = this.sql.exec('SELECT * FROM proj_sum ORDER BY h, hi DESC, bin').toArray(), rows = [], score = [], r4 = x => +x.toFixed(4);
    for (const h of HORIZONS) for (const [hi, lo] of LEFT[h]) {
      const R = all.filter(r => r.h === h && r.hi === hi), t = k => R.reduce((a, r) => a + r[k], 0), n = t('n'), mn = t('mn'); if (!n) continue;
      for (const r of R) rows.push([h, hi, lo, BINS[r.bin], BINS[r.bin + 1], r.n, r4(r.said / r.n), r4(r.won / r.n)]);
      score.push({ h, hi, lo, n, side: r4(t('won') / n), b: r4(t('b') / n), b0: r4(t('b0') / n), bc: r4(t('bc') / n), mn, ...(mn ? { mb1: r4(t('mb1') / mn), mb: r4(t('mb') / mn), mside: r4(t('mside') / mn) } : {}) });
    }
    const first = this.sql.exec("SELECT min(start) t FROM proj WHERE h = '15m'").one().t;
    return this.rec = { since: first, columns: ['h', 'leftHi', 'leftLo', 'binLo', 'binHi', 'n', 'said', 'true'], rows, score };
  }

  // recent windows with the calls made in them
  recent(h, n) {
    const starts = this.sql.exec('SELECT DISTINCT start FROM proj WHERE h = ? ORDER BY start DESC LIMIT ?', h, n).toArray().map(r => r.start); if (!starts.length) return [];
    const by = new Map(starts.map(s => [s, { start: s, strike: null, up: null, calls: [] }]));
    for (const r of this.sql.exec('SELECT start, el, p, strike, up, pm_bid, pm_ask, k_bid, k_ask FROM proj WHERE h = ? AND start >= ? ORDER BY start, el', h, starts[starts.length - 1]).toArray()) { const w = by.get(r.start); w.strike = r.strike; w.up = r.up; const m = marketMid(r); w.calls.push([H[h] / 60 - r.el, +r.p.toFixed(3), m == null ? null : +m.toFixed(3)]); }
    return [...by.values()];
  }
}
