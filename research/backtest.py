"""Walk-forward test of the projection on real windows.

  python research/backtest.py <dir> fit [quarter 0-3]          fit and predict (the quarters can run side by side)
  python research/backtest.py <dir> report [backtest.json]     score the saved calls; writes the track record the page shows

Each quarter of 2026 is predicted by a model fitted only on earlier data; the trust weights are re-estimated every day from
the 60 days before it. 15m windows are scored on official Kalshi settlements, 5m and 1h windows on the same settlement rule
computed from exchange prices. Kalshi's own price at the same minute is the yardstick.
"""
import json
import os
import sys

import numpy as np

from projection import CALLS, TRUST_DAYS, Grid, Model, day_sums, day_t, kalshi_outcomes, logloss, save_json, trust

START = '2024-12-12'
QUARTERS = [('2026-01-13', '2026-04-01'), ('2026-04-01', '2026-07-01'), ('2026-07-01', '2026-10-01'), ('2026-10-01', None)]
LEFT = {5: ((5, 4), (3, 2), (1, 1)), 15: ((15, 11), (10, 7), (6, 4), (3, 2), (1, 1)), 60: ((60, 40), (35, 20), (15, 6), (5, 1))}
BINS = (.5, .55, .6, .7, .8, .9, .95, .99, 1.0001)


