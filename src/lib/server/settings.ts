import { eq } from 'drizzle-orm';
import type { PriceMarket } from '../types';
import { db, schema } from './db';

export function getSetting(key: string): string | null {
  const row = db.select().from(schema.settings).where(eq(schema.settings.key, key)).get();
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } })
    .run();
}

export function deleteSetting(key: string): void {
  db.delete(schema.settings).where(eq(schema.settings.key, key)).run();
}

// Typed accessors --------------------------------------------------------

export function getUnit(): 'sats' | 'btc' {
  return getSetting('unit') === 'btc' ? 'btc' : 'sats';
}

export function setUnit(unit: 'sats' | 'btc'): void {
  setSetting('unit', unit);
}

/** The market the portfolio is shown at; display only (see rates/india.ts). */
export function getMarket(): PriceMarket {
  return getSetting('price_market') === 'india' ? 'india' : 'global';
}

export function setMarket(market: PriceMarket): void {
  setSetting('price_market', market);
}

/**
 * The market new entries are valued at when their rate comes from the market
 * rather than a known fiat amount. Indian by default; a form can switch one
 * entry to global. Separate from the display market above.
 */
export function getEntryMarket(): PriceMarket {
  return getSetting('entry_market') === 'global' ? 'global' : 'india';
}

export function setEntryMarket(market: PriceMarket): void {
  setSetting('entry_market', market);
}

export function getPasswordHash(): string | null {
  return getSetting('password_hash');
}

export function setPasswordHash(hash: string): void {
  setSetting('password_hash', hash);
}
