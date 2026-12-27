// The live projection: chance that a BTC up/down window settles Up, at any second inside the window.
// Fitted and tested in research/projection.py; this file evaluates the same formulas (scripts/check.mjs compares the two
// on a fixture). Weights are in projection-model.js. Pure functions: collector.js supplies the data.
//
//   range   how far price can still move before settlement -> chance of Up from the distance to the target
//   lean    reversal readings and the ETH/SOL lead shift that chance; weights depend on minutes left and distance
//   trust   how much of each lean counts, and the pull toward the 15-minute target, from the last 60 days of windows
import MODEL from './projection-model.js';
import { etParts, clamp } from './util.js';

export { MODEL };
const LN = Math.log;
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const sigm = z => 1 / (1 + Math.exp(-z));
const LEAN = ['rsi', 'ema', 'streak', 'boll'];
export const WINDOW_MIN = { '5m': 5, '15m': 15, '1h': 60 };
// minutes into the window at which every call is recorded and scored (same as CALLS in research/projection.py)
const each = n => Array.from({ length: n }, (_, i) => i);
export const CALLS = { '5m': each(5), '15m': each(15), '1h': [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 52, 54, 56, 57, 58, 59] };
export const OVERLAP = { '5m': 1 / 3, '15m': 1 / 6, '1h': 1 / 8 };          // calls inside one window overlap

// ---------- Student t ----------
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, s = 1.000000000190015; const t = x + 5.5 - (x + 0.5) * LN(x + 5.5);
  for (const k of c) s += k / ++y;
  return -t + LN(2.5066282746310005 * s / x);
}
function betaI(a, b, x) {                      // regularised incomplete beta (continued fraction)
  if (x <= 0) return 0; if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) return 1 - betaI(b, a, 1 - x);
  const f = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * LN(x) + b * LN(1 - x)), T = 1e-300;
  let c = 1, d = 1 - (a + b) * x / (a + 1); d = 1 / (Math.abs(d) < T ? T : d); let h = d;
  for (let m = 1; m < 200; m++) {
    let k = m * (b - m) * x / ((a + 2 * m - 1) * (a + 2 * m)); d = 1 / (1 + k * d || T); c = 1 + k / c || T; h *= d * c;
    k = -(a + m) * (a + b + m) * x / ((a + 2 * m) * (a + 2 * m + 1)); d = 1 / (1 + k * d || T); c = 1 + k / c || T; const e = d * c; h *= e;
    if (Math.abs(e - 1) < 1e-12) break;
  }
  return f * h / a;
}
export function tCdf(z, nu) { const q = 0.5 * betaI(nu / 2, 0.5, nu / (nu + z * z)); return z > 0 ? 1 - q : q; }
export function tInv(p, nu) { let lo = -60, hi = 60; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (tCdf(m, nu) < p) lo = m; else hi = m; } return (lo + hi) / 2; }

// ---------- time of day ----------
// minutes to add to UTC for New York time at second t
export function etOffset(t) { const p = etParts(t), d = (+p.hour * 60 + +p.minute - Math.floor(t / 60) % 1440 + 2160) % 1440 - 720; return d; }
const local = (t, off) => { const m = Math.floor(t / 60) + off, day = Math.floor(m / 1440), dow = (day + 3) % 7; return { mod: m - day * 1440, dow, weekend: dow >= 5 ? 1 : 0 }; };   // dow: Monday 0
// typical variance of every minute of the New York week: the shape of the day (weekday or weekend) times how busy the day
// around that hour of the week usually is
const weeks = new WeakMap();
function weekOf(M) {
  let w = weeks.get(M); if (w) return w; w = new Float64Array(10080);
  for (let i = 0; i < 10080; i++) { const h = Math.floor(i / 60), f = i / 60 - h; w[i] = M.profile[i >= 7200 ? 1 : 0][i % 1440] * Math.exp(LN(M.week[h]) * (1 - f) + LN(M.week[(h + 1) % 168]) * f); }
  weeks.set(M, w); return w;
}
// the same as a curve that can be integrated between any two seconds
function seasonCurve(t, M) {
  const off = etOffset(t), m0 = Math.floor(t / 60) - 1442, n = 1442 + 66, v = new Float64Array(n + 2), c = new Float64Array(n + 2), W = weekOf(M);
  for (let i = 1; i <= n + 1; i++) { const l = local((m0 + i) * 60, off); v[i] = W[l.dow * 1440 + l.mod]; c[i] = c[i - 1] + v[i]; }
  const at = s => { const x = s / 60 - m0, i = Math.floor(x); return c[i] + (x - i) * v[i + 1]; };
  return { off, sum: (a, b) => at(b) - at(a), last: end => v[Math.round(end / 60) - m0] };
}

