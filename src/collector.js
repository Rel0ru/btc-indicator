// Collector Durable Object: one instance, placed in western Europe (Bybit refuses US egress).
// - Streams: btc-window /api/ws (BRTI ticks, Polymarket and Kalshi quotes), OKX/Bybit/Coinbase trades and liquidations.
// - At every 5-minute open T: fetches ~50 REST inputs, archives them raw to R2, computes features, issues predictions.
// - Records market quotes at fixed offsets after T and resolves each window's outcome from official settlements.
// - Runs the in-window projection (projector.js), which gets every tick and trade from the streams here.
import { H, HORIZONS, BTCW, pmSlug, kTicker, round2, mean, upOf, marketMid } from './util.js';
import { sourcePlan, relayPlan, fetchAll } from './sources.js';
import { computeFeatures, bars } from './features.js';
import { predictAll, fitData, newData, addRow, candidateNames, MODEL_KINDS, MAX_DAYS, gateStatus } from './model.js';
import { Projector } from './projector.js';

const QUOTE_OFFS = [10, 30, 60, 120];
const RELAY_KEYS = Object.keys(relayPlan(0));
const LIVE_KINDS = Object.keys(MODEL_KINDS).filter(k => !MODEL_KINDS[k].replayOnly);
const b64bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
const OKX_BAR = { 'BTC-USDT': 'ox_btc', 'BTC-USDT-SWAP': 'ox_swap', 'ETH-USDT': 'ox_eth', 'SOL-USDT': 'ox_sol' };
// stream-built bar venue -> the REST source name whose bars it stands in for
const STREAM_BARS = { ox_btc: 'okx_c_spot', ox_swap: 'okx_c_swap', ox_eth: 'okx_c_eth', ox_sol: 'okx_c_sol', ox_mark: 'okx_c_mark', ox_index: 'okx_c_index' };
const SNAP_DELAY = 1500;                       // ms after the open: BRTI tick for T-1 s and the closed 1-min bars are in
const KEEP_BRTI_MEM = 3 * 3600 * 1000;
const json = (o, code = 200) => new Response(JSON.stringify(o), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS brti (t INTEGER PRIMARY KEY, v REAL)',
  'CREATE TABLE IF NOT EXISTS snaps (t INTEGER PRIMARY KEY, taken_at INTEGER, feats TEXT, src TEXT, r2 TEXT, late INTEGER, origin TEXT)',
  `CREATE TABLE IF NOT EXISTS windows (h TEXT, start INTEGER, end INTEGER, strike_brti REAL, settle_brti REAL, strike_pm REAL, settle_pm REAL,
     strike_k REAL, settle_k REAL, up INTEGER, up_src TEXT, resolved_at INTEGER, tries INTEGER DEFAULT 0, origin TEXT, PRIMARY KEY (h, start))`,
  'CREATE INDEX IF NOT EXISTS windows_open ON windows (up, end)',
  'CREATE TABLE IF NOT EXISTS quotes (h TEXT, start INTEGER, off INTEGER, at INTEGER, pm_bid REAL, pm_ask REAL, k_bid REAL, k_ask REAL, PRIMARY KEY (h, start, off))',
  'CREATE TABLE IF NOT EXISTS preds (h TEXT, start INTEGER, model TEXT, issued_at INTEGER, p REAL, info TEXT, origin TEXT, PRIMARY KEY (h, start, model))',
  'CREATE TABLE IF NOT EXISTS flow (m INTEGER, venue TEXT, tb REAL, ts REAL, n INTEGER, liq_l REAL, liq_s REAL, up INTEGER, o REAL, h REAL, l REAL, c REAL, PRIMARY KEY (m, venue))',
  'CREATE TABLE IF NOT EXISTS models (h TEXT, kind TEXT, fitted_at INTEGER, spec TEXT, PRIMARY KEY (h, kind))',
  'CREATE TABLE IF NOT EXISTS log (at INTEGER, kind TEXT, msg TEXT)',
  // first time an anchored model passed its validation gate (never reset): later calls must confirm the edge
  'CREATE TABLE IF NOT EXISTS gates (h TEXT, kind TEXT, pass_at INTEGER, cv_edge REAL, cv_se REAL, n INTEGER, PRIMARY KEY (h, kind))',
];

export class Collector {
  constructor(state, env) {
    this.state = state; this.env = env; this.sql = state.storage.sql;
    for (const s of SCHEMA) this.sql.exec(s);
    try { this.sql.exec('ALTER TABLE flow ADD COLUMN v REAL'); } catch (e) {}          // base-unit volume for stream-built bars
    this.brti = this.sql.exec('SELECT t, v FROM brti WHERE t >= ? ORDER BY t', Date.now() - KEEP_BRTI_MEM).toArray().map(r => [r.t, r.v]);
    this.pm = {}; this.k = {};                 // live quotes from btc-window: pm[slug] = {bid, ask, t}, k[ticker] = {yb, ya, t}
    this.fl = new Map();                       // per-minute flow buckets `${m}|${venue}`
    this.ws = {};                              // name -> {sock, since, rx, connecting, retry}
    this.done = new Set();
    this.boot = Date.now();
    this.models = {};
    for (const r of this.sql.exec('SELECT h, kind, spec FROM models').toArray()) { try { (this.models[r.h] ||= {})[r.kind] = JSON.parse(r.spec); } catch (e) {} }
    try { this.projector = new Projector(this); } catch (e) { this.projector = null; this.log('projection', e && e.stack || e); }
    this.projection('boot', p => p.boot(this.boot / 1000));
  }

  // calls into the projector go through here: a fault in it is logged (at most once a minute) and collection carries on
  projection(what, f) {
    if (!this.projector) return null;
    try { return f(this.projector); } catch (e) { if (!this.projErrAt || Date.now() - this.projErrAt > 60000) { this.projErrAt = Date.now(); this.log('projection', `${what}: ${e && e.stack || e}`); } return null; }
  }

  log(kind, msg) { try { this.sql.exec('INSERT INTO log (at, kind, msg) VALUES (?, ?, ?)', Date.now(), kind, String(msg).slice(0, 2000)); } catch (e) {} }

