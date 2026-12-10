// L2-regularised logistic regression, refit on resolved windows only (walk-forward), one model per horizon and kind.
// The same code runs in the Durable Object (live) and in scripts/replay.mjs (backfill replay).
import { BACKFILLABLE } from './features.js';

export const MODEL_KINDS = {
  // base: features that also exist in the backfill (bars, funding history, positioning history, clock)
  base: { test: n => BACKFILLABLE.test(n), minRows: 300, origin: null },
  // full: every input, including live-only order books, options, streamed flow and related markets
  full: { test: n => !/^(spot_cb|spot|sig1m|z_brti_strike)$/.test(n), minRows: 400, origin: 'live' },
};
const LAMBDAS = [3, 10, 30, 100, 300, 1000, 3000];
const HALF_LIFE_DAYS = 45;
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const sigm = z => 1 / (1 + Math.exp(-z));

// rows: [{start, up, feats}] sorted by start. Returns spec or null.
export function fitKind(rows, kind, nowSec) {
  const K = MODEL_KINDS[kind];
  if (K.origin) rows = rows.filter(r => r.origin === K.origin);
  if (rows.length < K.minRows) return null;
  // features present (finite) in >= 70 % of training rows and in >= 90 % of the latest 50 rows, and not constant
  // (Yahoo's 5-min futures bars reach back 60 days, so the oldest backfill rows lack them; missing values sit at the mean)
  const recent = rows.slice(-50), names = [];
  const cand = new Set(); for (const r of rows.slice(-200)) for (const k of Object.keys(r.feats)) if (K.test(k)) cand.add(k);
  for (const k of [...cand].sort()) {
    let c = 0; for (const r of rows) if (isNum(r.feats[k])) c++;
    let c2 = 0; for (const r of recent) if (isNum(r.feats[k])) c2++;
    if (c >= 0.7 * rows.length && c2 >= 0.9 * recent.length) names.push(k);
  }
  const mu = [], sd = [];
  for (const k of names) { let s = 0, s2 = 0, n = 0; for (const r of rows) { const v = r.feats[k]; if (isNum(v)) { s += v; s2 += v * v; n++; } } const m = s / n; mu.push(m); sd.push(Math.sqrt(Math.max(s2 / n - m * m, 0))); }
  const keep = names.map((k, i) => sd[i] > 1e-12);
  const N = names.filter((k, i) => keep[i]), MU = mu.filter((x, i) => keep[i]), SD = sd.filter((x, i) => keep[i]);
  const X = rows.map(r => design(r.feats, N, MU, SD)), y = rows.map(r => r.up);
  const w = rows.map(r => Math.pow(0.5, (nowSec - r.start) / 86400 / HALF_LIFE_DAYS));
  // choose lambda by forward-chaining validation over 5 consecutive blocks
  const n = rows.length, cuts = [0.5, 0.625, 0.75, 0.875, 1].map(f => Math.floor(n * f));
  let best = LAMBDAS[LAMBDAS.length - 1], bestLL = Infinity; const cv = {};
  for (const lam of LAMBDAS) {
    let ll = 0, cnt = 0;
    for (let b = 0; b < 4; b++) {
      const beta = newton(X.slice(0, cuts[b]), y.slice(0, cuts[b]), w.slice(0, cuts[b]), lam);
      for (let i = cuts[b]; i < cuts[b + 1]; i++) { const p = Math.min(Math.max(sigm(dot(beta, X[i])), 1e-6), 1 - 1e-6); ll += -(y[i] ? Math.log(p) : Math.log(1 - p)); cnt++; }
    }
    cv[lam] = ll / cnt;
    if (ll / cnt < bestLL) { bestLL = ll / cnt; best = lam; }
  }
  const beta = newton(X, y, w, best);
  // baseline log loss of a constant (training up-rate) on the same validation blocks, for reference
  let base = 0, bc = 0; for (let b = 0; b < 4; b++) { const tr = y.slice(0, cuts[b]); const pr = Math.min(Math.max(tr.reduce((s, v) => s + v, 0) / tr.length, 1e-6), 1 - 1e-6); for (let i = cuts[b]; i < cuts[b + 1]; i++) { base += -(y[i] ? Math.log(pr) : Math.log(1 - pr)); bc++; } }
  return { kind, names: N, mu: MU, sd: SD, beta, lambda: best, n, fittedAt: Math.floor(nowSec), firstStart: rows[0].start, lastStart: rows[rows.length - 1].start, cvLL: bestLL, cvBaseLL: base / bc, cv };
}

function design(f, names, mu, sd) {
  const x = new Float64Array(names.length + 1); x[0] = 1;
  for (let j = 0; j < names.length; j++) { const v = f[names[j]]; x[j + 1] = isNum(v) ? Math.max(-5, Math.min(5, (v - mu[j]) / sd[j])) : 0; }
  return x;
}
const dot = (b, x) => { let s = 0; for (let j = 0; j < x.length; j++) s += b[j] * x[j]; return s; };

// Newton-Raphson for weighted logistic loss + lam/2 * ||beta[1:]||^2
function newton(X, y, w, lam, iters = 25) {
  const d = X[0].length, beta = new Float64Array(d);
  const wsum = w.reduce((s, v) => s + v, 0), scale = X.length / wsum;          // weights normalised to mean 1
  for (let it = 0; it < iters; it++) {
    const g = new Float64Array(d), Hm = new Float64Array(d * d);
    for (let i = 0; i < X.length; i++) {
      const x = X[i], p = sigm(dot(beta, x)), wi = w[i] * scale, r = wi * (p - y[i]), q = wi * p * (1 - p);
      for (let a = 0; a < d; a++) { g[a] += r * x[a]; const qa = q * x[a]; if (qa === 0) continue; for (let b = a; b < d; b++) Hm[a * d + b] += qa * x[b]; }
    }
    for (let a = 1; a < d; a++) { g[a] += lam * beta[a]; Hm[a * d + a] += lam; }
    Hm[0] += 1e-6;
    for (let a = 0; a < d; a++) for (let b = 0; b < a; b++) Hm[a * d + b] = Hm[b * d + a];
    const step = solve(Hm, g, d);
    let mx = 0; for (let a = 0; a < d; a++) { beta[a] -= step[a]; mx = Math.max(mx, Math.abs(step[a])); }
    if (mx < 1e-7) break;
  }
  return Array.from(beta);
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

export function predict(spec, feats) {
  const x = design(feats, spec.names, spec.mu, spec.sd), z = dot(spec.beta, x);
  const miss = spec.names.filter(k => !isNum(feats[k])).length;
  const contrib = spec.names.map((k, j) => [k, spec.beta[j + 1] * x[j + 1]]).filter(c => Math.abs(c[1]) > 1e-4).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 8);
  return { p: sigm(z), info: { fittedAt: spec.fittedAt, n: spec.n, lambda: spec.lambda, missing: miss, nFeat: spec.names.length, top: contrib.map(([k, v]) => [k, Math.round(v * 1e4) / 1e4]) } };
}

export function predictAll(models, feats) {
  const out = {};
  for (const [kind, spec] of Object.entries(models || {})) { if (spec && spec.names) { try { out[kind] = predict(spec, feats); } catch (e) {} } }
  return out;
}

export function refitAll(byH, nowSec) {
  const out = {};
  for (const [h, rows] of Object.entries(byH)) { out[h] = {}; for (const kind of Object.keys(MODEL_KINDS)) out[h][kind] = fitKind(rows, kind, nowSec); }
  return out;
}
