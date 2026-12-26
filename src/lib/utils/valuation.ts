// How a received payment is valued in INR, and what to suggest. Client-safe:
// the review page previews with the same rules the server records with.

import { parseFiatText } from '../components/tx-form/triad';
import type { PriceMarket } from '../types';

/** The payer named this much fiat, so no BTC price is involved. */
export interface PaidAmount {
  currency: 'INR' | 'USD';
  /** Paise or cents. */
  minor: number;
}

/** A market's BTC price when the payment arrived, or an exact amount. */
export type Valuation = PriceMarket | PaidAmount;

/** A valuation as the review page edits it: the amount stays the typed text. */
export interface ValueChoice {
  by: PriceMarket | 'amount';
  currency: PaidAmount['currency'];
  amount: string;
}

export type SuggestionReason = 'round-sats' | 'round-usd' | null;

/** Dollar amounts people pick, from small zaps to large donations. */
const USD_AMOUNTS = [
  0.1, 0.2, 0.25, 0.5, 0.75, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 21, 25, 30, 40, 50, 60, 75, 80,
  100, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 10_000
];
/**
 * How far a payment's worth may be from such an amount: the payer's wallet used
 * its own price at that minute, while ours is an hourly close.
 */
const USD_TOLERANCE = 0.015;

/** An amount someone would type in sats: whole hundreds. */
export const isRoundSats = (sats: number) => sats > 0 && sats % 100 === 0;

/** The round dollar amount `sats` was worth at `btcUsd`, in cents, if any. */
export function roundUsdMinor(sats: number, btcUsd: number): number | null {
  const usd = (sats * btcUsd) / 1e8;
  const hit = USD_AMOUNTS.find((a) => Math.abs(usd - a) <= a * USD_TOLERANCE);
  return hit == null ? null : Math.round(hit * 100);
}

/**
 * People pay a round number of sats or a round number of dollars. Round sats
 * have no fiat value of their own, so they take the market price; a round
 * dollar amount is the value. Anything else takes the market price too.
 */
export function suggestValuation(
  sats: number,
  btcUsd: number | null,
  market: PriceMarket
): { value: Valuation; reason: SuggestionReason } {
  if (isRoundSats(sats)) return { value: market, reason: 'round-sats' };
  const minor = btcUsd == null ? null : roundUsdMinor(sats, btcUsd);
  if (minor != null) return { value: { currency: 'USD', minor }, reason: 'round-usd' };
  return { value: market, reason: null };
}

export function toChoice(v: Valuation): ValueChoice {
  return typeof v === 'string'
    ? { by: v, currency: 'USD', amount: '' }
    : {
        by: 'amount',
        currency: v.currency,
        amount: (v.minor / 100).toFixed(v.minor % 100 ? 2 : 0)
      };
}

/** The valuation a choice stands for, or null while its amount is not usable. */
export function fromChoice(c: ValueChoice): Valuation | null {
  if (c.by !== 'amount') return c.by;
  const minor = parseFiatText(c.amount);
  return minor != null && minor > 0 && Number.isSafeInteger(minor)
    ? { currency: c.currency, minor }
    : null;
}

/** The form field for a choice: 'india', 'global', or 'USD 5.00'. */
export const encodeChoice = (c: ValueChoice) =>
  c.by === 'amount' ? `${c.currency} ${c.amount}` : c.by;

/** Reads encodeChoice's output back; null when it is not a usable valuation. */
export function decodeValuation(raw: string): Valuation | null {
  if (raw === 'india' || raw === 'global') return raw;
  const m = /^(INR|USD) (.*)$/.exec(raw);
  return m
    ? fromChoice({ by: 'amount', currency: m[1] as PaidAmount['currency'], amount: m[2] })
    : null;
}
