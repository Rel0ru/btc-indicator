// Shared helpers: window naming, time zones, small math. Used by the Worker and by the backfill scripts.

export const H = { '5m': 300, '15m': 900, '1h': 3600 };
export const HORIZONS = Object.keys(H);
export const BTCW = 'https://btc-window.reloru.workers.dev';

const z2 = n => String(n).padStart(2, '0');
// Polymarket US slug: window start in UTC, e.g. cpc-btc-updown-15m-2026-12-10-2000z
export const pmSlug = (h, startSec) => {
  const d = new Date(startSec * 1000);
  return `cpc-btc-updown-${h}-${d.getUTCFullYear()}-${z2(d.getUTCMonth() + 1)}-${z2(d.getUTCDate())}-${z2(d.getUTCHours())}${z2(d.getUTCMinutes())}z`;
};

const ET_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
export const etParts = sec => Object.fromEntries(ET_FMT.formatToParts(new Date(sec * 1000)).map(x => [x.type, x.value]));
// Kalshi KXBTC15M ticker from the window's close time in US Eastern, e.g. KXBTC15M-26DEC101515-15
export const kTicker = closeSec => { const p = etParts(closeSec); return `KXBTC15M-${p.year}${p.month.toUpperCase()}${p.day}${p.hour}${p.minute}-${p.minute}`; };
// Kalshi KXBTCD hourly ladder event closing at closeSec (top of an ET hour), e.g. KXBTCD-26DEC1016
export const kxbtcdEvent = closeSec => { const p = etParts(closeSec); return `KXBTCD-${p.year}${p.month.toUpperCase()}${p.day}${p.hour}`; };

export const round2 = x => Math.round(x * 100) / 100;
export const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
export const std = a => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1)); };
export const num = x => { if (x == null || x === '') return null; const v = typeof x === 'object' ? +x.value : +x; return Number.isFinite(v) ? v : null; };
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
export const sleep = ms => new Promise(r => setTimeout(r, ms));
// standard normal CDF (Abramowitz-Stegun 7.1.26 via erf)
export function Phi(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

// Black-76 delta and gamma from forward F, strike K, implied vol iv (decimal), years to expiry tau
export function black76(F, K, iv, tau, cp) {
  if (!(F > 0 && K > 0 && iv > 0 && tau > 0)) return null;
  const sq = iv * Math.sqrt(tau), d1 = (Math.log(F / K) + 0.5 * iv * iv * tau) / sq;
  const nd1 = Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI);
  return { delta: cp === 'C' ? Phi(d1) : Phi(d1) - 1, gamma: nd1 / (F * sq) };
}

// The market's P(Up) from a quote row {pm_bid, pm_ask, k_bid, k_ask}: Polymarket mid, else Kalshi mid, each only when
// both sides exist and the spread is at most 10 points (a wider book is not a price)
export function marketMid(q) {
  if (!q) return null;
  const ok = (b, a) => b != null && a != null && a >= b && a - b <= 0.10 && a > 0 && b < 1;
  if (ok(q.pm_bid, q.pm_ask)) return (q.pm_bid + q.pm_ask) / 2;
  if (ok(q.k_bid, q.k_ask)) return (q.k_bid + q.k_ask) / 2;
  return null;
}
export const logit = p => { const q = Math.min(Math.max(p, 0.01), 0.99); return Math.log(q / (1 - q)); };

// Up/Down rule shared by Kalshi (greater_or_equal) and Polymarket US (tie goes Up): settle >= strike, both rounded to cents
export const upOf = (strike, settle) => strike == null || settle == null ? null : (round2(settle) >= round2(strike) ? 1 : 0);
