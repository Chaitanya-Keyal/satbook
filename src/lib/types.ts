// Shared, client-safe types. All BTC quantities are integer satoshis (positive
// magnitudes unless stated), all fiat quantities are integer minor units
// (paise/cents), all timestamps unix seconds UTC.

export type TxType = 'INCOME' | 'BUY' | 'SELL' | 'SPEND' | 'TRANSFER';
export type FiatCurrency = 'INR' | 'USD' | 'EUR';
export type WalletKind = 'hot' | 'cold' | 'exchange';
export type WalletLayer = 'onchain' | 'lightning';
/** On-chain txid vs Lightning payment hash — both are 64 hex. */
export type RefKind = 'onchain' | 'lightning';
/**
 * Heads of income, which attract different treatment:
 * donation — a gift under s.56(2)(x); taxable at slab only if gifts from
 *   non-relatives aggregate over ₹50,000 in the FY, and then in full.
 * grant — paid for a deliverable, so the gift threshold does not apply. Money
 *   purely to meet the cost of education would instead be exempt u/s 10(16).
 * income — stipends and fees for work.
 * The VDA engine treats all four identically: a lot at FMV on receipt.
 */
export type IncomeKind = 'donation' | 'grant' | 'income';
export type RateSource =
  | 'manual'
  | 'live'
  | 'binance-1h'
  | 'binance-1d'
  | 'coinbase-1d'
  | 'coingecko-1d'
  | 'sheet-import'
  // Indian-exchange prices (CoinDCX, or WazirX for live)
  | 'live-india'
  | 'coindcx-1h'
  | 'coindcx-1d';

export interface Wallet {
  id: number;
  name: string;
  kind: WalletKind;
  layer: WalletLayer;
  custodial: boolean;
  sortOrder: number;
  archivedAt: number | null;
  createdAt: number;
}

export interface WalletAddress {
  id: number;
  walletId: number;
  label: string | null;
  address: string;
}

export interface Tx {
  id: number;
  type: TxType;
  ts: number;
  seq: number | null;
  walletId: number | null;
  fromWalletId: number | null;
  toWalletId: number | null;
  amountSats: number;
  feeSats: number;
  fiatCurrency: FiatCurrency | null;
  fiatAmountMinor: number | null;
  fxRateToInr: number | null;
  inrValueMinor: number | null;
  feeInrValueMinor: number | null;
  btcUsdRate: number | null;
  enteredRate: number | null;
  rateSource: string | null;
  txid: string | null;
  refKind: RefKind | null;
  incomeKind: IncomeKind | null;
  counterparty: string | null;
  notes: string | null;
  source: 'manual' | `import:${string}`;
}

// A draft transaction being previewed before save (no id yet; id null means "new").
export type DraftTx = Omit<Tx, 'id' | 'source'> & { id: number | null };

// ---------------------------------------------------------------------------
// FIFO engine output shapes
// ---------------------------------------------------------------------------

export interface OpenLot {
  lotTxId: number;
  acquiredTs: number;
  originalSats: number;
  remainingSats: number;
  remainingCostMinor: number;
}

// One (disposal, lot) pairing — also exactly one Schedule VDA row.
export interface LotSlice {
  lotTxId: number;
  acquiredTs: number;
  satsConsumed: number;
  costMinor: number;
  considerationMinor: number;
  incomeMinor: number; // max(0, consideration − cost) — the conservative filing figure
}

export type DisposalKind = 'SELL' | 'SPEND' | 'FEE';

export interface DisposalBreakdown {
  txId: number;
  kind: DisposalKind;
  ts: number;
  fy: string;
  satsDisposed: number;
  considerationMinor: number;
  totalCostMinor: number;
  taxableConservativeMinor: number; // Σ slice incomeMinor
  netGainMinor: number; // consideration − totalCost (can be negative)
  slices: LotSlice[];
}

export interface VdaRow {
  disposalTxId: number;
  disposalKind: DisposalKind;
  acquiredTs: number;
  transferTs: number;
  satsConsumed: number;
  costMinor: number;
  considerationMinor: number;
  incomeMinor: number;
  fy: string;
}

export type IssueCode = 'INSUFFICIENT_LOTS' | 'NEGATIVE_WALLET_BALANCE';

export interface ValidationIssue {
  txId: number;
  code: IssueCode;
  detail: string;
}

export interface Portfolio {
  openLots: OpenLot[];
  disposals: DisposalBreakdown[];
  vdaRows: VdaRow[];
  walletBalancesSats: Record<number, number>;
  holdingsSats: number;
  netInvestedMinor: number;
  issues: ValidationIssue[];
}

// ---------------------------------------------------------------------------
// API payload shapes
// ---------------------------------------------------------------------------

/**
 * Which market the portfolio is valued at. 'global' is the convention the
 * ledger and tax use; 'india' shows Indian-exchange prices, display only.
 */
export type PriceMarket = 'global' | 'india';

export interface LivePricePayload {
  btcInr: number;
  btcUsd: number;
  source: string;
  fetchedAt: number;
  stale: boolean;
  /** Set on display prices; absent on the global price used to value entries. */
  market?: PriceMarket;
}

export interface RateLookupPayload {
  btcInr: number | null;
  btcInrSource: RateSource | null;
  /** The market btcInr comes from (Indian prices exist for INR only). */
  market: PriceMarket;
  fxToInr: number | null;
  fxSource: string | null;
  fxDate: string | null;
}

export interface EsploraOutput {
  index: number;
  address: string | null;
  valueSats: number;
  isOwn: boolean;
  ownWalletId: number | null;
}

export interface EsploraTxPayload {
  txid: string;
  confirmed: boolean;
  blockTime: number | null;
  feeSats: number;
  outputs: EsploraOutput[];
  host: string;
}

export interface ChartPoint {
  date: string; // 'YYYY-MM-DD' (UTC day)
  ts: number; // period start, unix sec UTC (a day, or an hour for ?res=hour)
  valueMinor: number | null; // null while candles are backfilling
  investedMinor: number;
  /** The value at the other market, when its prices are known (keeps the scale put). */
  altValueMinor?: number | null;
}

export interface ChartPayload {
  points: ChartPoint[];
  backfilling: boolean;
  market?: PriceMarket;
}

export interface PreviewPayload {
  issues: ValidationIssue[];
  disposal: DisposalBreakdown | null; // breakdown of the draft when it disposes sats
  ok: boolean;
}
