// The Indian-market price: what BTC trades for on Indian exchanges, at a
// premium to global venues. Two uses: the "Indian market" view of the
// portfolio (value, P/L, chart), and the rate new entries are valued at when
// their INR value comes from the market (getBtcInrAtMarket; Indian by
// default, switchable per entry). The global lookups in ./index.ts never read
// anything stored here.

import type { LivePricePayload, PriceMarket, RateSource } from '../../types';
import { getSetting, setSetting } from '../settings';
import * as cache from './cache';
import { _resetBackground, _settled, inBackground } from './background';
import { pause, paused, resume } from './cooldown';
import { getBtcInrAt, getLivePrice, getUsdInrNow } from './index';
import * as coindcx from './providers/coindcx';
import * as wazirx from './providers/wazirx';

const HOUR = 3600;
const DAY = 86400;
const LIVE_TTL_SEC = 300;
const LIVE_KEY = 'india_live_price';
const LIVE = 'Indian market price';

/** The live price shown for `market`. Never use it to value a transaction. */
export async function getMarketPrice(market: PriceMarket): Promise<LivePricePayload> {
  if (market === 'india') return getIndiaLivePrice();
  return { ...(await getLivePrice()), market: 'global' };
}

// ---------------------------------------------------------------------------
// Live price
// ---------------------------------------------------------------------------

interface Row {
  btcInr: number;
  source: string;
  fetchedAt: number;
}

function lastRow(): Row | null {
  try {
    const r = JSON.parse(getSetting(LIVE_KEY) ?? 'null') as Row | null;
    return r && r.btcInr > 0 && typeof r.source === 'string' && r.fetchedAt > 0 ? r : null;
  } catch {
    return null;
  }
}

/** The Indian-market last-row as cached, without fetching (null if never fetched). */
export function getIndiaLiveRow(): Row | null {
  return lastRow();
}

/** The Indian live BTC/INR row, refreshed when older than the TTL (null if none ever). */
async function liveRow(now: number): Promise<Row | null> {
  const row = lastRow();
  if (row && now - row.fetchedAt < LIVE_TTL_SEC) return row;
  return paused(LIVE) ? row : ((await refresh(now)) ?? row);
}

export async function getIndiaLivePrice(): Promise<LivePricePayload> {
  const now = cache.nowSec();
  const row = await liveRow(now);
  if (!row) throw new Error('Indian market price unavailable: CoinDCX and WazirX both failed');
  return {
    btcInr: row.btcInr,
    btcUsd: await usdOf(row.btcInr),
    source: row.source,
    fetchedAt: row.fetchedAt,
    stale: now - row.fetchedAt >= LIVE_TTL_SEC,
    market: 'india'
  };
}

async function refresh(now: number): Promise<Row | null> {
  const sources = [
    ['coindcx', coindcx.fetchBtcInr],
    ['wazirx', wazirx.fetchBtcInr]
  ] as const;
  for (const [source, fetchPrice] of sources) {
    const btcInr = await fetchPrice();
    if (btcInr == null) continue;
    const row = { btcInr, source, fetchedAt: now };
    setSetting(LIVE_KEY, JSON.stringify(row));
    resume(LIVE);
    return row;
  }
  // Try again after one TTL, not on every request meanwhile.
  pause(LIVE, 'CoinDCX and WazirX gave no price', LIVE_TTL_SEC);
  return null;
}

/**
 * The USD equivalent of an Indian-market INR price, at the ECB rate like every
 * other USD figure. Without one, the rate implied by the global live price.
 */
async function usdOf(btcInr: number): Promise<number> {
  const usdInr = await getUsdInrNow().catch(() => null);
  if (usdInr != null && usdInr > 0) return btcInr / usdInr;
  const global = cache.getLiveRow();
  if (global && global.btcUsd > 0) return btcInr / (global.btcInr / global.btcUsd);
  throw new Error('Indian market price: no USD/INR rate to convert with');
}

// ---------------------------------------------------------------------------
// Rate at a time (valuing entries)
// ---------------------------------------------------------------------------

/**
 * BTC/INR at `ts` on `market`, for valuing an entry. Indian: the live price
 * within the last hour, else the CoinDCX 1h candle open at `ts` (or up to two
 * before it), else its 1d candle. Where CoinDCX has nothing (before its
 * history, or while it is down) this falls back to the global rate, and the
 * returned source says so.
 */
