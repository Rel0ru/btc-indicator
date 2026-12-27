# btc-indicator

Cloudflare Worker + one Durable Object (`Collector`) + R2 bucket `btc-indicator-raw` + a static page. It gives a live
in-window projection of Kalshi/Polymarket US BTC up/down windows (5m, 15m, 1h) from sets of indicators, next to the
market, with a track record, plus the earlier models that call each window at its open. README.md documents data
sources, the settlement rule, the projection, the models and the API; research/README.md the evidence behind them.

## Layout

- `src/worker.js`: routes `/api/*` to the DO (`idFromName('main')`, `locationHint: 'weur'`), cron every minute pings it.
- `src/collector.js`: DO. Alarm scheduler (snapshot at T+1.5 s for every 5-min open T, quotes at +10/30/60/120 s,
  minute housekeeping: flow flush, outcome resolution). Hourly refit: 18 jobs (3 horizons × 6 live kinds) queued at minute
  6, one per minute at 60-180 s into a 5-min block; each logs rows and features to `log` (kind `fit`). Training data
  is streamed from SQLite into typed columns, capped at 120 days. The Workers clock does not advance during
  computation, so time refits from outside: wall time of `POST /api/admin/refit` (2.3 s for six models on 2026-12-10;
  a 128 MB-heap benchmark with 60 days of live rows put the heaviest single job at 9.4 s). Sockets: btc-window `/api/ws`
  (BRTI, PM/Kalshi quotes), OKX, Bybit, Coinbase. SQLite tables: `brti`, `snaps`, `windows`, `quotes`, `preds`,
  `flow`, `models`, `gates`, `log`.
- `src/sources.js`: REST inputs per snapshot. `src/features.js`: feature definitions shared by live and backfill.
  `src/model.js`: logistic regression, walk-forward refits. `src/util.js`: slugs/tickers, settlement rule.
- `src/projection.js` (pure engine: state of the window + indicators -> chance), `src/projection-model.js` (weights,
  generated), `src/projector.js` (runs it inside the Collector). `Projector` gets every BRTI tick from `addBrti` and
  every OKX/Bybit trade; when the tick of a minute mark arrives it records the calls due (`CALLS`) in `proj`. Outcomes
  come through `resolveOutcomes` → `onOutcome`, which also adds them to the totals in `proj_sum`. At minute 20 of each hour
  it closes finished UTC days into `proj_day` and refits the trust weights. SQLite tables: `mins` (minute closes,
  settlement averages and variance, rebuilt from `brti` when missing), `proj`, `proj_sum`, `proj_day`. All calls into it go through
  `Collector.projection()`, which logs a fault (`log` kind `projection`) and lets collection continue.
- `research/`: Python that built and tested the projection (`data.py`, `projection.py`, `backtest.py`, `export.py`) and
  `screen.py`, a test bench for new indicators. `public/backtest.json` is the track record it writes for the page.
- `public/index.html`: the whole page (inline CSS/JS). The at-the-open models sit in the `#old` fold-out and load when opened.
- `relay/deribit-relay.mjs` + `relay/btc-indicator-relay.service`: Deribit relay running on the user's Oracle VM
  (US-Virginia, reached through its Remote Control session). It fetches `relayPlan(T)` from `src/sources.js` and posts
  to `/api/relay`, signed with `~/.config/btc-indicator-relay/ed25519.pem`; the Worker secret `RELAY_PUBKEY` holds the
  public key (`node relay/deribit-relay.mjs --init` prints it). Update it on the VM with `git pull` + restart.
- `scripts/outcomes.py`, `scripts/kalshi_candles.py`, `scripts/download.mjs`, `scripts/build.mjs`: backfill.
  `scripts/seed_okx_bars.mjs`: refill stream-built OKX bars. `scripts/check.mjs`: checks.

## Design notes

Claude sessions wrote this file; the user did not. A rule below stands on the reason beside it, and once that reason is gone
the rule can go too.

