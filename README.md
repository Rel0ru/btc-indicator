# btc-indicator

A live projection for the Kalshi and Polymarket US Bitcoin up/down windows (5, 15 and 60 minutes): the chance that the
current window settles Up or Down, updated every second from sets of indicators, next to the market's price, with a record
of how often calls at each confidence come true. The earlier models, which make one call at each window's open, are kept in
a fold-out at the bottom of the page and described under *At-the-open models*.

Live: https://btc-indicator.reloru.workers.dev

## Settlement rule

Both venues settle on CF Benchmarks' BRTI: Up if the average of the 60 BRTI seconds before the close is at least
the average of the 60 seconds before the open, both rounded to cents (Kalshi `greater_or_equal`; Polymarket US
"a tie goes Up"). Kalshi's KXBTC15M strikes equal the previous market's `expiration_value`, so the Kalshi chain
gives the BRTI average at every 15-minute mark; that yields exact 15m and 1h outcomes. A sample of 19 windows
matched Polymarket's `priceToBeat`/`settlementPrice` to the cent where both existed.

## Projection

`src/projection.js` turns the state of the window and the indicators into a chance, in three layers. How each input, time
period and weight was chosen, with the test results, is in [`research/README.md`](research/README.md).

1. **Range.** One expected move until settlement, from volatility over 5 min, 15 min, 1 h, 4 h and 24 h, recent sudden moves
   (1, 2, 5, 15 min), trading activity (1 min, 5 min, 1 h against 24 h), the time of day and the day of the week (Saturday
   moves are about half the size of a weekday's). The distance to the target divided by that move gives the chance, with a
   Student t distribution. In the final minute the part of the 60-second average that is already locked in is counted exactly.
2. **Lean.** RSI 14 on 5-minute candles, the EMA 9/21 gap on 15-minute candles, the run of 15-minute results, Bollinger
   position on 1-minute candles, and the last minute of ETH and SOL against BTC shift the log-odds. Candles end at the current
   second, so none is half formed. Weights depend on minutes left and on the distance from the target.
3. **Trust.** How much of the lean counts, and how strongly price is pulled toward the 15-minute target near a quarter-hour,
   is fitted every day on the last 60 days of windows (`proj_day`). The first 60 days ship with the model
   (`src/projection-model.js`); live days replace them one by one.

Every price input is BRTI from btc-window's stream; activity counts OKX and Bybit trades, ETH and SOL come from OKX.

**Testing.** Two records sit side by side on the page. *Testing* is the walk-forward backtest over 2026 (`public/backtest.json`):
32,624 real Kalshi 15-minute windows on official settlements, and 5-minute and 1-hour windows on the same rule computed from
exchange prices, each called by a model fitted only on earlier data. *Live* is every call the collector has made: at each
minute of 5m and 15m windows and 17 fixed minutes of 1h windows (`CALLS`), `src/projector.js` stores the chance, the range
part alone, btc-window's formula and both venues' quotes at that moment (`proj`), and fills in the official result later.

15-minute windows in the backtest, said and came true: 65.0 % and 64.2 %, 75.1 and 74.3, 85.0 and 84.5, 97.0 and 96.9 (10 to
7 minutes left). In every quarter and at every time left its error was lower than that of btc-window's formula. From 14 to 7
minutes left it ties Kalshi's own price at the same minute (69.8 % of favored sides right for both, 260,204 calls); in the
last 6 minutes the market is better, mostly since July. When the two are 10 or more points apart that late, the result rate has
matched the market's number (54.6 % against 55.1 % true, where the projection said 36.8 %), so the card says so.

## Data

Live BRTI, window timing and Kalshi/Polymarket BTC quotes come from btc-window's public API
(`https://btc-window.reloru.workers.dev`: `/api/ws`, `/api/pmbtc`, `/api/kalshi`, `/api/pm`); this project opens
no Kalshi connection of its own.

At every 5-minute open T the collector fetches about 50 inputs (`src/sources.js`), archives every raw response
gzipped in R2 (`raw/YYYY/MM/DD/HHMM.json.gz`), and computes features (`src/features.js`):

| Group | Inputs |
| --- | --- |
| Derivatives | funding on OKX (USDT and coin-margined), Bybit, Hyperliquid, Bitfinex, Gate, BingX; perp basis (mark vs index); OKX open interest, taker volume and long/short ratio (5-min); Bybit open interest and long/short; Bitfinex margin long/short |
| Liquidations, flow | OKX and Bybit liquidation streams and OKX/Bybit/Coinbase trade streams, aggregated per minute (taker buy/sell, long/short liquidations) |
| Options | OKX and Bybit chains: front ATM implied vol, term slope, 25-delta risk reversal, put/call open interest, dealer gamma proxy, max pain vs spot |
| Cross-exchange premiums | Bitfinex, OKX (USDT, converted at Coinbase USDT-USD), Kraken, Bybit, Hyperliquid and Upbit (KRW) against Coinbase BTC-USD |
| Order books | imbalance within ±10/25/50 bps and depth on Coinbase, OKX spot and perp, Bybit spot and perp, Kraken, Bitfinex, Hyperliquid |
| Related markets | ETH and SOL returns, Nasdaq and S&P futures and the dollar index (Yahoo, 15-min lag), Kalshi KXBTCD hourly ladder median, the other Polymarket horizons' prices |
| BTC price | OKX spot 1-min returns over 1–240 minutes in volatility units, volatility level and ratio, volume surge, range position, last-minute drift vs the minute's average, BRTI vs strike at the open |
| Clock | time of day, weekend, US cash session, first 30 minutes after the US open, minutes to the 8-hourly funding, minute of the hour |

OKX's REST candle endpoints often answer Workers with HTTP 429 (shared egress IPs), so the OKX socket also streams
BTC-USDT, BTC-USDT-SWAP, ETH-USDT and SOL-USDT trades, the swap's mark price and the BTC-USDT index, and the collector
builds the same 1-minute OHLCV bars from them (`flow` rows `ox_*`). At each open REST candles are used where the
request succeeded and stream bars fill the rest (`_bars` in each snapshot records the counts).

Deribit (the main BTC options venue) refuses Cloudflare egress, so a relay on the user's Oracle VM
(`relay/deribit-relay.mjs`, systemd unit in `relay/`) fetches Deribit's option chain, futures, perpetual ticker,
DVOL and funding history 0.8 s after each open and posts them to `POST /api/relay`, gzip'd and signed with an
Ed25519 key that never leaves the VM (the Worker holds only the public key, secret `RELAY_PUBKEY`). The snapshot
waits up to 4 s for that post. DVOL and Deribit funding history are backfilled with the same endpoints; the option
chain features (front ATM vol, term slope, 25-delta risk reversal from Black-76 deltas, put/call open interest and
volume, dealer gamma proxy, max pain) are live-only.

Binance refuses both Cloudflare and the VM (US); Binance and Deribit refuse Cloudflare egress (HTTP 403/451 from every Worker region tested), so they are absent.
Bybit refuses US egress; the Durable Object is created with location hint `weur` for that reason. Coinbase's REST
1-minute candles lag about three minutes, so live Coinbase bars are built from its trade stream.

Market quotes for each window are recorded at the moment the indicator is issued (offset 0, about 3–4 s after the
open) and 10, 30, 60 and 120 s later. Outcomes come from Polymarket US `settlementPrice` vs `priceToBeat`, then
Kalshi, then the archived BRTI ticks.

## At-the-open models

`src/model.js`: L2-regularised logistic regression, one per horizon and kind, refit every hour on windows that have
already settled (walk-forward; each prediction is stored once when issued and never rewritten), on at most the last
120 days. The penalty is picked by forward-chaining validation (fit on the earlier part of the training rows, score
the next block) with the one-standard-error rule. Sample weights have a 45-day half-life; the intercept is penalised
too, so a sample's trend is not carried forward.

### Headline: market-anchored (`mkt`)

The market's price at the open already contains BTC's last-minute drift against the 60-second average that sets the
strike, so a gap between an off-market-only indicator and the market mostly measures that drift. The headline model
therefore starts from the market's own price at the moment of issue as a logit offset and tests whether the
off-market inputs move the outcome beyond it: logit(P) = logit(market at issue) + β·x.

- The market price is the Polymarket US mid (Kalshi's for 15m when Polymarket is missing), only with both sides and
  a spread of at most 10 points (`marketMid` in `src/util.js`). The same number is stored as the open's quote
  (offset 0), so the model and its record compare against exactly what the model started from.
- Trained on settled live windows only, because only they have the market price at issue. Until 150 exist, and
  whenever no penalty beats the market in validation, it returns the market price exactly.
- `beats` means the forward-validation improvement over the market is at least two standard errors. That test is
  repeated at every hourly refit, on blocks of about 75 windows at 150 rows, with the best of 8 penalties, so it will
  pass by chance eventually. The first pass is recorded (`gates` table, never reset), and the edge must then also
  hold on the calls issued after it in which the model adjusted the market price: at least 100 settled calls with a
  log-loss improvement over the market of two standard errors (`gateStatus` in `src/model.js`). Until then the card
  marks the edge provisional and shows no gap. The gap is shown only when the current call's model `beats`, the gate
  is confirmed, and the whole live record, once it has 100 settled calls, is not worse than the market's
  (`headline` in `/api/live`).
- `mkt_px` (reference) starts from the same market price and adds only BTC's price path (returns, volatility, the last
  minute's drift against the 60-s strike, BRTI vs strike, ETH/SOL returns, mid-window prices). It tests whether the
  market at issue fully prices that path; with no validated edge it equals the market.
- `mkt60` and `mkt60_px` (replay only) are the same two on backfilled 15m windows, anchored to Kalshi's price 60 s
  after the open (the earliest historical market price), with backfillable inputs.

### References

The off-market inputs exclude BTC's own price path (`PRICE_PATH` in `src/features.js`), ETH and SOL returns and
mid-window Polymarket prices: in the replay, the first off-market 5m model's whole edge came from ETH/SOL 5-minute
returns, which track BTC's last-minute drift against the strike (definition change with the 22:40 UTC open on
2026-12-10; earlier live predictions are kept as issued). Unanchored models with no validated edge output 50 %.

| Kind | Inputs | Starts |
| --- | --- | --- |
| `mkt` (headline) | market price at issue + every off-market input (books, options, flow, liquidations, positioning, premiums, Deribit, clock) | after 150 settled live windows of the horizon; the market price until then |
| `mkt_px` (reference) | market price at issue + BTC's price path only | same |
| `base` (reference) | unanchored; backfillable off-market inputs: funding history, Bitfinex positions, premiums, DVOL, Deribit funding, futures/dollar, clock | now (backfill) |
| `full` (reference) | unanchored; adds live-only inputs | after 400 live windows of the horizon |
| `base_px`, `full_px` (reference) | the same plus BTC's price path: returns, volatility, last-minute drift vs the 60-s strike, BRTI vs strike | same |

Walk-forward replay on the backfill (2026-09-22 → 2026-12-10, Brier score, always-50 % = 0.25000):

| Horizon | Windows | Off-market (`base`) | + price path (`base_px`) | Anchored, off-market (`mkt60`) | Anchored + price path (`mkt60_px`) | That market (Kalshi +60 s) |
| --- | --- | --- | --- | --- | --- | --- |
| 5m | 13,666 | 0.24982 | 0.24433 | – | – | – |
| 15m | 7,096 | 0.24999 | 0.24946 | 0.23371 (6,045 windows) | 0.23371 | 0.23371 |
| 1h | 1,560 | 0.25001 | 0.25013 | – | – | – |

Neither anchored replay model passed the 2-SE gate at any of its daily refits. The market 60 s after the open already
prices BTC's path up to the open; whether the market a few seconds after the open does is measured live (`mkt_px`).

The historical off-market inputs show no detectable edge, either alone or beyond the market's price. The live-only
inputs (order books, streamed flow and liquidations, options, OKX/Bybit positioning, Kalshi's ladder) are tested by the
anchored model as live windows accumulate.

## Backfill

`scripts/outcomes.py` reads settled Kalshi KXBTC15M markets and Polymarket US windows through btc-window's API;
`scripts/kalshi_candles.py` reads Kalshi's price 60 s after each historical 15m open (the replay's market comparison);
`scripts/download.mjs` downloads historical bars and funding series; `scripts/build.mjs` assembles outcomes
(Kalshi from 2026-10-03, Polymarket US 5m from 2026-10-22, 15m/1h from 2026-09-22), computes the `base` features
at every historical open with the same `computeFeatures()`, runs a walk-forward replay (fit on windows settled
before each UTC day, predict that day) and uploads windows, features and replay predictions. The page shows the
replay record separately from live calls.

## API

- `GET /api/projection`: the current call per horizon (`p` chance of Up, `p0` from the range part alone, `lo`/`hi` the 80 %
  range of the settlement, `parts` what each input adds in chance, target, quotes), indicator readings and trust weights.
- `GET /api/projection/record`: live calls by horizon, minutes left and confidence (said, came true), and squared error next to
  the market's and btc-window's formula at the same moments.
- `GET /api/projection/windows?h=5m|15m|1h&n=30`: recent windows with every call made in them and the result.
- `GET /api/live`: current window per horizon, predictions, quotes, stream status, last snapshot.
- `GET /api/windows?h=5m|15m|1h&n=50`: recent windows with outcome, predictions and quotes.
- `GET /api/record?origin=live|replay`: Brier score, log loss, hit rate and calibration bins per horizon and
  model, and the market's Brier score on the same windows.
- `/api/admin/*` (bearer `ADMIN_TOKEN` Worker secret): `sql` (read-only), `ingest`, `refit`, `raw?key=`, `snapnow?t=`.

## Running cost (Workers Paid plan, prices from Cloudflare's pricing page as of 2026-12-10)

- Durable Object duration: the collector holds outbound sockets, so it stays in memory: about 332,000 GB-s a month
  (128 MB × 30 days). The plan includes 400,000 GB-s; billable overage is rounded up to the next million GB-s at
  $12.50. Together with btc-window's always-on object (same pattern) the account uses about 664,000 GB-s, which
  likely adds $12.50 a month.
- R2: about 675 KB gzipped per open, about 5.8 GB a month; 10 GB-month is included, then $0.015/GB-month.
- Requests, SQLite rows and storage stay within the included amounts at the current polling rates (page: `/api/projection`
  every second while visible). The projection's recorded calls add about 1 MB a day.

## Deploy

A push to `main` runs `.github/workflows/deploy.yml`: `node scripts/check.mjs`, a wait until 130–250 s into the
5-minute block (a deploy restarts the collector), then wrangler 4.172.1 `deploy`. Pull requests run
`.github/workflows/checks.yml`.
