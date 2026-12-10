"""Kalshi KXBTC15M market price 60 s and 120 s after each historical open (close of the first two 1-min candles),
read through btc-window's /api/kalshi at ~1 request/s (it shares btc-window's Kalshi rate limit). Resumable.

  python3 scripts/kalshi_candles.py <outDir>      # needs <outDir>/k_avg.json from scripts/outcomes.py
writes <outDir>/k_candles.jsonl: {start, "60": [yes_bid, yes_ask], "120": [...]}. The first candle opens with an empty
book, so +60 s is the earliest usable historical market price.
"""
import json, os, sys, time, datetime, urllib.parse
from zoneinfo import ZoneInfo
sys.path.insert(0, os.path.dirname(__file__))
from outcomes import get, B

ET = ZoneInfo('America/New_York')


def ticker(close):
    d = datetime.datetime.fromtimestamp(close, ET)
    return f"KXBTC15M-{d:%y}{d.strftime('%b').upper()}{d:%d%H%M}-{d:%M}"


def main(out):
    avg = {int(k): v for k, v in json.load(open(os.path.join(out, 'k_avg.json'))).items()}
    path = os.path.join(out, 'k_candles.jsonl')
    done = {json.loads(l)['start'] for l in open(path)} if os.path.exists(path) else set()
    starts = sorted(b for b in avg if b + 900 in avg and b not in done)
    with open(path, 'a') as f:
        for i, s in enumerate(starts):
            p = f'/trade-api/v2/series/KXBTC15M/markets/{ticker(s + 900)}/candlesticks?start_ts={s}&end_ts={s + 120}&period_interval=1'
            d = get(B + '/api/kalshi?p=' + urllib.parse.quote(p, safe='')) or {}
            rec = {'start': s}
            for c in d.get('candlesticks') or []:
                off = c['end_period_ts'] - s
                if off in (60, 120):
                    rec[str(off)] = [float(c['yes_bid']['close_dollars']), float(c['yes_ask']['close_dollars'])]
            f.write(json.dumps(rec) + '\n')
            if i % 200 == 0:
                f.flush()
                print(i, '/', len(starts), file=sys.stderr)
            time.sleep(0.8)


if __name__ == '__main__':
    main(sys.argv[1])
