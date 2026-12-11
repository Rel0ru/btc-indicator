// L2-regularised logistic regression, refit on resolved windows only (walk-forward), one model per horizon and kind.
// The same code runs in the Durable Object (live) and in scripts/build.mjs (backfill replay).
// Training data is columnar (one Float32Array per feature, NaN = missing) so the Durable Object can stream rows out of
// SQLite without holding every parsed snapshot in its 128 MB.
import { BACKFILLABLE, PRICE_PATH } from './features.js';
import { logit } from './util.js';

const NOT_FEATURES = /^(spot_cb|spot|sig1m|z_brti_strike|_)/;
// per-venue duplicates of aggregated inputs: the live-only models use the aggregates (o_all_*) and one options chain
const SKIP = /^(o_(cb|okx|okxs|byb|bybs|krk|bfx|hl)_|v_okx_(front_h|iv_2nd|pcr_front)|v_byb_front_h)/;
// Primary models use only data the market's quotes do not contain (no BTC price path). The *_px variants add BTC's own
// price path (returns, volatility, last-minute drift vs the 60-s strike, BRTI vs strike) as a reference.
export const MODEL_KINDS = {
  // base: inputs that also exist in the backfill (funding/positioning history, premiums, related markets, clock)
  base: { test: n => BACKFILLABLE.test(n) && !PRICE_PATH.test(n), minRows: 300, origin: null },
  // full: adds live-only inputs (order books, options, streamed flow and liquidations, OKX/Bybit positioning, ladders)
  full: { test: n => !NOT_FEATURES.test(n) && !SKIP.test(n) && !PRICE_PATH.test(n), minRows: 400, origin: 'live' },
  base_px: { test: n => BACKFILLABLE.test(n), minRows: 300, origin: null },
  full_px: { test: n => !NOT_FEATURES.test(n) && !SKIP.test(n), minRows: 400, origin: 'live' },
  // mkt (headline): starts from the market's own price at the moment of issue as a logit offset and asks whether the
  // off-market inputs move the outcome beyond it. Live rows only, because only they have the market price at issue.
  // With no validated edge it returns the market price exactly.
  mkt: { test: n => !NOT_FEATURES.test(n) && !SKIP.test(n) && !PRICE_PATH.test(n), minRows: 150, origin: 'live', offset: true },
  // mkt_px (reference): the market price at issue plus BTC's price path only (returns, volatility, the last minute's
  // drift against the 60-s strike, BRTI vs strike, ETH/SOL returns, mid-window prices). Tests whether the market at
  // issue fully prices that path.
  mkt_px: { test: n => PRICE_PATH.test(n) && !NOT_FEATURES.test(n), minRows: 150, origin: 'live', offset: true },
  // mkt60 / mkt60_px (replay only): the same two on backfilled 15m windows, anchored to Kalshi's price 60 s after the
  // open (the earliest historical market price), with backfillable inputs
  mkt60: { test: n => BACKFILLABLE.test(n) && !PRICE_PATH.test(n), minRows: 300, origin: null, offset: true, replayOnly: true },
  mkt60_px: { test: n => BACKFILLABLE.test(n) && PRICE_PATH.test(n), minRows: 300, origin: null, offset: true, replayOnly: true },
};

