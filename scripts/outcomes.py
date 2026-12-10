"""Historical window outcomes, read through btc-window's public API (no Kalshi connection of our own).

  python3 scripts/outcomes.py <outDir> kalshi
      Settled KXBTC15M markets -> <outDir>/k_avg.json: {boundarySec: {fs: floor_strike of the market opening there,
      ev: expiration_value of the market closing there}}, i.e. the 60-s BRTI average before every 15-minute mark.
  python3 scripts/outcomes.py <outDir> pm <h> <fromSec> <toSec>
      Polymarket US windows by slug -> <outDir>/pm_<h>.jsonl (resumable): {h, start, ptb, settle, status}.
"""
import json, os, sys, time, datetime, urllib.request, urllib.parse, urllib.error, concurrent.futures as cf

B = 'https://btc-window.reloru.workers.dev'
UA = {'user-agent': 'btc-indicator-backfill/1.0'}   # Cloudflare rejects the default Python user agent (error 1010)


def get(u, tries=5):
    for a in range(tries):
        try:
            return json.load(urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=60))
        except urllib.error.HTTPError as e:
            if e.code in (400, 404):
                try:
                    return json.loads(e.read())
                except Exception:
                    return None
            time.sleep(1.5 * (a + 1))
        except Exception:
            time.sleep(1.5 * (a + 1))
    return None


def ts(s):
    return int(datetime.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp())


def kalshi(out):
    avg, cur, n = {}, '', 0
    while True:
        p = '/trade-api/v2/markets?series_ticker=KXBTC15M&status=settled&limit=1000' + ('&cursor=' + cur if cur else '')
        d = get(B + '/api/kalshi?p=' + urllib.parse.quote(p, safe='')) or {}
        ms = d.get('markets', [])
        for m in ms:
            if m.get('floor_strike') is not None:
                avg.setdefault(ts(m['open_time']), {})['fs'] = float(m['floor_strike'])
            if m.get('expiration_value'):
                avg.setdefault(ts(m['close_time']), {})['ev'] = float(m['expiration_value'])
        n += len(ms)
        cur = d.get('cursor') or ''
        print('kalshi markets', n, file=sys.stderr)
        if not cur or not ms:
            break
        time.sleep(1.2)
    json.dump({str(k): v for k, v in avg.items()}, open(os.path.join(out, 'k_avg.json'), 'w'))


def pm(out, h, t0, t1):
    L = {'5m': 300, '15m': 900, '1h': 3600}[h]
    path = os.path.join(out, f'pm_{h}.jsonl')
    done = set()
    if os.path.exists(path):
        done = {json.loads(l)['start'] for l in open(path)}

    def slug(t):
        return f"cpc-btc-updown-{h}-{datetime.datetime.fromtimestamp(t, datetime.UTC):%Y-%m-%d-%H%M}z"

    def one(t):
        d = get(B + '/api/pm?p=' + urllib.parse.quote('/v1/market/slug/' + slug(t), safe=''))
        m = (d or {}).get('market') or {}
        a = m.get('assetPriceTerms') or {}
        v = lambda x: float(x['value']) if x else None
        return {'h': h, 'start': t, 'ptb': v(a.get('priceToBeat')), 'settle': v(a.get('settlementPrice')), 'status': m.get('status')}

    todo = [t for t in range(t0 // L * L, t1, L) if t not in done]
    with open(path, 'a') as f, cf.ThreadPoolExecutor(6) as ex:
        for i, r in enumerate(ex.map(one, todo)):
            f.write(json.dumps(r) + '\n')
            if i % 500 == 0:
                f.flush()
                print(h, i, '/', len(todo), file=sys.stderr)


if __name__ == '__main__':
    out, kind = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    if kind == 'kalshi':
        kalshi(out)
    else:
        pm(out, sys.argv[3], int(sys.argv[4]), int(sys.argv[5]))
