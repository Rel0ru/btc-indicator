"""Download and build the research data. Resumable; about 2.5 GB of downloads for two years.

  python research/data.py <dir> prices [from=2024-12-01] [to=yesterday]   Binance archive -> <dir>/minute.npz
  python research/data.py <dir> kalshi                                    settled KXBTC15M windows -> <dir>/kalshi.npy
  python research/data.py <dir> candles                                   Kalshi's price each minute -> <dir>/candles.jsonl

Prices come from Binance's public 1-second archive (data.binance.vision): over 32,720 real Kalshi windows the same window
computed from it settles the same way 98.5 % of the time, and its volatility matches BRTI within about 3 %. Kalshi data is
read from the public historical and live market endpoints at a paced rate (about an hour for a year of candles).
"""
import concurrent.futures as cf
import datetime as dt
import io
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

import numpy as np
import pandas as pd

ARCHIVE = 'https://data.binance.vision/data'
KALSHI = 'https://external-api.kalshi.com/trade-api/v2'
UA = {'user-agent': 'btc-indicator-research/1.0', 'accept': 'application/json'}


def fetch(url, tries=5):
    for a in range(tries):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120).read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(1.5 * (a + 1))
        except OSError:
            time.sleep(1.5 * (a + 1))
    raise RuntimeError('failed ' + url)


def archive_files(series, first, last):
    """Monthly zips for whole past months, daily zips for the last partial month. series: path template, symbol, interval."""
    kind, sym, iv = series
    d = dt.date(first.year, first.month, 1)
    while d <= last:
        nxt = (d.replace(day=28) + dt.timedelta(4)).replace(day=1)
        if nxt <= last:
            yield f'{ARCHIVE}/{kind}/monthly/klines/{sym}/{iv}/{sym}-{iv}-{d:%Y-%m}.zip', f'{sym}-{iv}-{kind[:4]}-{d:%Y-%m}.zip'
        else:
            for k in range((last - d).days + 1):
                x = d + dt.timedelta(k)
                yield f'{ARCHIVE}/{kind}/daily/klines/{sym}/{iv}/{sym}-{iv}-{x}.zip', f'{sym}-{iv}-{kind[:4]}-{x}.zip'
        d = nxt


def read_klines(path, cols):
    z = zipfile.ZipFile(path)
    raw = z.read(z.namelist()[0])
    d = pd.read_csv(io.BytesIO(raw), header=0 if raw[:4] == b'open' else None).iloc[:, cols].to_numpy(dtype=float, copy=True)
    t = d[:, 0]
    d[:, 0] = np.where(t > 1e14, t / 1e6, t / 1e3)           # the archive switched to microseconds in 2025
    return d


