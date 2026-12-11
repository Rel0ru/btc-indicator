// Feature computation from one snapshot's raw responses. Pure functions: the Worker runs them live at each open and
// the backfill scripts run them on historical bars shaped the same way, so both sides share one definition.
import { mean, std, num, etParts, black76 } from './util.js';

const LN = Math.log;
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const bps = (a, b) => isNum(a) && isNum(b) && b !== 0 ? (a / b - 1) * 1e4 : null;
const tryf = f => { try { const v = f(); return isNum(v) ? v : null; } catch (e) { return null; } };
const safe = (f, d) => { try { const v = f(); return v ?? d; } catch (e) { return d; } };

// ---------- candle normalizers: ascending [{t: open sec, o, h, l, c, v}] ----------
export const bars = {
  coinbase: d => Array.isArray(d) ? d.map(x => ({ t: +x[0], l: +x[1], h: +x[2], o: +x[3], c: +x[4], v: +x[5] })).reverse() : [],
  okx: d => (d && d.data || []).map(x => ({ t: +x[0] / 1000, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: x.length > 6 ? +x[5] : null })).reverse(),
  bybit: d => (d && d.result && d.result.list || []).map(x => ({ t: +x[0] / 1000, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] })).reverse(),
  bitfinex: d => Array.isArray(d) ? d.map(x => ({ t: +x[0] / 1000, o: +x[1], c: +x[2], h: +x[3], l: +x[4], v: +x[5] })).reverse() : [],
  kraken: d => { const r = d && d.result; if (!r) return []; const k = Object.keys(r).find(x => x !== 'last'); return (r[k] || []).map(x => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[6] })); },
  upbit: d => Array.isArray(d) ? d.map(x => ({ t: Date.parse(x.candle_date_time_utc + 'Z') / 1000, o: +x.opening_price, h: +x.high_price, l: +x.low_price, c: +x.trade_price, v: +x.candle_acc_trade_volume })).reverse() : [],
  hyperliquid: d => Array.isArray(d) ? d.map(x => ({ t: +x.t / 1000, o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +x.v })) : [],
  deribitVol: d => { const r = d && (d.result ? d.result.data : d.data || d); return Array.isArray(r) ? r.map(x => ({ t: +x[0] / 1000, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: null })) : []; },
  yahoo: d => { const r = d && d.chart && d.chart.result && d.chart.result[0]; if (!r || !r.timestamp) return []; const q = r.indicators.quote[0]; return r.timestamp.map((t, i) => ({ t, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] })).filter(b => isNum(b.c)); },
};
// keep bars that closed by T (bar [t, t+60) closed when t + 60 <= T), dedupe by minute
export function closed(bs, T) {
  const m = new Map(); for (const b of bs) if (isNum(b.t) && isNum(b.c) && b.t + 60 <= T) m.set(Math.floor(b.t / 60) * 60, { ...b, t: Math.floor(b.t / 60) * 60 }); return [...m.values()].sort((a, b) => a.t - b.t);
}
const closeAt = (bs, t) => { let lo = 0, hi = bs.length - 1, best = null; while (lo <= hi) { const mid = (lo + hi) >> 1; if (bs[mid].t <= t) { best = bs[mid]; lo = mid + 1; } else hi = mid - 1; } return best && t - best.t <= 300 ? best.c : null; };
// value of a series at the last bar closing by time x (bar open <= x - 60)
const lastBy = (bs, x) => closeAt(bs, x - 60);

