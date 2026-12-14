// Mocked-fetch coverage of the rate service + Esplora client. Every fetch goes
// through the router installed below — NO live network. DATABASE_PATH must be
// set before the db module loads, hence the dynamic imports.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

process.env.DATABASE_PATH = ':memory:';

const { db, schema } = await import('../src/lib/server/db/index');
const rates = await import('../src/lib/server/rates/index');
const esplora = await import('../src/lib/server/esplora');
const india = await import('../src/lib/server/rates/india');
const settings = await import('../src/lib/server/settings');
const hourly = await import('../src/lib/server/rates/hourly');

// ---------------------------------------------------------------------------
// fetch router
// ---------------------------------------------------------------------------

type Handler = (url: string) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
let calls: string[] = [];
let routes: { substr: string; handler: Handler }[] = [];

globalThis.fetch = (async (input: string | URL | Request) => {
  const url =
    typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  calls.push(url);
  for (const r of routes) if (url.includes(r.substr)) return r.handler(url);
  throw new Error(`unmocked fetch: ${url}`);
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const route = (substr: string, handler: Handler) => routes.push({ substr, handler });
const fail = (substr: string, status = 500) => route(substr, () => json({ error: 'boom' }, status));
const timeout = (substr: string) =>
  route(substr, () => {
    throw new DOMException('The operation timed out', 'TimeoutError');
  });
const callsTo = (substr: string) => calls.filter((u) => u.includes(substr)).length;

const HOUR = 3600;
const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const floorHour = (ts: number) => Math.floor(ts / HOUR) * HOUR;
const floorDay = (ts: number) => Math.floor(ts / DAY) * DAY;

function insertCandle(
  interval: '1h' | '1d',
  periodStart: number,
  close: number,
  source = 'binance'
) {
  db.insert(schema.priceCandles)
    .values({ pair: 'BTC_INR', interval, periodStart, close, source, fetchedAt: now() })
    .run();
}

function insertLive(btcInr: number, btcUsd: number, fetchedAt: number) {
  db.insert(schema.livePrice)
    .values({ id: 1, btcInr, btcUsd, source: 'coingecko', fetchedAt })
    .run();
}

/** A Binance kline row: [openTime(ms), open, high, low, close, volume, ...]. */
const kline = (periodStartSec: number, closeUsd: number) => [
  periodStartSec * 1000,
  String(closeUsd - 10),
  String(closeUsd + 10),
  String(closeUsd - 20),
  String(closeUsd),
  '1.5',
  periodStartSec * 1000 + 3_599_999
];

/** Every INR figure below is a USD price × this stubbed ECB rate. */
const FX = 80;
/** Serves both frankfurter shapes: single date ({INR}) and range ({date: {INR}}). */
const routeFx = (rate = FX) =>
  route('frankfurter.dev/v1/', (url) => {
    if (!url.includes('..')) return json({ base: 'USD', rates: { INR: rate } });
    const [from, to] = url.split('/v1/')[1].split('?')[0].split('..');
    const rates: Record<string, { INR: number }> = {};
    for (let d = Date.parse(from); d <= Date.parse(to); d += DAY * 1000)
      rates[new Date(d).toISOString().slice(0, 10)] = { INR: rate };
    return json({ base: 'USD', rates });
  });

/** CoinDCX's ticker list with a BTCINR row. */
const dcxTicker = (inr: number) =>
  route('api.coindcx.com/exchange/ticker', () =>
    json([
      { market: 'ETHINR', last_price: '300000' },
      { market: 'BTCINR', last_price: String(inr) }
    ])
  );

beforeEach(() => {
  db.delete(schema.priceCandles).run();
  db.delete(schema.fxRates).run();
  db.delete(schema.livePrice).run();
  db.delete(schema.settings).run();
  rates._resetMemoryCaches();
  india._resetIndia();
  esplora._clearTxCache();
  calls = [];
  routes = [];
});

// ---------------------------------------------------------------------------
// getBtcInrAt — resolution order
// ---------------------------------------------------------------------------

describe('getBtcInrAt', () => {
  test('rejects future timestamps beyond the 300s slack', async () => {
    await expect(rates.getBtcInrAt(now() + 3600)).rejects.toThrow(/future/);
    expect(calls.length).toBe(0);
  });

  test('ts within 1h of now → fresh live price, no network', async () => {
    insertLive(51_00_000, 61000, now());
    const r = await rates.getBtcInrAt(now() - 1800);
    expect(r).toEqual({ rate: 51_00_000, source: 'live' });
    expect(calls.length).toBe(0);
  });

  test('cached 1h candle at floor(ts/3600), no network', async () => {
    const ts = now() - DAY;
    insertCandle('1h', floorHour(ts), 49_99_000);
    const r = await rates.getBtcInrAt(ts);
    expect(r).toEqual({ rate: 49_99_000, source: 'binance-1h' });
    expect(calls.length).toBe(0);
  });

  test('walks back up to 2 candles on gaps', async () => {
    const ts = now() - 2 * DAY;
    insertCandle('1h', floorHour(ts) - 2 * HOUR, 48_88_000);
    const r = await rates.getBtcInrAt(ts);
    expect(r).toEqual({ rate: 48_88_000, source: 'binance-1h' });
    expect(calls.length).toBe(0);
  });

  test('a candle 3 periods back is NOT used — falls through to fetch', async () => {
    const ts = now() - 3 * DAY;
    insertCandle('1h', floorHour(ts) - 3 * HOUR, 47_77_000);
    route('interval=1h', () => json([])); // successful but empty
    fail('api.coinbase.com');
    fail('api.coingecko.com');
    const r = await rates.getBtcInrAt(ts);
    expect(r).toBeNull();
    expect(callsTo('interval=1h')).toBe(1);
  });

  test('Binance 1h: latest kline ≤ ts × ECB FX, persists ONLY elapsed periods', async () => {
    const ts = now() - 2 * HOUR;
    const h = floorHour(ts);
    const currentHour = floorHour(now());
    routeFx();
    route('interval=1h', () =>
      json([kline(h - HOUR, 64_875), kline(h, 65_000), kline(currentHour, 65_125)])
    );
    const r = await rates.getBtcInrAt(ts);
    expect(r).toEqual({ rate: 65_000 * FX, source: 'binance-1h' });
    expect(callsTo('api.binance.com/api/v3/klines')).toBe(1);

    const persisted = db.select().from(schema.priceCandles).all();
    const starts = persisted.map((c) => c.periodStart).sort();
    expect(starts).toEqual([h - HOUR, h]); // current-hour candle is not final → not stored
    // Stored in INR at that date's reference rate.
    expect(persisted.find((c) => c.periodStart === h)!.close).toBeCloseTo(65_000 * FX);

    // Immutable read-through: the same lookup now hits the cache, no refetch.
    calls = [];
    const r2 = await rates.getBtcInrAt(ts);
    expect(r2).toEqual({ rate: 65_000 * FX, source: 'binance-1h' });
    expect(calls.length).toBe(0);
  });

  test('no FX for the date → the USD candle is not usable, falls through', async () => {
    const ts = now() - 2 * HOUR;
    route('interval=1h', () => json([kline(floorHour(ts), 65_000)]));
    fail('frankfurter.dev');
    fail('cdn.jsdelivr.net');
    fail('api.coinbase.com');
    fail('api.coingecko.com');
    const r = await rates.getBtcInrAt(ts);
    expect(r).toBeNull();
    expect(db.select().from(schema.priceCandles).all()).toHaveLength(0);
  });

  test('Binance down → Coinbase daily USD × FX, persisted as an elapsed 1d candle', async () => {
    const ts = now() - 10 * DAY;
    timeout('api.binance.com');
    routeFx();
    route('api.coinbase.com/v2/prices/BTC-USD/spot', () => json({ data: { amount: '56250.0' } }));
    const r = await rates.getBtcInrAt(ts);
    expect(r).toEqual({ rate: 56_250 * FX, source: 'coinbase-1d' });
    expect(callsTo(`spot?date=${utc(ts)}`)).toBe(1);

    const persisted = db.select().from(schema.priceCandles).all();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      interval: '1d',
      periodStart: floorDay(ts),
      close: 56_250 * FX,
      source: 'coinbase'
    });
  });

  test('cached 1d candle short-circuits Coinbase', async () => {
    const ts = now() - 10 * DAY;
    insertCandle('1d', floorDay(ts), 4400000, 'coinbase');
    timeout('api.binance.com');
    const r = await rates.getBtcInrAt(ts);
    expect(r).toEqual({ rate: 4400000, source: 'coinbase-1d' });
    expect(callsTo('api.coinbase.com')).toBe(0);
  });

  test('CoinGecko history is the last fallback, DD-MM-YYYY date format', async () => {
    const ts = now() - 30 * DAY;
    timeout('api.binance.com');
    fail('api.coinbase.com');
    route('coins/bitcoin/history', () =>
      json({ market_data: { current_price: { inr: 3999999 } } })
    );
    const r = await rates.getBtcInrAt(ts);
    expect(r).toEqual({ rate: 3999999, source: 'coingecko-1d' });
    const [y, m, d] = utc(ts).split('-');
    expect(callsTo(`history?date=${d}-${m}-${y}`)).toBe(1);
  });

  test('CoinGecko NOT attempted beyond 365d; resolves to null', async () => {
    const ts = now() - 400 * DAY;
    timeout('api.binance.com');
    fail('api.coinbase.com');
    const r = await rates.getBtcInrAt(ts);
    expect(r).toBeNull();
    expect(callsTo('api.coingecko.com')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getLivePrice
// ---------------------------------------------------------------------------

describe('getLivePrice', () => {
  test('row fresher than 300s served without network', async () => {
    insertLive(52_00_000, 62000, now() - 100);
    const p = await rates.getLivePrice();
    expect(p.btcInr).toBe(52_00_000);
    expect(p.stale).toBe(false);
    expect(calls.length).toBe(0);
  });

  test('stale row refreshed via CoinGecko', async () => {
    insertLive(50_00_000, 60000, now() - 600);
    route('simple/price', () => json({ bitcoin: { inr: 52_50_000, usd: 62500 } }));
    const p = await rates.getLivePrice();
    expect(p).toMatchObject({
      btcInr: 52_50_000,
      btcUsd: 62500,
      source: 'coingecko',
      stale: false
    });
    const row = db.select().from(schema.livePrice).all();
    expect(row[0].btcInr).toBe(52_50_000);
  });

  test('CoinGecko down → Binance USD × ECB FX (one global convention)', async () => {
    fail('api.coingecko.com');
    route('api.binance.com/api/v3/ticker', () => json({ price: '61500.5' }));
    route('frankfurter.dev/v1/latest', () => json({ base: 'USD', rates: { INR: 88.0 } }));
    const p = await rates.getLivePrice();
    expect(p).toMatchObject({
      btcInr: 61500.5 * 88.0,
      btcUsd: 61500.5,
      source: 'binance+ecb',
      stale: false
    });
    // The implied FX must equal the real one — never an exchange premium.
    expect(p.btcInr / p.btcUsd).toBeCloseTo(88.0);
  });

  test('Binance geo-blocked → Coinbase, then Kraken, still × ECB FX', async () => {
    fail('api.coingecko.com');
    fail('api.binance.com');
    route('api.coinbase.com/v2/prices/BTC-USD/spot', () => json({ data: { amount: '61000.25' } }));
    route('frankfurter.dev/v1/latest', () => json({ base: 'USD', rates: { INR: 90.0 } }));
    const p = await rates.getLivePrice();
    expect(p).toMatchObject({ btcUsd: 61000.25, btcInr: 61000.25 * 90.0, source: 'coinbase+ecb' });

    db.delete(schema.livePrice).run();
    rates._resetMemoryCaches();
    calls = [];
    routes = [];
    fail('api.coingecko.com');
    fail('api.binance.com');
    fail('api.coinbase.com');
    route('api.kraken.com', () => json({ result: { XXBTZUSD: { c: ['60500.5', '0.01'] } } }));
    route('frankfurter.dev/v1/latest', () => json({ base: 'USD', rates: { INR: 90.0 } }));
    const k = await rates.getLivePrice();
    expect(k).toMatchObject({ btcUsd: 60500.5, btcInr: 60500.5 * 90.0, source: 'kraken+ecb' });
  });

  test('no FX → no INR leg can be trusted, so the refresh fails', async () => {
    const fetchedAt = now() - 7200;
    insertLive(48_00_000, 58000, fetchedAt);
    fail('api.coingecko.com');
    route('api.binance.com/api/v3/ticker', () => json({ price: '61500.5' }));
    fail('frankfurter.dev');
    fail('cdn.jsdelivr.net');
    const p = await rates.getLivePrice();
    expect(p).toMatchObject({ btcInr: 48_00_000, fetchedAt, stale: true });
  });

  test('total provider failure → stale row flagged stale: true', async () => {
    const fetchedAt = now() - 7200;
    insertLive(48_00_000, 58000, fetchedAt);
    fail('api.coingecko.com');
    timeout('api.binance.com');
    fail('api.coinbase.com');
    fail('api.kraken.com');
    fail('frankfurter.dev');
    const p = await rates.getLivePrice();
    expect(p).toMatchObject({ btcInr: 48_00_000, fetchedAt, stale: true });
  });

  test('no row at all + total failure → throws', async () => {
    fail('api.coingecko.com');
    timeout('api.binance.com');
    fail('api.coinbase.com');
    fail('api.kraken.com');
    fail('frankfurter.dev');
    await expect(rates.getLivePrice()).rejects.toThrow(/live price unavailable/);
  });
});

// ---------------------------------------------------------------------------
// getFxToInrAt — UTC date keying
// ---------------------------------------------------------------------------

function utc(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number) => n.toString().padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

describe('getFxToInrAt', () => {
  // 2025-06-15 is a Sunday: frankfurter resolves it to Friday's rate, but the
  // cache key must remain the REQUESTED date.
  const sundayTs = Math.floor(Date.UTC(2025, 5, 15, 10, 30) / 1000);

  test('historical: fetched once, cached under the requested UTC date, never refetched', async () => {
    route('frankfurter.dev/v1/2025-06-15', () =>
      json({ base: 'USD', date: '2025-06-13', rates: { INR: 85.5 } })
    );
    const r = await rates.getFxToInrAt('USD', sundayTs);
    expect(r).toEqual({ rate: 85.5, source: 'frankfurter', date: '2025-06-15' });

    const rows = db.select().from(schema.fxRates).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ base: 'USD', date: '2025-06-15', rateToInr: 85.5 });

    calls = [];
    const r2 = await rates.getFxToInrAt('USD', sundayTs);
    expect(r2).toEqual({ rate: 85.5, source: 'frankfurter', date: '2025-06-15' });
    expect(calls.length).toBe(0);
  });

  test('today: /latest with in-memory 10-min TTL, NEVER persisted', async () => {
    route('frankfurter.dev/v1/latest', () => json({ base: 'USD', rates: { INR: 87.2 } }));
    const r = await rates.getFxToInrAt('USD', now());
    expect(r).toEqual({ rate: 87.2, source: 'frankfurter-latest', date: utc(now()) });
    expect(db.select().from(schema.fxRates).all()).toHaveLength(0);

    const r2 = await rates.getFxToInrAt('USD', now());
    expect(r2?.rate).toBe(87.2);
    expect(callsTo('frankfurter.dev/v1/latest')).toBe(1); // TTL hit, no second fetch
  });

  test('frankfurter gets exactly 1 retry on 5xx', async () => {
    let attempt = 0;
    route('frankfurter.dev/v1/2025-06-15', () =>
      ++attempt === 1 ? json({ error: '522' }, 522) : json({ rates: { INR: 85.1 } })
    );
    const r = await rates.getFxToInrAt('USD', sundayTs);
    expect(r?.rate).toBe(85.1);
    expect(callsTo('frankfurter.dev/v1/2025-06-15')).toBe(2);
  });

  test('frankfurter dead → fawaz fallback (date ≥ 2024-03-02), persisted as fawaz', async () => {
    fail('frankfurter.dev', 522);
    route('cdn.jsdelivr.net/npm/@fawazahmed0', () =>
      json({ date: '2025-06-15', eur: { inr: 98.7, usd: 1.15 } })
    );
    const r = await rates.getFxToInrAt('EUR', sundayTs);
    expect(r).toEqual({ rate: 98.7, source: 'fawaz', date: '2025-06-15' });
    expect(callsTo('frankfurter.dev')).toBe(2); // original + retry
    expect(db.select().from(schema.fxRates).all()[0]).toMatchObject({
      base: 'EUR',
      source: 'fawaz'
    });
  });

  test('jsDelivr down → pages.dev mirror', async () => {
    fail('frankfurter.dev', 522);
    timeout('cdn.jsdelivr.net');
    route('currency-api.pages.dev', () => json({ usd: { inr: 85.3 } }));
    const r = await rates.getFxToInrAt('USD', sundayTs);
    expect(r?.rate).toBe(85.3);
    expect(callsTo('2025-06-15.currency-api.pages.dev')).toBe(1);
  });

  test('a dead historical endpoint is paused; /latest is not', async () => {
    fail('frankfurter.dev/v1/2', 522);
    route('frankfurter.dev/v1/latest', () => json({ rates: { INR: 87.2 } }));
    route('cdn.jsdelivr.net/npm/@fawazahmed0', () => json({ usd: { inr: 85.3 } }));
    await rates.getFxToInrAt('USD', sundayTs);
    expect(callsTo('frankfurter.dev/v1/2')).toBe(2);
    const r = await rates.getFxToInrAt('USD', sundayTs - 7 * DAY);
    expect(r).toMatchObject({ rate: 85.3, source: 'fawaz' });
    expect(callsTo('frankfurter.dev/v1/2')).toBe(2); // paused: straight to fawaz
    expect((await rates.getFxToInrAt('USD', now()))?.rate).toBe(87.2);
  });

  test('a 4xx does not pause the endpoint', async () => {
    let n = 0;
    route('frankfurter.dev/v1/2', () =>
      ++n === 1 ? json({}, 404) : json({ rates: { INR: 85.5 } })
    );
    route('cdn.jsdelivr.net/npm/@fawazahmed0', () => json({}, 404));
    route('currency-api.pages.dev', () => json({}, 404));
    await rates.getFxToInrAt('USD', sundayTs);
    expect((await rates.getFxToInrAt('USD', sundayTs - 7 * DAY))?.rate).toBe(85.5);
  });

  test('fawaz NOT attempted before its 2024-03-02 floor → null', async () => {
    const oldTs = Math.floor(Date.UTC(2023, 4, 14, 12) / 1000);
    fail('frankfurter.dev', 522);
    const r = await rates.getFxToInrAt('USD', oldTs);
    expect(r).toBeNull();
    expect(callsTo('fawazahmed0') + callsTo('currency-api')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ensureDailySeries + getDailyCloses
// ---------------------------------------------------------------------------

describe('daily series', () => {
  test('backfills missing days in INR, persists only elapsed, then backfilling: false', async () => {
    const yesterday = floorDay(now()) - DAY;
    const fromTs = yesterday - 4 * DAY;
    insertCandle('1d', yesterday - 3 * DAY, 4000003);
    route('interval=1d', () => {
      // Provider returns the whole range including TODAY's unfinished candle.
      const candles = [kline(floorDay(now()), 62_500)];
      for (let i = 0; i < 5; i++) candles.push(kline(yesterday - i * DAY, 50_000 + i));
      return json(candles);
    });
    routeFx();

    const r = await rates.ensureDailySeries(fromTs);
    expect(r).toEqual({ backfilling: false, failed: false });

    const closes = rates.getDailyCloses(fromTs, now());
    expect(closes.size).toBe(5); // today's candle was not persisted
    expect(closes.get(utc(yesterday))).toBeCloseTo(50_000 * FX);
    expect(closes.get(utc(floorDay(now())))).toBeUndefined();
    expect(closes.get(utc(yesterday - 3 * DAY))).toBe(4000003); // pre-existing row untouched
  });

  test('weekends forward-fill the last business-day FX rate', async () => {
    // ECB publishes business days only; the range response omits the weekend.
    const yesterday = floorDay(now()) - DAY;
    const fromTs = yesterday - DAY;
    route('interval=1d', () => json([kline(yesterday - DAY, 50_000), kline(yesterday, 51_000)]));
    route('frankfurter.dev/v1/', () =>
      json({ base: 'USD', rates: { [utc(yesterday - DAY)]: { INR: 90 } } })
    );
    const r = await rates.ensureDailySeries(fromTs);
    expect(r).toEqual({ backfilling: false, failed: false });
    const closes = rates.getDailyCloses(fromTs, now());
    expect(closes.get(utc(yesterday))).toBeCloseTo(51_000 * 90); // carried forward
  });

  test('price fetch failure → backfilling: true, no throw', async () => {
    fail('api.binance.com');
    const r = await rates.ensureDailySeries(now() - 5 * DAY);
    expect(r).toEqual({ backfilling: true, failed: true });
  });

  test('FX fetch failure → backfilling: true, nothing persisted', async () => {
    route('interval=1d', () => json([kline(floorDay(now()) - DAY, 50_000)]));
    fail('frankfurter.dev');
    const r = await rates.ensureDailySeries(now() - 5 * DAY);
    expect(r).toEqual({ backfilling: true, failed: true });
    expect(db.select().from(schema.priceCandles).all()).toHaveLength(0);
  });

  test('nothing missing → backfilling: false with zero fetches', async () => {
    const yesterday = floorDay(now()) - DAY;
    insertCandle('1d', yesterday, 4100000);
    const r = await rates.ensureDailySeries(yesterday + 3600);
    expect(r).toEqual({ backfilling: false, failed: false });
    expect(calls.length).toBe(0);
  });
  test('range FX down → a short gap is filled day by day from fawaz', async () => {
    const yesterday = floorDay(now()) - DAY;
    route('interval=1d', () => json([kline(yesterday, 50_000)]));
    fail('frankfurter.dev', 522);
    route('cdn.jsdelivr.net/npm/@fawazahmed0', () => json({ usd: { inr: 88 } }));
    const r = await rates.ensureDailySeries(yesterday + 3600);
    expect(r).toEqual({ backfilling: false, failed: false });
    expect(rates.getDailyCloses(yesterday, now()).get(utc(yesterday))).toBeCloseTo(50_000 * 88);
    // The range call failed twice and paused frankfurter's historical lookups,
    // so the per-day lookup went straight to fawaz.
    expect(callsTo('frankfurter.dev')).toBe(2);
  });

  test('a long gap is not filled day by day', async () => {
    const yesterday = floorDay(now()) - DAY;
    route('interval=1d', () => json([kline(yesterday, 50_000)]));
    fail('frankfurter.dev', 522);
    const r = await rates.ensureDailySeries(yesterday - 30 * DAY);
    expect(r).toEqual({ backfilling: true, failed: true });
    expect(callsTo('fawazahmed0') + callsTo('currency-api')).toBe(0);
  });
});

describe('background backfill', () => {
  test('answers at once, fills in the background, then reports done', async () => {
    const yesterday = floorDay(now()) - DAY;
    route('interval=1d', () => json([kline(yesterday, 50_000)]));
    routeFx();
    expect(rates.backfillDailySeries(yesterday + 3600)).toEqual({ backfilling: true });
    expect(rates.getDailyCloses(yesterday, now()).size).toBe(0); // not waited for
    await rates._backfillSettled();
    expect(rates.getDailyCloses(yesterday, now()).get(utc(yesterday))).toBeCloseTo(50_000 * FX);
    expect(rates.backfillDailySeries(yesterday + 3600)).toEqual({ backfilling: false });
  });

  test('a second call while one runs does not start another', async () => {
    const yesterday = floorDay(now()) - DAY;
    route('interval=1d', () => json([kline(yesterday, 50_000)]));
    routeFx();
    rates.backfillDailySeries(yesterday + 3600);
    expect(rates.backfillDailySeries(yesterday + 3600)).toEqual({ backfilling: true });
    await rates._backfillSettled();
    expect(callsTo('interval=1d')).toBe(1);
  });

  test('after a failed run it pauses instead of retrying on every request', async () => {
    const yesterday = floorDay(now()) - DAY;
    fail('api.binance.com');
    expect(rates.backfillDailySeries(yesterday + 3600)).toEqual({ backfilling: true });
    await rates._backfillSettled();
    calls = [];
    expect(rates.backfillDailySeries(yesterday + 3600)).toEqual({ backfilling: false });
    expect(calls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Indian-market view (display only)
// ---------------------------------------------------------------------------

describe('Indian market', () => {
  const dcxTicker = (inr: number) =>
    route('api.coindcx.com/exchange/ticker', () =>
      json([
        { market: 'ETHINR', last_price: '300000' },
        { market: 'BTCINR', last_price: String(inr) }
      ])
    );
  /** A CoinDCX daily candle row, period-aligned like the real API. */
  const dcxCandle = (periodStart: number, close: number) => ({ close, time: periodStart * 1000 });

  test('the market setting defaults to global', () => {
    expect(settings.getMarket()).toBe('global');
    settings.setMarket('india');
    expect(settings.getMarket()).toBe('india');
  });

  test('global market price is the ledger convention, unchanged', async () => {
    insertLive(5_000_000, 60_000, now());
    expect(await india.getMarketPrice('global')).toMatchObject({
      btcInr: 5_000_000,
      btcUsd: 60_000,
      market: 'global'
    });
  });

  test('live: CoinDCX, USD at the ECB rate, cached for 5 min', async () => {
    dcxTicker(5_200_000);
    routeFx();
    const p = await india.getMarketPrice('india');
    expect(p).toMatchObject({
      btcInr: 5_200_000,
      source: 'coindcx',
      stale: false,
      market: 'india'
    });
    expect(p.btcUsd).toBeCloseTo(5_200_000 / FX);
    await india.getMarketPrice('india');
    expect(callsTo('coindcx')).toBe(1);
  });

  test('live: CoinDCX down → WazirX', async () => {
    fail('api.coindcx.com');
    route('api.wazirx.com', () => json({ symbol: 'btcinr', lastPrice: '5190000' }));
    routeFx();
    expect(await india.getIndiaLivePrice()).toMatchObject({ btcInr: 5_190_000, source: 'wazirx' });
  });

  test('live: both down → the last price, stale, and no retry on every request', async () => {
    settings.setSetting(
      'india_live_price',
      JSON.stringify({ btcInr: 5_100_000, source: 'coindcx', fetchedAt: now() - 3600 })
    );
    fail('api.coindcx.com');
    fail('api.wazirx.com');
    routeFx();
    expect(await india.getIndiaLivePrice()).toMatchObject({ btcInr: 5_100_000, stale: true });
    calls = [];
    await india.getIndiaLivePrice();
    expect(callsTo('coindcx') + callsTo('wazirx')).toBe(0);
  });

  test('live: both down and never fetched → throws', async () => {
    fail('api.coindcx.com');
    fail('api.wazirx.com');
    await expect(india.getIndiaLivePrice()).rejects.toThrow();
  });

  test('the Indian price never reaches what values entries', async () => {
    dcxTicker(5_200_000);
    insertLive(5_000_000, 60_000, now());
    await india.getIndiaLivePrice();
    expect(await rates.getBtcInrAt(now() - 60)).toEqual({ rate: 5_000_000, source: 'live' });
  });

  test('history: stored apart from the global closes, never asked for twice', async () => {
    const yesterday = floorDay(now()) - DAY;
    route('public.coindcx.com/market_data/candles', () =>
      json([
        dcxCandle(floorDay(now()), 1),
        dcxCandle(yesterday, 5_300_000),
        dcxCandle(yesterday - DAY, 5_250_000)
      ])
    );
    const r = await india.ensureIndiaDailySeries(yesterday - DAY + 3600);
    expect(r).toEqual({ backfilling: false, failed: false });
    const closes = india.getIndiaDailyCloses(yesterday - DAY, now());
    expect(closes.get(yesterday)).toBe(5_300_000);
    expect(closes.has(floorDay(now()))).toBe(false); // today is unfinished
    // The ledger's own series and lookups never see these rows.
    expect(rates.getDailyCloses(yesterday - DAY, now()).size).toBe(0);
    calls = [];
    expect(await india.ensureIndiaDailySeries(yesterday - DAY + 3600)).toEqual({
      backfilling: false,
      failed: false
    });
    expect(calls.length).toBe(0);
  });

  test('history: a close not out yet is asked for again, but not on every request', async () => {
    const yesterday = floorDay(now()) - DAY;
    route('public.coindcx.com/market_data/candles', () =>
      json([dcxCandle(yesterday - DAY, 5_250_000)])
    );
    expect(india.backfillIndiaDailySeries(yesterday - DAY + 3600)).toEqual({ backfilling: true });
    await india._backfillSettled();
    expect(india.getIndiaDailyCloses(yesterday - DAY, now()).get(yesterday - DAY)).toBe(5_250_000);
    calls = [];
    expect(india.backfillIndiaDailySeries(yesterday - DAY + 3600)).toEqual({ backfilling: false });
    expect(calls.length).toBe(0);
  });

  test('history: days before CoinDCX history count as covered', async () => {
    const from = floorDay(now()) - 60 * DAY;
    const historyStart = floorDay(now()) - 30 * DAY; // CoinDCX has nothing earlier
    route('public.coindcx.com/market_data/candles', (url) => {
      const q = new URL(url).searchParams;
      const out = [];
      for (
        let d = Number(q.get('startTime')) / 1000;
        d <= Number(q.get('endTime')) / 1000;
        d += DAY
      )
        if (d >= historyStart) out.push(dcxCandle(d, 5_000_000 + d / DAY));
      return json(out);
    });
    expect(await india.ensureIndiaDailySeries(from)).toEqual({ backfilling: false, failed: false });
    calls = [];
    // Reaching further back asks only for the new, older days, once.
    await india.ensureIndiaDailySeries(from - 10 * DAY);
    expect(callsTo('candles')).toBe(1);
    expect(Number(new URL(calls[0]).searchParams.get('endTime')) / 1000).toBe(from - DAY);
    calls = [];
    await india.ensureIndiaDailySeries(from - 10 * DAY);
    expect(calls.length).toBe(0);
  });

  test('history: CoinDCX down → failed, nothing claimed', async () => {
    fail('public.coindcx.com');
    expect(await india.ensureIndiaDailySeries(now() - 5 * DAY)).toEqual({
      backfilling: true,
      failed: true
    });
    expect(settings.getSetting('india_1d_covered')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Valuing entries at a market (Indian by default)
// ---------------------------------------------------------------------------

describe('getBtcInrAtMarket', () => {
  const H = 3600;
  const dcx1h = (rows: [number, number][]) =>
    route('public.coindcx.com/market_data/candles', (url) =>
      url.includes('interval=1h')
        ? json(rows.map(([t, close]) => ({ close, time: t * 1000 })))
        : json([])
    );

  test('the entry market defaults to Indian', () => {
    expect(settings.getEntryMarket()).toBe('india');
    settings.setEntryMarket('global');
    expect(settings.getEntryMarket()).toBe('global');
  });

  test('global is exactly the existing lookup', async () => {
    insertLive(5_000_000, 60_000, now());
    expect(await india.getBtcInrAtMarket(now() - 60, 'global')).toEqual({
      rate: 5_000_000,
      source: 'live'
    });
  });

  test('within the hour: the Indian live price', async () => {
    dcxTicker(5_300_000);
    expect(await india.getBtcInrAtMarket(now() - 60, 'india')).toEqual({
      rate: 5_300_000,
      source: 'live-india'
    });
  });

  test('earlier: the CoinDCX 1h candle open at that time, then cached', async () => {
    const ts = floorHour(now()) - 30 * H + 1200; // 20 min into an hour, a day ago
    dcx1h([
      [floorHour(ts) - H, 5_200_000],
      [floorHour(ts), 5_210_000],
      [floorHour(ts) + H, 5_999_999] // after ts: never used
    ]);
    expect(await india.getBtcInrAtMarket(ts, 'india')).toEqual({
      rate: 5_210_000,
      source: 'coindcx-1h'
    });
    calls = [];
    expect((await india.getBtcInrAtMarket(ts, 'india'))?.rate).toBe(5_210_000);
    expect(calls.length).toBe(0);
    // Stored apart: the global lookup for the same hour does not see it.
    expect(rates.getDailyCloses(ts - DAY, now()).size).toBe(0);
  });

  test('no CoinDCX hour → its daily close', async () => {
    const ts = floorDay(now()) - 10 * DAY + 5 * H;
    route('public.coindcx.com/market_data/candles', (url) =>
      url.includes('interval=1d')
        ? json([{ close: 5_150_000, time: floorDay(ts) * 1000 }])
        : json([])
    );
    expect(await india.getBtcInrAtMarket(ts, 'india')).toEqual({
      rate: 5_150_000,
      source: 'coindcx-1d'
    });
  });

  test('CoinDCX has nothing → the global rate, labelled as such', async () => {
    const ts = floorHour(now()) - 30 * H;
    fail('public.coindcx.com');
    route('interval=1h', () => json([kline(floorHour(ts), 60_000)]));
    routeFx();
    expect(await india.getBtcInrAtMarket(ts, 'india')).toEqual({
      rate: 60_000 * FX,
      source: 'binance-1h'
    });
  });
});

// ---------------------------------------------------------------------------
// Hourly closes (1D / 1W / 2W chart ranges)
// ---------------------------------------------------------------------------

describe('hourly closes', () => {
  const H = 3600;
  const lastHour = () => floorHour(now()) - H;

  test('global: Binance 1h × ECB, finished hours only, in the background', async () => {
    const from = lastHour() - 2 * H;
    route('interval=1h', () =>
      json([
        kline(from, 60_000),
        kline(from + H, 60_100),
        kline(lastHour(), 60_200),
        kline(floorHour(now()), 1)
      ])
    );
    routeFx();
    expect(hourly.backfillHourly('global', from)).toEqual({ backfilling: true });
    await rates._backfillSettled();
    const closes = hourly.getHourlyCloses('global', from, now());
    expect(closes.get(lastHour())).toBeCloseTo(60_200 * FX);
    expect(closes.has(floorHour(now()))).toBe(false);
    calls = [];
    expect(hourly.backfillHourly('global', from)).toEqual({ backfilling: false });
    expect(calls.length).toBe(0);
  });

  test('Indian: CoinDCX 1h, kept apart from the global hourly rows', async () => {
    const from = lastHour() - H;
    route('public.coindcx.com/market_data/candles', (url) => {
      expect(url).toContain('interval=1h');
      return json([
        { close: 6_300_000, time: from * 1000 },
        { close: 6_310_000, time: lastHour() * 1000 }
      ]);
    });
    hourly.backfillHourly('india', from);
    await rates._backfillSettled();
    expect(hourly.getHourlyCloses('india', from, now()).get(lastHour())).toBe(6_310_000);
    expect(hourly.getHourlyCloses('global', from, now()).size).toBe(0);
  });

  test('only the last two weeks are fetched, however old the ledger', async () => {
    let asked = 0;
    route('interval=1h', (url) => {
      asked = Number(new URL(url).searchParams.get('startTime')) / 1000;
      return json([kline(lastHour(), 60_000)]);
    });
    routeFx();
    hourly.backfillHourly('global', now() - 400 * DAY);
    await rates._backfillSettled();
    expect(asked).toBe(floorHour(now()) - 14 * DAY);
  });

  test('a provider failure pauses instead of retrying per poll', async () => {
    fail('api.binance.com');
    hourly.backfillHourly('global', now() - DAY);
    await rates._backfillSettled();
    calls = [];
    expect(hourly.backfillHourly('global', now() - DAY)).toEqual({ backfilling: false });
    expect(calls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Esplora host failover
// ---------------------------------------------------------------------------

describe('esplora fetchTx', () => {
  const txJson = {
    txid: 'f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16',
    fee: 624,
    status: { confirmed: true, block_height: 850000, block_time: 1717000000 },
    vout: [
      { scriptpubkey_address: 'bc1qexampleaddr', value: 1_000_000 },
      { value: 0 } // e.g. OP_RETURN — no address
    ]
  };

  test('fails over hosts in order on timeout/error; first success wins', async () => {
    timeout('blockstream.info');
    route('mempool.emzy.de', () => json(txJson));
    const r = await esplora.fetchTx(txJson.txid);
    expect(r).toEqual({
      txid: txJson.txid,
      confirmed: true,
      blockTime: 1717000000,
      feeSats: 624,
      outputs: [
        { index: 0, address: 'bc1qexampleaddr', valueSats: 1_000_000 },
        { index: 1, address: null, valueSats: 0 }
      ],
      host: 'https://mempool.emzy.de/api'
    });
    expect(callsTo('blockstream.info')).toBe(1);
    expect(callsTo('mempool.space')).toBe(0);

    // Confirmed → cached: second lookup makes no network calls.
    calls = [];
    const r2 = await esplora.fetchTx(txJson.txid);
    expect(r2?.host).toBe('https://mempool.emzy.de/api');
    expect(calls.length).toBe(0);
  });

  test('unconfirmed txs are returned but never cached', async () => {
    const mempoolTx = { ...txJson, status: { confirmed: false } };
    route('blockstream.info', () => json(mempoolTx));
    const r = await esplora.fetchTx(txJson.txid);
    expect(r?.confirmed).toBe(false);
    expect(r?.blockTime).toBeNull();
    await esplora.fetchTx(txJson.txid);
    expect(callsTo('blockstream.info')).toBe(2);
  });

  test('all hosts down → null, all three attempted in order', async () => {
    timeout('blockstream.info');
    fail('mempool.emzy.de', 502);
    timeout('mempool.space');
    const r = await esplora.fetchTx(txJson.txid);
    expect(r).toBeNull();
    expect(calls.map((u) => new URL(u).hostname)).toEqual([
      'blockstream.info',
      'mempool.emzy.de',
      'mempool.space'
    ]);
  });
});
