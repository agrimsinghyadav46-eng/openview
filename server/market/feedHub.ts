import { recordProviderHealth, wsReconnects } from '../observability/metrics.js';
import {
  type CanonicalTick,
  type FeedProviderId,
  type FeedStatus,
  type HistoricalBarsResult,
  MARKET_STATUS_CHANNEL,
  MARKET_TICKS_CHANNEL,
  type MarketFeedStatusSummary,
  type MarketStatusBusEvent,
  type MarketTickBusEvent,
  type MarketTimeframe,
  type ProviderFeedHealth,
  QUOTE_CACHE_PREFIX,
  type QuoteSnapshotItem,
  type RollingVolatilityResult,
  STALE_DELAYED_MS,
  STALE_UNAVAILABLE_MS,
  KEYLESS_SOURCE_LABEL,
} from '../../shared/marketDataTypes.js';
import { type CacheBus, getCacheBus } from '../cache/redisBus.js';
import { type AppDb, getDb } from '../db/client.js';
import { listDecryptedProviderConfigs } from '../services/secretsStore.js';
import {
  CANONICAL_CATALOG,
  getInstrumentSpec,
  isMarketSessionOpen,
  normalizeSymbol,
} from './catalog.js';
import { BinanceConnector } from './connectors/binanceConnector.js';
import { YahooConnector } from './connectors/yahooConnector.js';
import { AlpacaConnector, PolygonConnector } from './connectors/equitiesConnector.js';
import {
  FinnhubConnector,
  OandaConnector,
  TwelveDataConnector,
} from './connectors/fxMetalsConnector.js';
import {
  type ConnectorCallbacks,
  type FetchLike,
  type MarketConnector,
  type ProviderCredentials,
  type WebSocketFactory,
} from './connectors/types.js';
import {
  computeRolling30dRealizedVol,
  getLatestBarTimes,
  queryOhlcvBars,
  upsertOhlcvBars,
} from './ohlcvStore.js';

const ALL_FEED_PROVIDERS: readonly FeedProviderId[] = [
  'binance',
  'alpaca',
  'polygon',
  'twelvedata',
  'finnhub',
  'oanda',
  'yahoo',
] as const;

const FEED_PROVIDER_SET = new Set<string>(ALL_FEED_PROVIDERS);

/** Keyless REST-polled quotes are considered unavailable after this long without an update. */
const KEYLESS_UNAVAILABLE_MS = 300_000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 5_000;
const GAP_FILL_MAX_BARS = 1_000;
const DEFAULT_QUOTE_CACHE_TTL_SECONDS = 300;

export function isFeedProviderId(value: string | null | undefined): value is FeedProviderId {
  return typeof value === 'string' && FEED_PROVIDER_SET.has(value);
}

export interface FetchHistoricalBarsOptions {
  limit?: number;
  before?: number;
  from?: number;
  to?: number;
  /** Skip live upstream REST calls and read persisted Postgres OHLCV bars only. */
  bypassLive?: boolean;
}

export interface StaleTransition {
  symbol: string;
  prevStatus: FeedStatus;
  nextStatus: FeedStatus;
  staleSince: number | null;
  reason?: string;
}

export interface MarketFeedHubOptions {
  db?: AppDb;
  cacheBus?: CacheBus;
  /** Explicit connector instances (e.g. mocks or pre-configured adapters). */
  connectors?: Partial<Record<FeedProviderId, MarketConnector>>;
  /** Factories receiving hub callbacks for custom/injected connectors. */
  connectorFactories?: Partial<
    Record<FeedProviderId, (callbacks: ConnectorCallbacks) => MarketConnector>
  >;
  /** Optional default WS factory passed to built-in streaming connectors. */
  wsFactory?: WebSocketFactory;
  /** Optional default fetch implementation passed to built-in connectors. */
  fetchFn?: FetchLike;
  /** Injectable wall-clock function for deterministic staleness & tests. */
  now?: () => number;
  staleDelayedMs?: number;
  staleUnavailableMs?: number;
  watchdogIntervalMs?: number;
  quoteCacheTtlSeconds?: number;
  /** Auto-subscribe catalog instruments for configured connectors on start() (default: true). */
  autoSubscribeDefaults?: boolean;
}

/** Feed status fields for freshly fetched history: keyless sources are labelled delayed + source name. */
function keylessHistoryStatus(provider: FeedProviderId): { feedStatus: FeedStatus; feedReason?: string } {
  const label = KEYLESS_SOURCE_LABEL[provider];
  return label
    ? { feedStatus: 'delayed', feedReason: `Delayed - ${label} (keyless, REST polling)` }
    : { feedStatus: 'live' };
}

function buildUnconfiguredFeedReason(symbol: string): string {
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
      return 'Binance public crypto market-data feed is temporarily unavailable.';
    default:
      return 'No live market-data provider configured. Add API credentials in Connections.';
  }
}

/**
 * Resolves per-user encrypted market-data / broker credentials from `provider_configs`
 * via `secretsStore.ts`. Never logs or exposes plaintext keys.
 */