// ---------- order books: {bids: [[p, qBTC]], asks} ----------
export const books = {
  coinbase: d => d && d.bids ? { bids: d.bids.map(x => [+x[0], +x[1]]), asks: d.asks.map(x => [+x[0], +x[1]]) } : null,
  okx: (d, ct = 1) => { const b = d && d.data && d.data[0]; return b ? { bids: b.bids.map(x => [+x[0], +x[1] * ct]), asks: b.asks.map(x => [+x[0], +x[1] * ct]) } : null; },
  bybit: d => { const r = d && d.result; return r && r.b ? { bids: r.b.map(x => [+x[0], +x[1]]), asks: r.a.map(x => [+x[0], +x[1]]) } : null; },
  kraken: d => { const r = d && d.result; if (!r) return null; const k = Object.keys(r)[0]; return r[k] ? { bids: r[k].bids.map(x => [+x[0], +x[1]]), asks: r[k].asks.map(x => [+x[0], +x[1]]) } : null; },
  bitfinex: d => Array.isArray(d) && d.length ? { bids: d.filter(x => x[2] > 0).map(x => [+x[0], +x[2]]), asks: d.filter(x => x[2] < 0).map(x => [+x[0], -x[2]]) } : null,
  hyperliquid: d => d && d.levels ? { bids: d.levels[0].map(x => [+x.px, +x.sz]), asks: d.levels[1].map(x => [+x.px, +x.sz]) } : null,
};
function bookFeats(b) {
  if (!b || !b.bids.length || !b.asks.length) return null;
  const bb = Math.max(...b.bids.map(x => x[0])), ba = Math.min(...b.asks.map(x => x[0])), mid = (bb + ba) / 2;
  const depth = x => { let B = 0, A = 0; for (const [p, q] of b.bids) if (p >= mid * (1 - x / 1e4)) B += q * p; for (const [p, q] of b.asks) if (p <= mid * (1 + x / 1e4)) A += q * p; return [B, A]; };
  const out = { mid, spread: (ba - bb) / mid * 1e4 };
  for (const x of [5, 10, 25, 50, 100]) { const [B, A] = depth(x); out['imb' + x] = B + A > 0 ? (B - A) / (B + A) : null; out['dep' + x] = B + A; }
  // reach: how far (bps) each book reaches; a short book means the level-count cap was hit before the band
  out.reach = Math.min(mid - Math.min(...b.bids.map(x => x[0])), Math.max(...b.asks.map(x => x[0])) - mid) / mid * 1e4;
  return out;
}

// ---------- options ----------
const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
function parseOpt(sym) {     // Bybit BTC-11DEC26-47000-C[-USDT] or OKX BTC-USD-261211-47000-C -> {exp sec (08:00 UTC), K, cp}
  let m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+)-([CP])/.exec(sym);
  if (m) return { exp: Date.UTC(2000 + +m[3], MON[m[2]], +m[1], 8) / 1000, K: +m[4], cp: m[5] };
  m = /^BTC-USD-(\d{2})(\d{2})(\d{2})-(\d+)-([CP])/.exec(sym);
  if (m) return { exp: Date.UTC(2000 + +m[1], +m[2] - 1, +m[3], 8) / 1000, K: +m[4], cp: m[5] };
  return null;
}
function parseFut(sym) { const m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})$/.exec(sym); return m ? Date.UTC(2000 + +m[3], MON[m[2]], +m[1], 8) / 1000 : null; }
// rows: [{exp, K, cp, iv, delta, gamma, oi, F}] -> features for the front expiry (>= 4 h away) and the whole chain
function optFeats(rows, T, S) {
  rows = rows.filter(r => r && isNum(r.iv) && r.iv > 0 && r.exp > T);
  if (!rows.length) return null;
  const exps = [...new Set(rows.map(r => r.exp))].sort((a, b) => a - b);
  const front = exps.find(e => e - T >= 4 * 3600), second = exps.find(e => e > (front || 0) && e - T >= 24 * 3600);
  const atm = e => { const rs = rows.filter(r => r.exp === e); if (!rs.length) return null; const F = rs.find(r => isNum(r.F))?.F || S; let best = null; for (const r of rs) if (!best || Math.abs(r.K - F) < Math.abs(best.K - F)) best = r; const pair = rs.filter(r => r.K === best.K); return mean(pair.map(r => r.iv)); };
  const rr = e => { const rs = rows.filter(r => r.exp === e && isNum(r.delta)); const c = rs.filter(r => r.cp === 'C').sort((a, b) => Math.abs(a.delta - 0.25) - Math.abs(b.delta - 0.25))[0]; const p = rs.filter(r => r.cp === 'P').sort((a, b) => Math.abs(a.delta + 0.25) - Math.abs(b.delta + 0.25))[0]; return c && p && Math.abs(c.delta - 0.25) < 0.1 && Math.abs(p.delta + 0.25) < 0.1 ? c.iv - p.iv : null; };
  const out = { iv_front: front ? atm(front) : null, iv_2nd: second ? atm(second) : null, rr25: front ? rr(front) : null, front_h: front ? (front - T) / 3600 : null };
  const withOi = rows.filter(r => isNum(r.oi));
  if (withOi.length) {
    const C = withOi.filter(r => r.cp === 'C').reduce((s, r) => s + r.oi, 0), P = withOi.filter(r => r.cp === 'P').reduce((s, r) => s + r.oi, 0);
    out.pcr = C > 0 ? P / C : null;
    const fr = withOi.filter(r => r.exp === front);
    const Cf = fr.filter(r => r.cp === 'C').reduce((s, r) => s + r.oi, 0), Pf = fr.filter(r => r.cp === 'P').reduce((s, r) => s + r.oi, 0);
    out.pcr_front = Cf > 0 ? Pf / Cf : null;
    // dealer gamma proxy: calls +, puts -, USD per 1% move
    const g = withOi.filter(r => isNum(r.gamma)).reduce((s, r) => s + (r.cp === 'C' ? 1 : -1) * r.gamma * r.oi * S * S * 0.01, 0);
    out.gex = g;
    if (fr.length) {          // max pain for the front expiry, relative to spot
      const Ks = [...new Set(fr.map(r => r.K))];
      let best = null, bestV = Infinity;
      for (const k of Ks) { let v = 0; for (const r of fr) v += r.oi * (r.cp === 'C' ? Math.max(0, k - r.K) : Math.max(0, r.K - k)); if (v < bestV) { bestV = v; best = k; } }
      out.maxpain_bps = bps(best, S);
    }
  }
  return out;
}