// linear interpolation in log(minutes left), flat outside the nodes
function place(nodes, tau) {
  const l = LN(clamp(tau, nodes[0], nodes[nodes.length - 1])); let i = 0; while (i < nodes.length - 2 && l > LN(nodes[i + 1])) i++;
  return [i, (l - LN(nodes[i])) / (LN(nodes[i + 1]) - LN(nodes[i]))];
}
const lerp = (a, [i, f]) => a[i] * (1 - f) + a[i + 1] * f;
function pullHats(tau, k) {                   // piecewise-linear in minutes left; zero from the last knot on
  const w = [0, 0, 0, 0], x = Math.max(tau, k[0]); if (x >= k[4]) return w;
  let i = 0; while (x > k[i + 1]) i++; const f = (x - k[i]) / (k[i + 1] - k[i]); w[i] = 1 - f; if (i < 3) w[i + 1] = f; return w;
}
// the pull is strongest `peak` expected moves from the 15-minute target and gone beyond about three
const pullShape = (z, peak) => { const x = z / peak; return x * Math.exp((1 - x * x) / 2); };
function finalWidth(left, tab) {
  if (left >= tab[0][0]) return tab[0][1];
  for (let i = 1; i < tab.length; i++) if (left >= tab[i][0]) { const [a, x] = tab[i], [b, y] = tab[i - 1]; return x + (y - x) * (left - a) / (b - a); }
  return tab[tab.length - 1][1];
}

// ---------- everything that does not depend on the window ----------
// src: t           stamp (s) of the latest index tick
//      px(s)       index at second s, or null
//      rv(k)       mean over the last k minutes of each minute's sum of squared 5-s log returns
//      avg(e)      settlement average ending at e: mean of the 60 ticks stamped [e-60, e)
//      activity(k, past)   trading activity over k minutes against its 24-h norm, on the training scale, or null
//      alt()       [{r, s}] last-minute log return and per-minute volatility of ETH and SOL
export function readState(src, M = MODEL) {
  const t = src.t, P = src.px(t); if (!(P > 0)) return null;
  const lp = LN(P), curve = seasonCurve(t, M), past = k => curve.sum(t - 60 * k, t) / k;
  const back = s => { const v = src.px(t - s); return v > 0 ? LN(v) : null; };
  const LV = {}; let q = 0, wq = 0, wAll = 0;
  for (const k of M.vol) { const v = src.rv(k); LV[k] = v > 0 ? 0.5 * LN(Math.max(v, 1e-13)) - 0.5 * LN(past(k)) : null; }
  for (const [k, w] of M.blend) { wAll += w; if (LV[k] != null) { q += w * LV[k]; wq += w; } }
  if (!wq) return null;
  q *= wAll / wq;                              // a missing long lookback (fresh install) is filled by the others
  const fill = q / wAll, sig = Math.exp(q + M.level) * Math.sqrt(past(60));
  const move = M.moves.map(k => { const b = back(60 * k); return b == null ? 0 : LN(1 + ((lp - b) / (sig * Math.sqrt(k))) ** 2); });
  const act = M.act.map(k => { const a = src.activity(k, past(k)); return isNum(a) ? a : 0; });
  const row = [1, ...M.vol.map(k => LV[k] ?? fill), ...move, ...act];

  const raw = {};
  { let u = 0, d = 0, a = back(300 * 100), n = 0;       // Wilder RSI 14 on 5-minute candles that end now
    for (let j = 99; j >= 0; j--) { const b = back(300 * j); if (b == null) continue; if (a != null) { const c = b - a; u += (Math.max(c, 0) - u) / 14; d += (Math.max(-c, 0) - d) / 14; n++; } a = b; }
    raw.rsi = n >= 40 && u + d > 0 ? (u - d) / (u + d) : null; }
  { let e9 = null, e21 = null, n = 0;                   // EMA 9 and 21 on 15-minute candles that end now
    for (let j = 110; j >= 0; j--) { const b = back(900 * j); if (b == null) continue; if (e9 == null) e9 = e21 = b; else { e9 += (b - e9) * 2 / 10; e21 += (b - e21) * 2 / 22; } n++; }
    raw.ema = n >= 60 ? (e9 - e21) / (sig * Math.sqrt(315)) : null; }
  { const w = []; for (let j = 0; j < 20; j++) { const b = back(60 * j); if (b != null) w.push(b); }   // Bollinger 20, 1-minute candles
    if (w.length >= 18) { const m = w.reduce((s, x) => s + x, 0) / w.length, sd = Math.sqrt(w.reduce((s, x) => s + (x - m) ** 2, 0) / w.length); raw.boll = clamp((lp - m) / (2 * Math.max(sd, 1e-8)), -3, 3); } else raw.boll = null; }
  { const q0 = Math.floor(t / 900) * 900; let run = 0;   // run of same-direction 15-minute results, newest first
    for (let j = 0; j < 6; j++) { const a = src.avg(q0 - 900 * j), b = src.avg(q0 - 900 * (j + 1)); if (a == null || b == null) break; const s = a >= b ? 1 : -1; if (run && s * run < 0) break; run += s; }
    raw.streak = run || null; }
  { const b = back(60), z = b == null ? null : (lp - b) / sig, ds = z == null ? [] : (src.alt() || []).filter(a => a && isNum(a.r) && a.s > 0).map(a => clamp(a.r / a.s - z, -6, 6));
    raw.alt = ds.length ? ds.reduce((s, x) => s + x, 0) / ds.length : null; }
  const x = {}; for (const k of [...LEAN, 'alt']) { const [hi, sd] = M.stats[k]; x[k] = isNum(raw[k]) ? clamp(raw[k], -hi, hi) / sd : 0; }
  const l = local(t, curve.off), rising = LV[5] != null && LV[60] != null ? clamp(LV[5] - LV[60], -1, 1) : 0;
  const strength = 1 + 0.3 * (l.mod >= 960 ? 1 : 0) + 0.45 * l.weekend + 0.45 * rising;
  return { t, P, lp, sig, LV, row, raw, x, strength, evening: l.mod >= 960, weekend: !!l.weekend, curve, avg: src.avg, px: src.px, volMin: sig };
}

