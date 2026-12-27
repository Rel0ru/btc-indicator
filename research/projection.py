"""The projection model: chance that a BTC up/down window settles Up, at any moment inside the window.

Three layers, each fitted only on data before the period it is scored on:

1. Range   how far price can still move before settlement ("one expected move"), from past volatility over 5m..24h,
           recent sudden moves, trading activity and the time of day. Chance of Up = T(distance to target / expected move).
2. Lean    reversal readings (RSI 14 on 5m candles, EMA 9/21 gap on 15m candles, the run of 15m results, Bollinger
           position on 1m candles) and the ETH/SOL lead, as a shift of the log-odds. Weights depend on minutes left and
           on the distance from the target.
3. Trust   how much of each lean to use, plus the pull toward the 15-minute target near the quarter-hour, re-estimated
           from the last 60 days of real (clock-aligned) windows.

src/projection.js evaluates the same formulas live; scripts/check.mjs compares both on a fixture written by export.py.
Minute m means the moment 60*m seconds after the grid start; a value "at m" uses data up to that moment only.
"""
import json
import os
from concurrent.futures import ProcessPoolExecutor

import numba as nb
import numpy as np
import pandas as pd
from scipy.special import gammaln
from scipy.stats import t as student

NODES = (1, 2, 3, 4, 5, 7, 10, 12, 15, 20, 30, 45, 60)      # minutes left at which the range weights are fitted
KNOTS = (1, 3, 7, 15, 30, 60)                               # minutes left at which the lean weights are fitted
VOL = (5, 15, 60, 240, 1440)                                # volatility lookbacks, minutes
MOVES = (1, 2, 5, 15)                                       # recent-move lookbacks, minutes
ACT = (1, 5, 60)                                            # trading-activity lookbacks, minutes
BLEND = {5: .05, 15: .23, 60: .27, 240: .18, 1440: .08}     # quick volatility blend used to scale returns
LEAN = ('rsi', 'ema', 'streak', 'boll')                     # reversal readings (each with a weight per distance^2)
PULL = (1, 2, 3.5, 6, 9)                                    # knots of the target pull, minutes left (0 at the last)
PULL_PEAK = 1.25                                            # distance from the target, in expected moves, where the pull is strongest
TRUST = ('lean, 6+ min left', 'lean, under 6 min', 'ETH/SOL lead', 'pull 1m', 'pull 2m', 'pull 3-4m', 'pull 5-7m', 'calibration')
PRIOR = np.array([.6, .6, .6, 0, 0, 0, 0, 0.])              # prior trust: 60 % of the long-history lean, no pull
PRIOR_SD = np.array([.35, .35, .4, .12, .12, .12, .10, .03])
TRUST_DAYS = 60
CALLS = {15: tuple(range(15)), 5: tuple(range(5)), 60: (0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 52, 54, 56, 57, 58, 59)}
OVERLAP = {15: 1 / 6, 5: 1 / 3, 60: 1 / 8}                  # calls inside one window overlap; each counts this much
RIDGE = 4000.


# ---------------------------------------------------------------- series
def lag(x, k):
    y = np.full(len(x), np.nan)
    y[k:] = x[:-k] if k else x
    return y


def rsum(x, k):
    """Sum of the last k minutes (x[m] belongs to the minute ending at m)."""
    q = np.concatenate([[0.], np.nancumsum(x[1:])])
    y = np.full(len(x), np.nan)
    y[k:] = q[k:] - q[:-k]
    return y


@nb.njit(cache=True)
def ema(x, n, step):
    """EMA over candles of `step` minutes that end at the current minute (no half-formed candle)."""
    y = np.full(len(x), np.nan)
    a = 2 / (n + 1)
    for p in range(step):
        e = x[p]
        for i in range(p, len(x), step):
            e += a * (x[i] - e)
            y[i] = e
        for j in range(p, min(len(x), p + step * n * 3), step):
            y[j] = np.nan
    return y


@nb.njit(cache=True)
def rsi(x, n, step):
    """Wilder RSI over candles of `step` minutes ending now, scaled to -1..1 (0 = RSI 50)."""
    y = np.full(len(x), np.nan)
    a = 1 / n
    for p in range(step):
        u = d = 0.
        for i in range(p + step, len(x), step):
            c = x[i] - x[i - step]
            u += a * (max(c, 0) - u)
            d += a * (max(-c, 0) - d)
            y[i] = (u - d) / (u + d) if u + d > 0 else 0.
        for j in range(p, min(len(x), p + step * n * 5), step):
            y[j] = np.nan
    return y


