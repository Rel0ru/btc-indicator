# Projection research

How the in-window projection was built, what the tests showed, and how to repeat or extend them.

The question: at any second inside a 5-minute, 15-minute or 1-hour window, what is the chance that it settles Up? Both venues
settle on the average of the 60 BRTI values before the close against the same average before the open (a tie goes Up).

## Data

- Prices: Binance's public BTCUSDT 1-second archive, 2024-12-01 to 2026-12-25 (65.2 million seconds, no gaps), plus 1-minute
  ETH, SOL and BTC perpetual data. BRTI history is not public that far back. Over 32,720 real Kalshi windows the same window
  computed from this archive settles the same way 98.5 % of the time, and its volatility is within 3 % of BRTI's at 5-second
  sampling and slower.
- Real windows: every settled Kalshi KXBTC15M market with a target (2026-01-13 on, 32,732 windows), and Kalshi's best bid and
  ask at each minute. In 32,637 of 32,640 neighbouring pairs a target equals the previous settlement.
- True index: 1.32 million BRTI ticks from the collector's archive (2026-12-10 on), used to check the final minute and every
  signal that could come from one exchange lagging another.

Design choices were made on data before 2026-10-01. October to December was scored once with that design; the pull toward the
target (with its shape) and the 60-day trust weights came out of that look, so for those the live record is the independent
test. The day-of-week part was added on 2026-12-27, after the first live Saturday showed the range too wide.

## Time periods

How far price can still move is what most of the chance rests on. Gain in fit over constant volatility from one lookback
alone (log-likelihood, thousandths, on months the fit never saw):

| Minutes left | 1 min | 5 min | 15 min | 30 min | 1 h | 4 h | 24 h | 7 d | Blend + time of day |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 125 | 187 | 194 | 188 | 178 | 145 | 91 | 44 | 218 |
| 5 | 76 | 121 | 144 | 146 | 143 | 120 | 75 | 37 | 161 |
| 15 | 67 | 101 | 125 | 128 | 130 | 112 | 73 | 36 | 143 |
| 60 | 56 | 78 | 98 | 105 | 108 | 88 | 64 | 32 | 123 |

The model blends 5 min, 15 min, 1 h, 4 h and 24 h with weights that shift toward the longer ones as more time is left. The
time-of-day profile (New York clock, weekday/weekend, bursts after each quarter-hour) enters at full weight: its fitted
coefficient is 0.97 to 1.01 (see also *Day of the week*). Recent absolute moves (1, 2, 5, 15 min) and trade counts (1, 5, 60
min against 24 h) add another 2.5 to 6 thousandths. Implied volatility (DVOL), 3- and 7-day lookbacks and jump measures add
under 1.

For direction, readings with a memory of about 20 minutes to 5 hours carry the signal. At 24 hours and beyond the sign flips
between periods.

### Day of the week

The variance of price around noon in New York is 0.27 to 0.30 of the week's average on Saturdays, 0.69 to 0.73 on Sundays
and 1.01 to 1.14 on weekdays, the same in every fit. The first version had weekday and weekend shapes of the day but no
level for the day itself, so on Saturdays it expected too much: 1h calls of 75 % came true 79.5 % of the time and calls of
85 % 89.5 %; 5m calls 78.3 and 86.9 %. Two things fix it: the profile is multiplied by the usual level around each hour of
the week (`Grid._week`), and weekends get their own scale and tail (`Model.shift`, `Model.nu`: a narrower core and fatter
tails). Walk-forward over 2026, error in thousandths against the version without them (scored on the exchange price the
calls use; on official results 15m is -0.01):

| Windows | All days | Saturdays | By quarter | Saturday 75 % and 85 % came true |
| --- | --- | --- | --- | --- |
| 5m | -0.15 (t -3.6) | -0.57 | -0.10 / -0.11 / -0.25 / -0.15 | 78.3 and 86.9 before, 76.6 and 85.5 now |
| 15m | -0.03 (t -0.5) | -0.16 | -0.13 / -0.24 / +0.05 / +0.17 | 75.7 and 85.8 before, 73.5 and 83.4 now |
| 1h | -0.32 (t -2.2) | -2.13 | +0.08 / -0.12 / -0.70 / -0.49 | 79.5 and 89.5 before, 77.3 and 86.7 now |

A replay of Saturday 2026-12-26 on index ticks, which neither version had seen, agrees: squared error on 1h windows 0.0982 now
against 0.1030 before (373 calls), 5m and 15m unchanged within 0.001.