const SQ59 = Math.sqrt(59 * 60 * 119 / 6);
// size of one expected move until `end` (log price) and the tail parameter
function expectedMove(S, end, M) {
  const left = end - S.t, tau = Math.max(left / 60, 1), at = place(M.nodes, tau);
  const k = S.weekend ? 1 : 0, dot = i => M.range[i].reduce((a, w, j) => a + w * S.row[j], M.shift[i][k]), e = dot(at[0]) * (1 - at[1]) + dot(at[0] + 1) * at[1];
  const ahead = (left > 60 ? S.curve.sum(S.t, end - 60) : 0) + S.curve.last(end) / 3;
  return { s: Math.sqrt(ahead) * Math.exp(e), nu: M.nu[at[0]][k] * (1 - at[1]) + M.nu[at[0] + 1][k] * at[1] };
}

// ---------- one window ----------
// win: {start, end, strike}; theta: trust weights. Returns null when the target is unknown or the window is over.
export function project(S, win, theta, M = MODEL) {
  if (!S || !(win.strike > 0) || win.end <= S.t) return null;
  const left = win.end - S.t;
  const tau = Math.max(left / 60, 1); let { s, nu } = expectedMove(S, win.end, M), mid = S.P, locked = 0, done = null;
  if (left < 60) {                             // the settlement average is being locked in, second by second
    let sum = 0, last = null; for (let e = win.end - 60; e <= S.t; e++) { const v = S.px(e); if (v != null) last = v; if (last != null) { sum += last; locked++; } }
    const rem = 60 - locked; mid = (sum + S.P * rem) / 60;
    if (rem <= 0) done = mid >= win.strike - 0.005 ? 1 : 0;
    s *= Math.max(Math.sqrt(rem * (rem + 1) * (2 * rem + 1) / 6), 1e-3) / SQ59 * finalWidth(left, M.final);
  }
  const z = LN(mid / win.strike) / s, p0 = done != null ? (done ? 1 - 1e-5 : 1e-5) : clamp(tCdf(z, nu), 1e-5, 1 - 1e-5), l0 = LN(p0 / (1 - p0));
  const at = place(M.knots, tau), far = Math.min(z * z, 4), late = clamp(6 - tau, 0, 1);
  const part = {}; let lean = 0;
  LEAN.forEach((k, j) => { const v = S.x[k] * S.strength * (lerp(M.lean[j], at) + lerp(M.lean[LEAN.length + j], at) * far); part[k] = v; lean += v; });
  const alt = S.x.alt * lerp(M.lean[2 * LEAN.length], at);
  const B = [lean * (1 - late), lean * late, alt, 0, 0, 0, 0, l0];
  if (win.end % 900 === 0 && tau < M.pull[4]) {          // the pull is toward the target of the 15-minute window ending now
    const K = win.end - win.start === 900 ? win.strike : S.avg(win.end - 900);
    if (K > 0) { const g = -pullShape(LN(mid / K) / s, M.pullPeak); pullHats(tau, M.pull).forEach((h, j) => { B[3 + j] = g * h; }); }
  }
  let l = l0; for (let j = 0; j < 8; j++) l += B[j] * theta[j];
  const p = done != null ? p0 : sigm(l), trust = theta[0] * (1 - late) + theta[1] * late, slope = p0 * (1 - p0);
  const parts = { ...Object.fromEntries(LEAN.map(k => [k, part[k] * trust])), alt: alt * theta[2], pull: B[3] * theta[3] + B[4] * theta[4] + B[5] * theta[5] + B[6] * theta[6], calibration: l0 * theta[7] };
  // points of chance each input adds or takes, scaled so that they sum to the total shift
  const tot = Object.values(parts).reduce((a, v) => a + v, 0), k = Math.abs(tot) > 1e-6 ? (p - p0) / tot : slope;
  for (const n in parts) parts[n] *= k;
  const w = tInv(0.9, nu) * s;
  return { p, p0, z, s, nu, left, locked, mid, lo: mid * Math.exp(-w), hi: mid * Math.exp(w), B, parts };
}

