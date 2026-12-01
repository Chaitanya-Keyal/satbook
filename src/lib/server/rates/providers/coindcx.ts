// CoinDCX BTC/INR: the Indian-market price, for the "Indian market" display
// mode only. Indian exchanges trade at a premium to global venues, so these
// figures are never mixed into the global convention the ledger uses.

export interface InrCandle {
  periodStart: number; // unix sec UTC (API returns period-start ms)
  close: number; // INR per BTC
}

export async function fetchBtcInr(): Promise<number | null> {
  try {
    const res = await fetch('https://api.coindcx.com/exchange/ticker', {
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { market?: string; last_price?: string | number }[];
    if (!Array.isArray(json)) return null;
    const price = Number(json.find((m) => m?.market === 'BTCINR')?.last_price);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/**
 * Candles in [startMs, endMs], ≤1000 per call, any order. null on failure; an
 * empty array is a successful answer with no data.
 */
export async function fetchCandles(
  interval: '1h' | '1d',
  startMs: number,
  endMs: number
): Promise<InrCandle[] | null> {
  const stepMs = interval === '1h' ? 3_600_000 : 86_400_000;
  try {
    const url =
      `https://public.coindcx.com/market_data/candles?pair=I-BTC_INR&interval=${interval}` +
      `&startTime=${startMs}&endTime=${endMs}&limit=1000`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const json = (await res.json()) as { close?: string | number; time?: number }[];
    if (!Array.isArray(json)) return null;
    const out: InrCandle[] = [];
    for (const c of json) {
      const close = Number(c?.close);
      const timeMs = Number(c?.time);
      // CoinDCX has emitted stray candles at odd times next to the real one;
      // only period-aligned rows are kept.
      if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(timeMs)) continue;
      if (timeMs % stepMs !== 0) continue;
      out.push({ periodStart: timeMs / 1000, close });
    }
    return out;
  } catch {
    return null;
  }
}
