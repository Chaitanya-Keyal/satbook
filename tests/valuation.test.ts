// What a received payment is valued at: the suggestion (round sats, round
// dollars, neither) and the form field that carries the choice.
import { describe, expect, test } from 'bun:test';
import {
  decodeValuation,
  encodeChoice,
  fromChoice,
  roundUsdMinor,
  suggestValuation,
  toChoice
} from '../src/lib/utils/valuation';

const BTC_USD = 80_000; // $1 = 1,250 sats

describe('suggestValuation', () => {
  test('round sats take the market price', () => {
    expect(suggestValuation(21_000, BTC_USD, 'india')).toEqual({
      value: 'india',
      reason: 'round-sats'
    });
  });

  test('round sats win even when they are also worth a round dollar amount', () => {
    expect(suggestValuation(12_500, BTC_USD, 'india').value).toBe('india'); // $10
  });

  test('round dollars are the value, within the slack of an hourly price', () => {
    const five = { value: { currency: 'USD', minor: 500 }, reason: 'round-usd' } as const;
    expect(suggestValuation(6_250 + 1, BTC_USD, 'india')).toEqual(five);
    expect(suggestValuation(6_250 + 62, BTC_USD, 'india')).toEqual(five); // +1%
    expect(suggestValuation(6_250 - 62, BTC_USD, 'india')).toEqual(five); // −1%
  });

  test('neither, or no dollar price to tell by: the market price', () => {
    const market = { value: 'india', reason: null } as const;
    expect(suggestValuation(6_250 + 137, BTC_USD, 'india')).toEqual(market); // $5.11
    expect(suggestValuation(1_921, BTC_USD, 'india')).toEqual(market); // $1.54
    expect(suggestValuation(21, BTC_USD, 'india')).toEqual(market);
    expect(suggestValuation(6_251, null, 'india')).toEqual(market);
  });

  test('the market is the one passed in', () => {
    expect(suggestValuation(1_921, BTC_USD, 'global').value).toBe('global');
  });

  test('small zaps in cents count too', () => {
    const { value } = suggestValuation(126, BTC_USD, 'india');
    expect(value).toEqual({ currency: 'USD', minor: 10 });
    expect(toChoice(value).amount).toBe('0.10');
  });

  test('roundUsdMinor answers in cents', () => {
    expect(roundUsdMinor(125_001, BTC_USD)).toBe(10_000);
    expect(roundUsdMinor(1, BTC_USD)).toBeNull();
  });
});

describe('the form field', () => {
  test('round trips', () => {
    for (const v of ['india', 'global', { currency: 'USD', minor: 1_250 }] as const)
      expect(decodeValuation(encodeChoice(toChoice(v)))).toEqual(v);
    expect(decodeValuation('INR 1,500.50')).toEqual({ currency: 'INR', minor: 150_050 });
  });

  test('refuses what is not an amount', () => {
    for (const raw of ['', 'USD ', 'USD 0', 'USD -5', 'USD abc', 'EUR 5', 'mars'])
      expect(decodeValuation(raw)).toBeNull();
    expect(fromChoice({ by: 'amount', currency: 'USD', amount: '' })).toBeNull();
  });
});