class Grid:
    """Minute series written by data.py plus everything derived from them. fit_from/fit_to bound the data that the time-of-day
    profile and the volatility level may use."""

    def __init__(self, path, fit_from, fit_to):
        z = np.load(os.path.join(path, 'minute.npz'))
        self.path = path
        self.t0 = int(z['t0'])
        self.P, self.A, self.RV, self.NT = z['P'], z['A'], z['RV5'], z['NT']
        self.alt = [z['ETH'], z['SOL']]
        self.lp, self.lA, self.M = np.log(self.P), np.log(self.A), len(self.P) - 1
        idx = pd.to_datetime(self.t0 + 60 * np.arange(self.M + 1), unit='s', utc=True)
        et = idx.tz_convert('America/New_York')
        self.mod = np.asarray(et.hour) * 60 + np.asarray(et.minute)
        self.weekend = (np.asarray(et.day_of_week) >= 5).astype(int)
        self.hour = np.asarray(et.day_of_week) * 24 + self.mod / 60      # hour of the New York week, Monday 0:00 = 0
        self.evening = (np.asarray(et.hour) >= 16).astype(float)
        self.day = np.arange(self.M + 1) // 1440
        self.a, self.b = fit_from, fit_to
        self.profile = self._profile(fit_from, fit_to)
        self.week = self._week(fit_from, fit_to)
        level = np.interp(self.hour, np.arange(169), np.log(np.append(self.week, self.week[0])))
        self.season = self.profile[self.weekend, self.mod] * np.exp(level)
        self._s = np.concatenate([[0.], np.cumsum(self.season[1:])])
        self._r = np.concatenate([[0.], np.cumsum(self.RV[1:])])
        self.LV = {k: .5 * np.log(np.maximum(self.rv(k), 1e-13)) - .5 * np.log(self.past(k)) for k in VOL}
        q = sum(w * self.LV[k] for k, w in BLEND.items())
        self.level = (1 / sum(BLEND.values()) - 1) * float(np.nanmean(q[fit_from:fit_to]))
        self.sig = np.exp(q + self.level) * np.sqrt(self.past(60))      # volatility per sqrt(minute) now
        self._C = None

    def minute(self, day):
        return int((pd.Timestamp(day, tz='UTC').timestamp() - self.t0) // 60)

    def rv(self, k):
        y = np.full(self.M + 1, np.nan)
        y[k:] = (self._r[k:] - self._r[:-k]) / k
        return y

    def past(self, k):
        y = np.full(self.M + 1, np.nan)
        y[k:] = (self._s[k:] - self._s[:-k]) / k
        return y

    def _profile(self, a, b):
        """Variance by New York minute of day, weekday/weekend, relative to the surrounding day; smoothed, with the
        within-hour bursts and the US data-release/open minutes kept sharp."""
        r = np.concatenate([[0.], np.cumsum(self.RV[1:])])
        rel = np.full(self.M + 1, np.nan)
        rel[720:self.M - 720] = self.RV[720:self.M - 720] / ((r[1440:self.M] - r[:self.M - 1440]) / 1440)
        m, out = np.arange(max(a, 720), min(b, self.M) - 720), np.ones((2, 1440))
        k = np.exp(-.5 * (np.arange(-20, 21) / 7) ** 2)
        k /= k.sum()
        for w in (0, 1):
            q = m[self.weekend[m] == w]
            x = np.minimum(rel[q], np.nanquantile(rel[q], .9995))
            s = pd.Series(x).groupby(self.mod[q]).mean().reindex(range(1440)).values
            sm = np.convolve(np.concatenate([s[-20:], s, s[:20]]), k, 'valid')
            mh = np.array([(s / sm)[i::60].mean() for i in range(60)])
            mh /= mh.mean()
            burst = mh[np.arange(1440) % 60]
            sharp = np.isin(np.arange(1440), [511, 512, 571, 572, 601, 841, 871]) if w == 0 else np.zeros(1440, bool)
            out[w] = sm * burst * np.where(sharp, np.maximum(s / sm / burst, 1), 1)
        return out

    def _week(self, a, b):
        """How busy the day around each hour of the New York week usually is, relative to the week around it (variance)."""
        r = np.concatenate([[0.], np.cumsum(self.RV[1:])])
        m = np.arange(max(a, 5040), min(b, self.M) - 5040)
        m = m[m % 60 == 0]
        x = np.log((r[m + 720] - r[m - 720]) / 1440) - np.log((r[m + 5040] - r[m - 5040]) / 10080)
        return np.exp(pd.Series(x).groupby(self.hour[m].astype(int)).mean().reindex(range(168)).values)

    def ahead(self, tau):
        """Season over the remaining minutes; the final minute counts one third because settlement averages it."""
        y, e = np.full(self.M + 1, np.nan), self.M - tau
        i = np.arange(e + 1)
        y[:e + 1] = (self._s[i + tau - 1] - self._s[i]) + self.season[i + tau] / 3
        return y

    def activity(self, k):
        base = np.log(np.maximum(rsum(self.NT, 1440) / 1440, 1))
        return np.log(np.maximum(rsum(self.NT, k) / k, .5)) - base - np.log(self.past(k))

    def range_columns(self):
        if self._C is None:
            move = [np.log1p(((self.lp - lag(self.lp, k)) / (self.sig * np.sqrt(k))) ** 2) for k in MOVES]
            c = [np.ones(self.M + 1)] + [self.LV[k] for k in VOL] + move + [self.activity(k) for k in ACT]
            self._C = np.column_stack(c)
        return self._C

    def readings(self):
        """The lean's indicators, unscaled."""
        lp, sig, f = self.lp, self.sig, {}
        f['rsi'] = rsi(lp, 14, 5)
        f['ema'] = (ema(lp, 9, 15) - ema(lp, 21, 15)) / (sig * np.sqrt(315))
        s = pd.Series(lp - lp[0])
        f['boll'] = np.clip((s - s.rolling(20).mean()).values / (2 * np.maximum(s.rolling(20).std(ddof=0).values, 1e-8)), -3, 3)
        q = self.A[::15]
        r = np.concatenate([[0.], np.where(q[1:] >= q[:-1], 1., -1.)])
        run = np.zeros(len(q))
        for i in range(1, len(q)):
            run[i] = run[i - 1] + r[i] if r[i] * run[i - 1] > 0 else r[i]
        f['streak'] = np.clip(run[np.arange(self.M + 1) // 15], -6, 6)
        z, lead = (lp - lag(lp, 1)) / sig, []
        for c in self.alt:
            d = np.log(c) - lag(np.log(c), 1)
            lead.append(np.clip(d / np.sqrt(rsum(np.nan_to_num(d ** 2), 240) / 240) - z, -6, 6))
        f['alt'] = (lead[0] + lead[1]) / 2
        return f

    def strength(self):
        """Reversal is stronger in thin conditions: US evening, weekends, and just after volatility jumps."""
        rising = np.clip(np.nan_to_num(self.LV[5] - self.LV[60]), -1, 1)
        return 1 + .3 * self.evening + .45 * self.weekend + .45 * rising


# ---------------------------------------------------------------- layer 1: range
def t_loglik(r, ls, nu):
    return gammaln((nu + 1) / 2) - gammaln(nu / 2) - .5 * np.log(nu * np.pi) - ls - (nu + 1) / 2 * np.log1p((r * np.exp(-ls)) ** 2 / nu)


def fit_range_node(X, r, offset, iters=40):
    """log(expected move) = offset + X g, move / expected move ~ Student t(nu); maximum likelihood by Fisher scoring."""
    g, nu, H0 = np.zeros(X.shape[1]), 4.5, X.T @ X
    for j in range(iters):
        u = (r * np.exp(-offset - X @ g)) ** 2
        step = np.linalg.solve(H0 * (2 * nu / (nu + 3)) + 1e-6 * np.eye(len(g)), X.T @ ((nu + 1) * u / (nu + u) - 1))
        g += step
        if j % 5 == 4:
            grid = np.arange(2.6, 9, .2)
            nu = grid[np.argmax([t_loglik(r, offset + X @ g, n).mean() for n in grid])]
        if np.abs(step).max() < 1e-6 and j > 10:
            break
    return g, float(nu)


_G = None                                                    # grid shared with worker processes (fork)


def _node(tau):
    G = _G
    m = np.arange(G.a, G.b - tau, 2)
    r, off, X = G.lA[m + tau] - G.lp[m], .5 * np.log(G.ahead(tau)[m]), G.range_columns()[m]
    ok = np.isfinite(X).all(1) & np.isfinite(r)
    X, r, off, we = X[ok], r[ok], off[ok], G.weekend[m][ok]
    g, _ = fit_range_node(X, r, off)
    u = r * np.exp(-off - X @ g)                              # weekend moves are smaller at the core with fatter tails
    return tau, (g, [fit_range_node(np.ones(((we == k).sum(), 1)), u[we == k], 0.) for k in (0, 1)])


def at(nodes, values, tau):
    """Linear interpolation in log(minutes left)."""
    k, l = np.log(nodes), np.log(min(max(tau, nodes[0]), nodes[-1]))
    i = int(np.clip(np.searchsorted(k, l) - 1, 0, len(k) - 2))
    f = (l - k[i]) / (k[i + 1] - k[i])
    return values[i] * (1 - f) + values[i + 1] * f


# ---------------------------------------------------------------- layer 2: lean
def hats(tau, knots=KNOTS):
    l, k = np.log(max(tau, 1)), np.log(knots)
    return np.array([np.interp(l, k, np.eye(len(k))[i]) for i in range(len(k))])


def pull_shape(z):
    """The pull grows to 1 at PULL_PEAK expected moves from the 15-minute target and is gone beyond about three."""
    x = z / PULL_PEAK
    return x * np.exp((1 - x * x) / 2)


class Model:
    def __init__(self, G, workers=4):
        """Fits range and lean on [G.a, G.b)."""
        global _G
        _G = G
        G.range_columns()
        with ProcessPoolExecutor(workers) as ex:
            nodes = dict(ex.map(_node, NODES))
        self.g = np.array([nodes[t][0] for t in NODES])
        self.shift = np.array([[k[0][0] for k in nodes[t][1]] for t in NODES])      # log scale and tail: weekday, weekend
        self.nu = np.array([[k[1] for k in nodes[t][1]] for t in NODES])
        self.stats = {}
        for n, x in G.readings().items():
            r = x[G.a:G.b:3]
            r = r[np.isfinite(r)]
            hi = float(np.quantile(np.abs(r), .995))
            self.stats[n] = (hi, float(np.sqrt((np.clip(r, -hi, hi) ** 2).mean())))
        self.use(G)
        self.w = self._fit_lean()

    def use(self, G):
        """Point the model at a grid (its fitted time-of-day profile and level come with it)."""
        self.G = G
        r = G.readings()
        self.X = {n: np.nan_to_num(np.clip(r[n], -h, h) / s) for n, (h, s) in self.stats.items()}
        self.S = G.strength()
        self._cache = {}
        return self

    def expected_move(self, tau):
        if tau not in self._cache:
            g, k = at(NODES, self.g, tau), self.G.weekend
            s = np.sqrt(self.G.ahead(tau)) * np.exp(np.nan_to_num(self.G.range_columns()) @ g + at(NODES, self.shift, tau)[k])
            self._cache[tau] = (s, at(NODES, self.nu, tau)[k])
        return self._cache[tau]

    def lean_design(self, m, z):
        R = np.column_stack([self.X[n][m] * self.S[m] for n in LEAN])
        return np.concatenate([R, R * np.minimum(z * z, 4.)[:, None], self.X['alt'][m][:, None]], 1)

    def _fit_lean(self):
        """Pooled logistic step around the range layer over every minute as a window start (5m, 15m, 1h windows)."""
        G, nb_ = self.G, 2 * len(LEAN) + 1
        H, g = np.zeros((nb_ * len(KNOTS),) * 2), np.zeros(nb_ * len(KNOTS))
        for tau in NODES:
            s, nu = self.expected_move(tau)
            K, Ht, gt, n = np.kron(np.eye(nb_), hats(tau)[None, :]), np.zeros((nb_, nb_)), np.zeros(nb_), 0
            for L in (5, 15, 60):
                if L < tau:
                    continue
                w = np.arange(G.a, G.b - L)
                m = w + L - tau
                z = (G.lp[m] - G.lA[w]) / s[m]
                p = student.cdf(z, nu[m])
                B = self.lean_design(m, z)
                Ht += (B * (p * (1 - p))[:, None]).T @ B
                gt += B.T @ ((G.A[w + L] >= G.A[w]) - p)
                n += len(w)
            H += K.T @ Ht @ K / n * 1e6
            g += K.T @ gt / n * 1e6
        return np.linalg.solve(H + RIDGE * np.eye(len(g)), g).reshape(nb_, len(KNOTS))

    # ------------------------------------------------------------ calls
    def call(self, w, L, el):
        """State `el` minutes into the windows of length L starting at minutes w -> (range p, its log-odds, trust design)."""
        G, tau, m = self.G, L - el, w + el
        s, nu = self.expected_move(tau)
        z = (G.lp[m] - G.lA[w]) / s[m]
        p0 = np.clip(student.cdf(z, nu[m]), 1e-5, 1 - 1e-5)
        l0 = np.log(p0 / (1 - p0))
        c = self.w @ hats(tau)
        D = self.lean_design(m, z)
        lean, alt = D[:, :-1] @ c[:-1], D[:, -1] * c[-1]
        B = np.zeros((len(m), len(TRUST)))
        late = float(np.clip(6 - tau, 0, 1))
        B[:, 0], B[:, 1], B[:, 2], B[:, 7] = lean * (1 - late), lean * late, alt, l0
        if tau < PULL[-1]:
            end = w + L
            k = end % 15 == 0                                # only windows that settle on a quarter-hour
            z15 = (G.lp[m] - G.lA[np.maximum(end - 15, 0)]) / s[m]
            pull = np.where(k, -pull_shape(z15), 0.)
            for j in range(4):
                B[:, 3 + j] = pull * np.interp(tau, PULL, np.eye(5)[j])
        return p0, l0, B


# ---------------------------------------------------------------- layer 3: trust
def day_sums(model, day_from, day_to, outcome15=None):
    """Per-day sufficient statistics of the trust fit on real windows (grouped by the day the window settles)."""
    G, d0, n = model.G, day_from, day_to - day_from
    H, g, c = np.zeros((n, 8, 8)), np.zeros((n, 8)), np.zeros(n)
    for L, els in CALLS.items():
        w = np.arange(day_from * 1440 // L * L, min(day_to * 1440, G.M - L), L)
        w = w[w > 3000]
        y = (G.A[w + L] >= G.A[w]).astype(float)
        if L == 15 and outcome15 is not None:                # official Kalshi settlements where known
            y = np.where(np.isfinite(outcome15[w]), outcome15[w], y)
        d = (w + L) // 1440 - d0
        for el in els:
            p0, _, B = model.call(w, L, el)
            W = p0 * (1 - p0)
            for k in range(n):
                q = d == k
                H[k] += OVERLAP[L] * (B[q] * W[q][:, None]).T @ B[q]
                g[k] += OVERLAP[L] * B[q].T @ (y - p0)[q]
                c[k] += q.sum()
    return H, g, c


def trust(H, g):
    """Posterior mean of the trust weights given summed statistics."""
    Q = np.diag(1 / PRIOR_SD ** 2)
    return np.linalg.solve(H + Q, g + Q @ PRIOR)


def kalshi_outcomes(path, G):
    """Official 15m results on the minute grid (nan where unknown). Rows: open, close, strike, settlement, up."""
    k = np.load(os.path.join(path, 'kalshi.npy'))
    y = np.full(G.M + 1, np.nan)
    m = ((k[:, 0] - G.t0) // 60).astype(int)
    ok = (m >= 0) & (m <= G.M)
    y[m[ok]] = k[ok, 4]
    return y


def logloss(p, y):
    p = np.clip(p, 1e-4, 1 - 1e-4)
    return -np.where(np.asarray(y) > 0, np.log(p), np.log(1 - p)) * 1000


def day_t(g, day):
    """t-statistic of a mean difference, allowing for anything shared within a day."""
    s = np.bincount(day - day.min(), g)
    return g.sum() / np.sqrt((s ** 2).sum())


def save_json(path, obj):
    with open(path, 'w') as f:
        json.dump(obj, f, separators=(',', ':'))