export async function resolveUserProviderCredentials(
  userId?: string,
  db?: AppDb,
): Promise<Partial<Record<FeedProviderId, ProviderCredentials>>> {
  if (!userId || !userId.trim()) return {};

  const targetDb = db ?? getDb();
  const [marketDataConfigs, brokerConfigs] = await Promise.all([
    listDecryptedProviderConfigs(userId, { category: 'market_data', db: targetDb }),
    listDecryptedProviderConfigs(userId, { category: 'broker', db: targetDb }),
  ]);

  const resolved: Partial<Record<FeedProviderId, ProviderCredentials>> = {};

  // Process broker configs first so explicit `market_data` overrides take precedence
  for (const cfg of [...brokerConfigs, ...marketDataConfigs]) {
    if (!cfg.enabled || !cfg.hasSecret) continue;
    const providerKey = cfg.providerId.trim().toLowerCase();
    if (!isFeedProviderId(providerKey)) continue;

    const accountId =
      typeof cfg.config.accountId === 'string' && cfg.config.accountId.trim()
        ? cfg.config.accountId.trim()
        : undefined;
    const paper = typeof cfg.config.paper === 'boolean' ? cfg.config.paper : undefined;
    const feed =
      cfg.config.feed === 'sip'
        ? 'sip'
        : cfg.config.feed === 'iex'
          ? 'iex'
          : undefined;

    resolved[providerKey] = {
      apiKey: cfg.secrets.apiKey?.trim() || undefined,
      apiSecret: cfg.secrets.apiSecret?.trim() || undefined,
      baseUrl: cfg.baseUrl ?? undefined,
      accountId,
      paper,
      feed,
    };
  }

  return resolved;
}

/**
 * Central market-data orchestrator managing all live provider connectors,
 * CacheBus quote caching + cross-instance pub-sub fan-out, stale-quote detection,
 * PostgreSQL OHLCV persistence, and rolling 30-day realized volatility baselines.
 */
export class MarketFeedHub {
  private readonly dbOverride?: AppDb;
  private readonly cacheBusOverride?: CacheBus;
  private readonly now: () => number;
  private readonly staleDelayedMs: number;
  private readonly staleUnavailableMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly quoteCacheTtlSeconds: number;
  private readonly autoSubscribeDefaults: boolean;

  private readonly connectors = new Map<FeedProviderId, MarketConnector>();
  private readonly latestTicks = new Map<string, CanonicalTick>();
  private readonly symbolStatuses = new Map<string, FeedStatus>();
  private readonly subscribedSymbols = new Set<string>();
  private readonly providerStatuses = new Map<FeedProviderId, FeedStatus>();
  private readonly providerWasLive = new Set<FeedProviderId>();
  private readonly hadDrop = new Set<FeedProviderId>();
  /** Most recent reconnect gap-fill (awaitable by tests). */
  lastGapFill: Promise<{ symbols: string[]; barsFilled: number; errors: string[] }> | null = null;

  private running = false;
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(options: MarketFeedHubOptions = {}) {
    this.dbOverride = options.db;
    this.cacheBusOverride = options.cacheBus;
    this.now = options.now ?? (() => Date.now());
    this.staleDelayedMs = Math.max(100, options.staleDelayedMs ?? STALE_DELAYED_MS);
    this.staleUnavailableMs = Math.max(
      this.staleDelayedMs + 100,
      options.staleUnavailableMs ?? STALE_UNAVAILABLE_MS,
    );
    this.watchdogIntervalMs = Math.max(
      100,
      options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS,
    );
    this.quoteCacheTtlSeconds = Math.max(
      10,
      options.quoteCacheTtlSeconds ?? DEFAULT_QUOTE_CACHE_TTL_SECONDS,
    );
    this.autoSubscribeDefaults = options.autoSubscribeDefaults ?? true;

    const callbacks: ConnectorCallbacks = {
      onTick: (tick) => {
        void this.ingestTick(tick);
      },
      onHealthChange: (health) => {
        void this.handleProviderHealthChange(health);
      },
    };

    const sharedOpts = {
      wsFactory: options.wsFactory,
      fetchFn: options.fetchFn,
      callbacks,
      now: this.now,
    };

    const defaults: Record<FeedProviderId, () => MarketConnector> = {
      binance: () => new BinanceConnector(sharedOpts),
      yahoo: () =>
        new YahooConnector({ fetchFn: options.fetchFn, callbacks, now: this.now }),
      alpaca: () => new AlpacaConnector(sharedOpts),
      polygon: () => new PolygonConnector(sharedOpts),
      twelvedata: () => new TwelveDataConnector(sharedOpts),
      finnhub: () => new FinnhubConnector(sharedOpts),
      oanda: () =>
        new OandaConnector({
          fetchFn: options.fetchFn,
          callbacks,
          now: this.now,
        }),
    };

    for (const id of ALL_FEED_PROVIDERS) {
      const explicit = options.connectors?.[id];
      if (explicit) {
        this.connectors.set(id, explicit);
      } else if (options.connectorFactories?.[id]) {
        this.connectors.set(id, options.connectorFactories[id]!(callbacks));
      } else {
        this.connectors.set(id, defaults[id]());
      }
    }
  }

  private getDbInstance(): AppDb {
    return this.dbOverride ?? getDb();
  }

  private getCacheBusInstance(): CacheBus {
    return this.cacheBusOverride ?? getCacheBus();
  }

  isRunning(): boolean {
    return this.running;
  }

