import type {
  AssetClass,
  FeedStatus,
  MarketDetailsResponse,
  MarketHeatmapResponse,
  MarketHistoryResponse,
  MarketOhlcvResponse,
  MarketStatusResponse,
  MarketSymbolsResponse,
  SymbolInfo,
  Timeframe,
} from '../../shared/types.js';
import type {
  CanonicalInstrumentSpec,
  QuoteSnapshotItem,
  RollingVolatilityResult,
} from '../../shared/marketDataTypes.js';
import {
  buildHeatmapSnapshot,
  type RawHeatmapInstrumentInput,
} from '../../shared/heatmapAnalytics.js';
import { getCacheBus, type CacheBus } from '../cache/redisBus.js';
import { getDb, type AppDb } from '../db/client.js';
import { heatmapSnapshots } from '../db/schema.js';
import {
  CANONICAL_CATALOG,
  TIMEFRAME_SECONDS,
  VALID_TIMEFRAMES,
  getInstrumentSpec,
  isMarketSessionOpen,
  isValidTimeframe,
  listInstrumentSpecs,
  normalizeSymbol,
} from '../market/catalog.js';
import { getMarketFeedHub, type MarketFeedHub } from '../market/feedHub.js';
import { computeRolling30dRealizedVol } from '../market/ohlcvStore.js';

export const MAX_OHLCV_BARS = 1000;
export const MAX_SEEDED_BARS = MAX_OHLCV_BARS;
export const DEFAULT_OHLCV_LIMIT = 300;
export const MAX_ULTRA_BARS = 40_000;
export const DEFAULT_ULTRA_LIMIT = 3_000;

export const HEATMAP_CACHE_KEY_PREFIX = 'heatmap:snapshot:';
export const HEATMAP_CACHE_TTL_SECONDS = 5;
export const HEATMAP_PERSIST_THROTTLE_MS = 30_000;

export { TIMEFRAME_SECONDS, VALID_TIMEFRAMES, isValidTimeframe };

export const VALID_ASSET_CLASSES: ReadonlyArray<AssetClass | 'all'> = [
  'all',
  'stocks',
  'crypto',
  'indices',
  'forex',
  'metals',
];

const HEATMAP_UNIVERSE_SET = new Set<string>([
  // Technology & AI
  'AAPL', 'MSFT', 'NVDA', 'GOOGL', 'META', 'AMD', 'AVGO', 'ORCL',
  // Consumer & Media
  'AMZN', 'TSLA', 'NFLX', 'COST', 'WMT',
  // Financials
  'JPM', 'GS', 'V', 'MA',
  // Energy & Healthcare
  'XOM', 'CVX', 'LLY', 'UNH',
  // Metals
  'XAUUSD', 'XAGUSD', 'XPTUSD', 'XPDUSD', 'XCUUSD', 'XALUSD',
  // Digital Assets
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT',
  // Global Indices
  'SPX', 'NDX', 'DJI', 'DXY',
  // Major FX
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCHF',
]);

const lastHeatmapPersistAtByClass = new Map<string, number>();

export class UnknownSymbolError extends Error {
  readonly code = 'UNKNOWN_SYMBOL';

  constructor(symbol: string) {
    super(`Unknown market symbol "${symbol}".`);
    this.name = 'UnknownSymbolError';
  }
}

export function isValidAssetClass(raw: string): raw is AssetClass | 'all' {
  return VALID_ASSET_CLASSES.includes(raw as AssetClass | 'all');
}

export function resolveSymbol(rawSymbol: string): string | null {
  return normalizeSymbol(rawSymbol);
}

export function clearMarketCache(): void {
  lastHeatmapPersistAtByClass.clear();
}

function roundTo(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

function inferPrecision(price: number): number {
  if (!Number.isFinite(price) || price <= 0) return 2;
  if (price < 5) return 4;
  if (price < 100) return 3;
  return 2;
}

function isDynamicTickerCandidate(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned || cleaned.length > 20) return null;
  if (!/^[A-Z0-9][A-Z0-9._:/\-]{0,19}$/.test(cleaned)) return null;
  return cleaned;
}

