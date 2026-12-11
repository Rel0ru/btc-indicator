// REST inputs fetched at every 5-minute open. Every response is archived raw (R2) and parsed into features.
// Binance and Deribit refuse Cloudflare egress (HTTP 403/451 from every region tested), so they are not here.
import { BTCW, pmSlug, kxbtcdEvent } from './util.js';

const iso = s => new Date(s * 1000).toISOString();
const HL = 'https://api.hyperliquid.xyz/info';
const hl = body => ({ url: HL, method: 'POST', body });

// T: window open (unix seconds). Candle requests end at T; features use only bars that closed by T.
export function sourcePlan(T) {
  const cb = (p, n) => `https://api.exchange.coinbase.com/products/${p}/candles?granularity=60&start=${iso(T - n * 60)}&end=${iso(T)}`;
  const okx = 'https://www.okx.com/api/v5', byb = 'https://api.bybit.com/v5/market', bfx = 'https://api-pub.bitfinex.com/v2';
  return {
    // order books first: they are the most time-sensitive
    cb_book: { url: 'https://api.exchange.coinbase.com/products/BTC-USD/book?level=2' },
    okx_book_swap: { url: `${okx}/market/books?instId=BTC-USDT-SWAP&sz=400` },
    okx_book_spot: { url: `${okx}/market/books?instId=BTC-USDT&sz=400` },
    byb_book: { url: `${byb}/orderbook?category=linear&symbol=BTCUSDT&limit=200` },
    byb_book_spot: { url: `${byb}/orderbook?category=spot&symbol=BTCUSDT&limit=200` },
    krk_book: { url: 'https://api.kraken.com/0/public/Depth?pair=XBTUSD&count=200' },
    bfx_book: { url: `${bfx}/book/tBTCUSD/P0?len=100` },
    hl_book: hl({ type: 'l2Book', coin: 'BTC' }),
    // prediction markets (via btc-window's public API)
    pm_5m: { url: `${BTCW}/api/pmbtc?h=5m` },
    pm_15m: { url: `${BTCW}/api/pmbtc?h=15m` },
    pm_1h: { url: `${BTCW}/api/pmbtc?h=1h` },
    k_15m: { url: `${BTCW}/api/kalshi` },
    k_ladder: { url: `${BTCW}/api/kalshi?p=${encodeURIComponent(`/trade-api/v2/events/${kxbtcdEvent(Math.floor(T / 3600) * 3600 + 3600)}?with_nested_markets=true`)}` },
    // derivatives state
    okx_fund: { url: `${okx}/public/funding-rate?instId=BTC-USDT-SWAP` },
    okx_fund_usd: { url: `${okx}/public/funding-rate?instId=BTC-USD-SWAP` },
    okx_fund_hist: { url: `${okx}/public/funding-rate-history?instId=BTC-USDT-SWAP&limit=6` },
    okx_oi: { url: `${okx}/public/open-interest?instType=SWAP&instId=BTC-USDT-SWAP` },
    okx_oi_hist: { url: `${okx}/rubik/stat/contracts/open-interest-history?instId=BTC-USDT-SWAP&period=5m&limit=24` },
    okx_taker: { url: `${okx}/rubik/stat/taker-volume-contract?instId=BTC-USDT-SWAP&period=5m&limit=24` },
    okx_ls: { url: `${okx}/rubik/stat/contracts/long-short-account-ratio-contract?instId=BTC-USDT-SWAP&period=5m&limit=24` },
    okx_liq: { url: `${okx}/public/liquidation-orders?instType=SWAP&instFamily=BTC-USDT&state=filled&limit=100` },
    byb_tick: { url: `${byb}/tickers?category=linear&symbol=BTCUSDT` },
    byb_oi: { url: `${byb}/open-interest?category=linear&symbol=BTCUSDT&intervalTime=5min&limit=24` },
    byb_ls: { url: `${byb}/account-ratio?category=linear&symbol=BTCUSDT&period=5min&limit=24` },
    hl_ctx: hl({ type: 'metaAndAssetCtxs' }),
    bfx_deriv: { url: `${bfx}/status/deriv?keys=tBTCF0:USTF0` },
    bfx_long: { url: `${bfx}/stats1/pos.size:1m:tBTCUSD:long/hist?limit=120` },
    bfx_short: { url: `${bfx}/stats1/pos.size:1m:tBTCUSD:short/hist?limit=120` },
    gate_fut: { url: 'https://api.gateio.ws/api/v4/futures/usdt/contracts/BTC_USDT' },
    bingx_prem: { url: 'https://open-api.bingx.com/openApi/swap/v2/quote/premiumIndex?symbol=BTC-USDT' },
    // options positioning
    okx_opt: { url: `${okx}/public/opt-summary?instFamily=BTC-USD` },
    okx_opt_oi: { url: `${okx}/public/open-interest?instType=OPTION&instFamily=BTC-USD` },
    byb_opt: { url: `${byb}/tickers?category=option&baseCoin=BTC` },
    // 1-minute bars
    // Coinbase REST bars lag ~3 min and Workers mostly get 429: live Coinbase BTC-USD and USDT-USD bars come from the
    // trade stream; this REST read is a fallback only, without retries
    cb_usdt: { url: cb('USDT-USD', 120), retries: 0 },
    krk_usdt: { url: 'https://api.kraken.com/0/public/Ticker?pair=USDTZUSD' },
    okx_c_eth: { url: `${okx}/market/candles?instId=ETH-USDT&bar=1m&limit=300` },
    okx_c_sol: { url: `${okx}/market/candles?instId=SOL-USDT&bar=1m&limit=300` },
    okx_c_swap: { url: `${okx}/market/candles?instId=BTC-USDT-SWAP&bar=1m&limit=300` },
    okx_c_spot: { url: `${okx}/market/candles?instId=BTC-USDT&bar=1m&limit=300` },
    okx_c_mark: { url: `${okx}/market/mark-price-candles?instId=BTC-USDT-SWAP&bar=1m&limit=100` },
    okx_c_index: { url: `${okx}/market/index-candles?instId=BTC-USDT&bar=1m&limit=100` },
    byb_c: { url: `${byb}/kline?category=linear&symbol=BTCUSDT&interval=1&limit=200` },
    bfx_c: { url: `${bfx}/candles/trade:1m:tBTCUSD/hist?limit=300` },
    krk_c: { url: 'https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1' },
    upb_btc: { url: 'https://api.upbit.com/v1/candles/minutes/1?market=KRW-BTC&count=200' },
    upb_usdt: { url: 'https://api.upbit.com/v1/candles/minutes/1?market=KRW-USDT&count=200' },
    hl_c: hl({ type: 'candleSnapshot', req: { coin: 'BTC', interval: '1m', startTime: (T - 300 * 60) * 1000, endTime: T * 1000 } }),
    hl_fund: hl({ type: 'fundingHistory', coin: 'BTC', startTime: (T - 12 * 3600) * 1000 }),
    // traditional markets (1-minute bars; closed outside trading hours)
    yf_nq: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/NQ=F?interval=1m&range=1d' },
    yf_es: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/ES=F?interval=1m&range=1d' },
    yf_dxy: { url: 'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1m&range=1d' },
  };
}

