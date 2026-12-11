// Deribit relay for btc-indicator. Deribit refuses Cloudflare egress, so this runs on a machine it accepts (the
// user's Oracle VM) and posts Deribit's responses to the collector a moment after each 5-minute open.
//   node relay/deribit-relay.mjs --init   create the signing key (once) and print its public key for RELAY_PUBKEY
//   node relay/deribit-relay.mjs --once   fetch and post for the current open, then exit (test)
//   node relay/deribit-relay.mjs          run forever (systemd: relay/btc-indicator-relay.service)
// Posts are gzip(JSON {T, sources}) signed with Ed25519 over `${ts}.` + body; only the public key leaves this machine.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { relayPlan, fetchAll } from '../src/sources.js';

const VERSION = 1;
const DIR = process.env.RELAY_DIR || path.join(os.homedir(), '.config', 'btc-indicator-relay');
const KEY = path.join(DIR, 'ed25519.pem');
const URL_ = process.env.RELAY_URL || 'https://btc-indicator.reloru.workers.dev/api/relay';
const DELAY_MS = 800;                     // after the open: Deribit's DVOL candle for the last minute has closed
const log = (...a) => console.log(new Date().toISOString(), ...a);

function loadKey() {
  if (!fs.existsSync(KEY)) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(KEY, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  }
  return crypto.createPrivateKey(fs.readFileSync(KEY));
}
const pubB64 = k => crypto.createPublicKey(k).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

async function relayOnce(T) {
  const sources = await fetchAll(relayPlan(T), { timeoutMs: 6000, retries: 2 });
  const body = zlib.gzipSync(JSON.stringify({ T, version: VERSION, host: os.hostname(), sources }));
  for (let a = 0; a < 3; a++) {
    const ts = String(Date.now()), sig = crypto.sign(null, Buffer.concat([Buffer.from(ts + '.'), body]), key).toString('base64');
    try {
      const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-relay-ts': ts, 'x-relay-sig': sig }, body, signal: AbortSignal.timeout(10000) });
      const txt = await r.text();
      log('T', T, 'sources', Object.entries(sources).map(([k, v]) => `${k}:${v.status}`).join(' '), 'kB', (body.length / 1024).toFixed(0), '->', r.status, txt.slice(0, 120));
      if (r.ok || r.status === 401 || r.status === 400) return r.ok;
    } catch (e) { log('post failed', e.message); }
    await new Promise(r => setTimeout(r, 2000));
  }
  return false;
}

const key = loadKey();
if (process.argv.includes('--init')) { console.log(pubB64(key)); process.exit(0); }
if (process.argv.includes('--once')) { const ok = await relayOnce(Math.floor(Date.now() / 300000) * 300); process.exit(ok ? 0 : 1); }
log('relay started, posting to', URL_, 'key', pubB64(key));
for (;;) {
  const next = (Math.floor(Date.now() / 300000) + 1) * 300000;
  await new Promise(r => setTimeout(r, next + DELAY_MS - Date.now()));
  try { await relayOnce(next / 1000); } catch (e) { log('error', e.stack || e); }
}