function buildUnconfiguredReasonForSpec(spec: CanonicalInstrumentSpec): string {
  switch (spec.assetClass) {
    case 'stocks':
    case 'indices':
      return 'Free delayed source (Yahoo Finance) is unavailable right now. Optionally connect Alpaca or Polygon in Connections for live US equities & indices.';
    case 'forex':
    case 'metals':
      return 'Free delayed source (Yahoo Finance) is unavailable right now. Optionally connect TwelveData, OANDA, Polygon, or Finnhub in Connections for live FX & metals.';
    case 'crypto':
      return 'Binance public crypto feed is currently unavailable.';
    default:
      return 'Configure a market-data provider in Connections to stream live prices.';
  }
}

function feedStatusToLegacySource(status: FeedStatus): 'live' | 'delayed' | 'unavailable' {
  if (status === 'live') return 'live';
  if (status === 'unavailable') return 'unavailable';
  return 'delayed';
}

function buildSymbolInfoFromQuote(
  spec: CanonicalInstrumentSpec,
  quote: QuoteSnapshotItem | undefined,
  nowMs: number,
): SymbolInfo {
  const marketOpen = isMarketSessionOpen(spec, nowMs);

  if (quote && quote.hasLivePrice && quote.price !== null && Number.isFinite(quote.price) && quote.price > 0) {
    const tick = quote.tick;
    const precision = spec.precision;
    const last = roundTo(quote.price, precision);
    const change =
      tick?.change !== undefined && Number.isFinite(tick.change)
        ? roundTo(tick.change, precision)
        : 0;
    const changePercent =
      tick?.changePercent !== undefined && Number.isFinite(tick.changePercent)
        ? roundTo(tick.changePercent, 2)
        : 0;
    const volume =
      tick?.volume !== undefined && Number.isFinite(tick.volume)
        ? Math.max(0, Math.round(tick.volume))
        : 0;

    return {
      symbol: spec.symbol,
      name: spec.name,
      exchange: spec.exchange,
      assetClass: spec.assetClass,
      last,
      change,
      changePercent,
      volume,
      avgVolume30d: 0,
      ...staticFundamentalsMarker(spec),
      ...(spec.marketCap ? { marketCap: spec.marketCap } : {}),
      ...(spec.peRatio !== undefined ? { peRatio: spec.peRatio } : {}),
      ...(spec.dividendYield !== undefined ? { dividendYield: spec.dividendYield } : {}),
      sector: spec.sector,
      currency: spec.currency ?? 'USD',
      marketOpen,
      ...(tick?.bid !== undefined && Number.isFinite(tick.bid) && tick.bid > 0
        ? { bid: roundTo(tick.bid, precision) }
        : {}),
      ...(tick?.ask !== undefined && Number.isFinite(tick.ask) && tick.ask > 0
        ? { ask: roundTo(tick.ask, precision) }
        : {}),
      ...(tick?.high !== undefined && Number.isFinite(tick.high) && tick.high > 0
        ? { dayHigh: roundTo(Math.max(last, tick.high), precision) }
        : {}),
      ...(tick?.low !== undefined && Number.isFinite(tick.low) && tick.low > 0
        ? { dayLow: roundTo(Math.min(last, tick.low), precision) }
        : {}),
      dataSource: feedStatusToLegacySource(quote.feedStatus),
      feedStatus: quote.feedStatus,
      ...(quote.provider ? { feedProvider: quote.provider } : {}),
      ...(quote.feedReason ? { feedReason: quote.feedReason } : {}),
      staleSince: quote.staleSince,
      hasLivePrice: true,
      updatedAt: new Date(tick?.receivedAt ?? nowMs).toISOString(),
    };
  }

  return {
    symbol: spec.symbol,
    name: spec.name,
    exchange: spec.exchange,
    assetClass: spec.assetClass,
    last: 0,
    change: 0,
    changePercent: 0,
    volume: 0,
    avgVolume30d: 0,
    ...staticFundamentalsMarker(spec),
    ...(spec.marketCap ? { marketCap: spec.marketCap } : {}),
    ...(spec.peRatio !== undefined ? { peRatio: spec.peRatio } : {}),
    ...(spec.dividendYield !== undefined ? { dividendYield: spec.dividendYield } : {}),
    sector: spec.sector,
    currency: spec.currency ?? 'USD',
    marketOpen,
    dataSource: 'unavailable',
    feedStatus: quote?.feedStatus ?? 'unavailable',
    ...(quote?.provider ? { feedProvider: quote.provider } : {}),
    feedReason: quote?.feedReason ?? buildUnconfiguredReasonForSpec(spec),
    staleSince: quote?.staleSince ?? null,
    hasLivePrice: false,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function buildDynamicSymbolInfoFromQuote(
  symbol: string,
  quote: QuoteSnapshotItem,
  nowMs: number,
): SymbolInfo {
  const price = quote.price ?? 0;
  const precision = inferPrecision(price);
  const tick = quote.tick;
  const isCrypto = /^[A-Z0-9]{2,12}(?:USDT|USDC|BUSD|FDUSD)$/.test(symbol);
  const assetClass: AssetClass = isCrypto ? 'crypto' : 'stocks';

  return {
    symbol,
    name: symbol,
    exchange: quote.provider ? quote.provider.toUpperCase() : 'MARKET',
    assetClass,
    last: roundTo(price, precision),
    change:
      tick?.change !== undefined && Number.isFinite(tick.change)
        ? roundTo(tick.change, precision)
        : 0,
    changePercent:
      tick?.changePercent !== undefined && Number.isFinite(tick.changePercent)
        ? roundTo(tick.changePercent, 2)
        : 0,
    volume:
      tick?.volume !== undefined && Number.isFinite(tick.volume)
        ? Math.max(0, Math.round(tick.volume))
        : 0,
    avgVolume30d: 0,
    currency: isCrypto ? 'USDT' : 'USD',
    marketOpen: true,
    ...(tick?.bid !== undefined && Number.isFinite(tick.bid) && tick.bid > 0
      ? { bid: roundTo(tick.bid, precision) }
      : {}),
    ...(tick?.ask !== undefined && Number.isFinite(tick.ask) && tick.ask > 0
      ? { ask: roundTo(tick.ask, precision) }
      : {}),
    ...(tick?.high !== undefined && Number.isFinite(tick.high) && tick.high > 0
      ? { dayHigh: roundTo(Math.max(price, tick.high), precision) }
      : {}),
    ...(tick?.low !== undefined && Number.isFinite(tick.low) && tick.low > 0
      ? { dayLow: roundTo(Math.min(price, tick.low), precision) }
      : {}),
    dataSource: feedStatusToLegacySource(quote.feedStatus),
    feedStatus: quote.feedStatus,
    ...(quote.provider ? { feedProvider: quote.provider } : {}),
    ...(quote.feedReason ? { feedReason: quote.feedReason } : {}),
    staleSince: quote.staleSince,
    hasLivePrice: quote.hasLivePrice,
    updatedAt: new Date(tick?.receivedAt ?? nowMs).toISOString(),
  };
}

async function readLocalQuotesOnly(
  hub: MarketFeedHub,
  specs: readonly CanonicalInstrumentSpec[],
): Promise<Record<string, QuoteSnapshotItem>> {
  const entries = await Promise.all(
    specs.map(async (spec) => {
      const tick = await hub.getLatestTickAsync(spec.symbol);
      if (tick && tick.feedStatus !== 'unavailable' && Number.isFinite(tick.price) && tick.price > 0) {
        const item: QuoteSnapshotItem = {
          symbol: spec.symbol,
          price: tick.price,
          tick,
          feedStatus: tick.feedStatus,
          provider: tick.provider,
          ...(tick.feedReason ? { feedReason: tick.feedReason } : {}),
          staleSince: tick.staleSince ?? null,
          hasLivePrice: true,
        };
        return [spec.symbol, item] as const;
      }
      const unavailable: QuoteSnapshotItem = {
        symbol: spec.symbol,
        price: null,
        tick: null,
        feedStatus: 'unavailable',
        provider: tick?.provider ?? null,
        feedReason: tick?.feedReason ?? buildUnconfiguredReasonForSpec(spec),
        staleSince: tick?.staleSince ?? null,
        hasLivePrice: false,
      };
      return [spec.symbol, unavailable] as const;
    }),
  );
  return Object.fromEntries(entries);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let nextIdx = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIdx < items.length) {
        const current = nextIdx;
        nextIdx += 1;
        out[current] = await worker(items[current]);
      }
    }),
  );

  return out;
}