// Deribit refuses Cloudflare egress, so these run on the relay (relay/deribit-relay.mjs on the user's VM), which posts
// the results, in fetchAll's format, to /api/relay a moment after each open. DVOL and funding end at T.
export function relayPlan(T) {
  const d = 'https://www.deribit.com/api/v2/public';
  return {
    drb_opt: { url: `${d}/get_book_summary_by_currency?currency=BTC&kind=option` },
    drb_fut: { url: `${d}/get_book_summary_by_currency?currency=BTC&kind=future` },
    drb_perp: { url: `${d}/ticker?instrument_name=BTC-PERPETUAL` },
    drb_dvol: { url: `${d}/get_volatility_index_data?currency=BTC&resolution=60&start_timestamp=${(T - 7500) * 1000}&end_timestamp=${T * 1000}` },
    drb_fund: { url: `${d}/get_funding_rate_history?instrument_name=BTC-PERPETUAL&start_timestamp=${(T - 12 * 3600) * 1000}&end_timestamp=${T * 1000}` },
  };
}

// Fetch every source in parallel (Workers queue beyond 6 open connections). Each result keeps timing and status.
export async function fetchAll(plan, { timeoutMs = 8000, retries = 3 } = {}) {
  const out = {};
  await Promise.all(Object.entries(plan).map(async ([name, s]) => {
    let last = null;
    for (let a = 0; a <= (s.retries ?? retries); a++) {
      if (a) await new Promise(r => setTimeout(r, 250 * a + Math.random() * 250));   // shared egress IPs hit 429s: back off
      const at = Date.now();
      try {
        const init = { method: s.method || 'GET', headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; btc-indicator/1.0)' }, signal: AbortSignal.timeout(timeoutMs) };
        if (s.body) { init.body = JSON.stringify(s.body); init.headers['content-type'] = 'application/json'; }
        const r = await fetch(s.url, init);
        const text = await r.text();
        let data = null; try { data = JSON.parse(text); } catch (e) {}
        last = { ok: r.ok && data != null, status: r.status, at, ms: Date.now() - at, data: data ?? undefined, text: data == null ? text.slice(0, 300) : undefined };
        if (last.ok || (r.status >= 400 && r.status < 429)) break;
      } catch (e) { last = { ok: false, status: 0, at, ms: Date.now() - at, err: String(e.message || e) }; }
    }
    out[name] = last;
  }));
  return out;
}
