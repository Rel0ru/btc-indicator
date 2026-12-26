"""Test bench for a new direction indicator: does it add anything to the projection as it is?

  python research/screen.py <dir>            runs every candidate below
  python research/screen.py <dir> taker_15m  runs the named ones

Add a function to CANDIDATES that returns one value per minute (known at that minute, positive = expected to mean Up). The
model is fitted on data before 2026-06-01; the candidate's two weights (at the target, and per squared distance) are fitted on
the same data on top of it, then scored on everything after. A candidate is worth adding when the gain is negative (lower
error) with t below about -3 at several times left and its slope has the same sign in every period. A signal built from one
exchange's price against another's shows a gain here even when it only sees that exchange catching up (futures_gap does);
predicting a second price source tells the two apart.
"""
import sys

import numpy as np

from projection import LEAN, Grid, Model, day_t, ema, hats, lag, logloss, rsi, rsum

SPLIT = '2026-06-01'
PERIODS = ('2024-12-12', '2025-09-01', '2026-01-01', '2026-06-01', '2026-10-01', '2027-01-01')


def z(G, k):
    return (G.lp - lag(G.lp, k)) / (G.sig * np.sqrt(k))


def taker(G, k, buy='TB', vol='V'):
    d = G.raw
    return (2 * rsum(d[buy], k) - rsum(d[vol], k)) / np.maximum(rsum(d[vol], k), 1e-9)


CANDIDATES = {
    'taker_15m': lambda G: taker(G, 15),
    'perp_taker_15m': lambda G: taker(G, 15, 'UTB', 'UV'),
    'momentum_60m': lambda G: z(G, 60),
    'momentum_24h': lambda G: z(G, 1440),
    'macd_hist_5m': lambda G: (lambda m: (m - ema(np.nan_to_num(m), 9, 5)) / (G.sig * np.sqrt(45)))(ema(G.lp, 12, 5) - ema(G.lp, 26, 5)),
    'rsi2_5m': lambda G: rsi(G.lp, 2, 5),
    'volume_x_move_5m': lambda G: np.log(np.maximum(rsum(G.raw['V'], 5) / 5, 1e-9) / (rsum(G.raw['V'], 1440) / 1440)) * np.clip(z(G, 5), -3, 3),
    'futures_gap': lambda G: (lambda g: g - rsum(np.nan_to_num(g), 60) / 60)(np.log(G.raw['UC']) - G.lp),
    'round_1000': lambda G: (lambda x: np.where(np.abs(x) < 1.5, x, 0))(np.log(np.round(G.P / 1000) * 1000 / G.P) / (G.sig * np.sqrt(15))),
}


def main(path, names):
    probe = Grid(path, 16140, 700000)
    minute = [probe.minute(p) for p in PERIODS]
    split, last = probe.minute(SPLIT), probe.M - 61
    G = Grid(path, minute[0] + 300, split - 60)
    G.raw = dict(np.load(path + '/minute.npz'))
    model = Model(G)
    tests = [(5, 0), (15, 0), (15, 5), (15, 10), (60, 0), (60, 30)]
    base = {}
    for L, el in tests:
        w = np.arange(G.a, last)
        p0, l0, _ = model.call(w, L, el)
        m = w + el
        zd = (G.lp[m] - G.lA[w]) / model.expected_move(L - el)[0][m]
        c = model.w @ hats(L - el)
        l = l0 + model.lean_design(m, zd) @ c
        base[(L, el)] = (w, m, np.minimum(zd * zd, 4), l, (G.A[w + L] >= G.A[w]).astype(float))
    print('gain in log loss (thousandths) on', SPLIT, 'onward with its day-t; then the slope in each period', PERIODS[:-1])
    for n in names:
        x = CANDIDATES[n](G).astype(float)
        r = x[G.a:split:3]
        r = r[np.isfinite(r)]
        hi = np.quantile(np.abs(r), .995)
        x = np.nan_to_num(np.clip(x, -hi, hi) / np.clip(r, -hi, hi).std())
        out = []
        for (L, el), (w, m, far, l, y) in base.items():
            p = 1 / (1 + np.exp(-l))
            X = np.column_stack([x[m], x[m] * far])
            tr, te = w < split - 60, w >= split
            W = p * (1 - p)
            b = np.linalg.solve((X[tr] * W[tr][:, None]).T @ X[tr] + 2000 * np.eye(2), X[tr].T @ (y - p)[tr])
            q = 1 / (1 + np.exp(-(l + X @ b)))
            g = (logloss(q, y) - logloss(p, y))[te]
            s = X @ b
            sl = [(s * (y - p))[k].sum() / (W * s * s)[k].sum() for k in ((w >= a) & (w < b_) for a, b_ in zip(minute[:-1], minute[1:])) if k.sum() > 5000]
            out.append(f'{L}m+{el}: {g.mean():+.2f} (t {day_t(g, w[te] // 1440):+.1f}) [' + ' '.join(f'{v:+.1f}' for v in sl) + ']')
        print(f'{n:18s}', ' | '.join(out), flush=True)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2:] or list(CANDIDATES))
