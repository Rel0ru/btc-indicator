// Download historical bars and funding/positioning series for the backfill. Usage:
//   node scripts/download.mjs <dataDir> <fromISO> <toISO>
// Each series is saved as <dataDir>/<name>.json in the same response format the live snapshot receives.
import fs from 'node:fs';
const [dir, fromIso, toIso] = process.argv.slice(2);
const T0 = Date.parse(fromIso) / 1000, T1 = Date.parse(toIso) / 1000;
fs.mkdirSync(dir, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, init = {}) {
  for (let a = 0; a < 8; a++) {
    try {
      const r = await fetch(url, { ...init, headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; btc-indicator-backfill/1.0)', ...(init.headers || {}) } });
      if (r.status === 429 || r.status >= 500) { await sleep(1000 * (a + 1)); continue; }
      return await r.json();
    } catch (e) { await sleep(1000 * (a + 1)); }
  }
  throw new Error('failed ' + url);
}
const save = (name, data) => { fs.writeFileSync(`${dir}/${name}.json`, JSON.stringify(data)); console.log(name, Array.isArray(data) ? data.length : (data.data || []).length); };
const have = name => fs.existsSync(`${dir}/${name}.json`);

// OKX history candles: newest first, 100 per page, paged with after=<oldest ts>
async function okx(name, path) {
  if (have(name)) return;
  const rows = new Map(); let after = (T1 + 60) * 1000;
  while (true) {
    const j = await get(`https://www.okx.com/api/v5/market/${path}&bar=1m&limit=100&after=${after}`);
    const d = j.data || []; if (!d.length) break;
    for (const x of d) rows.set(x[0], x);
    after = +d[d.length - 1][0]; if (after < T0 * 1000) break;
    await sleep(120);
  }
  save(name, { data: [...rows.values()].sort((a, b) => b[0] - a[0]) });
}
async function coinbase(name, product) {
  if (have(name)) return;
  const out = new Map();
  for (let s = T0; s < T1; s += 300 * 60) {
    const e = Math.min(s + 300 * 60, T1), j = await get(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60&start=${new Date(s * 1000).toISOString()}&end=${new Date(e * 1000).toISOString()}`);
    if (Array.isArray(j)) for (const x of j) out.set(x[0], x);
    await sleep(150);
  }
  save(name, [...out.values()].sort((a, b) => b[0] - a[0]));
}
async function bitfinex(name, path) {
  if (have(name)) return;
  const out = new Map();
  for (let s = T0 * 1000; s < T1 * 1000;) {
    const j = await get(`https://api-pub.bitfinex.com/v2/${path}/hist?start=${s}&end=${T1 * 1000}&limit=10000&sort=1`);
    if (!Array.isArray(j) || !j.length) break;
    for (const x of j) out.set(x[0], x);
    const last = j[j.length - 1][0]; if (last <= s) break; s = last + 1; await sleep(2500);
  }
  save(name, [...out.values()].sort((a, b) => b[0] - a[0]));
}
async function upbit(name, market) {
  if (have(name)) return;
  const out = new Map(); let to = T1;
  while (to > T0) {
    const j = await get(`https://api.upbit.com/v1/candles/minutes/1?market=${market}&count=200&to=${new Date(to * 1000).toISOString().slice(0, 19)}Z`);
    if (!Array.isArray(j) || !j.length) break;
    for (const x of j) out.set(x.candle_date_time_utc, x);
    to = Date.parse(j[j.length - 1].candle_date_time_utc + 'Z') / 1000; await sleep(130);
  }
  save(name, [...out.values()].sort((a, b) => (a.candle_date_time_utc < b.candle_date_time_utc ? 1 : -1)));
}
async function yahoo(name, sym) {        // 5-minute bars (60-day limit), stored as Yahoo chart JSON with bar times shifted to 1-min-bar semantics
  if (have(name)) return;
  const p1 = Math.max(T0, Math.floor(Date.now() / 1000) - 59 * 86400);
  const j = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&period1=${p1}&period2=${T1}`);
  const r = j.chart.result[0];
  r.timestamp = r.timestamp.map(t => t + 240);          // a 5-min bar [t, t+300) closes like a 1-min bar opening at t+240
  save(name, j);
}
async function okxFunding() {
  if (have('okx_fund_hist')) return;
  const out = []; let after = '';
  while (true) {
    const j = await get(`https://www.okx.com/api/v5/public/funding-rate-history?instId=BTC-USDT-SWAP&limit=100${after ? '&after=' + after : ''}`);
    const d = j.data || []; if (!d.length) break; out.push(...d); after = d[d.length - 1].fundingTime; if (+after < T0 * 1000 - 86400000) break; await sleep(300);
  }
  save('okx_fund_hist', { data: out });
}
async function hlFunding() {
  if (have('hl_fund')) return;
  const out = new Map(); let s = (T0 - 86400) * 1000;
  while (s < T1 * 1000) {
    const j = await get('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'fundingHistory', coin: 'BTC', startTime: s }) });
    if (!Array.isArray(j) || !j.length) break; for (const x of j) out.set(x.time, x);
    const last = j[j.length - 1].time; if (last <= s) break; s = last + 1; await sleep(300);
  }
  save('hl_fund', [...out.values()].sort((a, b) => a.time - b.time));
}

// Deribit DVOL 1-min candles, paged backwards with `continuation`; kept in the live response shape {result: {data}}
async function deribitDvol() {
  if (have('drb_dvol')) return;
  const out = new Map(); let end = T1 * 1000;
  while (end > T0 * 1000) {
    const j = await get(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&resolution=60&start_timestamp=${T0 * 1000}&end_timestamp=${end}`);
    const d = (j.result && j.result.data) || []; if (!d.length) break;
    for (const x of d) out.set(x[0], x);
    const cont = j.result.continuation, first = Math.min(...d.map(x => x[0]));
    end = cont && cont < end ? cont : first - 1; if (first <= T0 * 1000) break; await sleep(150);
  }
  save('drb_dvol', { result: { data: [...out.values()].sort((a, b) => a[0] - b[0]) } });
}
async function deribitFunding() {
  if (have('drb_fund')) return;
  const out = new Map();
  for (let s = (T0 - 86400) * 1000; s < T1 * 1000; s += 20 * 86400000) {
    const j = await get(`https://www.deribit.com/api/v2/public/get_funding_rate_history?instrument_name=BTC-PERPETUAL&start_timestamp=${s}&end_timestamp=${Math.min(s + 20 * 86400000, T1 * 1000)}`);
    for (const x of j.result || []) out.set(x.timestamp, x); await sleep(200);
  }
  save('drb_fund', { result: [...out.values()].sort((a, b) => a.timestamp - b.timestamp) });
}

const jobs = [
  () => okx('okx_c_spot', 'history-candles?instId=BTC-USDT'),
  () => okx('okx_c_swap', 'history-candles?instId=BTC-USDT-SWAP'),
  () => okx('okx_c_eth', 'history-candles?instId=ETH-USDT'),
  () => okx('okx_c_sol', 'history-candles?instId=SOL-USDT'),
  () => okx('okx_c_mark', 'history-mark-price-candles?instId=BTC-USDT-SWAP'),
  () => okx('okx_c_index', 'history-index-candles?instId=BTC-USDT'),
  () => coinbase('cb_btc', 'BTC-USD'), () => coinbase('cb_usdt', 'USDT-USD'),
  () => bitfinex('bfx_c', 'candles/trade:1m:tBTCUSD'), () => bitfinex('bfx_long', 'stats1/pos.size:1m:tBTCUSD:long'), () => bitfinex('bfx_short', 'stats1/pos.size:1m:tBTCUSD:short'),
  () => upbit('upb_btc', 'KRW-BTC'), () => upbit('upb_usdt', 'KRW-USDT'),
  () => yahoo('yf_nq', 'NQ=F'), () => yahoo('yf_es', 'ES=F'), () => yahoo('yf_dxy', 'DX-Y.NYB'),
  okxFunding, hlFunding, deribitDvol, deribitFunding,
];
// three lanes so one slow venue does not hold up the rest
const lanes = [[0, 1, 2], [3, 4, 5], [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], [18, 19]].map(ix => (async () => { for (const i of ix) { try { await jobs[i](); } catch (e) { console.error('job', i, e.message); } } })());
await Promise.all(lanes);
console.log('download done');