- BRTI, window timing and Kalshi/Polymarket BTC prices come from btc-window's public API
  (https://btc-window.reloru.workers.dev): its Kalshi socket already carries them, so only that Worker needs the Kalshi key.
  One socket to it delivered 78,005 index ticks in the 78,004 s to 2026-12-27 02:47 UTC. Kalshi allows 200 open sockets per
  user (docs.kalshi.com/getting_started/rate_limits), so a direct connection here is an option for data btc-window does not
  carry. `research/data.py` reads settled markets and past prices straight from Kalshi's public history endpoints.
- A btc-window deploy restarts that feed. The socket here reconnects by itself, the history it sends fills the missed ticks,
  and only calls whose minute mark arrives more than 10 s late are skipped. `onBtcw` in `src/collector.js` parses its
  messages, so a change to their format needs the same change there.
- Live and backfill features come from the same `computeFeatures()`, so a model is trained on the numbers it sees live. For
  the same reason `BACKFILLABLE` holds only features whose history can be fetched with the same definition (bars closed by T,
  same venue and endpoint).
- Predictions are written once (`INSERT OR IGNORE`) at issue time and stay as issued: the live record means something only if
  nothing in it changed after the result was known. Replay rows have `origin = 'replay'` and are shown separately.
- The projection opens the page. The at-the-open models sit below it, led by the market-anchored one (`mkt`): logit offset =
  the market price at issue, captured once in the snapshot (`quoteAt`) and stored as quote offset 0. `mkt_px` is the anchored
  reference with BTC's price path only.
- A model's distance from the market price is not shown as an edge, because tests found none in it: at the open it mostly
  measures BTC's last-minute drift against the 60-second strike (#15), and inside the window mixing the projection with
  Kalshi's price did not beat that price alone; since July, 10+ points apart late in a 15m window, the result rate matched
  the market's number (research/README.md). The page puts the projection and the market side by side and says so when they
  are that far apart (`apart` in `public/index.html`); the `mkt` card shows a gap only under `headline().showGap`, once the
  edge also holds on calls issued after the model first passed validation. That first pass is kept (`gates` table), since a
  test repeated every hour passes by chance eventually.
- A backfillable feature added later may be patched into stored live snapshots (`/api/admin/ingest` `patches`,
  computed from the same endpoints for those opens) so models can use it at once; backfill snapshots can be rebuilt
  with `replace: true`. Neither touches issued predictions.
- Binance and Deribit block Cloudflare egress; Bybit blocks US egress, so the DO runs in `weur`. Deribit comes
  through the relay; Binance also blocks the VM (US), so it is not used.
- Coinbase REST 1-min candles lag ~3 min and Coinbase often returns 429 to Workers; live Coinbase BTC-USD and USDT-USD
  bars come from the Advanced Trade stream (`flow` venues `cb`, `cbu`; the classic ws-feed sends Workers no matches).
  OKX REST candles are often 429 too: OKX bars are also built from its trade/mark/index streams (`ox_*`) and merged
  with REST bars. After a long outage, seed `ox_*` rows with `node scripts/seed_okx_bars.mjs <url> <ADMIN_TOKEN>`.
  Yahoo futures bars lag ~10 min; their features end 15 min before T.
- A deploy reaches the DO about 5 minutes later: since 2026-10-30 Cloudflare lets a busy object keep its old code for up to
  300 s, then restarts it, at the same point of the next 5-minute block. Until then `/api/*` answers with the old code
  while the page is already new. `git stash` fails in this SHA-256 repo;
  move uncommitted work with `git diff > file` / `git apply`.

## Projection

- `src/projection.js` and `research/projection.py` compute the same formulas. `scripts/check.mjs` compares them on
  `scripts/projection-fixture.json`, which `research/export.py` writes together with the weights.
- A change to an input or formula goes through both files, then `backtest.py`, then `export.py` (steps in
  research/README.md; two years of data, about 2.5 GB, fit in a cloud session).
- `MODEL.version` (last day of data plus a content tag) keys `proj_day`, so a refit starts from the 60 days shipped with it. `proj` rows keep the version that made
  them; the live record in `proj_sum` runs across versions.
- Training prices are Binance's 1-second archive, live prices are BRTI. A signal built from the gap between two exchanges looks
  strong on the archive and is mostly absent on BRTI.

## Checks

`node scripts/check.mjs` (syntax of every module and the page script, naming, settlement rule, feature and model
tests, projection parity with the tested model, and the call recorder on an in-memory SQLite). CI runs it on pull requests
and before every deploy.

## Deploy

- Push to `main` (squash-merged PRs) runs `.github/workflows/deploy.yml`: checks, wait until 130–250 s into the
  5-minute block, then wrangler 4.172.1 `deploy`. Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- Every deploy restarts the DO (sockets reconnect, in-memory flow minute is marked not covered).
- `ADMIN_TOKEN` is a Worker secret set with `wrangler secret put ADMIN_TOKEN`; rotate it the same way if lost.
- Confirm: `curl -s https://btc-indicator.reloru.workers.dev/api/live` shows `lastSnap` advancing every 5 min, and
  `/api/projection` returns `stale: false` with a chance for each window.

## Backfill

```
node scripts/download.mjs <dir> 2026-09-20T00:00:00Z <nowISO>
node scripts/build.mjs <dir> <outcomesDir> <firstLiveOpenSec> --upload https://btc-indicator.reloru.workers.dev <ADMIN_TOKEN>
```
`<outcomesDir>` holds `k_avg.json` (Kalshi BRTI averages per 15-min mark from settled KXBTC15M markets, read via
btc-window `/api/kalshi`) and `pm_<h>.jsonl` (Polymarket US windows read via btc-window `/api/pm`).
In this container Node needs `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt`.