def market_mids(path, G):
    """{(window minute, minutes in): Kalshi mid} where both sides exist and the spread is at most 10 points."""
    out, p = {}, os.path.join(path, 'candles.jsonl')
    if os.path.exists(p):
        for l in open(p):
            j = json.loads(l)
            for off, b, a, *_ in j['c']:
                if b is not None and a is not None and 0 <= a - b <= .10 and a > 0 and b < 1:
                    out[((j['a'] - G.t0) // 60, off // 60)] = (a + b) / 2
    return out


def fit(path, quarter, workers=4):
    probe = np.load(os.path.join(path, 'minute.npz'))
    t0, M = int(probe['t0']), len(probe['P']) - 1
    minute = lambda d: int((np.datetime64(d) - np.datetime64('1970-01-01')) / np.timedelta64(1, 's') - t0) // 60
    a, b = QUARTERS[quarter]
    ma, mb = minute(a), minute(b) if b else M - 60
    G = Grid(path, minute(START) + 300, ma - 60)
    model, y15 = Model(G, workers), kalshi_outcomes(path, G)
    d0, d1 = ma // 1440, mb // 1440
    H, g, _ = day_sums(model, d0 - TRUST_DAYS, d1, y15)
    th = {d: trust(H[d - d0:d - d0 + TRUST_DAYS].sum(0), g[d - d0:d - d0 + TRUST_DAYS].sum(0)) for d in range(d0, d1)}
    out = {k: [] for k in ('L', 'el', 'w', 'y', 'p0', 'p')}
    for L, els in CALLS.items():
        w = np.arange(d0 * 1440, d1 * 1440, L)
        y = (G.A[w + L] >= G.A[w]).astype(float)
        if L == 15:
            w, y = w[np.isfinite(y15[w])], y15[w][np.isfinite(y15[w])]
        T = np.array([th[k] for k in w // 1440])
        for el in els:
            p0, l0, B = model.call(w, L, el)
            for k, v in zip(out, (np.full(len(w), L), np.full(len(w), el), w, y, p0, 1 / (1 + np.exp(-(l0 + (B * T).sum(1)))))):
                out[k].append(v)
    np.savez(os.path.join(path, f'calls_{quarter}.npz'), t0=t0, **{k: np.concatenate(v) for k, v in out.items()})
    print(a, 'trust at the start', np.round(th[d0], 2), 'at the end', np.round(th[d1 - 1], 2), flush=True)


class Origin:
    t0 = 0


def load(path):
    rows, G = [], Origin()
    for i, (a, _) in enumerate(QUARTERS):
        z = np.load(os.path.join(path, f'calls_{i}.npz'))
        G.t0 = int(z['t0'])
        for L, els in CALLS.items():
            for el in els:
                k = (z['L'] == L) & (z['el'] == el)
                rows.append(dict(q=a, L=L, el=el, **{n: z[n][k] for n in ('w', 'y', 'p0', 'p')}))
    return rows, G


def apart(rows, G, mk):
    """15m windows where the projection and Kalshi's price differ: what each said, on the side the market favors more, and
    how often that side won."""
    R = [r for r in rows if r['L'] == 15]
    p, y, w = (np.concatenate([r[k] for r in R]) for k in ('p', 'y', 'w'))
    left = 15 - np.concatenate([np.full(len(r['w']), r['el']) for r in R])
    m = np.concatenate([[mk.get((v, r['el']), np.nan) for v in r['w']] for r in R])
    late = G.t0 + 60 * w >= np.datetime64('2026-07-01', 's').astype(int)
    print('\nprojection and market apart by (points), 15m windows: projection, market, came true')
    for name, per in (('before July', ~late), ('since July', late)):
        for hi, lo in ((14, 7), (6, 1)):
            for a, b in ((0, 5), (5, 10), (10, 100)):
                k = per & (left <= hi) & (left >= lo) & (100 * abs(p - m) >= a) & (100 * abs(p - m) < b)
                up = m[k] > p[k]
                print(f'{name} {hi}-{lo} min left, {a}-{b}: ' + ', '.join(f'{100 * np.where(up, v[k], 1 - v[k]).mean():.1f}' for v in (p, m, y)) + f' ({k.sum()} calls)')


def report(path, out=None):
    rows, G = load(path)
    mk = market_mids(path, G)
    print('\nlog loss in thousandths (lower is better); minus = full projection better; t allows for shared days')
    for L in CALLS:
        for q in dict.fromkeys(r['q'] for r in rows):
            for hi, lo in LEFT[L]:
                R = [r for r in rows if r['L'] == L and r['q'] == q and lo <= L - r['el'] <= hi]
                p, p0, y, w = (np.concatenate([r[k] for r in R]) for k in ('p', 'p0', 'y', 'w'))
                g = logloss(p, y) - logloss(p0, y)
                s = f"{L:2d}m from {q} {hi:2d}-{lo:2d} min left n={len(y):6d} range {logloss(p0, y).mean():6.1f} full {logloss(p, y).mean():6.1f} ({g.mean():+.2f}, t {day_t(g, w // 1440):+.1f}) side right {100 * ((p > .5) == (y > .5)).mean():.1f}%"
                if L == 15 and mk:
                    m = np.concatenate([[mk.get((v, r['el']), np.nan) for v in r['w']] for r in R])
                    k = np.isfinite(m)
                    if k.sum() > 1000:
                        d = logloss(p[k], y[k]) - logloss(np.clip(m[k], .002, .998), y[k])
                        s += f" | market n={k.sum()} {logloss(np.clip(m[k], .002, .998), y[k]).mean():6.1f}, full minus market {d.mean():+.1f} (t {day_t(d, w[k] // 1440):+.1f})"
                print(s)
    if mk:
        apart(rows, G, mk)
    rec = []
    for L in CALLS:
        for hi, lo in LEFT[L]:
            R = [r for r in rows if r['L'] == L and lo <= L - r['el'] <= hi]
            p, y = np.concatenate([r['p'] for r in R]), np.concatenate([r['y'] for r in R])
            said, won = np.maximum(p, 1 - p), np.where(p >= .5, y, 1 - y)
            for a, b in zip(BINS[:-1], BINS[1:]):
                k = (said >= a) & (said < b)
                if k.sum() >= 30:
                    rec.append([f'{L}m' if L < 60 else '1h', hi, lo, a, min(b, 1), int(k.sum()), round(float(said[k].mean()), 4), round(float(won[k].mean()), 4)])
    print('\nsaid -> came true')
    for r in rec:
        print(f'{r[0]:>3} {r[1]:2d}-{r[2]:2d} left  {100 * r[6]:5.1f}% -> {100 * r[7]:5.1f}%  n={r[5]}')
    if out:
        days = [r['w'] // 1440 for r in rows]
        iso = lambda d: str(np.datetime64(int(G.t0 + d * 86400), 's'))[:10]
        save_json(out, {'from': iso(min(d.min() for d in days)), 'to': iso(max(d.max() for d in days)), 'columns': ['h', 'leftHi', 'leftLo', 'binLo', 'binHi', 'n', 'said', 'true'], 'rows': rec})


if __name__ == '__main__':
    folder, step, *rest = sys.argv[1:]
    if step == 'report':
        report(folder, *rest[:1])
    else:
        for q in [int(rest[0])] if rest else range(len(QUARTERS)):
            fit(folder, q, 1 if rest else 4)
