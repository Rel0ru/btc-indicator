// Seed the collector's stream-built OKX 1-min bars (flow venues ox_*) from OKX history candles, e.g. after a long
// socket outage or a fresh deploy, so features have their 4-5 hours of bars at once. Existing minutes are kept.
//   node scripts/seed_okx_bars.mjs https://btc-indicator.reloru.workers.dev <ADMIN_TOKEN>
const [base, token] = process.argv.slice(2);
const now = Math.floor(Date.now() / 60000) * 60;
const src = { ox_btc: 'history-candles?instId=BTC-USDT', ox_swap: 'history-candles?instId=BTC-USDT-SWAP', ox_eth: 'history-candles?instId=ETH-USDT', ox_sol: 'history-candles?instId=SOL-USDT', ox_mark: 'history-mark-price-candles?instId=BTC-USDT-SWAP', ox_index: 'history-index-candles?instId=BTC-USDT' };
for (const [venue, path] of Object.entries(src)) {
  const rows = new Map(); let after = (now + 60) * 1000;
  for (let i = 0; i < 4; i++) {
    const j = await (await fetch(`https://www.okx.com/api/v5/market/${path}&bar=1m&limit=100&after=${after}`)).json();
    for (const x of j.data || []) rows.set(+x[0] / 1000, x);
    if (!(j.data || []).length) break; after = +j.data[j.data.length - 1][0];
    await new Promise(r => setTimeout(r, 200));
  }
  // only minutes that closed before the previous minute; volume is base units (contracts for the swap), as in the stream
  const vals = [...rows.entries()].filter(([t]) => t + 60 <= now - 60).map(([t, x]) => `(${t},'${venue}',0,0,0,0,0,1,${+x[1]},${+x[2]},${+x[3]},${+x[4]},${x.length > 6 ? +x[5] : 0})`);
  const q = `INSERT OR IGNORE INTO flow (m, venue, tb, ts, n, liq_l, liq_s, up, o, h, l, c, v) VALUES ${vals.join(',')}`;
  const r = await fetch(base + '/api/admin/exec', { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: q });
  console.log(venue, vals.length, r.status);
}
