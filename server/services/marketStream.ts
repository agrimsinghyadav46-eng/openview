import type {
  FeedProviderId,
  FeedStatus,
  LiveBarTickEvent,
  LiveQuoteTickEvent,
  LiveStreamStatusEvent,
  OHLCVBar,
  ProviderFeedHealth,
  Timeframe,
} from '../../shared/types.js';
import {
  MARKET_STATUS_CHANNEL,
  MARKET_TICKS_CHANNEL,
  type CanonicalTick,
  type MarketStatusBusEvent,
  type MarketTickBusEvent,
} from '../../shared/marketDataTypes.js';
import {
  getCacheBus,
  type BusUnsubscribe,
  type CacheBus,
} from '../cache/redisBus.js';
import {
  TIMEFRAME_SECONDS,
  getInstrumentSpec,
  isMarketSessionOpen,
  normalizeSymbol,
} from '../market/catalog.js';
import { getMarketFeedHub, type MarketFeedHub } from '../market/feedHub.js';

export interface MarketStreamSessionOptions {
  symbol: string;
  timeframe: Timeframe;
  watchlist: string[];
  userId?: string;
  hub?: MarketFeedHub;
  cacheBus?: CacheBus;
  onStatus: (ev: LiveStreamStatusEvent) => void;
  onBar: (ev: LiveBarTickEvent) => void;
  onQuote: (ev: LiveQuoteTickEvent) => void;
}

export interface MarketStreamSessionHandle {
  close: () => void;
  /** Resolves once CacheBus pub-sub subscriptions are active. */
  ready: Promise<void>;
}

const MAX_WATCHLIST_STREAM_SYMBOLS = 30;

const activeSessions = new Set<MarketStreamSessionHandle>();

export function closeAllMarketStreams(): void {
  for (const session of Array.from(activeSessions)) {
    session.close();
  }
  activeSessions.clear();
}

export function getActiveMarketStreamSessionCount(): number {
  return activeSessions.size;
}