// ---------- trust weights ----------
function solve(A, b) {                         // Gaussian elimination with partial pivoting
  const n = b.length, m = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(m[r][i]) > Math.abs(m[p][i])) p = r; [m[i], m[p]] = [m[p], m[i]];
    for (let r = i + 1; r < n; r++) { const f = m[r][i] / m[i][i]; for (let c = i; c <= n; c++) m[r][c] -= f * m[i][c]; }
  }
  const x = new Array(n); for (let i = n - 1; i >= 0; i--) { let s = m[i][n]; for (let c = i + 1; c < n; c++) s -= m[i][c] * x[c]; x[i] = s / m[i][i]; } return x;
}
// one day's evidence from settled calls: [{h, p0, B, up}] -> {n, H (upper triangle), g}
export function daySums(calls) {
  const H = new Array(36).fill(0), g = new Array(8).fill(0);
  for (const c of calls) { const f = OVERLAP[c.h], w = f * c.p0 * (1 - c.p0), e = f * (c.up - c.p0); let q = 0; for (let i = 0; i < 8; i++) { g[i] += c.B[i] * e; for (let j = i; j < 8; j++) H[q++] += w * c.B[i] * c.B[j]; } }
  return { n: calls.length, H, g };
}
// trust weights from the days' evidence and the prior
export function trustFrom(days, M = MODEL) {
  const A = M.priorSd.map((s, i) => M.priorSd.map((_, j) => (i === j ? 1 / s ** 2 : 0))), b = M.prior.map((m, i) => m / M.priorSd[i] ** 2);
  for (const d of days) { let q = 0; for (let i = 0; i < 8; i++) { b[i] += d.g[i]; for (let j = i; j < 8; j++) { A[i][j] += d.H[q]; if (i !== j) A[j][i] += d.H[q]; q++; } } }
  return solve(A, b);
}

// ---------- the formula btc-window shows, for comparison ----------
// normal distribution; volatility per sqrt(second) = largest of the sds of 1-, 15- and 60-s changes over the last hour
export function classic(px, t, win) {
  const v = []; for (let s = t - 3600; s <= t; s++) { const x = px(s); if (x != null) v.push(x); } if (v.length < 1800) return null;
  let sig = 0; for (const k of [1, 15, 60]) { const r = []; for (let i = k; i < v.length; i += k) r.push(v[i] - v[i - k]); const m = r.reduce((a, x) => a + x, 0) / r.length; sig = Math.max(sig, Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1) / k)); }
  const left = win.end - t; let mid = v[v.length - 1], sd = sig * Math.sqrt(Math.max(left - 40, 1));
  if (left <= 60) { let sum = 0, n = 0; for (let e = win.end - 60; e <= t; e++) { sum += px(e) ?? mid; n++; } mid = (sum + mid * (60 - n)) / 60; sd = sig * left ** 1.5 / (60 * Math.sqrt(3)); }
  const z = (mid - win.strike) / Math.max(sd, 1e-6), u = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * u - 1.453152027) * u) + 1.421413741) * u - 0.284496736) * u + 0.254829592) * u * Math.exp(-z * z / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