// ---------- returns helpers ----------
const logret = (bs, T, k) => { const a = lastBy(bs, T), b = lastBy(bs, T - k * 60); return isNum(a) && isNum(b) && b > 0 ? LN(a / b) : null; };
function sigma1m(bs, T, n = 240) {
  const w = bs.filter(b => b.t + 60 <= T && b.t >= T - (n + 1) * 60);
  const r = []; for (let i = 1; i < w.length; i++) if (w[i].t - w[i - 1].t === 60) r.push(LN(w[i].c / w[i - 1].c));
  return r.length >= n / 2 ? std(r) : null;
}
const zret = (bs, T, k, sig) => { const r = logret(bs, T, k); return isNum(r) && isNum(sig) && sig > 0 ? r / (sig * Math.sqrt(k)) : null; };

// ---------- clock ----------
export function clockFeats(T) {
  const d = new Date(T * 1000), hod = d.getUTCHours() + d.getUTCMinutes() / 60, dow = d.getUTCDay();
  const et = etParts(T), etH = +et.hour + +et.minute / 60, wkday = !['Sat', 'Sun'].includes(et.weekday);
  const nextFund = (Math.floor(T / 28800) + 1) * 28800;
  return {
    c_hod_sin: Math.sin(2 * Math.PI * hod / 24), c_hod_cos: Math.cos(2 * Math.PI * hod / 24),
    c_wkend: dow === 0 || dow === 6 ? 1 : 0,
    c_us_cash: wkday && etH >= 9.5 && etH < 16 ? 1 : 0,
    c_us_open30: wkday && etH >= 9.5 && etH < 10 ? 1 : 0,
    c_fund_min: (nextFund - T) / 480 / 60,
    c_min_in_hour: d.getUTCMinutes() / 60,
  };
}

