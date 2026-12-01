import { json } from '@sveltejs/kit';
import { getMarketPrice } from '$lib/server/rates/india';
import { getMarket } from '$lib/server/settings';
import type { LivePricePayload } from '$lib/types';
import type { RequestHandler } from './$types';

// The price the portfolio is shown at. `?market=global` forces the global
// price (the converter, which feeds amounts people enter).
export const GET: RequestHandler = async ({ url }) => {
  const market = url.searchParams.get('market') === 'global' ? 'global' : getMarket();
  try {
    const payload: LivePricePayload = await getMarketPrice(market);
    return json(payload);
  } catch (e) {
    const message = e instanceof Error ? e.message : 'live price unavailable';
    return json({ error: message, market }, { status: 503 });
  }
};