export async function getBtcInrAtMarket(
  ts: number,
  market: PriceMarket
): Promise<{ rate: number; source: RateSource } | null> {
  if (market === 'global') return getBtcInrAt(ts);
  const now = cache.nowSec();
  if (ts > now + 300) throw new Error(`getBtcInrAtMarket: future timestamp ${ts} rejected`);

  if (now - ts < HOUR) {
    // Only the INR price matters here, so no USD rate is needed.
    const live = await liveRow(now);
    if (live && now - live.fetchedAt < LIVE_TTL_SEC)
      return { rate: live.btcInr, source: 'live-india' };
  }

  const hour = Math.floor(ts / HOUR) * HOUR;
  const cachedHour = cache.getCandleWalkback('1h', hour, 2, cache.INDIA_PAIR);
  if (cachedHour) return { rate: cachedHour.close, source: 'coindcx-1h' };
  const hours = await coindcx.fetchCandles('1h', (hour - 6 * HOUR) * 1000, (hour + HOUR) * 1000);
  if (hours != null && hours.length > 0) {
    cache.persistElapsedCandles('1h', 'coindcx', hours, now, cache.INDIA_PAIR);
    const best = hours
      .filter((c) => c.periodStart <= ts && c.periodStart >= hour - 2 * HOUR)
      .sort((a, b) => b.periodStart - a.periodStart)[0];
    if (best) return { rate: best.close, source: 'coindcx-1h' };
  }

  const day = Math.floor(ts / DAY) * DAY;
  const cachedDay = cache.getCandle('1d', day, cache.INDIA_PAIR);
  if (cachedDay) return { rate: cachedDay.close, source: 'coindcx-1d' };
  if (day + DAY <= now) {
    const days = await coindcx.fetchCandles('1d', day * 1000, day * 1000);
    const hit = days?.find((c) => c.periodStart === day);
    if (hit) {
      cache.persistElapsedCandles('1d', 'coindcx', [hit], now, cache.INDIA_PAIR);
      return { rate: hit.close, source: 'coindcx-1d' };
    }
  }

  return getBtcInrAt(ts);
}

// ---------------------------------------------------------------------------
// Daily closes (chart)
// ---------------------------------------------------------------------------

const COVERED_KEY = 'india_1d_covered';
const BACKFILL = 'Indian market price history';
const MAX_DAYS_PER_CALL = 1000;
/** A missing recent close is retried; older silence means CoinDCX has none. */
const SETTLED_AFTER_SEC = 7 * DAY;

interface Covered {
  from: number;
  through: number;
}

function covered(): Covered | null {
  try {
    const c = JSON.parse(getSetting(COVERED_KEY) ?? 'null') as Covered | null;
    return c && Number.isInteger(c.from) && Number.isInteger(c.through) ? c : null;
  } catch {
    return null;
  }
}

/** The day ranges still to ask CoinDCX about, oldest first. */
function gaps(firstDay: number, lastDay: number): [number, number][] {
  if (firstDay > lastDay) return [];
  const c = covered();
  if (!c) return [[firstDay, lastDay]];
  const out: [number, number][] = [];
  if (firstDay < c.from) out.push([firstDay, c.from - DAY]);
  if (lastDay > c.through) out.push([c.through + DAY, lastDay]);
  return out;
}

const span = (fromTs: number, now: number) => ({
  firstDay: Math.floor(fromTs / DAY) * DAY,
  lastDay: Math.floor(now / DAY) * DAY - DAY // yesterday: the last finished day
});

/** Fetches Indian-market daily closes not asked for yet. */
export async function ensureIndiaDailySeries(
  fromTs: number
): Promise<{ backfilling: boolean; failed: boolean }> {
  const now = cache.nowSec();
  const { firstDay, lastDay } = span(fromTs, now);
  for (const [start, end] of gaps(firstDay, lastDay)) {
    // Walk away from what is already covered, so it only ever grows as one
    // unbroken range: backwards for a gap before it, forwards otherwise.
    const before = (covered()?.from ?? Infinity) > end;
    const chunks: [number, number][] = [];
    for (let from = start; from <= end; from += MAX_DAYS_PER_CALL * DAY)
      chunks.push([from, Math.min(end, from + (MAX_DAYS_PER_CALL - 1) * DAY)]);
    if (before && covered() != null) chunks.reverse();
    for (const [from, to] of chunks) {
      const candles = await coindcx.fetchCandles('1d', from * 1000, to * 1000);
      if (candles == null) return { backfilling: true, failed: true };
      cache.persistElapsedCandles('1d', 'coindcx', candles, now, cache.INDIA_PAIR);
      const newest = candles.reduce(
        (m, k) => (k.periodStart <= to ? Math.max(m, k.periodStart) : m),
        -1
      );
      // Only claim days CoinDCX answered for, unless they are old enough that
      // an empty answer means it has no data.
      const through = to <= now - SETTLED_AFTER_SEC ? to : Math.max(newest, from - DAY);
      if (through < from) break; // nothing yet; ask again next run
      const c = covered();
      setSetting(
        COVERED_KEY,
        JSON.stringify(
          c == null
            ? { from, through }
            : { from: Math.min(c.from, from), through: Math.max(c.through, through) }
        )
      );
      if (through < to) break;
    }
  }
  return { backfilling: gaps(firstDay, lastDay).length > 0, failed: false };
}

/**
 * Like backfillDailySeries in ./index.ts, for the Indian-market closes. After
 * a run that found nothing new (yesterday's close not out yet), it waits an
 * hour before asking again.
 */
export function backfillIndiaDailySeries(fromTs: number): { backfilling: boolean } {
  const { firstDay, lastDay } = span(fromTs, cache.nowSec());
  return inBackground(
    BACKFILL,
    gaps(firstDay, lastDay).length > 0,
    () => ensureIndiaDailySeries(fromTs),
    3600
  );
}

/** Indian-market closes by period start (unix sec), strictly from cache. */
export function getIndiaDailyCloses(fromTs: number, toTs: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const c of cache.getDailyCandles(Math.floor(fromTs / DAY) * DAY, toTs, cache.INDIA_PAIR))
    out.set(c.periodStart, c.close);
  return out;
}

/** Test hooks. */
export function _backfillSettled(): Promise<void> {
  return _settled();
}
export function _resetIndia(): void {
  _resetBackground();
}
