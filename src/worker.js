// btc-indicator Worker: static page + API. Everything stateful lives in the Collector Durable Object.
export { Collector } from './collector.js';

// The object is created with a western-Europe location hint on its first get(): Bybit refuses US egress.
const col = env => env.COL.get(env.COL.idFromName('main'), { locationHint: 'weur' });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) return col(env).fetch(req);
    return env.ASSETS.fetch(req);
  },
  // every minute: wake the object so its alarm chain and sockets survive restarts
  async scheduled(evt, env, ctx) { ctx.waitUntil(col(env).fetch('https://col/api/ping')); },
};