// Confirmation of an anchored edge. The 2-SE validation gate is re-tested every hour on small blocks with the best of
// several penalties, so it will pass by chance eventually. After the first pass, the edge must also hold on calls
// issued later: calls = [{p, m, y}] are the model's settled calls issued after that pass in which it adjusted the
// market price. Confirmed once there are CONFIRM_N of them and their log-loss improvement over the market is at least
// two standard errors; provisional before that.
export const CONFIRM_N = 100;
export function gateStatus(calls) {
  const d = calls.map(c => { const ll = (q, y) => -(y ? Math.log(Math.min(Math.max(q, 1e-6), 1 - 1e-6)) : Math.log(Math.min(Math.max(1 - q, 1e-6), 1 - 1e-6))); return ll(c.m, c.y) - ll(c.p, c.y); });
  const n = d.length, edge = n ? d.reduce((a, x) => a + x, 0) / n : null;
  const se = n > 1 ? Math.sqrt(d.reduce((a, x) => a + (x - edge) ** 2, 0) / (n - 1) / n) : null;
  const status = n >= CONFIRM_N ? (edge > 2 * se ? 'confirmed' : edge <= 0 ? 'not holding' : 'provisional') : 'provisional';
  return { n, need: CONFIRM_N, edge, se, status };
}
export const MAX_DAYS = 120;                          // at a 45-day half-life, older rows weigh under 1/6
const LAMBDAS = [100000, 30000, 10000, 3000, 1000, 300, 100, 30];   // strongest first: each fit warm-starts the next
const HALF_LIFE_DAYS = 45;
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const sigm = z => 1 / (1 + Math.exp(-z));

// ---------- columnar training data ----------
// candidate feature names: numeric keys of recent snapshots that some model kind may use
export function candidateNames(recentFeats) {
  const s = new Set();
  for (const f of recentFeats) for (const [k, v] of Object.entries(f)) if (isNum(v) && Object.values(MODEL_KINDS).some(K => K.test(k))) s.add(k);
  return [...s].sort();
}
export function newData(names, n) {
  return { names, n: 0, cols: names.map(() => new Float32Array(n).fill(NaN)), y: new Uint8Array(n), start: new Float64Array(n), live: new Uint8Array(n), mkt: new Float32Array(n).fill(NaN) };
}
// rows must be added in ascending start order; mkt is the market's P(Up) at issue (or null)
export function addRow(D, start, up, live, feats, mkt = null) {
  const i = D.n++;
  D.start[i] = start; D.y[i] = up; D.live[i] = live ? 1 : 0; if (mkt != null && Number.isFinite(mkt)) D.mkt[i] = mkt;
  for (let j = 0; j < D.names.length; j++) { const v = feats[D.names[j]]; if (isNum(v)) D.cols[j][i] = v; }
}

// rows: [{start, up, origin, feats}] sorted by start (backfill replay and tests)
export function fitKind(rows, kind, nowSec) {
  const D = newData(candidateNames(rows.slice(-300).map(r => r.feats)), rows.length);
  for (const r of rows) addRow(D, r.start, r.up, r.origin === 'live', r.feats, r.mkt);
  return fitData(D, kind, nowSec);
}