  // ---------------- HTTP API ----------------
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    this.ensureAlarm(); this.ensureStreams();
    try {
      if (p === '/api/ping') return json({ ok: true, build: this.env.BUILD || null, streams: this.streamStatus(), relay: this.relayStatus() });
      if (p === '/api/relay' && req.method === 'POST') return await this.acceptRelay(req);
      if (p === '/api/models') return json(Object.fromEntries(Object.entries(this.models).map(([h, ks]) => [h, Object.fromEntries(Object.entries(ks).map(([k, m]) => [k, { n: m.n, fittedAt: m.fittedAt, lambda: m.lambda, noEdge: !!m.noEdge, cvEdge: m.cvEdge, cvEdgeSE: m.cvEdgeSE, coef: m.names.map((nm, j) => [nm, Math.round(m.beta[j + 1] * 1e4) / 1e4]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])) }]))])));
      if (p === '/api/live') return json(this.live());
      if (p === '/api/projection') return json(this.projection('current', x => x.current()) || { error: 'projection unavailable' });
      if (p === '/api/projection/record') return json(this.projection('record', x => x.record()) || { error: 'record unavailable' });
      if (p === '/api/projection/windows') return json(this.projection('recent', x => x.recent(H[url.searchParams.get('h')] ? url.searchParams.get('h') : '15m', Math.min(Math.max(+url.searchParams.get('n') || 30, 1), 500))) || []);
      if (p === '/api/windows') return json(this.windowsList(url.searchParams.get('h') || '15m', Math.min(+url.searchParams.get('n') || 50, 2000), url.searchParams.get('origin')));
      if (p === '/api/record') return json(this.record(url.searchParams.get('origin') || 'live'));
      if (p.startsWith('/api/admin/')) {
        if (!this.env.ADMIN_TOKEN || req.headers.get('authorization') !== 'Bearer ' + this.env.ADMIN_TOKEN) return json({ error: 'unauthorized' }, 401);
        return await this.admin(p.slice(11), req, url);
      }
    } catch (e) { return json({ error: String(e && e.stack || e) }, 500); }
    return json({ error: 'not found' }, 404);
  }

  async admin(cmd, req, url) {
    if (cmd === 'sql') {                       // read-only queries for analysis
      const q = (await req.text()).trim();
      if (!/^(select|with|pragma)\b/i.test(q)) return json({ error: 'read-only' }, 400);
      return json(this.sql.exec(q).toArray());
    }
    if (cmd === 'ingest') {                    // backfill rows: {windows:[], snaps:[], quotes:[]}
      const b = await req.json(); let n = 0;
      for (const w of b.windows || []) { this.sql.exec(`INSERT INTO windows (h, start, end, strike_pm, settle_pm, strike_k, settle_k, strike_brti, settle_brti, up, up_src, resolved_at, origin) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(h, start) DO UPDATE SET strike_pm = coalesce(windows.strike_pm, excluded.strike_pm), settle_pm = coalesce(windows.settle_pm, excluded.settle_pm),
        strike_k = coalesce(windows.strike_k, excluded.strike_k), settle_k = coalesce(windows.settle_k, excluded.settle_k),
        up = coalesce(windows.up, excluded.up), up_src = coalesce(windows.up_src, excluded.up_src), resolved_at = coalesce(windows.resolved_at, excluded.resolved_at)`,
        w.h, w.start, w.end, w.strike_pm ?? null, w.settle_pm ?? null, w.strike_k ?? null, w.settle_k ?? null, null, null, w.up ?? null, w.up_src ?? null, w.up == null ? null : Date.now(), w.origin || 'backfill'); n++; }
      // backfill snapshots may be replaced (rebuilt with new features); live snapshots never are
      for (const s of b.snaps || []) {
        if (b.replace) this.sql.exec("DELETE FROM snaps WHERE t = ? AND origin = 'backfill'", s.t);
        this.sql.exec('INSERT OR IGNORE INTO snaps (t, taken_at, feats, src, r2, late, origin) VALUES (?,?,?,?,?,?,?)', s.t, s.taken_at || null, JSON.stringify(s.feats), JSON.stringify(s.src || {}), null, 0, s.origin || 'backfill'); n++;
      }
      // features added later, computed from the same endpoints for past opens: merged into stored snapshots
      // (predictions already issued are not touched)
      for (const pt of b.patches || []) { this.sql.exec('UPDATE snaps SET feats = json_patch(feats, ?) WHERE t = ?', JSON.stringify(pt.set), pt.t); n++; }
      for (const q of b.quotes || []) { this.sql.exec('INSERT OR IGNORE INTO quotes (h, start, off, at, pm_bid, pm_ask, k_bid, k_ask) VALUES (?,?,?,?,?,?,?,?)', q.h, q.start, q.off, q.at || null, q.pm_bid ?? null, q.pm_ask ?? null, q.k_bid ?? null, q.k_ask ?? null); n++; }
      for (const r of b.preds || []) { this.sql.exec('INSERT OR IGNORE INTO preds (h, start, model, issued_at, p, info, origin) VALUES (?,?,?,?,?,?,?)', r.h, r.start, r.model, r.issued_at || null, r.p, JSON.stringify(r.info || {}), r.origin || 'replay'); n++; }
      return json({ ok: true, n });
    }
    if (cmd === 'refit') { const r = await this.refit(); return json(r); }
    if (cmd === 'raw') { const o = await this.env.RAW.get(url.searchParams.get('key')); return o ? new Response(o.body, { headers: { 'content-type': 'application/gzip' } }) : json({ error: 'missing' }, 404); }
    if (cmd === 'snapnow') { const T = +url.searchParams.get('t'); return json(await this.snapshot(T, { dry: true })); }
    if (cmd === 'exec') {                      // guarded write for maintenance (DELETE/UPDATE on own tables)
      const q = (await req.text()).trim(); this.sql.exec(q); return json({ ok: true });
    }
    return json({ error: 'unknown admin command' }, 404);
  }

  // ---------------- relay (Deribit, from the user's VM) ----------------
  // POST /api/relay: gzip(JSON {T, sources}) signed with the relay's Ed25519 key over `${ts}.` + body; RELAY_PUBKEY is
  // the raw public key, base64. Only fresh, correctly signed posts for the current or previous open are kept.
  async acceptRelay(req) {
    const ts = req.headers.get('x-relay-ts') || '', sig = req.headers.get('x-relay-sig') || '';
    const body = new Uint8Array(await req.arrayBuffer());
    if (!this.env.RELAY_PUBKEY || !/^\d{13}$/.test(ts) || Math.abs(Date.now() - +ts) > 120000 || body.length > 8e6) return json({ error: 'rejected' }, 401);
    this.relayKey ||= await crypto.subtle.importKey('raw', b64bytes(this.env.RELAY_PUBKEY.trim()), { name: 'Ed25519' }, false, ['verify']);
    const msg = new Uint8Array(ts.length + 1 + body.length); msg.set(new TextEncoder().encode(ts + '.')); msg.set(body, ts.length + 1);
    let ok = false; try { ok = await crypto.subtle.verify({ name: 'Ed25519' }, this.relayKey, b64bytes(sig), msg); } catch (e) {}
    if (!ok) { this.relaySt = { ...this.relaySt, rejected: (this.relaySt && this.relaySt.rejected || 0) + 1 }; return json({ error: 'bad signature' }, 401); }
    const text = await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    const p = JSON.parse(text), nowT = Math.floor(Date.now() / 300000) * 300;
    if (!(p.T === nowT || p.T === nowT - 300) || !p.sources) return json({ error: 'stale or malformed' }, 400);
    const sources = {}; for (const k of RELAY_KEYS) if (p.sources[k]) sources[k] = p.sources[k];
    this.relay = { T: p.T, at: Date.now(), sources };
    this.relaySt = { ...this.relaySt, lastT: p.T, lastAt: Date.now(), bytes: body.length, host: p.host || null, version: p.version || null, ok: Object.values(sources).filter(v => v && v.ok).length, total: RELAY_KEYS.length };
    return json({ ok: true, T: p.T });
  }
  relayStatus() { return this.env.RELAY_PUBKEY ? (this.relaySt || { lastT: null }) : null; }

  // ---------------- scheduling ----------------
  ensureAlarm() { this.state.storage.getAlarm().then(a => { if (!a || a < Date.now() - 30000) this.state.storage.setAlarm(Date.now() + 500); }); }

  async alarm() {
    const now = Date.now();
    try { await this.tick(now); } catch (e) { this.log('tick', e && e.stack || e); }
    this.ensureStreams();
    await this.state.storage.setAlarm(this.nextWake(Date.now()));
  }

  nextWake(now) {
    const B = Math.floor(now / 300000) * 300000, cands = [];
    for (const b of [B, B + 300000]) { cands.push(b + SNAP_DELAY); for (const o of QUOTE_OFFS) cands.push(b + o * 1000); }
    cands.push(Math.floor(now / 60000) * 60000 + 60000 + 400);          // minute housekeeping
    const next = Math.min(...cands.filter(x => x > now + 50));
    return Math.min(next, now + 10000);                                 // socket watchdog cadence
  }

  async tick(now) {
    const B = Math.floor(now / 300000) * 300000, T = B / 1000;
    // snapshot for the current open (only while it is still fresh: within 60 s)
    if (now >= B + SNAP_DELAY && now < B + 60000 && !this.done.has('snap:' + T)) {
      this.done.add('snap:' + T);
      const have = this.sql.exec('SELECT t FROM snaps WHERE t = ?', T).toArray().length;
      if (!have) { try { await this.snapshot(T); } catch (e) { this.log('snapshot', e && e.stack || e); } }
    }
    for (const o of QUOTE_OFFS) if (now >= B + o * 1000 && now < B + o * 1000 + 20000 && !this.done.has(`q:${T}:${o}`)) { this.done.add(`q:${T}:${o}`); this.captureQuotes(T, o); }
    const M = Math.floor(now / 60000);
    if (!this.done.has('min:' + M)) {
      this.done.add('min:' + M);
      this.flushFlow(now); this.projection('minute', x => x.onMinute(now / 1000));
      try { await this.resolveOutcomes(now); } catch (e) { this.log('resolve', e && e.stack || e); }
      // hourly refit, one (horizon, kind) per minute, only 60-180 s into a 5-minute block so it never meets a snapshot
      if (M % 60 === 6) this.refitQueue = HORIZONS.flatMap(h => LIVE_KINDS.map(kind => ({ h, kind })));
      if (this.refitQueue && this.refitQueue.length && [1, 2, 3].includes(M % 5)) {
        const job = this.refitQueue.shift();
        try { await this.fitJob(job.h, job.kind); } catch (e) { this.log('refit', `${job.h} ${job.kind} ${e && e.stack || e}`); }
        if (!this.refitQueue.some(j => j.h === job.h)) this.refitData = null;
      }
      if (M % 10 === 0) this.prune(now);
    }
    if (this.done.size > 2000) this.done = new Set([...this.done].slice(-500));
  }

  prune(now) {
    this.sql.exec('DELETE FROM log WHERE at < ?', now - 7 * 86400000);
  }

  // ---------------- snapshot at the open ----------------
  async snapshot(T, { dry = false } = {}) {
    const t0 = Date.now();
    const res = await fetchAll(sourcePlan(T));
    // Deribit results pushed by the relay for this open (wait up to 4 s more if they have not arrived yet)
    if (this.env.RELAY_PUBKEY) {
      for (let i = 0; i < 20 && !(this.relay && this.relay.T === T); i++) await new Promise(r => setTimeout(r, 200));
      if (this.relay && this.relay.T === T) Object.assign(res, this.relay.sources);
      else for (const k of RELAY_KEYS) res[k] = { ok: false, status: 0, at: Date.now(), ms: 0, err: 'relay: nothing for this open' };
    }
    const raw = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v ? v.data : undefined]));
    const opens = HORIZONS.filter(h => T % H[h] === 0);
    // related prediction-market mids at T (each horizon's current window)
    const mids = {};
    // only windows already under way: a window opening at T is the market being predicted (or its twin), not a related one
    for (const h of HORIZONS) { const s0 = Math.floor(T / H[h]) * H[h]; if (s0 === T) continue; const q = this.pmQuote(pmSlug(h, s0)) || this.restPm(raw['pm_' + h], s0); if (q && q.bid != null && q.ask != null) mids['pm_' + h] = (q.bid + q.ask) / 2; }
    this.flushFlow(Date.now());
    const flow = this.sql.exec('SELECT * FROM flow WHERE m >= ? AND m < ?', T - 3600, T).toArray();
    // Coinbase 1-min bars from the trade stream, if the stream covered the last 2 hours of minutes well enough
    const cbRows = this.sql.exec("SELECT m, o, h, l, c FROM flow WHERE venue = 'cb' AND m >= ? AND m < ? AND c IS NOT NULL ORDER BY m", T - 7200, T).toArray();
    const cbBars = cbRows.length >= 30 && cbRows[cbRows.length - 1].m === T - 60 ? cbRows.map(r => ({ t: r.m, o: r.o, h: r.h, l: r.l, c: r.c })) : null;
    const uRows = this.sql.exec("SELECT m, o, h, l, c FROM flow WHERE venue = 'cbu' AND m >= ? AND m < ? AND c IS NOT NULL ORDER BY m", T - 7200, T).toArray();
    const usdtBars = uRows.map(r => ({ t: r.m, o: r.o, h: r.h, l: r.l, c: r.c }));
    // OKX bars: REST candles where the request succeeded, stream-built bars (full minutes only) for the rest
    const sbars = {}, barSrc = {};
    for (const r of this.sql.exec("SELECT m, venue, o, h, l, c, v FROM flow WHERE venue LIKE 'ox_%' AND m >= ? AND m < ? AND up = 1 AND c IS NOT NULL", T - 310 * 60, T).toArray())
      (sbars[r.venue] ||= []).push({ t: r.m, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v });
    const ctxBars = {};
    for (const [venue, key] of Object.entries(STREAM_BARS)) {
      const m = new Map((sbars[venue] || []).map(b => [b.t, b])); let nRest = 0;
      for (const b of bars.okx(raw[key])) { if (b.t + 60 <= T) { m.set(b.t, b); nRest++; } }
      ctxBars[key] = [...m.values()].sort((a, b) => a.t - b.t); barSrc[key] = [nRest, (sbars[venue] || []).length];
    }
    const feats = computeFeatures(T, raw, { live: true, brti: this.brti, flow: flow.filter(r => r.venue === 'cb' || r.venue === 'okx' || r.venue === 'byb'), mids, cbBars, usdtBars, bars: ctxBars });
    feats._bars = barSrc;
    const src = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v ? [v.status, v.ms, v.at - T * 1000] : null]));
    if (dry) return { T, feats, src };
    const taken = Date.now();
    // the market's quote at the moment of issue: the anchored model starts from it, and it is stored as offset 0
    const q0 = {}; for (const h of opens) q0[h] = this.quoteAt(h, T, raw);
    // predictions first, so nothing later in this path can delay or alter them
    const preds = {};
    for (const h of opens) {
      preds[h] = predictAll(this.models[h] || {}, feats, marketMid(q0[h]));
      for (const [kind, r] of Object.entries(preds[h])) if (r && Number.isFinite(r.p))
        this.sql.exec('INSERT OR IGNORE INTO preds (h, start, model, issued_at, p, info, origin) VALUES (?,?,?,?,?,?,?)', h, T, kind, taken, r.p, JSON.stringify(r.info || {}), 'live');
    }
    // market quotes at the moment of issue (offset 0)
    this.captureQuotes(T, 0, raw, q0);
    // windows opening now
    for (const h of opens) {
      const pmT = this.restPm(raw['pm_' + h], T);
      this.sql.exec(`INSERT INTO windows (h, start, end, strike_brti, strike_pm, origin) VALUES (?,?,?,?,?,?)
        ON CONFLICT(h, start) DO UPDATE SET strike_brti = excluded.strike_brti, strike_pm = coalesce(excluded.strike_pm, windows.strike_pm)`,
        h, T, T + H[h], Number.isFinite(feats.z_brti_strike) ? round2(feats.z_brti_strike) : null, pmT && pmT.priceToBeat || null, 'live');
    }
    const iso = new Date(T * 1000).toISOString(), key = `raw/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(11, 13)}${iso.slice(14, 16)}.json.gz`;
    this.sql.exec('INSERT OR IGNORE INTO snaps (t, taken_at, feats, src, r2, late, origin) VALUES (?,?,?,?,?,?,?)', T, taken, JSON.stringify(feats), JSON.stringify(src), key, t0 - T * 1000 > 10000 ? 1 : 0, 'live');
    // raw archive (every input as fetched) — after the row is stored
    await (async () => {
      try {
        const body = JSON.stringify({ T, fetched: res, brti: this.brti.filter(([t]) => t >= (T - 3600) * 1000 && t < T * 1000 + 2000), flow, mids, quotes: { pm: this.pm, k: this.k } });
        const gz = new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip')));
        await this.env.RAW.put(key, await gz.arrayBuffer(), { httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' } });
      } catch (e) { this.log('r2', e && e.stack || e); }
    })();
    return { T, preds };
  }

  restPm(r, start) { if (!r || r.start !== start) return null; return { bid: r.bbo ? r.bbo.bid : null, ask: r.bbo ? r.bbo.ask : null, priceToBeat: r.priceToBeat }; }
  pmQuote(slug) { const q = this.pm[slug]; return q && Date.now() - q.t < 30000 ? q : null; }
  kQuote(tk) { const q = this.k[tk]; return q && Date.now() - q.t < 30000 ? q : null; }

  // market quote for the window (h, T) right now: the live streams, else the snapshot's REST reads
  quoteAt(h, T, raw) {
    let q = this.pmQuote(pmSlug(h, T));
    if (!q && raw) q = this.restPm(raw['pm_' + h], T);
    let kb = null, ka = null;
    if (h === '15m') {
      const tk = kTicker(T + 900), kq = this.kQuote(tk);
      if (kq) { kb = kq.yb / 100; ka = kq.ya / 100; }
      else if (raw && raw.k_15m && raw.k_15m.markets) { const m = raw.k_15m.markets.find(x => x.ticker === tk); if (m) { kb = +m.yes_bid_dollars; ka = +m.yes_ask_dollars; } }
    }
    return { at: Date.now(), pm_bid: q ? q.bid : null, pm_ask: q ? q.ask : null, k_bid: kb, k_ask: ka };
  }

  captureQuotes(T, off, raw, pre = null) {
    for (const h of HORIZONS) {
      if (T % H[h] !== 0) continue;
      const q = (pre && pre[h]) || this.quoteAt(h, T, raw);
      this.sql.exec('INSERT OR IGNORE INTO quotes (h, start, off, at, pm_bid, pm_ask, k_bid, k_ask) VALUES (?,?,?,?,?,?,?,?)', h, T, off, q.at, q.pm_bid, q.pm_ask, q.k_bid, q.k_ask);
    }
  }

  // ---------------- outcomes ----------------
  brtiAvg(endSec) {                            // average of the 60 BRTI seconds in [end-60 s, end)
    const w = this.sql.exec('SELECT v FROM brti WHERE t >= ? AND t < ?', (endSec - 60) * 1000, endSec * 1000).toArray().map(r => r.v);
    return w.length >= 58 ? round2(mean(w)) : null;
  }

  async getJson(u) {
    const r = await fetch(u, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; btc-indicator/1.0)' }, signal: AbortSignal.timeout(8000) });
    return r.ok ? r.json() : null;
  }

  async resolveOutcomes(now) {
    const rows = this.sql.exec('SELECT * FROM windows WHERE up IS NULL AND end * 1000 < ? AND end * 1000 > ? AND tries < 200 ORDER BY end LIMIT 8', now - 8000, now - 3 * 86400000).toArray();
    for (const w of rows) {
      const upd = { tries: w.tries + 1 };
      if (w.strike_brti == null) upd.strike_brti = this.brtiAvg(w.start);
      if (w.settle_brti == null) upd.settle_brti = this.brtiAvg(w.end);
      try {
        if (w.settle_pm == null) {
          const j = await this.getJson(`${BTCW}/api/pm?p=${encodeURIComponent('/v1/market/slug/' + pmSlug(w.h, w.start))}`);
          const t = j && j.market && j.market.assetPriceTerms;
          if (t) { if (t.priceToBeat) upd.strike_pm = +t.priceToBeat.value; if (t.settlementPrice) upd.settle_pm = +t.settlementPrice.value; }
        }
      } catch (e) {}
      try {
        if (w.settle_k == null && w.start % 900 === 0 && w.end % 900 === 0) {    // Kalshi 15-min marks give both ends for 15m and 1h windows
          const a = await this.getJson(`${BTCW}/api/kalshi?p=${encodeURIComponent('/trade-api/v2/markets/' + kTicker(w.start + 900))}`);
          const b = w.end === w.start + 900 ? a : await this.getJson(`${BTCW}/api/kalshi?p=${encodeURIComponent('/trade-api/v2/markets/' + kTicker(w.end))}`);
          if (a && a.market && a.market.floor_strike != null) upd.strike_k = +a.market.floor_strike;
          if (b && b.market && b.market.expiration_value) upd.settle_k = +b.market.expiration_value;
        }
      } catch (e) {}
      const g = k => upd[k] !== undefined ? upd[k] : w[k];
      const upPm = upOf(g('strike_pm'), g('settle_pm')), upK = upOf(g('strike_k'), g('settle_k')), upB = upOf(g('strike_brti'), g('settle_brti'));
      if (upPm != null && upK != null && upPm !== upK) this.log('mismatch', `${w.h} ${w.start} pm=${upPm} k=${upK}`);
      let up = null, srcName = null;
      if (upPm != null) { up = upPm; srcName = 'pm'; }
      else if (upK != null) { up = upK; srcName = 'kalshi'; }
      else if (upB != null && now - w.end * 1000 > 30 * 60000) { up = upB; srcName = 'brti'; }
      if (up != null) { upd.up = up; upd.up_src = srcName; upd.resolved_at = now; }
      const ks = Object.keys(upd);
      this.sql.exec(`UPDATE windows SET ${ks.map(k => k + ' = ?').join(', ')} WHERE h = ? AND start = ?`, ...ks.map(k => upd[k]), w.h, w.start);
      if (up != null) this.projection('outcome', x => x.onOutcome(w.h, w.start, up));
    }
  }

  // ---------------- model ----------------
  // training rows for one horizon, streamed out of SQLite into typed columns (parsed snapshots are not kept)
  buildData(h, nowSec) {
    const cutoff = nowSec - MAX_DAYS * 86400, q = 'FROM windows w JOIN snaps s ON s.t = w.start LEFT JOIN quotes q ON q.h = w.h AND q.start = w.start AND q.off = 0 WHERE w.h = ? AND w.up IS NOT NULL AND w.start >= ?';
    const recent = this.sql.exec(`SELECT s.feats ${q} ORDER BY w.start DESC LIMIT 300`, h, cutoff).toArray().map(r => JSON.parse(r.feats));
    const n = this.sql.exec(`SELECT count(*) n ${q}`, h, cutoff).one().n;
    const D = newData(candidateNames(recent), n);
    for (const r of this.sql.exec(`SELECT w.start, w.up, s.feats, s.origin, q.pm_bid, q.pm_ask, q.k_bid, q.k_ask ${q} ORDER BY w.start`, h, cutoff)) { if (D.n >= n) break; addRow(D, r.start, r.up, r.origin === 'live', JSON.parse(r.feats), marketMid(r)); }
    return D;
  }

  // (the Workers clock does not advance during computation, so fit times are measured from outside: the wall time
  // of POST /api/admin/refit, which runs every job)
  async fitJob(h, kind) {
    const nowSec = Date.now() / 1000;
    if (!this.refitData || this.refitData.h !== h) { this.refitData = { h, D: this.buildData(h, nowSec) }; }
    const D = this.refitData.D, spec = fitData(D, kind, nowSec);
    this.log('fit', `${h} ${kind} rows=${D.n} cols=${D.names.length} ${spec ? `n=${spec.n} d=${spec.names.length} lambda=${spec.lambda}` : 'skipped (too few rows)'}`);
    if (!spec) return null;
    (this.models[h] ||= {})[kind] = spec;
    this.sql.exec('INSERT OR REPLACE INTO models (h, kind, fitted_at, spec) VALUES (?,?,?,?)', h, kind, Date.now(), JSON.stringify(spec));
    if (spec.offset && spec.beats) {
      const first = this.sql.exec('INSERT OR IGNORE INTO gates (h, kind, pass_at, cv_edge, cv_se, n) VALUES (?,?,?,?,?,?)', h, kind, Date.now(), spec.cvEdge, spec.cvEdgeSE, spec.n).rowsWritten;
      if (first) this.log('gate', `${h} ${kind} first passed validation: edge ${spec.cvEdge} se ${spec.cvEdgeSE} n ${spec.n}`);
    }
    return { n: spec.n, feats: spec.names.length, lambda: spec.lambda };
  }

  // manual refit of everything (admin): same path as the hourly queue
  async refit() {
    const out = {};
    for (const h of HORIZONS) { this.refitData = null; for (const kind of LIVE_KINDS) { const r = await this.fitJob(h, kind); if (r) out[h + ':' + kind] = r; } }
    this.refitData = null;
    return out;
  }

  // ---------------- read APIs ----------------
  live() {
    const now = Date.now() / 1000, out = { now: Date.now(), build: this.env.BUILD || null, brti: this.brti[this.brti.length - 1] || null, streams: this.streamStatus(), relay: this.relayStatus(), horizons: {} };
    for (const h of HORIZONS) {
      const L = H[h], start = Math.floor(now / L) * L;
      const w = this.sql.exec('SELECT * FROM windows WHERE h = ? AND start = ?', h, start).toArray()[0] || null;
      const preds = this.sql.exec('SELECT model, p, issued_at, info FROM preds WHERE h = ? AND start = ?', h, start).toArray().map(r => ({ ...r, info: JSON.parse(r.info || '{}') }));
      const q0 = this.sql.exec('SELECT * FROM quotes WHERE h = ? AND start = ? ORDER BY off', h, start).toArray();
      const pq = this.pmQuote(pmSlug(h, start)), kq = h === '15m' ? this.kQuote(kTicker(start + L)) : null;
      out.horizons[h] = { start, end: start + L, window: w, preds, quotes: q0, pmNow: pq ? { bid: pq.bid, ask: pq.ask } : null, kNow: kq ? { bid: kq.yb / 100, ask: kq.ya / 100 } : null, headline: this.headline(h, preds) };
    }
    const s = this.sql.exec('SELECT t, taken_at, src, late FROM snaps ORDER BY t DESC LIMIT 1').toArray()[0];
    if (s) { const src = JSON.parse(s.src); out.lastSnap = { t: s.t, takenAt: s.taken_at, late: s.late, ok: Object.values(src).filter(v => v && v[0] >= 200 && v[0] < 300).length, total: Object.keys(src).length, failed: Object.entries(src).filter(([, v]) => !v || v[0] < 200 || v[0] >= 300).map(([k, v]) => k + ':' + (v ? v[0] : 'x')) }; }
    out.counts = this.sql.exec("SELECT h, origin, count(*) n, sum(up IS NOT NULL) resolved FROM windows GROUP BY h, origin").toArray();
    out.firstOpen = (this.sql.exec("SELECT min(t) t FROM snaps WHERE origin = 'live'").toArray()[0] || {}).t || null;
    return out;
  }

  // Headline (market-anchored) status for a horizon. The gap to the market is shown only when the model beats the
  // market out of sample: its forward validation improvement is at least two standard errors, and its live record,
  // once it has 100 settled calls, is not worse than the market's.
  // Gate for an anchored model: first validation pass (if any) and how its later adjusting calls did against the market
  gate(h, kind) {
    const g = this.sql.exec('SELECT * FROM gates WHERE h = ? AND kind = ?', h, kind).toArray()[0];
    if (!g) return { status: 'none' };
    const calls = [];
    for (const r of this.sql.exec(`SELECT p.p, p.info, w.up, q.pm_bid, q.pm_ask, q.k_bid, q.k_ask FROM preds p JOIN windows w ON w.h = p.h AND w.start = p.start
        JOIN quotes q ON q.h = p.h AND q.start = p.start AND q.off = 0 WHERE p.h = ? AND p.model = ? AND p.origin = 'live' AND p.issued_at > ? AND w.up IS NOT NULL`, h, kind, g.pass_at)) {
      const info = JSON.parse(r.info || '{}'), m = marketMid(r);
      if (info.unfitted || info.noEdge || m == null) continue;              // only calls where the model adjusted the market
      calls.push({ p: r.p, m, y: r.up });
    }
    return { passAt: g.pass_at, passEdge: g.cv_edge, passSE: g.cv_se, ...gateStatus(calls) };
  }

  // Headline (market-anchored) status for a horizon. The gap to the market is shown only when the current call's model
  // passes validation (improvement >= 2 SE), the edge has been confirmed on calls issued after its first pass, and the
  // whole live record, once it has 100 settled calls, is not worse than the market's.
  headline(h, preds) {
    const pr = preds.find(p => p.model === 'mkt'), spec = (this.models[h] || {}).mkt || null, spx = (this.models[h] || {}).mkt_px || null;
    if (!this.recCache || Date.now() - this.recCache.at > 60000) this.recCache = { at: Date.now(), val: this.record('live'), gates: {} };
    const gc = this.recCache.gates, gk = k => (gc[h + k] ||= this.gate(h, k));
    const lr = this.recCache.val.find(r => r.h === h && r.model === 'mkt') || null;
    const liveMkt = lr && lr.mkt ? { n: lr.mkt.n, dBrier: lr.mkt.dBrier, se: lr.mkt.dBrierSE } : null;
    const liveOk = !liveMkt || liveMkt.n < 100 || liveMkt.dBrier < 0;
    const have = this.sql.exec(`SELECT count(*) n FROM windows w JOIN snaps s ON s.t = w.start JOIN quotes q ON q.h = w.h AND q.start = w.start AND q.off = 0
      WHERE w.h = ? AND w.up IS NOT NULL AND s.origin = 'live' AND ((q.pm_ask - q.pm_bid BETWEEN 0 AND 0.10) OR (q.k_ask - q.k_bid BETWEEN 0 AND 0.10))`, h).one().n;
    const gate = gk('mkt');
    const st = s2 => s2 ? { n: s2.n, noEdge: !!s2.noEdge, beats: !!s2.beats, cvEdge: s2.cvEdge, cvEdgeSE: s2.cvEdgeSE, fittedAt: s2.fittedAt } : null;
    return { showGap: !!(pr && pr.info && pr.info.beats && gate.status === 'confirmed' && liveOk), gate, liveOk, live: liveMkt, rows: have, need: MODEL_KINDS.mkt.minRows,
      spec: st(spec), px: { spec: st(spx), gate: gk('mkt_px') } };
  }

  windowsList(h, n, origin) {
    const rows = this.sql.exec(`SELECT * FROM windows WHERE h = ? ${origin ? 'AND origin = ?' : ''} ORDER BY start DESC LIMIT ?`, ...(origin ? [h, origin, n] : [h, n])).toArray();
    if (!rows.length) return [];
    const lo = rows[rows.length - 1].start;
    const preds = this.sql.exec('SELECT start, model, p, origin FROM preds WHERE h = ? AND start >= ?', h, lo).toArray();
    const quotes = this.sql.exec('SELECT start, off, pm_bid, pm_ask, k_bid, k_ask FROM quotes WHERE h = ? AND start >= ?', h, lo).toArray();
    const P = new Map(), Q = new Map();
    for (const p of preds) (P.get(p.start) || P.set(p.start, {}).get(p.start))[p.model] = p.p;
    for (const q of quotes) (Q.get(q.start) || Q.set(q.start, {}).get(q.start))[q.off] = [q.pm_bid, q.pm_ask, q.k_bid, q.k_ask];
    return rows.map(r => ({ h, start: r.start, up: r.up, up_src: r.up_src, strike: r.strike_pm ?? r.strike_k ?? r.strike_brti, settle: r.settle_pm ?? r.settle_k ?? r.settle_brti, origin: r.origin, preds: P.get(r.start) || {}, quotes: Q.get(r.start) || {} }));
  }

  // calibration record: predictions vs outcomes, and the market at the same instant
  record(origin) {
    const rows = this.sql.exec(`SELECT p.h, p.start, p.model, p.p, w.up, q.off, q.pm_bid, q.pm_ask, q.k_bid, q.k_ask
      FROM preds p JOIN windows w ON w.h = p.h AND w.start = p.start
      LEFT JOIN quotes q ON q.h = p.h AND q.start = p.start AND q.off = (SELECT min(off) FROM quotes q2 WHERE q2.h = p.h AND q2.start = p.start
        AND ((q2.pm_ask - q2.pm_bid BETWEEN 0 AND 0.10) OR (q2.k_ask - q2.k_bid BETWEEN 0 AND 0.10)))
      WHERE w.up IS NOT NULL AND p.origin = ?`, origin).toArray();
    return summarize(rows);
  }

  // ---------------- streams ----------------
  streamStatus() { const o = {}; for (const [k, s] of Object.entries(this.ws)) o[k] = { up: !!(s.sock), since: s.since, rx: s.rx, n: s.n || 0, err: s.err || null, types: s.types || {} }; return o; }

  ensureStreams() {
    this.stream('btcw', 'https://btc-window.reloru.workers.dev/api/ws', null, m => this.onBtcw(m), 30000);
    // OKX trades also build the 1-min bars the features need (OKX's REST candles are often rate-limited at the open)
    this.stream('okx', 'https://ws.okx.com:8443/ws/v5/public', ws => ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' },
      ...['BTC-USDT-SWAP', 'BTC-USDT', 'ETH-USDT', 'SOL-USDT'].map(instId => ({ channel: 'trades', instId })),
      { channel: 'mark-price', instId: 'BTC-USDT-SWAP' }, { channel: 'index-tickers', instId: 'BTC-USDT' }] })), m => this.onOkx(m), 60000, 'ping');
    this.stream('byb', 'https://stream.bybit.com/v5/public/linear', ws => ws.send(JSON.stringify({ op: 'subscribe', args: ['publicTrade.BTCUSDT', 'allLiquidation.BTCUSDT'] })), m => this.onByb(m), 60000, JSON.stringify({ op: 'ping' }));
    // Coinbase's classic ws-feed sends Cloudflare clients heartbeats but no matches; Advanced Trade market_trades works
    this.stream('cb', 'https://advanced-trade-ws.coinbase.com', ws => { ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD', 'USDT-USD'], channel: 'market_trades' })); ws.send(JSON.stringify({ type: 'subscribe', channel: 'heartbeats' })); }, m => this.onCb(m), 60000);
  }

  stream(name, url, onOpen, onMsg, staleMs, ping) {
    const s = this.ws[name] ||= { sock: null, since: null, rx: null, connecting: false, retry: 1000, n: 0 };
    const now = Date.now();
    if (s.sock && s.rx && now - s.rx > staleMs) { try { s.sock.close(1000, 'stale'); } catch (e) {} s.sock = null; s.err = 'stale'; }
    if (s.sock && ping && (!s.pinged || now - s.pinged > 20000)) { try { s.sock.send(ping); s.pinged = now; } catch (e) {} }
    if (s.sock || s.connecting || (s.nextTry && now < s.nextTry)) return;
    s.connecting = true;
    (async () => {
      try {
        const r = await fetch(url, { headers: { Upgrade: 'websocket', 'user-agent': 'Mozilla/5.0 (compatible; btc-indicator/1.0)' } });
        const ws = r.webSocket; if (!ws) throw new Error('upgrade refused ' + r.status);
        ws.accept(); s.sock = ws; s.since = Date.now(); s.rx = Date.now(); s.err = null; s.retry = 1000; s.pinged = Date.now();
        ws.addEventListener('message', e => { s.rx = Date.now(); s.n++; s.types ||= {}; let m; try { m = typeof e.data === 'string' ? (e.data === 'pong' ? null : JSON.parse(e.data)) : JSON.parse(new TextDecoder().decode(e.data)); } catch (x) { return; } if (m) { const ty = m.type || m.channel || m.topic || (m.arg && m.arg.channel) || m.event || 'other'; s.types[ty] = (s.types[ty] || 0) + 1; try { onMsg(m); } catch (x) { s.err = 'handler: ' + x.message; } } });
        const gone = ev => { if (s.sock !== ws) return; s.sock = null; s.since = null; s.err = ev && ev.code ? 'closed ' + ev.code : 'error'; s.nextTry = Date.now() + s.retry; s.retry = Math.min(s.retry * 2, 60000); };
        ws.addEventListener('close', gone); ws.addEventListener('error', gone);
        if (onOpen) onOpen(ws);
      } catch (e) { s.err = String(e.message || e); s.nextTry = Date.now() + s.retry; s.retry = Math.min(s.retry * 2, 60000); }
      finally { s.connecting = false; }
    })();
  }

  bucket(venue, tMs) {
    const m = Math.floor(tMs / 60000) * 60, k = m + '|' + venue;
    let b = this.fl.get(k); if (!b) { b = { m, venue, tb: 0, ts: 0, n: 0, liq_l: 0, liq_s: 0, o: null, h: null, l: null, c: null, v: 0 }; this.fl.set(k, b); }
    return b;
  }

  flushFlow(now) {
    const cur = Math.floor(now / 60000) * 60;
    for (const [k, b] of this.fl) {
      if (b.m >= cur) continue;
      const sv = b.venue === 'cbu' ? 'cb' : b.venue.startsWith('ox_') ? 'okx' : b.venue;
      const s = this.ws[sv], up = s && s.sock && s.since && s.since <= b.m * 1000 ? 1 : 0;
      // late trades for an already-flushed minute are merged, never overwrite it
      this.sql.exec(`INSERT INTO flow (m, venue, tb, ts, n, liq_l, liq_s, up, o, h, l, c, v) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(m, venue) DO UPDATE SET tb = flow.tb + excluded.tb, ts = flow.ts + excluded.ts, n = flow.n + excluded.n, liq_l = flow.liq_l + excluded.liq_l, liq_s = flow.liq_s + excluded.liq_s,
        o = coalesce(flow.o, excluded.o), h = max(coalesce(flow.h, excluded.h), coalesce(excluded.h, flow.h)), l = min(coalesce(flow.l, excluded.l), coalesce(excluded.l, flow.l)), c = coalesce(excluded.c, flow.c), v = coalesce(flow.v, 0) + coalesce(excluded.v, 0)`,
        b.m, b.venue, b.tb, b.ts, b.n, b.liq_l, b.liq_s, up, b.o, b.h, b.l, b.c, b.v || 0);
      this.fl.delete(k); this.projection('flush', x => x.onFlush(b.venue, b.m, up));
    }
    // a connected venue with no trades in a closed minute still gets a row, so coverage is measurable
    for (const v of ['cb', 'okx', 'byb']) { const s = this.ws[v]; if (s && s.sock && s.since && s.since <= (cur - 60) * 1000) this.sql.exec('INSERT OR IGNORE INTO flow (m, venue, tb, ts, n, liq_l, liq_s, up) VALUES (?,?,0,0,0,0,0,1)', cur - 60, v); }
  }

  onBtcw(m) {
    if (m.type === 'v' && Number.isFinite(m.t) && Number.isFinite(m.v)) this.addBrti([[m.t, m.v]]);
    else if (m.type === 'hist' && Array.isArray(m.d)) this.addBrti(m.d);
    else if ((m.type === 'pmAll' || m.type === 'pmBatch') && Array.isArray(m.d)) for (const q of m.d) { if (q && q.slug) this.pm[q.slug] = { bid: q.bid, ask: q.ask, t: Date.now() }; }
    else if (m.type === 'kAll' && Array.isArray(m.d)) for (const q of m.d) { if (q && q.ticker) this.k[q.ticker] = { yb: q.yb, ya: q.ya, t: Date.now() }; }
    else if (m.type === 'k' && m.ticker) this.k[m.ticker] = { yb: m.yb, ya: m.ya, t: Date.now() };
  }

  addBrti(pts) {
    const last = this.brti.length ? this.brti[this.brti.length - 1][0] : 0;
    let sorted = false;
    for (const [t, v] of pts) {
      if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
      this.sql.exec('INSERT OR IGNORE INTO brti (t, v) VALUES (?, ?)', t, v);
      if (t > last) this.brti.push([t, v]); else if (!this.brti.some(x => x[0] === t)) { this.brti.push([t, v]); sorted = true; }
    }
    if (sorted) this.brti.sort((a, b) => a[0] - b[0]);
    const cut = Date.now() - KEEP_BRTI_MEM; let i = 0; while (i < this.brti.length && this.brti[i][0] < cut) i++; if (i) this.brti.splice(0, i);
    if (pts.length > 1) this.projection('history', x => x.onHistory(Math.floor(pts[0][0] / 1000), Math.floor(pts[pts.length - 1][0] / 1000)));
    if (pts.length && this.brti.length) this.projection('tick', x => x.onTick(x.lastTick()));
  }

  ohlc(venue, tMs, px, vol) {
    const b = this.bucket(venue, tMs);
    if (b.o == null) b.o = px; b.h = b.h == null ? px : Math.max(b.h, px); b.l = b.l == null ? px : Math.min(b.l, px); b.c = px;
    if (vol) b.v = (b.v || 0) + vol; b.n++;
  }

  onOkx(m) {
    if (!m.arg || !m.data) return;
    if (m.arg.channel === 'trades') for (const t of m.data) {
      const bv = OKX_BAR[t.instId]; if (bv) this.ohlc(bv, +t.ts, +t.px, +t.sz);
      if (t.instId !== 'BTC-USDT-SWAP' && t.instId !== 'BTC-USDT') { this.projector?.onAlt(t.instId, +t.ts, +t.px); continue; }
      this.projector?.onTrade('okx', +t.ts);
      const usd = +t.sz * (t.instId === 'BTC-USDT-SWAP' ? 0.01 : 1) * +t.px, b = this.bucket('okx', +t.ts);
      if (t.side === 'buy') b.tb += usd; else b.ts += usd; b.n++;
    } else if (m.arg.channel === 'mark-price') { for (const x of m.data) this.ohlc('ox_mark', +x.ts, +x.markPx, 0); }
    else if (m.arg.channel === 'index-tickers') { for (const x of m.data) this.ohlc('ox_index', +x.ts, +x.idxPx, 0); }
    else if (m.arg.channel === 'liquidation-orders') for (const d of m.data) {
      if (d.instId !== 'BTC-USDT-SWAP' && d.instId !== 'BTC-USD-SWAP') continue;
      for (const x of d.details || []) {
        const usd = d.instId === 'BTC-USD-SWAP' ? +x.sz * 100 : +x.sz * 0.01 * +x.bkPx, b = this.bucket('okx', +x.ts);
        if (x.posSide === 'long' || (x.posSide === 'net' && x.side === 'sell')) b.liq_l += usd; else b.liq_s += usd;
      }
    }
  }

  onByb(m) {
    if (!m.topic || !Array.isArray(m.data)) return;
    if (m.topic === 'publicTrade.BTCUSDT') for (const t of m.data) { const usd = +t.v * +t.p, b = this.bucket('byb', +t.T); if (t.S === 'Buy') b.tb += usd; else b.ts += usd; b.n++; this.projector?.onTrade('byb', +t.T); }
    else if (m.topic === 'allLiquidation.BTCUSDT') for (const x of m.data) { const usd = +x.v * +x.p, b = this.bucket('byb', +x.T); if (x.S === 'Buy') b.liq_l += usd; else b.liq_s += usd; }
  }

  onCb(m) {
    if (m.channel !== 'market_trades') return;
    for (const ev of m.events || []) {
      if (ev.type !== 'update') continue;                               // the snapshot on subscribe would double count
      const ts = (ev.trades || []).slice().sort((a, b) => +a.trade_id - +b.trade_id);
      for (const t of ts) {
        const px = +t.price, usd = +t.size * px;
        if (t.product_id === 'USDT-USD') { const u = this.bucket('cbu', Date.parse(t.time)); if (u.o == null) u.o = px; u.h = u.h == null ? px : Math.max(u.h, px); u.l = u.l == null ? px : Math.min(u.l, px); u.c = px; u.n++; continue; }
        if (t.product_id && t.product_id !== 'BTC-USD') continue;
        const b = this.bucket('cb', Date.parse(t.time));
        if (t.side === 'SELL') b.tb += usd; else b.ts += usd; b.n++;  // Coinbase reports the maker side (checked against ws-feed)
        if (b.o == null) b.o = px; b.h = b.h == null ? px : Math.max(b.h, px); b.l = b.l == null ? px : Math.min(b.l, px); b.c = px;
      }
    }
  }
}