Tried on top and left out: how much of the last 15 minutes' move comes back over the next 15 (2 % on weekdays, 6 to 7 % on
Saturdays, 0 to 1 % on Sundays, the same in 2025 and 2026) and a Saturday reading of the last 5 minutes. Both effects are
real, but the lean already covers most of them: at most 0.03 thousandths of further gain.

## Indicators

241 readings (indicator x lookback) were screened at 1 to 60 minutes left, over three separate periods.

| Family | Result |
| --- | --- |
| Reversal: RSI, Bollinger, VWAP distance, EMA distance, 15-minute results streak | In. Same sign and similar size in every period. After six or more Down results the next quarter-hour went Up 57.5 % of the time (n = 663), after six or more Up 42.4 % (n = 587). RSI 14 on 5-minute candles alone holds most of it; EMA 9/21 on 15-minute candles, the streak and Bollinger on 1-minute candles each add a little. |
| ETH and SOL against BTC, last minute | In. Predicts both Binance and Coinbase; matters in the last few minutes. |
| Trend following: EMA crosses, MACD, ADX | Out as trend signals: they predict with the opposite sign. |
| Momentum over 24 h and longer | Out: helped until 2025-08, hurt after 2026-06. |
| Futures gap, Coinbase premium, last-10-second flow | Out. The strongest signals on Binance prices, but the Coinbase premium has no power on Coinbase itself; on BRTI about half of a futures gap closes within 30 seconds, and the typical gap is under 1 bp. |
| Order-book imbalance, taker flow | Out. Real but small, nothing left once reversal is in. |
| Funding, open interest, long/short ratios, DVOL, weekday, hour, round numbers | Out: no reliable effect within an hour. |

How each one factors in:

- The lean shifts the log-odds. Each reading has a weight at the target and a second one that grows with the squared distance
  from it (in expected moves), because price turns back more often near the target while moves that do continue are larger.
  Weights vary with minutes left (`KNOTS` in `projection.py`).
- The lean counts 30 % more from 4 pm to midnight New York time, 45 % more on weekends, and up to 45 % more just after volatility
  jumps. All three helped in cross-validation and again in the check period.
- Trust: with weights fixed from 2025 data the lean came true at 0.7 to 2.1 times its fitted size in 23 of the 24 months of
  2025 and 2026, and at 0.2 (standard error 0.35) in December 2026. Its weight is therefore re-estimated every day from the
  last 60 days of real windows, starting from a prior of 60 %.
- Pull: in the last 2 to 7 minutes of real quarter-hours price now drifts back toward the 15-minute target. With 3 minutes
  left, per standard deviation of distance and in hundredths of an expected move: +0.8 in the second half of 2025, -5.3 in
  July to September 2026, -7.0 in October and November, -6.0 in December. Windows shifted off the clock stay between 0 and -4
  with no trend, and 5-minute windows that end off the quarter-hour show no extra pull. By distance the extra drift is
  strongest about one expected move from the target (+5) and gone beyond three, so it enters as a hump (`pull_shape`).
  Kalshi's volume in these markets grew from 20,000 to 5.3 million contracts a window over the same months. Its weight is
  part of the daily trust fit.

## Results

Walk-forward over 2026: each quarter predicted by a model fitted only on earlier data, trust updated daily, 15-minute windows
on official Kalshi settlements. Log loss in thousandths, lower is better; t-statistics allow for shared days.

| 15m windows | Minutes left | Against btc-window's formula | Direction inputs' part | Against Kalshi's price |
| --- | --- | --- | --- | --- |
| Jan-Mar | 15-11 / 10-7 / 6-4 / 3-2 / 1 | -5.4 / -6.7 / -8.8 / -9.7 / -1.8 | -3.2 / -1.3 / -0.8 / -0.3 / +0.1 | -2.6 / -2.1 / -2.1 / +0.1 / -1.2 |
| Apr-Jun | same | -4.5 / -8.1 / -11.3 / -11.9 / -2.8 | -1.4 / -0.9 / -1.5 / -0.8 / +0.3 | -0.7 / -2.0 / +0.3 / +1.5 / +5.8 |
| Jul-Sep | same | -2.2 / -6.5 / -9.2 / -6.7 / -3.9 | -0.5 / 0.0 / +0.7 / +0.5 / +1.0 | +2.1 / +1.3 / +7.0 / +14.7 / +22.7 |
| Oct-Dec | same | -1.7 / -4.8 / -6.7 / -7.9 / -5.9 | -0.5 / -0.6 / -1.3 / -1.1 / -0.3 | +1.2 / +0.7 / +4.7 / +13.2 / +13.6 |