function roundTo(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

function getPrecisionForSymbol(symbol: string, priceHint?: number): number {
  const spec = getInstrumentSpec(symbol);
  if (spec) return spec.precision;
  if (priceHint !== undefined && Number.isFinite(priceHint) && priceHint > 0) {
    if (priceHint < 5) return 4;
    if (priceHint < 100) return 3;
  }
  return 2;
}

function buildUnconfiguredReasonForSymbol(symbol: string): string {
  const spec = getInstrumentSpec(symbol);
  if (!spec) {
    return `No live market-data provider configured for ${symbol}. Configure provider credentials in Connections.`;
  }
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

function mergeProviderHealthList(
  base: readonly ProviderFeedHealth[],
  override?: ProviderFeedHealth,
): ProviderFeedHealth[] {
  if (!override) return [...base];
  let replaced = false;
  const next = base.map((item) => {
    if (item.provider === override.provider) {
      replaced = true;
      return override;
    }
    return item;
  });
  if (!replaced) {
    next.push(override);
  }
  return next;
}

function canonicalTickToQuoteEvent(tick: CanonicalTick): LiveQuoteTickEvent {
  const symbol = normalizeSymbol(tick.symbol) ?? tick.symbol.trim().toUpperCase();
  const precision = getPrecisionForSymbol(symbol, tick.price);
  const spec = getInstrumentSpec(symbol);
  const hasLivePrice =
    tick.feedStatus !== 'unavailable' && Number.isFinite(tick.price) && tick.price > 0;
  const updatedMs = Number.isFinite(tick.receivedAt) ? tick.receivedAt : Date.now();

  const ev: LiveQuoteTickEvent = {
    symbol,
    ...(hasLivePrice ? { last: roundTo(tick.price, precision) } : {}),
    ...(tick.change !== undefined && Number.isFinite(tick.change)
      ? { change: roundTo(tick.change, precision) }
      : {}),
    ...(tick.changePercent !== undefined && Number.isFinite(tick.changePercent)
      ? { changePercent: roundTo(tick.changePercent, 2) }
      : {}),
    ...(tick.bid !== undefined && Number.isFinite(tick.bid) && tick.bid > 0
      ? { bid: roundTo(tick.bid, precision) }
      : {}),
    ...(tick.ask !== undefined && Number.isFinite(tick.ask) && tick.ask > 0
      ? { ask: roundTo(tick.ask, precision) }
      : {}),
    ...(tick.volume !== undefined && Number.isFinite(tick.volume) && tick.volume >= 0
      ? { volume: Math.round(tick.volume) }
      : {}),
    ...(tick.high !== undefined && Number.isFinite(tick.high) && tick.high > 0
      ? { dayHigh: roundTo(tick.high, precision) }
      : {}),
    ...(tick.low !== undefined && Number.isFinite(tick.low) && tick.low > 0
      ? { dayLow: roundTo(tick.low, precision) }
      : {}),
    ...(spec ? { marketOpen: isMarketSessionOpen(spec, updatedMs) } : {}),
    source: 'trade',
    feedStatus: tick.feedStatus,
    feedProvider: tick.provider,
    ...(tick.feedReason ? { feedReason: tick.feedReason } : {}),
    staleSince: tick.staleSince ?? null,
    hasLivePrice,
    updatedAt: new Date(updatedMs).toISOString(),
  };

  return ev;
}

/**
 * Cross-instance SSE market-stream fan-out session backed exclusively by `CacheBus`
 * (`market:ticks` and `market:status`) published by `MarketFeedHub`.
 *
 * Performs ZERO outbound HTTP polling and ZERO synthetic candle fabrication.
 */
export function createMarketStreamSession(
  options: MarketStreamSessionOptions,
): MarketStreamSessionHandle {
  const hub = options.hub ?? getMarketFeedHub();
  const bus = options.cacheBus ?? getCacheBus();

  const activeSymbol = normalizeSymbol(options.symbol) ?? options.symbol.trim().toUpperCase();
  const timeframe = options.timeframe;
  const stepSec = TIMEFRAME_SECONDS[timeframe] ?? 60;

  const subscribedSymbols = new Set<string>([activeSymbol]);
  for (const raw of options.watchlist) {
    if (subscribedSymbols.size >= MAX_WATCHLIST_STREAM_SYMBOLS) break;
    const canonical = normalizeSymbol(raw) ?? raw.trim().toUpperCase();
    if (canonical) subscribedSymbols.add(canonical);
  }

  // Register symbol interest with the feed hub (connectors only subscribe if configured)
  hub.subscribeSymbols(Array.from(subscribedSymbols));

  let closed = false;
  let activeBarState: OHLCVBar | null = null;
  let unsubTicks: BusUnsubscribe | null = null;
  let unsubStatus: BusUnsubscribe | null = null;

  const buildStatusEvent = (params: {
    status: FeedStatus;
    symbol?: string;
    provider?: FeedProviderId;
    reason?: string;
    staleSince?: number | null;
    providerHealthOverride?: ProviderFeedHealth;
    updatedAt?: number;
  }): LiveStreamStatusEvent => {
    const summary = hub.getFeedStatusSummary();
    const providerHealth = mergeProviderHealthList(summary.providers, params.providerHealthOverride);
    const connectedProviders: FeedProviderId[] = providerHealth
      .filter((p) => p.connected)
      .map((p) => p.provider);
    const updatedAt = params.updatedAt ?? Date.now();

    return {
      type: 'status',
      connected: params.status === 'live' || connectedProviders.length > 0,
      status: params.status,
      feedStatus: params.status,
      ...(params.symbol ? { symbol: params.symbol } : {}),
      ...(params.provider ? { provider: params.provider, feedProvider: params.provider } : {}),
      ...(params.reason ? { reason: params.reason, feedReason: params.reason } : {}),
      staleSince: params.staleSince ?? null,
      providerHealth,
      providers: connectedProviders,
      updatedAt,
      timestamp: new Date(updatedAt).toISOString(),
    };
  };

  const emitInitialSnapshot = () => {
    if (closed) return;
    const summary = hub.getFeedStatusSummary();
    const activeTick = hub.getLatestTick(activeSymbol);
    const spec = getInstrumentSpec(activeSymbol);

    if (activeTick) {
      options.onStatus(
        buildStatusEvent({
          status: activeTick.feedStatus,
          symbol: activeSymbol,
          provider: activeTick.provider,
          reason: activeTick.feedReason,
          staleSince: activeTick.staleSince ?? null,
          updatedAt: activeTick.receivedAt,
        }),
      );
    } else {
      const preferred = spec?.preferredProviders ?? [];
      const matchingProviders =
        preferred.length > 0
          ? summary.providers.filter((p) => preferred.includes(p.provider))
          : summary.providers;
      const configuredMatching = matchingProviders.filter((p) => p.configured);

      if (configuredMatching.length === 0) {
        options.onStatus(
          buildStatusEvent({
            status: 'unavailable',
            symbol: activeSymbol,
            reason: buildUnconfiguredReasonForSymbol(activeSymbol),
            staleSince: null,
            updatedAt: summary.updatedAt,
          }),
        );
      } else {
        const liveProvider = configuredMatching.find((p) => p.status === 'live');
        const reconnectingProvider = configuredMatching.find((p) => p.status === 'reconnecting');
        const delayedProvider = configuredMatching.find((p) => p.status === 'delayed');
        const chosen = liveProvider ?? reconnectingProvider ?? delayedProvider ?? configuredMatching[0];

        options.onStatus(
          buildStatusEvent({
            status: chosen.status,
            symbol: activeSymbol,
            provider: chosen.provider,
            reason: chosen.lastError ?? undefined,
            staleSince: chosen.lastTickAt,
            updatedAt: summary.updatedAt,
          }),
        );
      }
    }

    // Push any already-cached live/delayed ticks so newly connected clients render immediately
    for (const sym of subscribedSymbols) {
      if (closed) break;
      const cachedTick = hub.getLatestTick(sym);
      if (cachedTick && cachedTick.feedStatus !== 'unavailable' && cachedTick.price > 0) {
        options.onQuote(canonicalTickToQuoteEvent(cachedTick));
      }
    }
  };

  const handleTickMessage = (rawMessage: string) => {
    if (closed) return;
    let parsed: MarketTickBusEvent;
    try {
      parsed = JSON.parse(rawMessage) as MarketTickBusEvent;
    } catch {
      return;
    }
    if (!parsed || parsed.type !== 'tick' || !parsed.tick) return;

    const tick = parsed.tick;
    const sym = normalizeSymbol(tick.symbol) ?? tick.symbol.trim().toUpperCase();
    if (!subscribedSymbols.has(sym)) return;

    const quoteEv = canonicalTickToQuoteEvent(tick);
    options.onQuote(quoteEv);

    if (sym !== activeSymbol) return;
    if (tick.feedStatus === 'unavailable' || !Number.isFinite(tick.price) || tick.price <= 0) {
      return;
    }

    const precision = getPrecisionForSymbol(sym, tick.price);
    const price = roundTo(tick.price, precision);
    const eventTsMs = Number.isFinite(tick.timestamp) && tick.timestamp > 0 ? tick.timestamp : tick.receivedAt;
    const tickSec = Math.floor(eventTsMs / 1000);
    const bucket = Math.floor(tickSec / stepSec) * stepSec;
    const tickVol =
      tick.volume !== undefined && Number.isFinite(tick.volume) && tick.volume >= 0
        ? Math.round(tick.volume)
        : 0;

    if (!activeBarState) {
      activeBarState = {
        time: bucket,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: tickVol,
      };
      options.onBar({
        symbol: sym,
        timeframe,
        bar: { ...activeBarState },
        isClosed: false,
        feedStatus: tick.feedStatus,
        feedProvider: tick.provider,
        staleSince: tick.staleSince ?? null,
        hasLivePrice: true,
      });
      return;
    }

    if (bucket > activeBarState.time) {
      const closedBar: OHLCVBar = { ...activeBarState };
      options.onBar({
        symbol: sym,
        timeframe,
        bar: closedBar,
        isClosed: true,
        feedStatus: tick.feedStatus,
        feedProvider: tick.provider,
        staleSince: tick.staleSince ?? null,
        hasLivePrice: true,
      });

      activeBarState = {
        time: bucket,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: tickVol,
      };
      options.onBar({
        symbol: sym,
        timeframe,
        bar: { ...activeBarState },
        isClosed: false,
        feedStatus: tick.feedStatus,
        feedProvider: tick.provider,
        staleSince: tick.staleSince ?? null,
        hasLivePrice: true,
      });
      return;
    }

    if (bucket === activeBarState.time) {
      activeBarState = {
        ...activeBarState,
        high: Math.max(activeBarState.high, price),
        low: Math.min(activeBarState.low, price),
        close: price,
        volume: tickVol > 0 ? tickVol : activeBarState.volume,
      };
      options.onBar({
        symbol: sym,
        timeframe,
        bar: { ...activeBarState },
        isClosed: false,
        feedStatus: tick.feedStatus,
        feedProvider: tick.provider,
        staleSince: tick.staleSince ?? null,
        hasLivePrice: true,
      });
    }
  };

  const handleStatusMessage = (rawMessage: string) => {
    if (closed) return;
    let parsed: MarketStatusBusEvent;
    try {
      parsed = JSON.parse(rawMessage) as MarketStatusBusEvent;
    } catch {
      return;
    }
    if (!parsed || parsed.type !== 'status') return;

    if (parsed.symbol) {
      const sym = normalizeSymbol(parsed.symbol) ?? parsed.symbol.trim().toUpperCase();
      if (!subscribedSymbols.has(sym)) return;

      if (sym === activeSymbol) {
        options.onStatus(
          buildStatusEvent({
            status: parsed.status,
            symbol: sym,
            provider: parsed.provider,
            reason: parsed.reason,
            staleSince: parsed.staleSince ?? null,
            providerHealthOverride: parsed.providerHealth,
            updatedAt: parsed.updatedAt,
          }),
        );
      } else {
        // Propagate per-symbol status change for watchlist symbols
        const cached = hub.getLatestTick(sym);
        options.onQuote({
          symbol: sym,
          ...(cached && parsed.status !== 'unavailable' && cached.price > 0
            ? { last: roundTo(cached.price, getPrecisionForSymbol(sym, cached.price)) }
            : {}),
          feedStatus: parsed.status,
          ...(parsed.provider ? { feedProvider: parsed.provider } : {}),
          ...(parsed.reason ? { feedReason: parsed.reason } : {}),
          staleSince: parsed.staleSince ?? null,
          hasLivePrice: parsed.status !== 'unavailable' && Boolean(cached && cached.price > 0),
          updatedAt: new Date(parsed.updatedAt).toISOString(),
        });
      }
      return;
    }

    // Provider-level or global status update
    options.onStatus(
      buildStatusEvent({
        status: parsed.status,
        symbol: activeSymbol,
        provider: parsed.provider,
        reason: parsed.reason,
        staleSince: parsed.staleSince ?? null,
        providerHealthOverride: parsed.providerHealth,
        updatedAt: parsed.updatedAt,
      }),
    );
  };

  const ready = Promise.all([
    bus
      .subscribe(MARKET_TICKS_CHANNEL, handleTickMessage)
      .then((unsub) => {
        if (closed) {
          void unsub();
        } else {
          unsubTicks = unsub;
        }
      })
      .catch(() => {
        // Bus closed or unavailable
      }),
    bus
      .subscribe(MARKET_STATUS_CHANNEL, handleStatusMessage)
      .then((unsub) => {
        if (closed) {
          void unsub();
        } else {
          unsubStatus = unsub;
        }
      })
      .catch(() => {
        // Bus closed or unavailable
      }),
  ]).then(() => undefined);

  emitInitialSnapshot();

  const session: MarketStreamSessionHandle = {
    ready,
    close: () => {
      if (closed) return;
      closed = true;
      activeSessions.delete(session);
      const tickUnsub = unsubTicks;
      const statusUnsub = unsubStatus;
      unsubTicks = null;
      unsubStatus = null;
      if (tickUnsub) {
        void tickUnsub().catch(() => undefined);
      }
      if (statusUnsub) {
        void statusUnsub().catch(() => undefined);
      }
    },
  };

  activeSessions.add(session);
  return session;
}