// ---------- scoring ----------
// Calibration uses equal-count bins of the claimed probability (up to 10, at least 20 calls each), so a model whose
// outputs sit within a few points of 50 % still gets a readable reliability curve. A "call" is a prediction at least
// 0.1 point away from 50 %; exactly-50 % (no-edge) outputs are not counted as calls.
export function summarize(rows) {
  const by = {};
  for (const r of rows) (by[r.h + '|' + r.model] ||= []).push(r);
  return Object.values(by).map(rs => {
    const s = { h: rs[0].h, model: rs[0].model, n: rs.length, brier: 0, ll: 0, calls: 0, hits: 0, base: 0, mN: 0, mBrier: 0, mLL: 0 };
    const d = [], offs = {};
    for (const r of rs) {
      const p = Math.min(Math.max(r.p, 1e-4), 1 - 1e-4), y = r.up;
      s.brier += (p - y) ** 2; s.ll += -(y ? Math.log(p) : Math.log(1 - p)); s.base += y;
      if (Math.abs(r.p - 0.5) >= 0.001) { s.calls++; if ((r.p > 0.5) === (y === 1)) s.hits++; }
      const mid = marketMid(r);
      if (mid != null) { offs[r.off] = (offs[r.off] || 0) + 1; const q = Math.min(Math.max(mid, 1e-4), 1 - 1e-4); s.mN++; s.mBrier += (q - y) ** 2; s.mLL += -(y ? Math.log(q) : Math.log(1 - q)); d.push((p - y) ** 2 - (q - y) ** 2); }
    }
    const sorted = rs.slice().sort((a, b) => a.p - b.p), nb = Math.max(1, Math.min(10, Math.floor(sorted.length / 20))), bins = [];
    for (let b = 0; b < nb; b++) {
      const part = sorted.slice(Math.floor(b * sorted.length / nb), Math.floor((b + 1) * sorted.length / nb));
      bins.push({ n: part.length, lo: part[0].p, hi: part[part.length - 1].p, p: mean(part.map(r => r.p)), y: mean(part.map(r => r.up)) });
    }
    const dm = d.length ? mean(d) : null, dse = d.length > 1 ? Math.sqrt(d.reduce((a, x) => a + (x - dm) ** 2, 0) / (d.length - 1) / d.length) : null;
    return { h: s.h, model: s.model, n: s.n, brier: s.brier / s.n, logloss: s.ll / s.n, calls: s.calls, hit: s.calls ? s.hits / s.calls : null, upRate: s.base / s.n,
      mkt: s.mN ? { n: s.mN, brier: s.mBrier / s.mN, logloss: s.mLL / s.mN, dBrier: dm, dBrierSE: dse, offs } : null, bins };
  });
}