export function getMarketStatusSummary(hub: MarketFeedHub = getMarketFeedHub()): MarketStatusResponse {
  return {
    ok: true,
    ...hub.getFeedStatusSummary(),
  };
}

export async function listSymbolsLive(options?: {
  q?: string;
  assetClass?: AssetClass | 'all';
  live?: boolean;
  bypassCache?: boolean;
  userId?: string;
  hub?: MarketFeedHub;
}): Promise<MarketSymbolsResponse> {
  const hub = options?.hub ?? getMarketFeedHub();
  const assetClass = options?.assetClass ?? 'all';
  const specs = listInstrumentSpecs({
    q: options?.q,
    assetClass,
  });

  const nowMs = Date.now();
  const quotes =
    options?.live === false
      ? await readLocalQuotesOnly(hub, specs)
      : await hub.fetchQuotesSnapshot(
          specs.map((s) => s.symbol),
          options?.userId,
        );

  const symbols: SymbolInfo[] = specs.map((spec) =>
    buildSymbolInfoFromQuote(spec, quotes[spec.symbol], nowMs),
  );

  const anyLive = symbols.some((s) => s.feedStatus === 'live' && s.hasLivePrice);
  const anyDelayed = symbols.some(
    (s) => (s.feedStatus === 'delayed' || s.feedStatus === 'reconnecting') && s.hasLivePrice,
  );
  const overallStatus: FeedStatus = anyLive ? 'live' : anyDelayed ? 'delayed' : 'unavailable';

  return {
    symbols,
    source: feedStatusToLegacySource(overallStatus),
    feedStatus: overallStatus,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export async function getSymbolDetailsLive(
  rawSymbol: string,
  options?: {
    live?: boolean;
    bypassCache?: boolean;
    userId?: string;
    hub?: MarketFeedHub;
  },
): Promise<MarketDetailsResponse | null> {
  const hub = options?.hub ?? getMarketFeedHub();
  const nowMs = Date.now();
  const spec = getInstrumentSpec(rawSymbol);

  if (!spec) {
    const dynamicCandidate = isDynamicTickerCandidate(rawSymbol);
    if (!dynamicCandidate || options?.live === false) {
      return null;
    }
    const quotes = await hub.fetchQuotesSnapshot([dynamicCandidate], options?.userId);
    const hit = quotes[dynamicCandidate];
    if (!hit || !hit.hasLivePrice || hit.price === null || hit.price <= 0) {
      return null;
    }
    const details = buildDynamicSymbolInfoFromQuote(dynamicCandidate, hit, nowMs);
    return {
      details,
      source: feedStatusToLegacySource(hit.feedStatus),
      feedStatus: hit.feedStatus,
      ...(hit.provider ? { feedProvider: hit.provider } : {}),
      ...(hit.feedReason ? { feedReason: hit.feedReason } : {}),
      staleSince: hit.staleSince,
      hasLivePrice: true,
    };
  }

  const quotes =
    options?.live === false
      ? await readLocalQuotesOnly(hub, [spec])
      : await hub.fetchQuotesSnapshot([spec.symbol], options?.userId);
  const quote = quotes[spec.symbol];
  const details = buildSymbolInfoFromQuote(spec, quote, nowMs);
  const status = details.feedStatus ?? 'unavailable';

  return {
    details,
    source: feedStatusToLegacySource(status),
    feedStatus: status,
    ...(details.feedProvider ? { feedProvider: details.feedProvider } : {}),
    ...(details.feedReason ? { feedReason: details.feedReason } : {}),
    staleSince: details.staleSince ?? null,
    hasLivePrice: details.hasLivePrice ?? false,
  };
}

export async function getOHLCVBars(options: {
  symbol: string;
  timeframe: Timeframe;
  limit?: number;
  live?: boolean;
  bypassCache?: boolean;
  userId?: string;
  hub?: MarketFeedHub;
}): Promise<MarketOhlcvResponse> {
  const hub = options.hub ?? getMarketFeedHub();
  const canonical = normalizeSymbol(options.symbol);
  const dynamicCandidate = !canonical ? isDynamicTickerCandidate(options.symbol) : null;

  if (!canonical && (!dynamicCandidate || options.live === false)) {
    throw new UnknownSymbolError(options.symbol);
  }

  const targetSymbol = canonical ?? dynamicCandidate!;
  const rawLimit = options.limit ?? DEFAULT_OHLCV_LIMIT;
  const safeLimit = Number.isFinite(rawLimit) ? rawLimit : DEFAULT_OHLCV_LIMIT;
  const limit = Math.max(1, Math.min(MAX_OHLCV_BARS, Math.floor(safeLimit)));

  const result = await hub.fetchHistoricalBars(
    targetSymbol,
    options.timeframe,
    {
      limit,
      bypassLive: options.live === false,
    },
    options.userId,
  );

  if (!canonical && result.bars.length === 0) {
    throw new UnknownSymbolError(options.symbol);
  }

  return {
    symbol: result.symbol,
    timeframe: options.timeframe,
    source: feedStatusToLegacySource(result.feedStatus),
    feedStatus: result.feedStatus,
    ...(result.provider ? { feedProvider: result.provider } : {}),
    ...(result.feedReason ? { feedReason: result.feedReason } : {}),
    staleSince: result.staleSince,
    hasLivePrice: result.bars.length > 0 && result.feedStatus !== 'unavailable',
    bars: result.bars,
    hasMoreBefore: result.hasMoreBefore,
  };
}

export async function getUltraOHLCVBars(options: {
  symbol: string;
  timeframe: Timeframe;
  limit?: number;
  before?: number;
  fromTime?: number;
  toTime?: number;
  live?: boolean;
  bypassCache?: boolean;
  userId?: string;
  hub?: MarketFeedHub;
}): Promise<MarketHistoryResponse> {
  const hub = options.hub ?? getMarketFeedHub();
  const canonical = normalizeSymbol(options.symbol);
  const dynamicCandidate = !canonical ? isDynamicTickerCandidate(options.symbol) : null;

  if (!canonical && (!dynamicCandidate || options.live === false)) {
    throw new UnknownSymbolError(options.symbol);
  }

  const targetSymbol = canonical ?? dynamicCandidate!;
  const rawLimit = options.limit ?? DEFAULT_ULTRA_LIMIT;
  const safeLimit = Number.isFinite(rawLimit) ? rawLimit : DEFAULT_ULTRA_LIMIT;
  const limit = Math.max(1, Math.min(MAX_ULTRA_BARS, Math.floor(safeLimit)));

  const result = await hub.fetchHistoricalBars(
    targetSymbol,
    options.timeframe,
    {
      limit,
      before: options.before,
      from: options.fromTime,
      to: options.toTime,
      bypassLive: options.live === false,
    },
    options.userId,
  );

  if (!canonical && result.bars.length === 0) {
    throw new UnknownSymbolError(options.symbol);
  }

  return {
    symbol: result.symbol,
    timeframe: options.timeframe,
    source: feedStatusToLegacySource(result.feedStatus),
    feedStatus: result.feedStatus,
    ...(result.provider ? { feedProvider: result.provider } : {}),
    ...(result.feedReason ? { feedReason: result.feedReason } : {}),
    staleSince: result.staleSince,
    hasLivePrice: result.bars.length > 0 && result.feedStatus !== 'unavailable',
    bars: result.bars,
    totalBars: result.totalBars,
    earliestTime: result.earliestTime,
    latestTime: result.latestTime,
    hasMoreBefore: result.hasMoreBefore,
  };
}

export const getHistoricalBars = getUltraOHLCVBars;

export interface MarketHeatmapLiveOptions {
  assetClass?: AssetClass | 'all';
  live?: boolean;
  bypassCache?: boolean;
  userId?: string;
  hub?: MarketFeedHub;
  cacheBus?: CacheBus;
  db?: AppDb;
  persistThrottleMs?: number;
}

export async function getMarketHeatmapLive(
  options?: MarketHeatmapLiveOptions,
  userIdArg?: string,
): Promise<MarketHeatmapResponse> {
  const assetClass = options?.assetClass ?? 'all';
  const bypassCache = options?.bypassCache === true;
  const userId = options?.userId ?? userIdArg;
  const hub = options?.hub ?? getMarketFeedHub();
  const cacheBus = options?.cacheBus ?? getCacheBus();
  const db = options?.db ?? getDb();
  const cacheKey = `${HEATMAP_CACHE_KEY_PREFIX}${assetClass}`;

  if (!bypassCache) {
    try {
      const cached = await cacheBus.getJson<MarketHeatmapResponse>(cacheKey);
      if (cached) {
        return {
          ...cached,
          cached: true,
        };
      }
    } catch {
      // Cache read failure degrades cleanly to live computation
    }
  }

  const specs = CANONICAL_CATALOG.filter((spec) => {
    if (!HEATMAP_UNIVERSE_SET.has(spec.symbol)) return false;
    if (assetClass !== 'all' && spec.assetClass !== assetClass) return false;
    return true;
  });

  const quotes =
    options?.live === false
      ? await readLocalQuotesOnly(hub, specs)
      : await hub.fetchQuotesSnapshot(
          specs.map((s) => s.symbol),
          userId,
        );

  const volBaselines = await mapWithConcurrency(specs, 8, async (spec): Promise<RollingVolatilityResult> => {
    const quote = quotes[spec.symbol];
    try {
      if (quote && quote.hasLivePrice && quote.price !== null && quote.price > 0) {
        return await hub.ensureRolling30dVolBaseline(spec.symbol, userId);
      }
      return await computeRolling30dRealizedVol(spec.symbol, db);
    } catch {
      return {
        dailyVolPct: 0,
        annualizedVolPct: 0,
        sampleDays: 0,
        source: 'insufficient_history',
      };
    }
  });

  const nowMs = Date.now();
  let oldestStaleSince: number | null = null;
  let firstReason: string | undefined;

  const rawInputs: RawHeatmapInstrumentInput[] = specs.map((spec, idx) => {
    const quote = quotes[spec.symbol];
    const vol = volBaselines[idx];
    const hasRolling30d = vol.source === 'rolling_30d' && vol.dailyVolPct > 0;

    if (quote && quote.hasLivePrice && quote.price !== null && Number.isFinite(quote.price) && quote.price > 0) {
      const tick = quote.tick;
      const price = roundTo(quote.price, spec.precision);
      const dayHigh =
        tick?.high !== undefined && Number.isFinite(tick.high) && tick.high > 0
          ? Math.max(price, roundTo(tick.high, spec.precision))
          : price;
      const dayLow =
        tick?.low !== undefined && Number.isFinite(tick.low) && tick.low > 0
          ? Math.min(price, roundTo(tick.low, spec.precision))
          : price;

      if (quote.staleSince !== null && (oldestStaleSince === null || quote.staleSince < oldestStaleSince)) {
        oldestStaleSince = quote.staleSince;
      }
      if (!firstReason && quote.feedReason) {
        firstReason = quote.feedReason;
      }

      return {
        symbol: spec.symbol,
        name: spec.name,
        exchange: spec.exchange,
        assetClass: spec.assetClass,
        sector: spec.sector,
        price,
        change: tick?.change !== undefined && Number.isFinite(tick.change) ? roundTo(tick.change, spec.precision) : 0,
        changePercent:
          tick?.changePercent !== undefined && Number.isFinite(tick.changePercent)
            ? roundTo(tick.changePercent, 2)
            : 0,
        dayHigh,
        dayLow,
        volume: tick?.volume !== undefined && Number.isFinite(tick.volume) ? Math.max(0, Math.round(tick.volume)) : 0,
        avgVolume30d: 0,
        marketCap: spec.marketCap,
        baselineVolPct: hasRolling30d ? vol.dailyVolPct : undefined,
        baselineSource: hasRolling30d ? 'rolling_30d' : 'insufficient_history',
        precision: spec.precision,
        feedStatus: quote.feedStatus,
        feedProvider: quote.provider ?? undefined,
        feedReason: quote.feedReason,
        staleSince: quote.staleSince,
        hasLivePrice: true,
      };
    }

    const reason = quote?.feedReason ?? buildUnconfiguredReasonForSpec(spec);
    if (!firstReason) firstReason = reason;

    return {
      symbol: spec.symbol,
      name: spec.name,
      exchange: spec.exchange,
      assetClass: spec.assetClass,
      sector: spec.sector,
      price: 0,
      change: 0,
      changePercent: 0,
      dayHigh: 0,
      dayLow: 0,
      volume: 0,
      avgVolume30d: 0,
      marketCap: spec.marketCap,
      ...staticFundamentalsMarker(spec),
      baselineVolPct: hasRolling30d ? vol.dailyVolPct : undefined,
      baselineSource: hasRolling30d ? 'rolling_30d' : 'unavailable',
      precision: spec.precision,
      feedStatus: 'unavailable',
      feedProvider: quote?.provider ?? undefined,
      feedReason: reason,
      staleSince: quote?.staleSince ?? null,
      hasLivePrice: false,
    };
  });

  const snapshot = buildHeatmapSnapshot(rawInputs, {
    updatedAt: new Date(nowMs).toISOString(),
    staleSince: oldestStaleSince,
    ...(firstReason && rawInputs.every((i) => i.feedStatus === 'unavailable')
      ? { feedReason: firstReason }
      : {}),
    cached: false,
  });

  try {
    await cacheBus.setJson(cacheKey, snapshot, HEATMAP_CACHE_TTL_SECONDS);
  } catch {
    // Isolate cache write failures
  }

  const throttleMs = options?.persistThrottleMs ?? HEATMAP_PERSIST_THROTTLE_MS;
  const lastPersisted = lastHeatmapPersistAtByClass.get(assetClass) ?? 0;
  if (nowMs - lastPersisted >= throttleMs) {
    lastHeatmapPersistAtByClass.set(assetClass, nowMs);
    try {
      const feedHealth = hub.getFeedStatusSummary();
      await db.insert(heatmapSnapshots).values({
        capturedAt: new Date(nowMs),
        payload: {
          assetClass,
          ...snapshot,
        } as unknown as Record<string, unknown>,
        feedHealth: feedHealth as unknown as Record<string, unknown>,
      });
    } catch {
      lastHeatmapPersistAtByClass.set(assetClass, lastPersisted);
    }
  }

  return snapshot;
}

/** Typed-in reference values (catalog), not market data. Flagged so clients never present them as live. */
function staticFundamentalsMarker(spec: {
  marketCap?: string;
  peRatio?: number;
  dividendYield?: number;
}): { fundamentalsSource?: 'static_reference' } {
  return spec.marketCap !== undefined || spec.peRatio !== undefined || spec.dividendYield !== undefined
    ? { fundamentalsSource: 'static_reference' }
    : {};
}