// ---------- the feature vector ----------
// raw: { name: parsed JSON }, ctx: { brti: [[tMs, v]], flow: [{m, venue, tb, ts, liq_l, liq_s, up}], pmq: {slug: bbo}, horizonMids }
export function computeFeatures(T, raw, ctx = {}) {
  const f = { ...clockFeats(T) };
  const g = k => raw[k];
  // ctx.bars (backfill): pre-normalised bar arrays by source name, used instead of parsing raw responses
  const B = (key, norm) => ctx.bars && ctx.bars[key] ? ctx.bars[key] : norm(g(key));
  // BTC bars: OKX BTC-USDT spot (real-time; Coinbase REST bars lag). Coinbase closes: trade stream live, REST in backfill.
  // spot bars; if that request failed, swap bars (the basis is near-constant over hours, so returns match)
  let btc = closed(B('okx_c_spot', bars.okx), T);
  if (btc.length < 120) btc = closed(B('okx_c_swap', bars.okx), T);
  // live without stream bars: no Coinbase closes at all (the REST bars for the last minutes are stale placeholders)
  const cb = closed(ctx.live ? (ctx.cbBars || []) : B('cb_btc', bars.coinbase), T);
  const usdt = closed(ctx.live && ctx.usdtBars && ctx.usdtBars.length ? ctx.usdtBars : B('cb_usdt', bars.coinbase), T);
  let usd = lastBy(usdt, T - 300);                                     // USDT/USD as of 5 min before the open (REST lag-safe)
  if (!isNum(usd)) usd = tryf(() => { const r = g('krk_usdt').result; return +r[Object.keys(r)[0]].c[0]; });
  const sig = sigma1m(btc, T);
  const S = isNum(lastBy(btc, T)) && isNum(usd) ? lastBy(btc, T) * usd : lastBy(btc, T);
  f.b_lsig = isNum(sig) ? LN(sig) : null;
  for (const k of [1, 5, 15, 60, 240]) f['b_r' + k + 'z'] = zret(btc, T, k, sig);
  f.b_vr30 = tryf(() => LN(sigma1m(btc, T, 30) / sig));
  f.b_vol5 = tryf(() => { const w = btc.filter(b => b.t >= T - 240 * 60); const v5 = w.slice(-5).reduce((s, b) => s + b.v, 0); return LN(v5 / (w.reduce((s, b) => s + b.v, 0) / w.length * 5)); });
  f.b_rng60 = tryf(() => { const w = btc.filter(b => b.t >= T - 60 * 60); const hi = Math.max(...w.map(b => b.h)), lo = Math.min(...w.map(b => b.l)); return hi > lo ? (w[w.length - 1].c - lo) / (hi - lo) - 0.5 : null; });
  // settlement mechanics proxy: last close vs the last bar's typical price (the strike is a 60-s average)
  f.b_mech = tryf(() => { const b = btc[btc.length - 1]; return b.t === T - 60 ? (b.c - (b.o + b.h + b.l + b.c) / 4) / (b.c * sig) : null; });
  f.b_since_h = tryf(() => { const h0 = Math.floor(T / 3600) * 3600; const k = (T - h0) / 60; return k === 0 ? 0 : zret(btc, T, k, sig); });

  // related assets
  const eth = closed(B('okx_c_eth', bars.okx), T), sol = closed(B('okx_c_sol', bars.okx), T);
  const se = sigma1m(eth, T), ss = sigma1m(sol, T);
  for (const k of [5, 15, 60]) { f['x_eth_r' + k + 'z'] = zret(eth, T, k, se); f['x_sol_r' + k + 'z'] = zret(sol, T, k, ss); }
  f.x_ethbtc_r60 = isNum(f.x_eth_r60z) && isNum(f.b_r60z) ? f.x_eth_r60z - f.b_r60z : null;
  // Yahoo futures bars are ~10 min delayed: use returns ending 15 min before the open, live and in backfill alike
  for (const [nm, key] of [['nq', 'yf_nq'], ['es', 'yf_es'], ['dxy', 'yf_dxy']]) {
    const A = T - 900, bs = closed(B(key, bars.yahoo), A), last = bs[bs.length - 1];
    if (!last || A - last.t > 4 * 86400) continue;                    // no data at all (not merely closed): leave missing
    const live = A - last.t <= 6 * 60;
    f['x_' + nm + '_on'] = live ? 1 : 0;
    for (const k of [15, 60]) { const r = live ? logret(bs, A, k) : null; f['x_' + nm + '_r' + k] = live ? (isNum(r) ? r * 1e4 : null) : 0; }
  }

  // cross-exchange premiums (bps vs Coinbase BTC-USD, last closed bar), and their change over 60 min
  const prem = (bs, fx) => x => { const a = lastBy(bs, x), c = lastBy(cb, x), u = fx ? lastBy(usdt, x - 300) : 1; return isNum(a) && isNum(c) && isNum(u) ? bps(a * u, c) : null; };
  const series = {
    bfx: prem(closed(B('bfx_c', bars.bitfinex), T), false),
    okxusdt: prem(btc, true),
    krk: prem(closed(B('krk_c', bars.kraken), T), false),
    byb: prem(closed(B('byb_c', bars.bybit), T), true),
    hl: prem(closed(B('hl_c', bars.hyperliquid), T), true),
  };
  const upb = closed(B('upb_btc', bars.upbit), T), upu = closed(B('upb_usdt', bars.upbit), T);
  series.upbit = x => { const a = lastBy(upb, x), b = lastBy(upu, x), u = lastBy(usdt, x - 300), c = lastBy(cb, x); return [a, b, u, c].every(isNum) ? bps(a / b * u, c) : null; };
  for (const [k, fn] of Object.entries(series)) { const now = fn(T), ago = fn(T - 3600); f['p_' + k] = now; f['p_' + k + '_d60'] = isNum(now) && isNum(ago) ? now - ago : null; }
  f.p_usdt = isNum(usd) ? (usd - 1) * 1e4 : null;               // (null - 1 would read as -10000)

  // perp basis from OKX mark vs index candles
  const mk = closed(B('okx_c_mark', bars.okx), T), ix = closed(B('okx_c_index', bars.okx), T), sw = closed(B('okx_c_swap', bars.okx), T);
  f.d_okx_basis = bps(lastBy(mk, T), lastBy(ix, T));
  f.d_okx_basis_d60 = tryf(() => { const ago = bps(lastBy(mk, T - 3600), lastBy(ix, T - 3600)); return isNum(f.d_okx_basis) && isNum(ago) ? f.d_okx_basis - ago : null; });
  f.d_okx_swapprem = bps(lastBy(sw, T), lastBy(ix, T));
  f.d_okx_vol5 = tryf(() => { const w = sw.filter(b => b.t >= T - 240 * 60); return LN(w.slice(-5).reduce((s, b) => s + b.v, 0) / (w.reduce((s, b) => s + b.v, 0) / w.length * 5)); });

  // funding (as bps per 8 h)
  f.d_okx_fund = tryf(() => +g('okx_fund').data[0].fundingRate * 1e4);
  f.d_okx_fund_usd = tryf(() => +g('okx_fund_usd').data[0].fundingRate * 1e4);
  f.d_okx_fund_last = tryf(() => +g('okx_fund_hist').data.filter(x => +x.fundingTime <= T * 1000)[0].realizedRate * 1e4);
  f.d_byb_fund = tryf(() => +g('byb_tick').result.list[0].fundingRate * 1e4);
  f.d_byb_basis = tryf(() => { const t = g('byb_tick').result.list[0]; return bps(+t.markPrice, +t.indexPrice); });
  const hlc = tryf(() => g('hl_ctx')[0].universe.findIndex(u => u.name === 'BTC'));
  const hctx = isNum(hlc) && hlc >= 0 ? g('hl_ctx')[1][hlc] : null;
  f.d_hl_fund = hctx ? +hctx.funding * 8 * 1e4 : null;
  f.d_hl_prem = hctx ? +hctx.premium * 1e4 : null;
  f.d_hl_basis = hctx ? bps(+hctx.markPx, +hctx.oraclePx) : null;
  f.d_hl_fund_last = tryf(() => { const a = g('hl_fund').filter(x => x.time <= T * 1000); return +a[a.length - 1].fundingRate * 8 * 1e4; });
  f.d_bfx_fund = tryf(() => +g('bfx_deriv')[0][9] * 1e4);
  f.d_bfx_basis = tryf(() => bps(+g('bfx_deriv')[0][3], +g('bfx_deriv')[0][4]));
  f.d_gate_fund = tryf(() => +g('gate_fut').funding_rate_indicative * 1e4);
  f.d_gate_basis = tryf(() => bps(+g('gate_fut').mark_price, +g('gate_fut').index_price));
  f.d_bingx_fund = tryf(() => +g('bingx_prem').data.lastFundingRate * 1e4);
  f.d_bingx_basis = tryf(() => bps(+g('bingx_prem').data.markPrice, +g('bingx_prem').data.indexPrice));
  const fundAll = ['d_okx_fund', 'd_byb_fund', 'd_hl_fund', 'd_bfx_fund', 'd_gate_fund', 'd_bingx_fund'].map(k => f[k]).filter(isNum);
  f.d_fund_mean = fundAll.length ? mean(fundAll) : null;

  // positioning series on 5-minute buckets: rows [ts ms, ...] newest first; use buckets that ended by T
  const rub = (key, col) => safe(() => g(key).data.filter(x => +x[0] + 300000 <= T * 1000).map(x => +x[col]), []);
  const oi = rub('okx_oi_hist', 1);
  f.d_okx_oi_d5 = oi.length > 1 ? LN(oi[0] / oi[1]) * 1e4 : null;
  f.d_okx_oi_d60 = oi.length > 12 ? LN(oi[0] / oi[12]) * 1e4 : null;
  const tb = rub('okx_taker', 2), ts = rub('okx_taker', 1);   // [ts, sellVol, buyVol]
  f.d_okx_taker5 = tb.length && tb[0] + ts[0] > 0 ? (tb[0] - ts[0]) / (tb[0] + ts[0]) : null;
  f.d_okx_taker15 = tb.length > 2 ? tryf(() => { const b = tb.slice(0, 3).reduce((a, x) => a + x, 0), s = ts.slice(0, 3).reduce((a, x) => a + x, 0); return (b - s) / (b + s); }) : null;
  const ls = rub('okx_ls', 1);
  f.d_okx_ls = ls.length ? LN(ls[0]) : null;
  f.d_okx_ls_d60 = ls.length > 12 ? LN(ls[0] / ls[12]) : null;
  f.d_byb_oi_d60 = tryf(() => { const r = g('byb_oi').result.list.filter(x => +x.timestamp + 300000 <= T * 1000); return LN(+r[0].openInterest / +r[12].openInterest) * 1e4; });
  f.d_byb_ls = tryf(() => { const r = g('byb_ls').result.list.filter(x => +x.timestamp + 300000 <= T * 1000)[0]; return LN(+r.buyRatio / +r.sellRatio); });
  const bl = safe(() => g('bfx_long').filter(x => x[0] + 60000 <= T * 1000), []), bsh = safe(() => g('bfx_short').filter(x => x[0] + 60000 <= T * 1000), []);
  f.d_bfx_lsr = tryf(() => LN(bl[0][1] / bsh[0][1]));
  f.d_bfx_lsr_d60 = tryf(() => LN(bl[0][1] / bsh[0][1]) - LN(bl[60][1] / bsh[60][1]));

  // order books
  const bk = {
    cb: books.coinbase(g('cb_book')), okx: books.okx(g('okx_book_swap'), 0.01), okxs: books.okx(g('okx_book_spot')),
    byb: books.bybit(g('byb_book')), bybs: books.bybit(g('byb_book_spot')), krk: books.kraken(g('krk_book')), bfx: books.bitfinex(g('bfx_book')), hl: books.hyperliquid(g('hl_book')),
  };
  const agg = { 10: [0, 0], 25: [0, 0], 50: [0, 0] };
  for (const [k, b] of Object.entries(bk)) {
    const o = safe(() => bookFeats(b), null); if (!o) continue;
    for (const x of [10, 25, 50]) f[`o_${k}_imb${x}`] = o['imb' + x];
    f[`o_${k}_spread`] = o.spread;
    for (const x of [10, 25, 50]) if (isNum(o['imb' + x]) && isNum(o['dep' + x])) { agg[x][0] += o['dep' + x] * (1 + o['imb' + x]) / 2; agg[x][1] += o['dep' + x] * (1 - o['imb' + x]) / 2; }
  }
  for (const x of [10, 25, 50]) { const [B, A] = agg[x]; f['o_all_imb' + x] = B + A > 0 ? (B - A) / (B + A) : null; f['o_all_ldep' + x] = B + A > 0 ? LN(B + A) : null; }

  // options: Bybit chain (IV, greeks, OI) and OKX chain (IV, greeks; OI from a second call)
  const byOpt = safe(() => g('byb_opt').result.list.map(x => { const p = parseOpt(x.symbol); return p && { ...p, iv: +x.markIv, delta: +x.delta, gamma: +x.gamma, oi: +x.openInterest, F: +x.underlyingPrice }; }), []);
  const vb = safe(() => optFeats(byOpt, T, S), null);
  if (vb) for (const [k, v] of Object.entries(vb)) f['v_byb_' + k] = isNum(v) ? v : null;
  const okOi = new Map(safe(() => g('okx_opt_oi').data.map(x => [x.instId, +x.oiCcy]), []));
  const okOpt = safe(() => g('okx_opt').data, []).map(x => { const p = parseOpt(x.instId); return p && { ...p, iv: +x.markVol, delta: +x.deltaBS, gamma: +x.gammaBS, oi: okOi.has(x.instId) ? okOi.get(x.instId) : null, F: +x.fwdPx }; });
  const vo = safe(() => optFeats(okOpt, T, S), null);
  if (vo) for (const [k, v] of Object.entries(vo)) f['v_okx_' + k] = isNum(v) ? v : null;
  f.v_term = isNum(f.v_byb_iv_2nd) && isNum(f.v_byb_iv_front) ? f.v_byb_iv_2nd - f.v_byb_iv_front : null;
  if (isNum(f.v_byb_gex)) f.v_byb_lgex = Math.sign(f.v_byb_gex) * LN(1 + Math.abs(f.v_byb_gex) / 1e6);
  if (isNum(f.v_okx_gex)) f.v_okx_lgex = Math.sign(f.v_okx_gex) * LN(1 + Math.abs(f.v_okx_gex) / 1e6);
  delete f.v_byb_gex; delete f.v_okx_gex;
  f.v_iv_vs_rv = isNum(f.v_byb_iv_front) && isNum(sig) ? LN(f.v_byb_iv_front / (sig * Math.sqrt(525600))) : null;

  // Deribit (via the relay): DVOL, perp funding and basis, futures term basis, and the options chain
  const dvol = closed(B('drb_dvol', bars.deribitVol), T);
  f.v_dvol = lastBy(dvol, T);
  f.v_dvol_d60 = tryf(() => { const a = lastBy(dvol, T - 3600); return isNum(f.v_dvol) && isNum(a) ? f.v_dvol - a : null; });
  f.v_dvol_rv = isNum(f.v_dvol) && isNum(sig) ? LN(f.v_dvol / 100 / (sig * Math.sqrt(525600))) : null;
  f.d_drb_fund_last = tryf(() => { const a = (g('drb_fund').result || g('drb_fund')).filter(x => x.timestamp <= T * 1000); return a.length ? +a[a.length - 1].interest_8h * 1e4 : null; });
  f.d_drb_fund = tryf(() => +g('drb_perp').result.funding_8h * 1e4);
  f.d_drb_basis = tryf(() => { const t = g('drb_perp').result; return bps(+t.mark_price, +t.index_price); });
  f.d_drb_fut_ann = tryf(() => {                                      // nearest dated future at least 7 days out, annualised
    const fs = g('drb_fut').result.map(x => ({ ...x, p: parseFut(x.instrument_name) })).filter(x => x.p && x.p - T >= 7 * 86400).sort((a, b) => a.p - b.p);
    const x = fs[0]; return x ? (x.mark_price / x.estimated_delivery_price - 1) * 365 * 86400 / (x.p - T) * 1e4 : null;
  });
  const drb = safe(() => g('drb_opt').result.map(x => {
    const p = parseOpt(x.instrument_name); if (!p) return null;
    const iv = +x.mark_iv / 100, F = +x.underlying_price, gk = black76(F, p.K, iv, (p.exp - T) / 31557600, p.cp);
    return { ...p, iv, delta: gk && gk.delta, gamma: gk && gk.gamma, oi: +x.open_interest, F, vol: +x.volume_usd };
  }).filter(Boolean), []);
  const vd = safe(() => optFeats(drb, T, S), null);
  if (vd) for (const [k, v] of Object.entries(vd)) f['v_drb_' + k] = isNum(v) ? v : null;
  if (isNum(f.v_drb_gex)) f.v_drb_lgex = Math.sign(f.v_drb_gex) * LN(1 + Math.abs(f.v_drb_gex) / 1e6);
  delete f.v_drb_gex;
  f.v_drb_term = isNum(f.v_drb_iv_2nd) && isNum(f.v_drb_iv_front) ? f.v_drb_iv_2nd - f.v_drb_iv_front : null;
  f.v_drb_pcr_vol = tryf(() => { let P = 0, C = 0; for (const r of drb) { if (!isNum(r.vol)) continue; if (r.cp === 'P') P += r.vol; else C += r.vol; } return LN((P + 1e4) / (C + 1e4)); });

  // streamed taker flow and liquidations (per-minute aggregates from the Durable Object's sockets)
  if (ctx.flow) {
    const win = (k, fld) => ctx.flow.filter(r => r.m >= T - k * 60 && r.m < T).reduce((s, r) => s + (r[fld] || 0), 0);
    for (const k of [1, 5, 15]) { const b = win(k, 'tb'), s = win(k, 'ts'); f['f_tak' + k] = b + s > 0 ? (b - s) / (b + s) : null; }
    for (const k of [5, 15, 60]) { const L = win(k, 'liq_l'), Sx = win(k, 'liq_s'); f['f_liq' + k + '_net'] = (Sx - L) / (Sx + L + 1e5); f['f_liq' + k + '_ltot'] = LN(1 + (Sx + L) / 1e4); }
    const mins = new Set(ctx.flow.filter(r => r.m >= T - 15 * 60 && r.m < T && r.up).map(r => r.m));
    f.f_cov15 = mins.size / 15;
  }
  // OKX liquidation REST (last 100 fills) as a cross-check of the stream
  f.f_okxliq60_net = tryf(() => { let L = 0, Sx = 0; for (const d of g('okx_liq').data) for (const x of d.details) { if (+x.ts < (T - 3600) * 1000 || +x.ts >= T * 1000) continue; const usd = +x.sz * 0.01 * +x.bkPx; if (x.posSide === 'long') L += usd; else Sx += usd; } return (Sx - L) / (Sx + L + 1e5); });

  // BRTI (live only): settlement mechanics at the open
  if (ctx.brti && ctx.brti.length) {
    const w = ctx.brti.filter(([t]) => t >= (T - 60) * 1000 && t < T * 1000).map(x => x[1]);
    const lastB = ctx.brti.filter(([t]) => t < T * 1000 + 1500).slice(-1)[0];
    if (w.length >= 55) { const K = mean(w); f.z_brti_strike = K; if (lastB && isNum(sig)) f.z_mech_brti = (lastB[1] - K) / (K * sig); }
    if (lastB) f.z_brti_cb = bps(lastB[1], lastBy(cb, T));
  }
  // related prediction markets (live only)
  f.m_ladder_bps = tryf(() => ladderMedian(g('k_ladder'), S));
  if (ctx.mids) for (const [k, v] of Object.entries(ctx.mids)) f['m_' + k] = isNum(v) ? v : null;
  f.spot_cb = lastBy(cb, T); f.spot = S; f.sig1m = sig;
  return f;
}

