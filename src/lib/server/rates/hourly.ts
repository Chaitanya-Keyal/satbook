// Hourly closes for the chart's short ranges (1D, 1W, 2W), for both markets.
// Global: Binance 1h klines × the ECB rate for that date, the same convention
// (and cache rows) as the hourly lookups that value entries. Indian: CoinDCX
// 1h candles under their own pair, display only. Fetched in the background.

import type { PriceMarket } from '../../types';
import { utcDateString } from '../../utils/time';
import { inBackground, type RunResult } from './background';
import * as cache from './cache';
import { usdInrForDays } from './index';
import * as binance from './providers/binance';
import * as coindcx from './providers/coindcx';

const HOUR = 3600;
const DAY = 86400;
/** How far back the hourly series goes: the longest short range (2W). */
export const HOURLY_DAYS = 14;
/** A provider can lag an hour or two; after a run that left gaps, wait. */
const QUIET_SEC = 600;

const pairOf = (m: PriceMarket) => (m === 'india' ? cache.INDIA_PAIR : cache.GLOBAL_PAIR);

/** The hourly window: [first hour, last finished hour]. */
export function hourlySpan(fromTs: number, now = cache.nowSec()) {
  const lastHour = Math.floor(now / HOUR) * HOUR - HOUR;
  const firstHour = Math.max(
    Math.floor(fromTs / HOUR) * HOUR,
    Math.floor(now / HOUR) * HOUR - HOURLY_DAYS * DAY
  );
  return { firstHour, lastHour };
}

function missing(m: PriceMarket, firstHour: number, lastHour: number): boolean {
  if (firstHour > lastHour) return false;
  const have = cache.getCandleRange('1h', firstHour, lastHour, pairOf(m)).length;
  return have < (lastHour - firstHour) / HOUR + 1;
}

async function fetchHourly(
  m: PriceMarket,
  firstHour: number,
  lastHour: number
): Promise<RunResult> {
  const now = cache.nowSec();
  // ≤ 337 candles: one call either way.
  if (m === 'india') {
    const candles = await coindcx.fetchCandles('1h', firstHour * 1000, lastHour * 1000);
    if (candles == null) return { backfilling: true, failed: true };
    cache.persistElapsedCandles('1h', 'coindcx', candles, now, cache.INDIA_PAIR);
  } else {
    const candles = await binance.fetchKlines('1h', firstHour * 1000, (lastHour + HOUR) * 1000);
    if (candles == null || candles.length === 0) return { backfilling: true, failed: true };
    const days = [...new Set(candles.map((c) => Math.floor(c.periodStart / DAY) * DAY))].sort(
      (a, b) => a - b
    );
    const fxOn = await usdInrForDays(days);
    if (fxOn == null) return { backfilling: true, failed: true };
    const inr: { periodStart: number; close: number }[] = [];
    for (const c of candles) {
      const fx = fxOn(utcDateString(c.periodStart));
      if (fx != null) inr.push({ periodStart: c.periodStart, close: c.close * fx });
    }
    cache.persistElapsedCandles('1h', 'binance', inr, now);
  }
  return { backfilling: missing(m, firstHour, lastHour), failed: false };
}

/** Starts fetching `m`'s missing hourly closes; says whether to poll for more. */
export function backfillHourly(m: PriceMarket, fromTs: number): { backfilling: boolean } {
  const { firstHour, lastHour } = hourlySpan(fromTs);
  return inBackground(
    `${m === 'india' ? 'Indian' : 'global'} hourly prices`,
    missing(m, firstHour, lastHour),
    () => fetchHourly(m, firstHour, lastHour),
    QUIET_SEC
  );
}

/** `m`'s hourly closes by period start, strictly from cache. */
export function getHourlyCloses(m: PriceMarket, fromTs: number, toTs: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const c of cache.getCandleRange('1h', Math.floor(fromTs / HOUR) * HOUR, toTs, pairOf(m)))
    out.set(c.periodStart, c.close);
  return out;
}
