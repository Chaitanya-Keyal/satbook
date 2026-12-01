// The market the portfolio is valued at: global (the ledger's convention) or
// Indian exchanges. Display only. The layout hydrates it from the server
// setting; switching saves it, then reloads the page's data, because values
// and P/L are worked out on the server.

import { browser } from '$app/environment';
import { invalidateAll } from '$app/navigation';
import type { PriceMarket } from '$lib/types';

export const market = $state({ value: 'global' as PriceMarket });

export async function setMarketValue(value: PriceMarket): Promise<void> {
  if (market.value === value) return;
  market.value = value;
  if (!browser) return;
  try {
    await fetch('/api/market', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ market: value })
    });
  } catch {
    // the reload below re-syncs from the server either way
  }
  await invalidateAll();
}

export function toggleMarket(): void {
  void setMarketValue(market.value === 'global' ? 'india' : 'global');
}