// Kalshi KXBTCD ladder: P(BRTI avg above K at the hour) -> implied median, in bps from spot
function ladderMedian(ev, S) {
  const ms = ev && ev.event && ev.event.markets || ev && ev.markets || [];
  const pts = ms.map(m => { const b = num(m.yes_bid_dollars), a = num(m.yes_ask_dollars); return { K: +m.floor_strike, p: b != null && a != null && a > 0 && a - b <= 0.1 ? (a + b) / 2 : null }; })
    .filter(x => isNum(x.K) && isNum(x.p)).sort((a, b) => a.K - b.K);
  for (let i = 1; i < pts.length; i++) { const A = pts[i - 1], B = pts[i]; if (A.p >= 0.5 && B.p < 0.5 && A.p > B.p) { const K = A.K + (A.p - 0.5) / (A.p - B.p) * (B.K - A.K); return isNum(S) ? bps(K, S) : null; } }
  return null;
}

// which features the base model may use: the ones computable from historical bars and funding history
// (OKX's 5-minute open-interest, taker-volume and long/short series only reach back 2-4 days, so they are live-only)
// BTC's own price path (what the market itself watches): excluded from the primary, off-market models. ETH/SOL
// returns and mid-window Polymarket prices count as price path too: in the replay the off-market 5m edge came entirely
// from ETH/SOL 5-min returns (they track BTC's last-minute drift against the strike), and a window's price mostly
// encodes BRTI against its strike. Relative moves (x_ethbtc_*) stay off-market.
export const PRICE_PATH = /^(b_|z_|x_(eth|sol)_r|m_pm_)/;
export const BACKFILLABLE = /^(c_|b_|x_(eth|sol)_|x_ethbtc|x_(nq|es|dxy)_|p_(bfx|okxusdt|upbit|usdt)|d_okx_(basis|swapprem|vol5|fund_last)|d_hl_fund_last|d_bfx_lsr|v_dvol|d_drb_fund_last)/;