export function fitData(D, kind, nowSec) {
  const K = MODEL_KINDS[kind], cutoff = nowSec - MAX_DAYS * 86400;
  const idx = []; for (let i = 0; i < D.n; i++) if ((!K.origin || D.live[i]) && D.start[i] >= cutoff && (!K.offset || D.mkt[i] === D.mkt[i])) idx.push(i);
  const n = idx.length;
  if (n < K.minRows) return null;
  // features present (finite) in >= 70 % of training rows and in >= 90 % of the latest 50 rows, and not constant
  // (Yahoo's 5-min futures bars reach back 60 days, so the oldest backfill rows lack them; missing values sit at the mean)
  const recent = idx.slice(-50), N = [], MU = [], SD = [], C = [];
  for (let j = 0; j < D.names.length; j++) {
    if (!K.test(D.names[j])) continue;
    const col = D.cols[j];
    let c = 0, s = 0, s2 = 0; for (const i of idx) { const v = col[i]; if (v === v) { c++; s += v; s2 += v * v; } }
    let c2 = 0; for (const i of recent) if (col[i] === col[i]) c2++;
    if (c < 0.7 * n || c2 < 0.9 * recent.length) continue;
    const m = s / c, sd = Math.sqrt(Math.max(s2 / c - m * m, 0));
    if (!(sd > 1e-9)) continue;
    N.push(D.names[j]); MU.push(m); SD.push(sd); C.push(col);
  }
  const d = N.length + 1, X = new Array(n), y = new Uint8Array(n), w = new Float64Array(n), off = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    const i = idx[r], x = new Float32Array(d); x[0] = 1;
    for (let j = 0; j < N.length; j++) { const v = C[j][i]; x[j + 1] = v === v ? Math.max(-5, Math.min(5, (v - MU[j]) / SD[j])) : 0; }
    X[r] = x; y[r] = D.y[i]; w[r] = Math.pow(0.5, (nowSec - D.start[i]) / 86400 / HALF_LIFE_DAYS);
    if (K.offset) off[r] = logit(D.mkt[i]);
  }
  // reference in validation: a flat 50 % for the plain models, the market's own price for the anchored ones
  const refLL = i => { const q = K.offset ? sigm(off[i]) : 0.5; return -(y[i] ? Math.log(q) : Math.log(1 - q)); };
  // choose lambda by forward-chaining validation over 5 consecutive blocks (fit on the past, score the next block)
  const cuts = [0.5, 0.625, 0.75, 0.875, 1].map(f => Math.floor(n * f));
  const cv = {}, diffs = {}, warm = [null, null, null, null];
  let refMean = 0; for (let i = cuts[0]; i < n; i++) refMean += refLL(i); refMean /= (n - cuts[0]);
  for (const lam of LAMBDAS) {
    const dd = [];
    for (let b = 0; b < 4; b++) {
      const beta = warm[b] = newton(X, y, w, cuts[b], lam, warm[b], off);
      for (let i = cuts[b]; i < cuts[b + 1]; i++) { const p = Math.min(Math.max(sigm(off[i] + dot(beta, X[i])), 1e-6), 1 - 1e-6); dd.push(-(y[i] ? Math.log(p) : Math.log(1 - p)) - refLL(i)); }
    }
    diffs[lam] = dd; cv[lam] = refMean + dd.reduce((a, x) => a + x, 0) / dd.length;
  }
  const mse = a => { const m = a.reduce((s, x) => s + x, 0) / a.length; return [m, Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1) / a.length)]; };
  let best = LAMBDAS[0]; for (const lam of LAMBDAS) if (cv[lam] < cv[best]) best = lam;
  // one-standard-error rule: the strongest penalty whose validation loss is within one SE of the best
  const [bm, bse] = mse(diffs[best]);
  let lambda = best; for (const lam of LAMBDAS) if (lam > lambda && mse(diffs[lam])[0] <= bm + bse) lambda = lam;
  // no edge: if even the best penalty does not beat the reference (flat 50 %, or the market) in validation, the model
  // returns the reference exactly
  const noEdge = bm >= 0;
  const beta = noEdge ? new Array(d).fill(0) : Array.from(newton(X, y, w, n, lambda, null, off));
  // beats: the validated improvement over the reference is at least two standard errors
  const beats = !noEdge && -bm > 2 * bse;
  // baseline log loss of a constant (training up-rate) on the same validation blocks, for reference
  let base = 0, bc = 0; for (let b = 0; b < 4; b++) { let up = 0; for (let i = 0; i < cuts[b]; i++) up += y[i]; const pr = Math.min(Math.max(up / cuts[b], 1e-6), 1 - 1e-6); for (let i = cuts[b]; i < cuts[b + 1]; i++) { base += -(y[i] ? Math.log(pr) : Math.log(1 - pr)); bc++; } }
  return { kind, offset: !!K.offset, names: N, mu: MU, sd: SD, beta, lambda, noEdge, beats, n, fittedAt: Math.floor(nowSec), firstStart: D.start[idx[0]], lastStart: D.start[idx[n - 1]], cvLL: cv[lambda], cvEdge: -bm, cvEdgeSE: bse, cvBaseLL: base / bc, cv };
}

function design(f, names, mu, sd) {
  const x = new Float64Array(names.length + 1); x[0] = 1;
  for (let j = 0; j < names.length; j++) { const v = f[names[j]]; x[j + 1] = isNum(v) ? Math.max(-5, Math.min(5, (v - mu[j]) / sd[j])) : 0; }
  return x;
}
const dot = (b, x) => { let s = 0; for (let j = 0; j < x.length; j++) s += b[j] * x[j]; return s; };

