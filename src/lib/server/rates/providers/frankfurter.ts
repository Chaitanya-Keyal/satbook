// frankfurter.dev (ECB rates): FX to INR, latest + historical. Weekend dates
// auto-resolve to the prior business day server-side. One retry on 5xx/timeout
// because Cloudflare 522s have been observed in the wild. After both attempts
// fail, that endpoint is paused for a while: historical lookups have gone down
// on their own while /latest kept working, so each has its own pause.

import { pause, paused, resume } from '../cooldown';

type Outcome<T> = { ok: true; value: T | null } | { ok: false; why: string };

/** One request with a retry. ok: false only for 5xx and network failures. */
async function get<T>(url: string, timeoutMs: number, read: (j: unknown) => T | null) {
  let why = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { ok: true, value: read(await res.json()) } as Outcome<T>;
      if (res.status < 500) return { ok: true, value: null } as Outcome<T>; // 4xx is definitive
      why = `HTTP ${res.status}`;
    } catch (e) {
      why = e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network error';
    }
  }
  return { ok: false, why } as Outcome<T>;
}

async function guarded<T>(
  name: string,
  url: string,
  timeoutMs: number,
  read: (j: unknown) => T | null
) {
  if (paused(name)) return null;
  const r = await get(url, timeoutMs, read);
  if (!r.ok) {
    pause(name, r.why);
    return null;
  }
  resume(name);
  return r.value;
}

/** date is 'YYYY-MM-DD' or 'latest'. Returns INR per 1 unit of base. */
export async function fetchFxToInr(base: 'USD' | 'EUR', date: string): Promise<number | null> {
  return guarded(
    date === 'latest' ? 'frankfurter latest' : 'frankfurter history',
    `https://api.frankfurter.dev/v1/${date}?base=${base}&symbols=INR`,
    5000,
    (j) => {
      const rate = (j as { rates?: { INR?: number } })?.rates?.INR;
      return typeof rate === 'number' && rate > 0 ? rate : null;
    }
  );
}

/**
 * Business-day rates for a whole span in one call (chart backfill). Weekends
 * and holidays are absent from the response — callers forward-fill from the
 * previous business day. Keys are 'YYYY-MM-DD'.
 */
export async function fetchFxRangeToInr(
  base: 'USD' | 'EUR',
  from: string,
  to: string
): Promise<Map<string, number> | null> {
  return guarded(
    'frankfurter history',
    `https://api.frankfurter.dev/v1/${from}..${to}?base=${base}&symbols=INR`,
    8000,
    (j) => {
      const out = new Map<string, number>();
      for (const [date, r] of Object.entries(
        (j as { rates?: Record<string, { INR?: number }> })?.rates ?? {}
      )) {
        if (typeof r?.INR === 'number' && r.INR > 0) out.set(date, r.INR);
      }
      return out.size > 0 ? out : null;
    }
  );
}