def prices(out, first, last):
    raw = os.path.join(out, 'binance')
    os.makedirs(raw, exist_ok=True)
    sets = {'btc': ('spot', 'BTCUSDT', '1s'), 'eth': ('spot', 'ETHUSDT', '1m'), 'sol': ('spot', 'SOLUSDT', '1m'), 'perp': ('futures/um', 'BTCUSDT', '1m')}
    files = {k: list(archive_files(s, first, last)) for k, s in sets.items()}

    def get(job):
        url, name = job
        p = os.path.join(raw, name)
        if not os.path.exists(p):
            b = fetch(url)
            if b is None:
                return print('not published yet:', name)
            open(p + '.part', 'wb').write(b)
            os.rename(p + '.part', p)
    with cf.ThreadPoolExecutor(6) as ex:
        list(ex.map(get, [f for v in files.values() for f in v]))
    t0 = int(dt.datetime(first.year, first.month, 1, tzinfo=dt.UTC).timestamp())
    have = lambda k: [os.path.join(raw, n) for _, n in files[k] if os.path.exists(os.path.join(raw, n))]
    end = max(int(read_klines(have('btc')[-1], [0])[-1, 0]) + 1, t0 + 60)
    M = (end - t0) // 60
    S = {k: np.zeros(M + 1) for k in ('P', 'A', 'RV5', 'V', 'TB', 'NT', 'H', 'L')}
    tail = None                                              # last 61 closes of the previous file, for the averages
    for p in have('btc'):                                    # one file at a time keeps memory small
        d = read_klines(p, [0, 2, 3, 4, 5, 8, 9])
        sec = (d[:, 0] - t0).astype(int)
        n0, n1 = sec[0], sec[-1] + 1
        c = pd.Series(d[:, 3], index=sec).reindex(range(n0, n1)).ffill().values
        full = np.concatenate([tail if tail is not None else np.full(61, c[0]), c])
        cs, r5 = np.concatenate([[0.], np.cumsum(full)]), np.log(full[61 - 1:])[::5]
        m = np.arange(n0 // 60 + 1, n1 // 60 + 1)
        i = 60 * m - n0 + 61                                 # index in `full` just after the last second before minute m
        S['P'][m] = full[i - 1]                              # price at time t = close of second t-1
        S['A'][m] = (cs[i - 1] - cs[i - 61]) / 60            # average of the 60 one-second values stamped [t-60, t)
        S['RV5'][m] = (np.diff(r5)[:len(m) * 12] ** 2).reshape(len(m), 12).sum(1)
        for k, j, f in (('H', 1, 'max'), ('L', 2, 'min'), ('V', 4, 'sum'), ('NT', 5, 'sum'), ('TB', 6, 'sum')):
            g = getattr(pd.Series(d[:, j]).groupby(sec // 60 + 1), f)()
            S[k][g.index.values] = g.values
        tail = full[-61:]
    S['P'][0] = S['P'][1]
    S['A'][0] = S['A'][1]
    for k, names in (('eth', {'ETH': 1}), ('sol', {'SOL': 1}), ('perp', {'UC': 1, 'UV': 2, 'UTB': 3})):
        for n in names:
            S[n] = np.full(M + 1, np.nan)
        for p in have(k):
            d = read_klines(p, [0, 4, 5, 9])
            m = ((d[:, 0] - t0) // 60).astype(int) + 1
            ok = (m >= 0) & (m <= M)
            for n, j in names.items():
                S[n][m[ok]] = d[ok, j]
        for n in ('ETH', 'SOL', 'UC'):
            if n in names:
                S[n] = pd.Series(S[n]).ffill(limit=10).bfill(limit=10).values
    np.savez(os.path.join(out, 'minute.npz'), t0=t0, **S)
    print('minutes', M, 'to', dt.datetime.fromtimestamp(t0 + 60 * M, dt.UTC))


def ts(s):
    return int(dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp())


class Pace:
    """At most `rate` requests a second across threads; a 429 pauses everyone briefly."""

    def __init__(self, rate):
        self.rate, self.next, self.lock = rate, time.time(), threading.Lock()

    def get(self, url):
        for a in range(30):
            with self.lock:
                t = max(self.next, time.time())
                self.next = t + 1 / self.rate
            time.sleep(max(0, t - time.time()))
            try:
                return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60))
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    return None
                with self.lock:
                    self.next = max(self.next, time.time() + (.6 if e.code == 429 else 1.5))
            except OSError:
                time.sleep(1)
        return None


def kalshi(out):
    pace, rows, tiers = Pace(2), {}, {'hist': '/historical/markets', 'live': '/markets'}
    for tier, path in tiers.items():
        cur = ''
        while True:
            q = {'series_ticker': 'KXBTC15M', 'limit': 1000, **({'status': 'settled'} if tier == 'live' else {}), **({'cursor': cur} if cur else {})}
            d = pace.get(f'{KALSHI}{path}?{urllib.parse.urlencode(q)}') or {}
            for m in d.get('markets', []):
                if m.get('floor_strike') and m.get('expiration_value') and m['floor_strike'] > 1000:
                    rows[m['ticker']] = (ts(m['open_time']), ts(m['close_time']), float(m['floor_strike']), float(str(m['expiration_value']).replace(',', '')), float(m['result'] == 'yes'), tier)
            cur = d.get('cursor') or ''
            print(tier, len(rows), flush=True)
            if not cur or not d.get('markets'):
                break
    json.dump(rows, open(os.path.join(out, 'kalshi.json'), 'w'))
    np.save(os.path.join(out, 'kalshi.npy'), np.array(sorted(r[:5] for r in rows.values()), float))


def candles(out):
    rows, path, pace = json.load(open(os.path.join(out, 'kalshi.json'))), os.path.join(out, 'candles.jsonl'), Pace(12)
    done = {json.loads(l)['a'] for l in open(path)} if os.path.exists(path) else set()
    todo = sorted(((k, r) for k, r in rows.items() if r[0] not in done), key=lambda x: -x[1][0])
    num = lambda q, n: None if q.get(n + '_dollars', q.get(n)) is None else float(q.get(n + '_dollars', q.get(n)))

    def one(job):
        k, r = job
        base = f'{KALSHI}/historical/markets/{k}' if r[5] == 'hist' else f'{KALSHI}/series/KXBTC15M/markets/{k}'
        d = pace.get(f'{base}/candlesticks?start_ts={r[0]}&end_ts={r[1]}&period_interval=1')
        return d and {'a': r[0], 'c': [[c['end_period_ts'] - r[0], num(c['yes_bid'], 'close'), num(c['yes_ask'], 'close')] for c in d.get('candlesticks') or []]}
    with open(path, 'a') as f, cf.ThreadPoolExecutor(8) as ex:
        for i, r in enumerate(ex.map(one, todo)):
            if r:
                f.write(json.dumps(r, separators=(',', ':')) + '\n')
            if i % 500 == 0:
                f.flush()
                print(i, '/', len(todo), flush=True)


if __name__ == '__main__':
    folder, what, *rest = sys.argv[1:]
    os.makedirs(folder, exist_ok=True)
    if what == 'prices':
        day = lambda i, d: dt.date.fromisoformat(rest[i]) if len(rest) > i else d
        prices(folder, day(0, dt.date(2024, 12, 1)), day(1, dt.datetime.now(dt.UTC).date() - dt.timedelta(1)))
    else:
        {'kalshi': kalshi, 'candles': candles}[what](folder)
