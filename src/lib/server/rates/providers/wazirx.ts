// WazirX BTC/INR: the Indian-market live price when CoinDCX is unavailable.

export async function fetchBtcInr(): Promise<number | null> {
  try {
    const res = await fetch('https://api.wazirx.com/sapi/v1/ticker/24hr?symbol=btcinr', {
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { lastPrice?: string | number };
    const price = Number(json?.lastPrice);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}