- Calls come true at the rate they claim, at every horizon and time left (`public/backtest.json`). 15m windows with 10 to 7
  minutes left: 65.0 % said, 64.2 % true; 75.1, 74.3; 85.0, 84.5; 92.5, 92.1; 97.0, 96.9. btc-window's formula at 75 % came
  true 78 to 82 % of the time with 10 to 1 minutes left.
- From 14 to 7 minutes left the projection and Kalshi's own price at the same minute are tied over 2026 (260,204 calls: error
  563.1 against 563.3, side right 69.8 % for both), without using that price. It was slightly ahead until June and level since.
  In the last 6 minutes the market is better (82.9 against 82.7 % with 6 to 4 left, 91.7 against 91.4 % with 3 to 1 left),
  mostly since July; in April to June it was ahead in the last minute only. Part of that is the exchange proxy (on the 15
  days with true BRTI ticks the gap shrinks to 1.5 to 6). Mixing the two with weights learned on July to September did not
  beat the market alone in October to December.
- When the two disagree, the market's number has been the better one since July. Said by the projection, said by the market,
  came true, on the side the market favors more: 10+ points apart with 6 to 1 minutes left 36.8, 54.6 and 55.1 % (6,067
  calls), with 14 to 7 left 27.0, 40.4 and 35.1 % (4,956); 5 to 10 points apart 45.3, 52.2, 51.0 and 32.6, 39.4, 37.4.
  Before July the truth lay closer to the projection with 14 to 7 minutes left (34.4, 46.6, 38.7) and closer to the market
  later (42.6, 58.3, 54.2). Many of these gaps come from the exchange proxy, most of all on quiet weekends (last minute
  behind the market by 34 on Saturdays, 4 on weekdays). On the index itself they are rarer, 1 % of 15m and 6 % of 5m calls
  on Saturday 2026-12-26, and the market was closer there too. Recent moves, futures and other exchanges explain 7 to 17 %
  of the market's disagreement, so no input here closes it.
- Direction inputs move the chance by about 1 point on average in October to December, and by more than 5 points in at most
  1 % of calls. In April to June, when the lean was strongest, it was 2.5 points on average at the open of 15m and 1h windows.
  Most of the improvement over btc-window's formula comes from the range part.
- Boosted trees on about 30 inputs did no better than this weighted sum on 15m windows (-2.9 against -2.6 at the open, -0.9 and
  -0.9 five minutes in, -1.2 and -1.2 ten minutes in) and about 1 better at 5m and 1h opens.

Related published work: short-horizon reversal in crypto at 15 minutes, in signs rather than sizes
([Kitron and Wengrowicz 2026](https://scispace.com/papers/short-horizon-mean-reversion-in-cryptocurrency-markets-a-rcwl343zsrdb)); bursts
and predictability at quarter-hour marks ([Kim and Hansen 2026](https://scispace.com/papers/the-quarter-hour-effect-periodic-algorithmic-trading-and-8wt9na6b1jwy));
time-of-day patterns ([Hansen et al. 2021](https://scispace.com/papers/periodicity-in-cryptocurrency-volatility-and-liquidity-41q71u68y0),
[Aldhahi 2026](https://scispace.com/papers/bitcoin-on-wall-street-time-natural-experiments-on-the-hx1mlc0kgc9e)); volatility from several lookbacks
at once ([Shen, Urquhart and Wang 2020](https://scispace.com/papers/forecasting-the-volatility-of-bitcoin-the-importance-of-4cl576v6pz)); hourly return
models failing to beat a zero forecast ([Timotin et al. 2026](https://scispace.com/papers/a-leakage-aware-benchmark-of-hourly-bitcoin-return-tpv2fj04b1js)).

## Running it

```
pip install -r research/requirements.txt
python research/data.py <dir> prices              # about 2.5 GB, 10 minutes
python research/data.py <dir> kalshi              # settled windows
python research/data.py <dir> candles             # Kalshi's price each minute, about an hour, resumable
python research/screen.py <dir> [name]            # does a new indicator add anything? (add it to CANDIDATES)
python research/backtest.py <dir> fit 0           # quarters 0-3 can run side by side
python research/backtest.py <dir> report public/backtest.json
python research/export.py <dir>                   # refit on everything: src/projection-model.js and the check fixture
```

After `export.py`, `node scripts/check.mjs` confirms that the Worker's engine reproduces the new model. A new model version
starts its own trust history from the 60 days shipped with it.

The live activity inputs count OKX and Bybit trades instead of Binance's; `BRIDGE` in `export.py` maps one to the other
(correlation 0.86 to 0.90 over 2026-12-12 to 25). On two replayed days the live path's calls were within about 1 point of the
backtest's for the same windows.
