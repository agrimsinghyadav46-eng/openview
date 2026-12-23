// ============================================================================
// Canonical Market Data, Feed Health & Time-Series Contracts
// ============================================================================

export type FeedStatus = 'live' | 'delayed' | 'reconnecting' | 'unavailable';

export type FeedProviderId =
  | 'binance'
  | 'alpaca'
  | 'polygon'
  | 'twelvedata'
  | 'finnhub'
  | 'oanda'
  | 'yahoo';

export type CircuitState = 'closed' | 'open' | 'half_open';

export type MarketAssetClass = 'stocks' | 'crypto' | 'forex' | 'indices' | 'metals';

export type MarketTimeframe = '1m' | '5m' | '15m' | '1h' | '4h' | '1D' | '1W' | '1M';

export interface SessionSchedule {
  timezone: string;
  is24x7: boolean;
  openUtcHour?: number;
  closeUtcHour?: number;
  /** 0 = Sunday ... 6 = Saturday (UTC). */
  tradingDays: number[];
  label: string;
}

export interface CanonicalInstrumentSpec {
  symbol: string;
  name: string;
  exchange: string;
  assetClass: MarketAssetClass;
  sector: string;
  precision: number;
  tickSize: number;
  lotSize: number;
  marketCap?: string;
  peRatio?: number;
  dividendYield?: number;
  currency?: string;
  aliases?: string[];
  description: string;
  session: SessionSchedule;
  providerSymbols: Partial<Record<FeedProviderId, string>>;
  preferredProviders: FeedProviderId[];
}

export interface CanonicalTick {
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  open?: number;
  high?: number;
  low?: number;
  prevClose?: number;
  change?: number;
  changePercent?: number;
  volume?: number;
  /** Exchange / event timestamp in Unix milliseconds. */
  timestamp: number;
  /** Local ingestion timestamp in Unix milliseconds. */
  receivedAt: number;
  provider: FeedProviderId;
  feedStatus: FeedStatus;
  staleSince?: number | null;
  feedReason?: string;
}

export interface CanonicalBar {
  /** UTC Unix timestamp in seconds (candle open time). */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ProviderFeedHealth {
  provider: FeedProviderId;
  assetClasses: Array<CanonicalInstrumentSpec['assetClass']>;
  configured: boolean;
  connected: boolean;
  status: FeedStatus;
  circuitState: CircuitState;
  lastTickAt: number | null;
  lastError: string | null;
  reconnectAttempts: number;
  subscribedSymbols: number;
}

export interface MarketFeedStatusSummary {
  overallStatus: FeedStatus;
  updatedAt: number;
  providers: ProviderFeedHealth[];
  liveSymbolsCount: number;
  staleSymbolsCount: number;
  unavailableSymbolsCount: number;
}

export type RollingVolSource = 'rolling_30d' | 'insufficient_history';

export interface RollingVolatilityResult {
  dailyVolPct: number;
  annualizedVolPct: number;
  sampleDays: number;
  source: RollingVolSource;
}

export interface HistoricalBarsResult {
  symbol: string;
  timeframe: MarketTimeframe;
  bars: CanonicalBar[];
  totalBars: number;
  earliestTime: number | null;
  latestTime: number | null;
  hasMoreBefore: boolean;
  feedStatus: FeedStatus;
  provider: FeedProviderId | null;
  feedReason?: string;
  staleSince: number | null;
  fromPersistedStore?: boolean;
}

export interface QuoteSnapshotItem {
  symbol: string;
  price: number | null;
  tick: CanonicalTick | null;
  feedStatus: FeedStatus;
  provider: FeedProviderId | null;
  feedReason?: string;
  staleSince: number | null;
  hasLivePrice: boolean;
}

export interface MarketTickBusEvent {
  type: 'tick';
  tick: CanonicalTick;
  publishedAt: number;
}

export interface MarketStatusBusEvent {
  type: 'status';
  status: FeedStatus;
  symbol?: string;
  provider?: FeedProviderId;
  reason?: string;
  staleSince?: number | null;
  providerHealth?: ProviderFeedHealth;
  updatedAt: number;
}

export const MARKET_TICKS_CHANNEL = 'market:ticks';
export const MARKET_STATUS_CHANNEL = 'market:status';
export const QUOTE_CACHE_PREFIX = 'quote:';
export const STALE_DELAYED_MS = 15_000;
export const STALE_UNAVAILABLE_MS = 120_000;

/** Providers needing no API key; their data is delayed. Value is the display source name. */
export const KEYLESS_SOURCE_LABEL: Partial<Record<FeedProviderId, string>> = {
  yahoo: 'Yahoo Finance',
};