// Newton-Raphson on rows [0, m) for weighted logistic loss + lam/2 * ||beta||^2 (intercept included), from beta0
function newton(X, y, w, m, lam, beta0, off = null, iters = 25) {
  const d = X[0].length, beta = beta0 ? Float64Array.from(beta0) : new Float64Array(d);
  let wsum = 0; for (let i = 0; i < m; i++) wsum += w[i];
  const scale = m / wsum;                                              // weights normalised to mean 1
  const g = new Float64Array(d), Hm = new Float64Array(d * d);
  for (let it = 0; it < iters; it++) {
    g.fill(0); Hm.fill(0);
    for (let i = 0; i < m; i++) {
      const x = X[i], p = sigm((off ? off[i] : 0) + dot(beta, x)), wi = w[i] * scale, r = wi * (p - y[i]), q = wi * p * (1 - p);
      for (let a = 0; a < d; a++) { const xa = x[a]; if (xa === 0) continue; g[a] += r * xa; const qa = q * xa, row = a * d; for (let b = a; b < d; b++) Hm[row + b] += qa * x[b]; }
    }
    // the intercept is penalised too: a sample's up-rate (a trend) is not expected to persist, so it shrinks toward 50 %
    for (let a = 0; a < d; a++) { g[a] += lam * beta[a]; Hm[a * d + a] += lam; }
    for (let a = 0; a < d; a++) for (let b = 0; b < a; b++) Hm[a * d + b] = Hm[b * d + a];
    const step = solve(Hm, g, d);
    let mx = 0; for (let a = 0; a < d; a++) { beta[a] -= step[a]; mx = Math.max(mx, Math.abs(step[a])); }
    if (mx < 1e-6) break;
  }
  return beta;
}
function solve(A, b, n) {          // Cholesky (A is symmetric positive definite)
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
    let s = A[i * n + j]; for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
    L[i * n + j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j * n + j];
  }
  const z = new Float64Array(n); for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i * n + k] * z[k]; z[i] = s / L[i * n + i]; }
  const x = new Float64Array(n); for (let i = n - 1; i >= 0; i--) { let s = z[i]; for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]; x[i] = s / L[i * n + i]; }
  return x;
}

// mkt: the market's P(Up) at issue (required by anchored models)
export function predict(spec, feats, mkt = null) {
  if (spec.offset && !(mkt > 0 && mkt < 1)) return null;
  const x = design(feats, spec.names, spec.mu, spec.sd), z = (spec.offset ? logit(mkt) : 0) + dot(spec.beta, x);
  const miss = spec.names.filter(k => !isNum(feats[k])).length;
  const contrib = spec.names.map((k, j) => [k, spec.beta[j + 1] * x[j + 1]]).filter(c => Math.abs(c[1]) > 1e-4).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 8);
  // an anchored model with no validated edge returns the market price itself (logit/sigmoid round trips are clamped)
  const p = spec.offset && spec.noEdge ? mkt : sigm(z);
  return { p, info: { fittedAt: spec.fittedAt, n: spec.n, lambda: spec.lambda, noEdge: !!spec.noEdge, beats: !!spec.beats, cvEdge: spec.cvEdge, cvEdgeSE: spec.cvEdgeSE, mkt: spec.offset ? mkt : undefined, missing: miss, nFeat: spec.names.length, top: contrib.map(([k, v]) => [k, Math.round(v * 1e4) / 1e4]) } };
}

// every fitted model, plus the anchored ones: before they can be fitted they return the market price (marked unfitted)
export function predictAll(models, feats, mkt = null) {
  const out = {};
  for (const [kind, spec] of Object.entries(models || {})) { if (spec && spec.names && !(MODEL_KINDS[kind] || {}).replayOnly) { try { const r = predict(spec, feats, mkt); if (r) out[kind] = r; } catch (e) {} } }
  for (const k of ['mkt', 'mkt_px']) if (!out[k] && mkt > 0 && mkt < 1) out[k] = { p: mkt, info: { unfitted: true, noEdge: true, beats: false, mkt } };
  return out;
}
