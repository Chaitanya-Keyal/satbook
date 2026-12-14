import { json } from '@sveltejs/kit';
import { getFxToInrAt } from '$lib/server/rates';
import { getBtcInrAtMarket } from '$lib/server/rates/india';
import { getEntryMarket } from '$lib/server/settings';
import type { RateLookupPayload } from '$lib/types';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
  const tsRaw = url.searchParams.get('ts') ?? '';
  if (!/^\d+$/.test(tsRaw))
    return json({ error: 'ts must be a unix-seconds integer' }, { status: 400 });
  const ts = parseInt(tsRaw, 10);

  const fiat = (url.searchParams.get('fiat') ?? 'INR').toUpperCase();
  if (fiat !== 'INR' && fiat !== 'USD' && fiat !== 'EUR')
    return json({ error: 'fiat must be INR, USD or EUR' }, { status: 400 });

  // The market an entry is valued at: `?market=`, else the default (Indian).
  // Indian exchanges quote INR only, so an entry in USD or EUR always uses
  // the global price, converted at the ECB rate.
  const asked = url.searchParams.get('market');
  const wanted = asked === 'india' || asked === 'global' ? asked : getEntryMarket();
  const market = fiat === 'INR' ? wanted : 'global';

  let btc: Awaited<ReturnType<typeof getBtcInrAtMarket>> = null;
  try {
    btc = await getBtcInrAtMarket(ts, market);
  } catch {
    return json({ error: 'timestamp is in the future' }, { status: 400 });
  }

  const fx = fiat === 'INR' ? null : await getFxToInrAt(fiat, ts);
  const payload: RateLookupPayload = {
    btcInr: btc?.rate ?? null,
    btcInrSource: btc?.source ?? null,
    market,
    fxToInr: fx?.rate ?? null,
    fxSource: fx?.source ?? null,
    fxDate: fx?.date ?? null
  };
  return json(payload);
};