  getConnector(provider: FeedProviderId): MarketConnector | undefined {
    return this.connectors.get(provider);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    if (this.autoSubscribeDefaults) {
      const defaultsToSub: string[] = [];
      for (const spec of CANONICAL_CATALOG) {
        // Keyless providers poll on demand (when a chart/quote subscribes), not for the whole catalog.
        const hasConfiguredProvider = spec.preferredProviders.some(
          (pid) => !KEYLESS_SOURCE_LABEL[pid] && this.connectors.get(pid)?.isConfigured(),
        );
        if (hasConfiguredProvider) {
          defaultsToSub.push(spec.symbol);
        }
      }
      if (defaultsToSub.length > 0) {
        this.subscribeSymbols(defaultsToSub);
      }
    }

    await Promise.allSettled(
      Array.from(this.connectors.values()).map((connector) => connector.start()),
    );

    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
    }
    this.watchdogTimer = setInterval(() => {
      void this.evaluateStaleQuotes();
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    await Promise.allSettled(
      Array.from(this.connectors.values()).map((connector) => connector.stop()),
    );
  }

  private selectStreamProvider(canonical: string): FeedProviderId | undefined {
    const spec = getInstrumentSpec(canonical);
    const candidates: FeedProviderId[] = spec
      ? spec.preferredProviders
      : /^[A-Z0-9]{2,12}(?:USDT|USDC|BUSD)$/.test(canonical)
        ? ['binance']
        : ['alpaca', 'polygon', 'twelvedata', 'finnhub'];

    return (
      candidates.find((pid) => {
        const c = this.connectors.get(pid);
        return c && c.isConfigured() && c.supportsSymbol(canonical);
      }) ?? candidates.find((pid) => this.connectors.get(pid)?.supportsSymbol(canonical))
    );
  }

  /**
   * After a live connector drops and reconnects: re-subscribes its active symbols and backfills
   * the bars missed during the outage from the provider REST API into `ohlcv_bars`.
   * Only real provider bars are written; on REST failure the gap stays empty (never fabricated).
   */
  async gapFillProvider(
    provider: FeedProviderId,
  ): Promise<{ symbols: string[]; barsFilled: number; errors: string[] }> {
    const connector = this.connectors.get(provider);
    const out = { symbols: [] as string[], barsFilled: 0, errors: [] as string[] };
    if (!connector || KEYLESS_SOURCE_LABEL[provider]) return out;

    const symbols = Array.from(this.subscribedSymbols).filter(
      (s) => this.selectStreamProvider(s) === provider,
    );
    if (symbols.length === 0) return out;
    out.symbols = symbols;
    connector.subscribe(symbols);

    const db = this.getDbInstance();
    const nowSec = Math.floor(this.now() / 1000);
    for (const symbol of symbols) {
      let latestTimes: Array<{ timeframe: string; latest: number }> = [];
      try {
        latestTimes = await getLatestBarTimes(symbol, db);
      } catch (err) {
        out.errors.push(`${symbol}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const { timeframe, latest } of latestTimes) {
        try {
          const bars = await connector.fetchHistoricalBars({
            symbol,
            timeframe: timeframe as MarketTimeframe,
            from: latest,
            to: nowSec,
            limit: GAP_FILL_MAX_BARS,
          });
          const fresh = bars.filter((b) => b.time >= latest);
          out.barsFilled += await upsertOhlcvBars(symbol, timeframe, fresh, provider, db);
        } catch (err) {
          out.errors.push(
            `${symbol}/${timeframe}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // reconnecting -> live for symbols that were flagged while the stream was down
      if (this.symbolStatuses.get(symbol) === 'reconnecting') {
        this.symbolStatuses.set(symbol, 'live');
        try {
          const statusEvent: MarketStatusBusEvent = {
            type: 'status',
            status: 'live',
            symbol,
            provider,
            staleSince: null,
            updatedAt: this.now(),
          };
          await this.getCacheBusInstance().publishJson(MARKET_STATUS_CHANNEL, statusEvent);
        } catch {
          // Isolate bus errors
        }
      }
    }
    return out;
  }

  subscribeSymbols(symbols: readonly string[]): void {
    const byProvider = new Map<FeedProviderId, string[]>();

    for (const raw of symbols) {
      const canonical = normalizeSymbol(raw) ?? raw.trim().toUpperCase();
      if (!canonical) continue;
      this.subscribedSymbols.add(canonical);

      const selected = this.selectStreamProvider(canonical);

      if (selected) {
        const list = byProvider.get(selected) ?? [];
        list.push(canonical);
        byProvider.set(selected, list);
      }
    }

    for (const [providerId, list] of byProvider.entries()) {
      this.connectors.get(providerId)?.subscribe(list);
    }
  }

  private computeFreshness(
    tick: CanonicalTick,
    nowMs: number,
  ): {
    feedStatus: FeedStatus;
    staleSince: number | null;
    feedReason?: string;
  } {
    const spec = getInstrumentSpec(tick.symbol);
    const sessionOpen = spec ? isMarketSessionOpen(spec, nowMs) : true;
    const ageMs = Math.max(0, nowMs - tick.receivedAt);

    // Keyless REST-polled sources are always labelled delayed with their source name.
    const keylessLabel = KEYLESS_SOURCE_LABEL[tick.provider];
    if (keylessLabel) {
      if (ageMs >= Math.max(this.staleUnavailableMs, KEYLESS_UNAVAILABLE_MS)) {
        return {
          feedStatus: 'unavailable',
          staleSince: tick.receivedAt,
          feedReason: `No update from ${keylessLabel} (keyless) within stale threshold`,
        };
      }
      return {
        feedStatus: 'delayed',
        staleSince: tick.receivedAt,
        feedReason: `Delayed - ${keylessLabel} (keyless, REST polling)`,
      };
    }

    if (sessionOpen) {
      if (ageMs >= this.staleUnavailableMs) {
        return {
          feedStatus: 'unavailable',
          staleSince: tick.receivedAt,
          feedReason: 'No live ticks received within stale threshold',
        };
      }
      if (ageMs >= this.staleDelayedMs) {
        return {
          feedStatus: 'delayed',
          staleSince: tick.receivedAt,
          feedReason: 'Quote stream delayed',
        };
      }
      return {
        feedStatus: 'live',
        staleSince: null,
      };
    }

    // Market session closed: retain last closing price transparently as delayed rather than broken
    if (ageMs >= this.staleDelayedMs) {
      return {
        feedStatus: 'delayed',
        staleSince: tick.receivedAt,
        feedReason: 'Market session closed',
      };
    }
    return {
      feedStatus: 'live',
      staleSince: null,
    };
  }

  private applyFreshness(tick: CanonicalTick, nowMs: number): CanonicalTick {
    const { feedStatus, staleSince, feedReason } = this.computeFreshness(tick, nowMs);
    return {
      ...tick,
      feedStatus,
      staleSince,
      ...(feedReason ? { feedReason } : { feedReason: undefined }),
    };
  }

  /**
   * Normalizes and ingests a live tick into the in-memory store, CacheBus (`quote:<SYMBOL>`),
   * and cross-instance pub-sub channel (`market:ticks`).
   */
  async ingestTick(rawTick: CanonicalTick): Promise<CanonicalTick> {
    const canonical = normalizeSymbol(rawTick.symbol) ?? rawTick.symbol.trim().toUpperCase();
    const prev = this.latestTicks.get(canonical);
    const receivedAt = Number.isFinite(rawTick.receivedAt) ? rawTick.receivedAt : this.now();
    const timestamp = Number.isFinite(rawTick.timestamp) ? rawTick.timestamp : receivedAt;
    const price = rawTick.price;

    const prevClose = rawTick.prevClose ?? prev?.prevClose ?? rawTick.open ?? prev?.open;
    const change =
      rawTick.change !== undefined
        ? rawTick.change
        : prevClose !== undefined && prevClose > 0
          ? Number((price - prevClose).toFixed(6))
          : prev?.change;
    const changePercent =
      rawTick.changePercent !== undefined
        ? rawTick.changePercent
        : change !== undefined && prevClose !== undefined && prevClose > 0
          ? Number(((change / prevClose) * 100).toFixed(4))
          : prev?.changePercent;

    const open = rawTick.open ?? prev?.open;
    const high =
      rawTick.high !== undefined
        ? rawTick.high
        : prev?.high !== undefined
          ? Math.max(prev.high, price)
          : undefined;
    const low =
      rawTick.low !== undefined
        ? rawTick.low
        : prev?.low !== undefined
          ? Math.min(prev.low, price)
          : undefined;

    const ingestStatus: FeedStatus = KEYLESS_SOURCE_LABEL[rawTick.provider] ? 'delayed' : 'live';
    const normalized: CanonicalTick = {
      symbol: canonical,
      price,
      ...(rawTick.bid !== undefined ? { bid: rawTick.bid } : prev?.bid !== undefined ? { bid: prev.bid } : {}),
      ...(rawTick.ask !== undefined ? { ask: rawTick.ask } : prev?.ask !== undefined ? { ask: prev.ask } : {}),
      ...(open !== undefined ? { open } : {}),
      ...(high !== undefined ? { high } : {}),
      ...(low !== undefined ? { low } : {}),
      ...(prevClose !== undefined ? { prevClose } : {}),
      ...(change !== undefined ? { change } : {}),
      ...(changePercent !== undefined ? { changePercent } : {}),
      ...(rawTick.volume !== undefined
        ? { volume: rawTick.volume }
        : prev?.volume !== undefined
          ? { volume: prev.volume }
          : {}),
      timestamp,
      receivedAt,
      provider: rawTick.provider,
      feedStatus: ingestStatus,
      staleSince: ingestStatus === 'live' ? null : receivedAt,
      ...(ingestStatus === 'live' ? {} : { feedReason: rawTick.feedReason }),
    };

    const prevStatus = this.symbolStatuses.get(canonical);
    this.latestTicks.set(canonical, normalized);
    this.symbolStatuses.set(canonical, ingestStatus);

    const bus = this.getCacheBusInstance();
    const tickEvent: MarketTickBusEvent = {
      type: 'tick',
      tick: normalized,
      publishedAt: receivedAt,
    };

    try {
      await bus.setJson(`${QUOTE_CACHE_PREFIX}${canonical}`, normalized, this.quoteCacheTtlSeconds);
      await bus.publishJson(MARKET_TICKS_CHANNEL, tickEvent);

      if (prevStatus && prevStatus !== 'live') {
        const statusEvent: MarketStatusBusEvent = {
          type: 'status',
          status: 'live',
          symbol: canonical,
          provider: normalized.provider,
          staleSince: null,
          updatedAt: receivedAt,
        };
        await bus.publishJson(MARKET_STATUS_CHANNEL, statusEvent);
      }
    } catch {
      // Never crash tick ingestion if cache/bus temporarily rejects
    }

    return normalized;
  }

  private async handleProviderHealthChange(health: ProviderFeedHealth): Promise<void> {
    const prevProviderStatus = this.providerStatuses.get(health.provider);
    this.providerStatuses.set(health.provider, health.status);
    recordProviderHealth(health.provider, health.status, health.circuitState);
    if (health.status === 'live') this.providerWasLive.add(health.provider);
    const dropped =
      health.status === 'reconnecting' || health.status === 'unavailable';
    if (dropped && this.providerWasLive.has(health.provider) && !KEYLESS_SOURCE_LABEL[health.provider]) {
      for (const s of this.subscribedSymbols) {
        if (this.selectStreamProvider(s) === health.provider && this.symbolStatuses.get(s) === 'live') {
          this.symbolStatuses.set(s, 'reconnecting');
        }
      }
    }
    const reconnected =
      health.status === 'live' &&
      (prevProviderStatus === 'reconnecting' || prevProviderStatus === 'unavailable') &&
      this.providerWasLive.has(health.provider) &&
      this.hadDrop.has(health.provider);
    if (dropped && this.providerWasLive.has(health.provider)) this.hadDrop.add(health.provider);
    if (reconnected) {
      wsReconnects.inc({ provider: health.provider });
      this.hadDrop.delete(health.provider);
      this.lastGapFill = this.gapFillProvider(health.provider).catch(() => ({
        symbols: [],
        barsFilled: 0,
        errors: ['gap-fill failed'],
      }));
      await this.lastGapFill;
    }

    const bus = this.getCacheBusInstance();
    const event: MarketStatusBusEvent = {
      type: 'status',
      status: health.status,
      provider: health.provider,
      reason: health.lastError ?? undefined,
      providerHealth: health,
      updatedAt: this.now(),
    };
    try {
      await bus.publishJson(MARKET_STATUS_CHANNEL, event);
    } catch {
      // Isolate bus errors
    }
  }

  /**
   * Evaluates all cached ticks against stale freshness thresholds (`STALE_DELAYED_MS` /
   * `STALE_UNAVAILABLE_MS`) and emits `market:status` transitions on `CacheBus`.
   */
  async evaluateStaleQuotes(nowMs = this.now()): Promise<StaleTransition[]> {
    const transitions: StaleTransition[] = [];
    const bus = this.getCacheBusInstance();

    for (const [symbol, tick] of this.latestTicks.entries()) {
      const prevStatus = this.symbolStatuses.get(symbol) ?? tick.feedStatus;
      const freshness = this.computeFreshness(tick, nowMs);

      if (freshness.feedStatus !== prevStatus) {
        const updated: CanonicalTick = {
          ...tick,
          feedStatus: freshness.feedStatus,
          staleSince: freshness.staleSince,
          ...(freshness.feedReason ? { feedReason: freshness.feedReason } : { feedReason: undefined }),
        };
        this.latestTicks.set(symbol, updated);
        this.symbolStatuses.set(symbol, freshness.feedStatus);

        transitions.push({
          symbol,
          prevStatus,
          nextStatus: freshness.feedStatus,
          staleSince: freshness.staleSince,
          reason: freshness.feedReason,
        });

        try {
          await bus.setJson(`${QUOTE_CACHE_PREFIX}${symbol}`, updated, this.quoteCacheTtlSeconds);
          const statusEvent: MarketStatusBusEvent = {
            type: 'status',
            status: freshness.feedStatus,
            symbol,
            provider: tick.provider,
            reason: freshness.feedReason,
            staleSince: freshness.staleSince,
            updatedAt: nowMs,
          };
          await bus.publishJson(MARKET_STATUS_CHANNEL, statusEvent);
        } catch {
          // Isolate cache/bus errors during watchdog sweep
        }
      }
    }

    return transitions;
  }

  getLatestTick(symbol: string): CanonicalTick | null {
    const canonical = normalizeSymbol(symbol) ?? symbol.trim().toUpperCase();
    const stored = this.latestTicks.get(canonical);
    if (!stored) return null;
    return this.applyFreshness(stored, this.now());
  }

  async getLatestTickAsync(symbol: string): Promise<CanonicalTick | null> {
    const local = this.getLatestTick(symbol);
    if (local) return local;

    const canonical = normalizeSymbol(symbol) ?? symbol.trim().toUpperCase();
    try {
      const cached = await this.getCacheBusInstance().getJson<CanonicalTick>(
        `${QUOTE_CACHE_PREFIX}${canonical}`,
      );
      if (!cached) return null;
      return this.applyFreshness(cached, this.now());
    } catch {
      return null;
    }
  }

  getAllLatestTicks(): CanonicalTick[] {
    const nowMs = this.now();
    return Array.from(this.latestTicks.values()).map((tick) => this.applyFreshness(tick, nowMs));
  }

  getFeedStatusSummary(): MarketFeedStatusSummary {
    const nowMs = this.now();
    const providers: ProviderFeedHealth[] = ALL_FEED_PROVIDERS.map((id) => {
      const c = this.connectors.get(id);
      return c
        ? c.getHealth()
        : {
            provider: id,
            assetClasses: [],
            configured: false,
            connected: false,
            status: 'unavailable',
            circuitState: 'closed',
            lastTickAt: null,
            lastError: 'Connector not registered',
            reconnectAttempts: 0,
            subscribedSymbols: 0,
          };
    });

    let liveSymbolsCount = 0;
    let staleSymbolsCount = 0;
    let unavailableSymbolsCount = 0;

    for (const spec of CANONICAL_CATALOG) {
      const tick = this.latestTicks.get(spec.symbol);
      if (!tick) {
        unavailableSymbolsCount += 1;
        continue;
      }
      const { feedStatus } = this.computeFreshness(tick, nowMs);
      if (feedStatus === 'live') {
        liveSymbolsCount += 1;
      } else if (feedStatus === 'delayed' || feedStatus === 'reconnecting') {
        staleSymbolsCount += 1;
      } else {
        unavailableSymbolsCount += 1;
      }
    }

    let overallStatus: FeedStatus = 'unavailable';
    if (liveSymbolsCount > 0 || providers.some((p) => p.configured && p.status === 'live')) {
      overallStatus = 'live';
    } else if (providers.some((p) => p.configured && p.status === 'reconnecting')) {
      overallStatus = 'reconnecting';
    } else if (
      staleSymbolsCount > 0 ||
      providers.some((p) => p.configured && p.status === 'delayed')
    ) {
      overallStatus = 'delayed';
    }

    return {
      overallStatus,
      updatedAt: nowMs,
      providers,
      liveSymbolsCount,
      staleSymbolsCount,
      unavailableSymbolsCount,
    };
  }

  async resolveUserProviderCredentials(
    userId?: string,
  ): Promise<Partial<Record<FeedProviderId, ProviderCredentials>>> {
    return resolveUserProviderCredentials(userId, this.getDbInstance());
  }

  private getCandidateProviders(symbol: string): FeedProviderId[] {
    const spec = getInstrumentSpec(symbol);
    if (spec) return [...spec.preferredProviders];
    if (/^[A-Z0-9]{2,12}(?:USDT|USDC|BUSD|FDUSD)$/.test(symbol)) {
      return ['binance'];
    }
    return ['alpaca', 'polygon', 'twelvedata', 'finnhub'];
  }

  /**
   * Fetches historical OHLCV bars from the highest-priority configured provider,
   * persists them to PostgreSQL `ohlcv_bars`, and returns normalized bars + feed status.
   *
   * On unconfigured or failed live feeds:
   * - Serves previously persisted Postgres `ohlcv_bars` marked `feedStatus: 'delayed'` + `staleSince`, OR
   * - Returns `bars: []` with `feedStatus: 'unavailable'` and an explicit `feedReason`.
   * NEVER generates synthetic or random candles.
   */
  async fetchHistoricalBars(
    symbol: string,
    timeframe: MarketTimeframe,
    opts: FetchHistoricalBarsOptions = {},
    userId?: string,
  ): Promise<HistoricalBarsResult> {
    const canonical = normalizeSymbol(symbol) ?? symbol.trim().toUpperCase();
    const db = this.getDbInstance();
    const userCredsMap = userId ? await resolveUserProviderCredentials(userId, db) : {};
    const candidates = this.getCandidateProviders(canonical);

    let configuredAttempts = 0;
    const errors: string[] = [];

    if (!opts.bypassLive) {
      for (const providerId of candidates) {
        const connector = this.connectors.get(providerId);
        if (!connector || !connector.supportsSymbol(canonical)) continue;

        const userCreds = userCredsMap[providerId];
        if (!connector.isConfigured(userCreds)) continue;

        configuredAttempts += 1;
        try {
          const fetched = await connector.fetchHistoricalBars({
            symbol: canonical,
            timeframe,
            limit: opts.limit,
            before: opts.before,
            from: opts.from,
            to: opts.to,
            credentials: userCreds,
          });

          if (fetched.length > 0) {
            await upsertOhlcvBars(canonical, timeframe, fetched, providerId, db);
            const queried = await queryOhlcvBars(canonical, timeframe, opts, db);
            if (queried.bars.length > 0) {
              return {
                symbol: canonical,
                timeframe,
                bars: queried.bars,
                totalBars: queried.totalBars,
                earliestTime: queried.earliestTime,
                latestTime: queried.latestTime,
                hasMoreBefore: queried.hasMoreBefore,
                ...keylessHistoryStatus(providerId),
                provider: providerId,
                staleSince: null,
                fromPersistedStore: false,
              };
            }
            return {
              symbol: canonical,
              timeframe,
              bars: fetched,
              totalBars: fetched.length,
              earliestTime: fetched[0]?.time ?? null,
              latestTime: fetched[fetched.length - 1]?.time ?? null,
              hasMoreBefore: false,
              ...keylessHistoryStatus(providerId),
              provider: providerId,
              staleSince: null,
              fromPersistedStore: false,
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${providerId}: ${msg}`);
        }
      }
    }

    // Fallback exclusively to genuinely persisted PostgreSQL OHLCV bars (NEVER synthetic candles)
    const stored = await queryOhlcvBars(canonical, timeframe, opts, db);
    const feedReason =
      configuredAttempts === 0
        ? buildUnconfiguredFeedReason(canonical)
        : `Live historical feed unavailable (${errors.join('; ') || 'no bars returned'}).`;

    if (stored.bars.length > 0) {
      return {
        symbol: canonical,
        timeframe,
        bars: stored.bars,
        totalBars: stored.totalBars,
        earliestTime: stored.earliestTime,
        latestTime: stored.latestTime,
        hasMoreBefore: stored.hasMoreBefore,
        feedStatus: 'delayed',
        provider: isFeedProviderId(stored.latestSource) ? stored.latestSource : null,
        feedReason,
        staleSince: stored.latestTime !== null ? stored.latestTime * 1000 : null,
        fromPersistedStore: true,
      };
    }

    return {
      symbol: canonical,
      timeframe,
      bars: [],
      totalBars: 0,
      earliestTime: null,
      latestTime: null,
      hasMoreBefore: false,
      feedStatus: 'unavailable',
      provider: null,
      feedReason,
      staleSince: null,
      fromPersistedStore: false,
    };
  }

  /**
   * Fetches/assembles real quote snapshots for a batch of symbols using live ticks,
   * CacheBus, and configured provider REST endpoints (with per-user credentials).
   *
   * Unconfigured/failed symbols explicitly return `price: null`, `hasLivePrice: false`,
   * and `feedStatus: 'unavailable'` — NEVER fabricated prices.
   */
  async fetchQuotesSnapshot(
    symbols: readonly string[],
    userId?: string,
  ): Promise<Record<string, QuoteSnapshotItem>> {
    const db = this.getDbInstance();
    const results: Record<string, QuoteSnapshotItem> = {};
    const canonicalList = Array.from(
      new Set(
        symbols
          .map((s) => normalizeSymbol(s) ?? s.trim().toUpperCase())
          .filter((s) => s.length > 0),
      ),
    );

    const needsRestFetch: string[] = [];
    const staleBySymbol = new Map<string, CanonicalTick>();

    for (const sym of canonicalList) {
      const existing = await this.getLatestTickAsync(sym);
      const freshKeyless =
        existing !== null &&
        Boolean(KEYLESS_SOURCE_LABEL[existing.provider]) &&
        this.now() - existing.receivedAt < 15_000;
      if (existing && (existing.feedStatus === 'live' || freshKeyless)) {
        results[sym] = {
          symbol: sym,
          price: existing.price,
          tick: existing,
          feedStatus: existing.feedStatus,
          provider: existing.provider,
          ...(existing.feedReason ? { feedReason: existing.feedReason } : {}),
          staleSince: existing.staleSince ?? null,
          hasLivePrice: true,
        };
      } else {
        if (existing) {
          staleBySymbol.set(sym, existing);
        }
        needsRestFetch.push(sym);
      }
    }

    if (needsRestFetch.length > 0) {
      const userCredsMap = userId ? await resolveUserProviderCredentials(userId, db) : {};
      const byPrimaryProvider = new Map<FeedProviderId, string[]>();
      const unresolvedErrors = new Map<string, string[]>();
      const configuredAttempted = new Set<string>();

      for (const sym of needsRestFetch) {
        const candidates = this.getCandidateProviders(sym);
        const primary = candidates.find((pid) => {
          const c = this.connectors.get(pid);
          return c && c.supportsSymbol(sym) && c.isConfigured(userCredsMap[pid]);
        });
        if (primary) {
          configuredAttempted.add(sym);
          const bucket = byPrimaryProvider.get(primary) ?? [];
          bucket.push(sym);
          byPrimaryProvider.set(primary, bucket);
        }
      }

      // Batch fetch from each primary configured provider
      await Promise.all(
        Array.from(byPrimaryProvider.entries()).map(async ([providerId, bucket]) => {
          const connector = this.connectors.get(providerId);
          if (!connector) return;
          const creds = userCredsMap[providerId];

          if (typeof connector.fetchQuotes === 'function' && bucket.length > 1) {
            try {
              const ticks = await connector.fetchQuotes(bucket, creds);
              for (const tick of ticks) {
                const ingested = await this.ingestTick(tick);
                results[ingested.symbol] = {
                  symbol: ingested.symbol,
                  price: ingested.price,
                  tick: ingested,
                  feedStatus: ingested.feedStatus,
                  provider: ingested.provider,
                  ...(ingested.feedReason ? { feedReason: ingested.feedReason } : {}),
                  staleSince: ingested.staleSince ?? null,
                  hasLivePrice: true,
                };
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              for (const sym of bucket) {
                const list = unresolvedErrors.get(sym) ?? [];
                list.push(`${providerId}: ${msg}`);
                unresolvedErrors.set(sym, list);
              }
            }
          } else {
            await Promise.all(
              bucket.map(async (sym) => {
                try {
                  const tick = await connector.fetchQuote(sym, creds);
                  if (tick) {
                    const ingested = await this.ingestTick(tick);
                    results[ingested.symbol] = {
                      symbol: ingested.symbol,
                      price: ingested.price,
                      tick: ingested,
                      feedStatus: ingested.feedStatus,
                      provider: ingested.provider,
                      ...(ingested.feedReason ? { feedReason: ingested.feedReason } : {}),
                      staleSince: ingested.staleSince ?? null,
                      hasLivePrice: true,
                    };
                  }
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  const list = unresolvedErrors.get(sym) ?? [];
                  list.push(`${providerId}: ${msg}`);
                  unresolvedErrors.set(sym, list);
                }
              }),
            );
          }
        }),
      );

      // Failover to secondary configured providers for any symbol that didn't resolve on primary
      for (const sym of needsRestFetch) {
        if (results[sym]) continue;
        const candidates = this.getCandidateProviders(sym);
        let skippedFirst = false;

        for (const providerId of candidates) {
          const connector = this.connectors.get(providerId);
          const creds = userCredsMap[providerId];
          if (!connector || !connector.supportsSymbol(sym) || !connector.isConfigured(creds)) {
            continue;
          }
          if (!skippedFirst) {
            skippedFirst = true;
            continue;
          }
          configuredAttempted.add(sym);
          try {
            const tick = await connector.fetchQuote(sym, creds);
            if (tick) {
              const ingested = await this.ingestTick(tick);
              results[ingested.symbol] = {
                symbol: ingested.symbol,
                price: ingested.price,
                tick: ingested,
                feedStatus: ingested.feedStatus,
                provider: ingested.provider,
                ...(ingested.feedReason ? { feedReason: ingested.feedReason } : {}),
                staleSince: ingested.staleSince ?? null,
                hasLivePrice: true,
              };
              break;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const list = unresolvedErrors.get(sym) ?? [];
            list.push(`${providerId}: ${msg}`);
            unresolvedErrors.set(sym, list);
          }
        }

        if (!results[sym]) {
          const stale = staleBySymbol.get(sym);
          const errs = unresolvedErrors.get(sym);
          const reason = configuredAttempted.has(sym)
            ? `Live quote unavailable (${errs?.join('; ') || 'no quote returned'}).`
            : buildUnconfiguredFeedReason(sym);

          if (stale && stale.feedStatus === 'delayed') {
            results[sym] = {
              symbol: sym,
              price: stale.price,
              tick: stale,
              feedStatus: 'delayed',
              provider: stale.provider,
              feedReason: stale.feedReason ?? reason,
              staleSince: stale.staleSince ?? stale.receivedAt,
              hasLivePrice: true,
            };
          } else {
            results[sym] = {
              symbol: sym,
              price: null,
              tick: null,
              feedStatus: 'unavailable',
              provider: stale?.provider ?? null,
              feedReason: stale?.feedReason ?? reason,
              staleSince: stale?.staleSince ?? null,
              hasLivePrice: false,
            };
          }
        }
      }
    }

    return results;
  }

  /**
   * Ensures a real rolling 30-day realized volatility baseline exists for `symbol`
   * by checking persisted `1D` OHLCV bars first and backfilling from a configured
   * live connector when fewer than 30 daily bars are stored.
   *
   * NEVER invents fake volatility baselines when < 5 real daily bars exist.
   */
  async ensureRolling30dVolBaseline(
    symbol: string,
    userId?: string,
  ): Promise<RollingVolatilityResult> {
    const canonical = normalizeSymbol(symbol) ?? symbol.trim().toUpperCase();
    const db = this.getDbInstance();

    const current = await computeRolling30dRealizedVol(canonical, db);
    if (current.source === 'rolling_30d' && current.sampleDays >= 30) {
      return current;
    }

    const fetched = await this.fetchHistoricalBars(canonical, '1D', { limit: 35 }, userId);
    if (fetched.feedStatus === 'live' && fetched.bars.length > 0) {
      return computeRolling30dRealizedVol(canonical, db);
    }

    return current;
  }
}

let singletonHub: MarketFeedHub | null = null;

/** Returns (and lazily initializes) the process-wide MarketFeedHub singleton. */
export function getMarketFeedHub(): MarketFeedHub {
  if (!singletonHub) {
    singletonHub = new MarketFeedHub();
  }
  return singletonHub;
}

/** Replaces the default singleton MarketFeedHub (useful for isolated tests). */
export function setMarketFeedHub(hub: MarketFeedHub | null): void {
  singletonHub = hub;
}

/**
 * Starts the process-wide MarketFeedHub singleton.
 * Respects `DISABLE_LIVE_FEEDS=true` (skips opening outbound live WS sockets unless `force: true`).
 */
export async function startMarketFeedHub(
  options?: MarketFeedHubOptions & { force?: boolean },
): Promise<MarketFeedHub> {
  if (!singletonHub) {
    singletonHub = new MarketFeedHub(options);
  }
  const disabled =
    !options?.force &&
    (process.env.DISABLE_LIVE_FEEDS?.trim().toLowerCase() === 'true' ||
      process.env.NODE_ENV === 'test');

  if (!disabled) {
    await singletonHub.start();
  }
  return singletonHub;
}

/** Stops all connectors & watchdogs cleanly on the process-wide MarketFeedHub singleton. */
export async function stopMarketFeedHub(): Promise<void> {
  if (singletonHub) {
    const active = singletonHub;
    await active.stop();
  }
}

export {
  MARKET_STATUS_CHANNEL,
  MARKET_TICKS_CHANNEL,
  QUOTE_CACHE_PREFIX,
  STALE_DELAYED_MS,
  STALE_UNAVAILABLE_MS,
};
