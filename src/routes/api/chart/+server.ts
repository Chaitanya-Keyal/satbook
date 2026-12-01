import { json } from '@sveltejs/kit';
import { getLedger } from '$lib/server/ledger';
import { backfillDailySeries } from '$lib/server/rates';
import { GLOBAL_PAIR, getDailyCandles, getLiveRow, nowSec } from '$lib/server/rates/cache';
import { backfillHourly, getHourlyCloses, hourlySpan } from '$lib/server/rates/hourly';
import {
  backfillIndiaDailySeries,
  getIndiaDailyCloses,
  getIndiaLiveRow
} from '$lib/server/rates/india';
import { getMarket } from '$lib/server/settings';
import type { ChartPayload, ChartPoint, PriceMarket } from '$lib/types';
import { mulDivRound, SATS_PER_BTC } from '$lib/utils/money';
import { utcDateString } from '$lib/utils/time';
import type { RequestHandler } from './$types';

const HOUR = 3600;
const DAY = 86400;

/**
 * Portfolio value vs net invested, one point per day (default) or per hour
 * over the last two weeks (`?res=hour`). Each point also carries the value at
 * the other market when its prices are around, so the chart's scale stays
 * put when the market is switched. Serves what is cached; missing prices are
 * fetched in the background and the chart polls while `backfilling`.
 */
export const GET: RequestHandler = ({ url }) => {
  const ledger = getLedger(); // (ts, seq, id) ascending — first row is the earliest
  const market = getMarket();
  if (ledger.length === 0)
    return json({ points: [], backfilling: false, market } satisfies ChartPayload);

  const hourly = url.searchParams.get('res') === 'hour';
  const step = hourly ? HOUR : DAY;
  const now = nowSec();
  const firstTs = ledger[0].ts;
  // Indian prices are only fetched once the Indian view has been used.
  const indiaInUse = market === 'india' || getIndiaLiveRow() != null;

  let backfilling = false;
  const closes: Record<PriceMarket, Map<number, number>> = { global: new Map(), india: new Map() };
  let start: number;
  if (hourly) {
    start = hourlySpan(firstTs, now).firstHour;
    backfilling = backfillHourly('global', firstTs).backfilling;
    closes.global = getHourlyCloses('global', start, now);
    if (indiaInUse) {
      backfilling = backfillHourly('india', firstTs).backfilling || backfilling;
      closes.india = getHourlyCloses('india', start, now);
    }
  } else {
    start = Math.floor(firstTs / DAY) * DAY;
    backfilling = backfillDailySeries(firstTs).backfilling;
    for (const c of getDailyCandles(start, now, GLOBAL_PAIR))
      closes.global.set(c.periodStart, c.close);
    if (indiaInUse) {
      backfilling = backfillIndiaDailySeries(firstTs).backfilling || backfilling;
      closes.india = getIndiaDailyCloses(start, now);
    }
  }

  // The current period has no finished candle: use the live rows as they are
  // (a slightly stale last point is fine).
  const end = Math.floor(now / step) * step;
  const live = { global: getLiveRow()?.btcInr, india: getIndiaLiveRow()?.btcInr };
  const last: Record<PriceMarket, number | undefined> = { global: undefined, india: undefined };
  function closeAt(m: PriceMarket, t: number): number | undefined {
    let c = t === end ? (live[m] ?? closes[m].get(t)) : closes[m].get(t);
    // A day CoinDCX has no close for shows the global one; an hour without a
    // candle carries the previous hour forward.
    if (c == null && !hourly && m === 'india') c = closes.global.get(t);
    if (c == null && hourly) c = last[m];
    if (c != null) last[m] = c;
    return c;
  }
  const other: PriceMarket = market === 'india' ? 'global' : 'india';
  const valueAt = (sats: number, close: number | undefined) =>
    close == null ? null : mulDivRound(Math.max(0, sats), Math.round(close * 100), SATS_PER_BTC);

  const points: ChartPoint[] = [];
  let i = 0;
  let sats = 0;
  let investedMinor = 0;
  for (let t = start; t <= end; t += step) {
    while (i < ledger.length && ledger[i].ts < t + step) {
      const tx = ledger[i++];
      switch (tx.type) {
        case 'INCOME':
        case 'BUY':
          sats += tx.amountSats - tx.feeSats; // an INCOME fee is kept by the receiving node
          investedMinor += tx.inrValueMinor ?? 0;
          break;
        case 'SELL':
        case 'SPEND':
          sats -= tx.amountSats + tx.feeSats;
          investedMinor -= tx.inrValueMinor ?? 0;
          break;
        case 'TRANSFER':
          sats -= tx.feeSats; // moves are net-zero across wallets; only the fee leaves
          break;
      }
    }
    const valueMinor = valueAt(sats, closeAt(market, t));
    const otherClose = indiaInUse ? closeAt(other, t) : undefined;
    points.push({
      date: utcDateString(t),
      ts: t,
      valueMinor,
      investedMinor,
      ...(otherClose != null ? { altValueMinor: valueAt(sats, otherClose) } : {})
    });
  }
  return json({ points, backfilling, market } satisfies ChartPayload);
};
