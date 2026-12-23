import type {
  CanonicalBar,
  CanonicalTick,
  FeedProviderId,
  MarketTimeframe,
} from '../../../shared/marketDataTypes.js';
import {
  getInstrumentSpec,
  getProviderSymbol,
  normalizeSymbol,
  resolveSymbolFromProvider,
  TIMEFRAME_SECONDS,
} from '../catalog.js';
import {
  type BaseConnectorOptions,
  type ConnectorHistoricalRequest,
  ConnectorUnavailableError,
  fetchWithTimeout,
  ManagedWebSocketConnector,
  type ProviderCredentials,
  sanitizeAndSortBars,
  UNCONFIGURED_CREDENTIALS_ERROR,
  type WebSocketLike,
  WS_READY_STATE_OPEN,
} from './types.js';

export const ALPACA_WS_BASE_URL = 'wss://stream.data.alpaca.markets/v2';
export const ALPACA_REST_BASE_URL = 'https://data.alpaca.markets/v2/stocks';

export const POLYGON_WS_URL = 'wss://socket.polygon.io/stocks';
export const POLYGON_REST_BASE_URL = 'https://api.polygon.io';

const ALPACA_TIMEFRAME_MAP: Record<MarketTimeframe, string> = {
  '1m': '1Min',
  '5m': '5Min',
  '15m': '15Min',
  '1h': '1Hour',
  '4h': '4Hour',
  '1D': '1Day',
  '1W': '1Week',
  '1M': '1Month',
};

const POLYGON_TIMEFRAME_MAP: Record<
  MarketTimeframe,
  { multiplier: number; timespan: string }
> = {
  '1m': { multiplier: 1, timespan: 'minute' },
  '5m': { multiplier: 5, timespan: 'minute' },
  '15m': { multiplier: 15, timespan: 'minute' },
  '1h': { multiplier: 1, timespan: 'hour' },
  '4h': { multiplier: 4, timespan: 'hour' },
  '1D': { multiplier: 1, timespan: 'day' },
  '1W': { multiplier: 1, timespan: 'week' },
  '1M': { multiplier: 1, timespan: 'month' },
};

function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

// ============================================================================
// 1. Alpaca Market Data Connector (US Equities WS + REST)
// ============================================================================

export interface AlpacaConnectorOptions extends BaseConnectorOptions {
  apiKey?: string;
  apiSecret?: string;
  feed?: 'iex' | 'sip';
  wsBaseUrl?: string;
  restBaseUrl?: string;
}

export class AlpacaConnector extends ManagedWebSocketConnector {
  readonly provider: FeedProviderId = 'alpaca';
  readonly assetClasses = ['stocks'] as const;

  private readonly defaultApiKey?: string;
  private readonly defaultApiSecret?: string;
  private readonly defaultFeed: 'iex' | 'sip';
  private readonly wsBaseUrl: string;
  private readonly restBaseUrl: string;
  private authenticated = false;

  constructor(options: AlpacaConnectorOptions = {}) {
    super(options);
    this.defaultApiKey = options.apiKey;
    this.defaultApiSecret = options.apiSecret;
    this.defaultFeed =
      options.feed ?? (process.env.ALPACA_DATA_FEED?.trim().toLowerCase() === 'sip' ? 'sip' : 'iex');
    this.wsBaseUrl = (options.wsBaseUrl ?? ALPACA_WS_BASE_URL).replace(/\/+$/, '');
    this.restBaseUrl = (options.restBaseUrl ?? ALPACA_REST_BASE_URL).replace(/\/+$/, '');
  }

  private resolveCredentials(override?: ProviderCredentials): {
    apiKey: string;
    apiSecret: string;
    feed: 'iex' | 'sip';
  } | null {
    const apiKey = (
      override?.apiKey ??
      this.defaultApiKey ??
      process.env.ALPACA_API_KEY ??
      ''
    ).trim();
    const apiSecret = (
      override?.apiSecret ??
      this.defaultApiSecret ??
      process.env.ALPACA_API_SECRET ??
      ''
    ).trim();

    if (!apiKey || !apiSecret) return null;
    return {
      apiKey,
      apiSecret,
      feed: override?.feed ?? this.defaultFeed,
    };
  }

  isConfigured(overrideCredentials?: ProviderCredentials): boolean {
    return this.resolveCredentials(overrideCredentials) !== null;
  }

  supportsSymbol(symbol: string): boolean {
    const canonical = normalizeSymbol(symbol);
    if (canonical) {
      const spec = getInstrumentSpec(canonical);
      return Boolean(spec?.providerSymbols.alpaca);
    }
    return /^[A-Z]{1,6}(?:\.[A-Z])?$/.test(symbol.trim().toUpperCase());
  }

  private resolveAlpacaSymbol(symbol: string): string {
    return getProviderSymbol(symbol, 'alpaca') ?? symbol.trim().toUpperCase();
  }

  protected buildWsUrl(): string {
    const creds = this.resolveCredentials();
    const feed = creds?.feed ?? this.defaultFeed;
    return `${this.wsBaseUrl}/${feed}`;
  }

  protected onSocketOpen(ws: WebSocketLike): void {
    this.authenticated = false;
    const creds = this.resolveCredentials();
    if (!creds) {
      this.handleSocketFailure(ws, new Error(UNCONFIGURED_CREDENTIALS_ERROR));
      return;
    }
    if (ws.readyState === WS_READY_STATE_OPEN) {
      ws.send(
        JSON.stringify({
          action: 'auth',
          key: creds.apiKey,
          secret: creds.apiSecret,
        }),
      );
    }
  }

  protected onSubscriptionsAdded(symbols: string[], ws: WebSocketLike): void {
    if (!this.authenticated || ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) {
      return;
    }
    const mapped = symbols.map((s) => this.resolveAlpacaSymbol(s));
    ws.send(
      JSON.stringify({
        action: 'subscribe',
        trades: mapped,
        quotes: mapped,
      }),
    );
  }

  protected onSubscriptionsRemoved(symbols: string[], ws: WebSocketLike): void {
    if (!this.authenticated || ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) {
      return;
    }
    const mapped = symbols.map((s) => this.resolveAlpacaSymbol(s));
    ws.send(
      JSON.stringify({
        action: 'unsubscribe',
        trades: mapped,
        quotes: mapped,
      }),
    );
  }

  protected onSocketMessage(payload: string, ws: WebSocketLike): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    const events = Array.isArray(parsed) ? parsed : [parsed];
    const receivedAt = this.now();

    for (const item of events) {
      if (!item || typeof item !== 'object') continue;
      const msg = item as Record<string, unknown>;
      const type = msg.T;

      if (type === 'success' && msg.msg === 'authenticated') {
        this.authenticated = true;
        this.markConnectedLive();
        if (this.subscribed.size > 0 && ws.readyState === WS_READY_STATE_OPEN) {
          this.onSubscriptionsAdded(Array.from(this.subscribed), ws);
        }
        continue;
      }

      if (type === 'error') {
        const errMsg = `Alpaca stream error (${String(msg.code ?? '')}): ${String(msg.msg ?? 'unknown')}`;
        this.lastError = errMsg;
        this.circuitBreaker.recordFailure(errMsg);
        this.emitHealth();
        continue;
      }

      const rawSym = typeof msg.S === 'string' ? msg.S : '';
      if (!rawSym) continue;
      const canonical = resolveSymbolFromProvider('alpaca', rawSym) ?? rawSym.toUpperCase();

      if (type === 't') {
        const price = Number(msg.p);
        if (!Number.isFinite(price) || price <= 0) continue;
        const size = Number(msg.s);
        this.emitTick({
          symbol: canonical,
          price,
          ...(Number.isFinite(size) && size >= 0 ? { volume: size } : {}),
          timestamp: parseTimestampMs(msg.t, receivedAt),
          receivedAt,
          provider: 'alpaca',
          feedStatus: 'live',
        });
      } else if (type === 'q') {
        const bid = Number(msg.bp);
        const ask = Number(msg.ap);
        const mid =
          Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0
            ? (bid + ask) / 2
            : Number.isFinite(bid) && bid > 0
              ? bid
              : Number.isFinite(ask) && ask > 0
                ? ask
                : NaN;
        if (!Number.isFinite(mid) || mid <= 0) continue;
        this.emitTick({
          symbol: canonical,
          price: mid,
          ...(Number.isFinite(bid) && bid > 0 ? { bid } : {}),
          ...(Number.isFinite(ask) && ask > 0 ? { ask } : {}),
          timestamp: parseTimestampMs(msg.t, receivedAt),
          receivedAt,
          provider: 'alpaca',
          feedStatus: 'live',
        });
      } else if (type === 'b') {
        const close = Number(msg.c);
        if (!Number.isFinite(close) || close <= 0) continue;
        const open = Number(msg.o);
        const high = Number(msg.h);
        const low = Number(msg.l);
        const volume = Number(msg.v);
        this.emitTick({
          symbol: canonical,
          price: close,
          ...(Number.isFinite(open) && open > 0 ? { open } : {}),
          ...(Number.isFinite(high) && high > 0 ? { high } : {}),
          ...(Number.isFinite(low) && low > 0 ? { low } : {}),
          ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
          timestamp: parseTimestampMs(msg.t, receivedAt),
          receivedAt,
          provider: 'alpaca',
          feedStatus: 'live',
        });
      }
    }
  }

  private async restGetJson<T>(
    pathAndQuery: string,
    overrideCredentials?: ProviderCredentials,
  ): Promise<T> {
    const creds = this.resolveCredentials(overrideCredentials);
    if (!creds) {
      throw new ConnectorUnavailableError('alpaca', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    return this.circuitBreaker.execute(async () => {
      const base = (overrideCredentials?.baseUrl ?? this.restBaseUrl).replace(/\/+$/, '');
      const url = `${base}${pathAndQuery}`;
      const res = await fetchWithTimeout(
        this.fetchFn,
        url,
        {
          headers: {
            Accept: 'application/json',
            'APCA-API-KEY-ID': creds.apiKey,
            'APCA-API-SECRET-KEY': creds.apiSecret,
          },
        },
        this.restTimeoutMs,
      );
      if (!res.ok) {
        throw new Error(`Alpaca REST HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    });
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const creds = this.resolveCredentials(req.credentials);
    if (!creds) {
      throw new ConnectorUnavailableError('alpaca', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const alpacaSymbol = this.resolveAlpacaSymbol(req.symbol);
    const timeframe = ALPACA_TIMEFRAME_MAP[req.timeframe];
    const limit = Math.max(1, Math.min(10_000, Math.floor(req.limit ?? 500)));
    const stepSec = TIMEFRAME_SECONDS[req.timeframe];

    const endSec =
      req.before !== undefined && Number.isFinite(req.before)
        ? Math.floor(req.before) - 1
        : req.to !== undefined && Number.isFinite(req.to)
          ? Math.floor(req.to)
          : Math.floor(this.now() / 1000);
    const startSec =
      req.from !== undefined && Number.isFinite(req.from)
        ? Math.floor(req.from)
        : Math.max(0, endSec - stepSec * Math.max(limit * 3, 60));

    const params = new URLSearchParams({
      timeframe,
      limit: String(limit),
      start: new Date(startSec * 1000).toISOString(),
      end: new Date(endSec * 1000).toISOString(),
      feed: creds.feed,
      adjustment: 'raw',
      sort: 'asc',
    });

    const data = await this.restGetJson<{
      bars?: Array<{ t?: string; o?: number; h?: number; l?: number; c?: number; v?: number }>;
    }>(`/${encodeURIComponent(alpacaSymbol)}/bars?${params.toString()}`, req.credentials);

    const rawBars = Array.isArray(data?.bars) ? data.bars : [];
    const parsed: CanonicalBar[] = [];
    for (const row of rawBars) {
      const tsMs = parseTimestampMs(row.t, NaN);
      if (!Number.isFinite(tsMs)) continue;
      parsed.push({
        time: Math.floor(tsMs / 1000),
        open: Number(row.o),
        high: Number(row.h),
        low: Number(row.l),
        close: Number(row.c),
        volume: Number(row.v ?? 0),
      });
    }
    return sanitizeAndSortBars(parsed).slice(-limit);
  }

  private normalizeSnapshot(symbol: string, snap: Record<string, unknown>): CanonicalTick | null {
    const latestTrade = (snap.latestTrade ?? {}) as Record<string, unknown>;
    const latestQuote = (snap.latestQuote ?? {}) as Record<string, unknown>;
    const dailyBar = (snap.dailyBar ?? {}) as Record<string, unknown>;
    const prevDailyBar = (snap.prevDailyBar ?? {}) as Record<string, unknown>;

    const tradePrice = Number(latestTrade.p);
    const barClose = Number(dailyBar.c);
    const price =
      Number.isFinite(tradePrice) && tradePrice > 0
        ? tradePrice
        : Number.isFinite(barClose) && barClose > 0
          ? barClose
          : NaN;
    if (!Number.isFinite(price) || price <= 0) return null;

    const receivedAt = this.now();
    const bid = Number(latestQuote.bp);
    const ask = Number(latestQuote.ap);
    const open = Number(dailyBar.o);
    const high = Number(dailyBar.h);
    const low = Number(dailyBar.l);
    const volume = Number(dailyBar.v);
    const prevClose = Number(prevDailyBar.c);
    const change = Number.isFinite(prevClose) && prevClose > 0 ? price - prevClose : undefined;
    const changePercent =
      change !== undefined && prevClose > 0 ? (change / prevClose) * 100 : undefined;

    return {
      symbol: resolveSymbolFromProvider('alpaca', symbol) ?? symbol.toUpperCase(),
      price,
      ...(Number.isFinite(bid) && bid > 0 ? { bid } : {}),
      ...(Number.isFinite(ask) && ask > 0 ? { ask } : {}),
      ...(Number.isFinite(open) && open > 0 ? { open } : {}),
      ...(Number.isFinite(high) && high > 0 ? { high } : {}),
      ...(Number.isFinite(low) && low > 0 ? { low } : {}),
      ...(Number.isFinite(prevClose) && prevClose > 0 ? { prevClose } : {}),
      ...(change !== undefined ? { change } : {}),
      ...(changePercent !== undefined ? { changePercent } : {}),
      ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
      timestamp: parseTimestampMs(latestTrade.t ?? dailyBar.t, receivedAt),
      receivedAt,
      provider: 'alpaca',
      feedStatus: 'live',
    };
  }

  async fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null> {
    const creds = this.resolveCredentials(credentials);
    if (!creds) {
      throw new ConnectorUnavailableError('alpaca', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }
    const alpacaSymbol = this.resolveAlpacaSymbol(symbol);
    const data = await this.restGetJson<Record<string, unknown>>(
      `/${encodeURIComponent(alpacaSymbol)}/snapshot?feed=${creds.feed}`,
      credentials,
    );
    return this.normalizeSnapshot(alpacaSymbol, data);
  }

  async fetchQuotes(
    symbols: readonly string[],
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick[]> {
    const creds = this.resolveCredentials(credentials);
    if (!creds) {
      throw new ConnectorUnavailableError('alpaca', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }
    const mapped = Array.from(
      new Set(
        symbols.filter((s) => this.supportsSymbol(s)).map((s) => this.resolveAlpacaSymbol(s)),
      ),
    );
    if (mapped.length === 0) return [];

    const data = await this.restGetJson<Record<string, Record<string, unknown>>>(
      `/snapshots?symbols=${encodeURIComponent(mapped.join(','))}&feed=${creds.feed}`,
      credentials,
    );
    const ticks: CanonicalTick[] = [];
    for (const [sym, snap] of Object.entries(data ?? {})) {
      const tick = this.normalizeSnapshot(sym, snap);
      if (tick) ticks.push(tick);
    }
    return ticks;
  }
}

// ============================================================================
// 2. Polygon.io Market Data Connector (Stocks, Indices, FX & Metals WS + REST)
// ============================================================================

export interface PolygonConnectorOptions extends BaseConnectorOptions {
  apiKey?: string;
  wsUrl?: string;
  restBaseUrl?: string;
}

export class PolygonConnector extends ManagedWebSocketConnector {
  readonly provider: FeedProviderId = 'polygon';
  readonly assetClasses = ['stocks', 'indices', 'forex', 'metals'] as const;

  private readonly defaultApiKey?: string;
  private readonly wsUrl: string;
  private readonly restBaseUrl: string;
  private authenticated = false;

  constructor(options: PolygonConnectorOptions = {}) {
    super(options);
    this.defaultApiKey = options.apiKey;
    this.wsUrl = options.wsUrl ?? POLYGON_WS_URL;
    this.restBaseUrl = (options.restBaseUrl ?? POLYGON_REST_BASE_URL).replace(/\/+$/, '');
  }

  private resolveApiKey(override?: ProviderCredentials): string | null {
    const key = (
      override?.apiKey ??
      this.defaultApiKey ??
      process.env.POLYGON_API_KEY ??
      ''
    ).trim();
    return key || null;
  }

  isConfigured(overrideCredentials?: ProviderCredentials): boolean {
    return this.resolveApiKey(overrideCredentials) !== null;
  }

  supportsSymbol(symbol: string): boolean {
    const canonical = normalizeSymbol(symbol);
    if (canonical) {
      const spec = getInstrumentSpec(canonical);
      return Boolean(spec?.providerSymbols.polygon);
    }
    return /^[A-Z0-9:.-]{1,16}$/.test(symbol.trim().toUpperCase());
  }

  private resolvePolygonSymbol(symbol: string): string {
    return getProviderSymbol(symbol, 'polygon') ?? symbol.trim().toUpperCase();
  }

  protected buildWsUrl(): string {
    return this.wsUrl;
  }

  protected onSocketOpen(ws: WebSocketLike): void {
    this.authenticated = false;
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      this.handleSocketFailure(ws, new Error(UNCONFIGURED_CREDENTIALS_ERROR));
      return;
    }
    if (ws.readyState === WS_READY_STATE_OPEN) {
      ws.send(JSON.stringify({ action: 'auth', params: apiKey }));
    }
  }

  protected onSubscriptionsAdded(symbols: string[], ws: WebSocketLike): void {
    if (!this.authenticated || ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) {
      return;
    }
    // Polygon stocks socket accepts equities without C:/I:/X: prefix
    const stockSymbols = symbols
      .map((s) => this.resolvePolygonSymbol(s))
      .filter((s) => !s.includes(':'));
    if (stockSymbols.length === 0) return;
    const params = stockSymbols.map((s) => `T.${s},AM.${s}`).join(',');
    ws.send(JSON.stringify({ action: 'subscribe', params }));
  }

  protected onSubscriptionsRemoved(symbols: string[], ws: WebSocketLike): void {
    if (!this.authenticated || ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) {
      return;
    }
    const stockSymbols = symbols
      .map((s) => this.resolvePolygonSymbol(s))
      .filter((s) => !s.includes(':'));
    if (stockSymbols.length === 0) return;
    const params = stockSymbols.map((s) => `T.${s},AM.${s}`).join(',');
    ws.send(JSON.stringify({ action: 'unsubscribe', params }));
  }

  protected onSocketMessage(payload: string, ws: WebSocketLike): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    const events = Array.isArray(parsed) ? parsed : [parsed];
    const receivedAt = this.now();

    for (const item of events) {
      if (!item || typeof item !== 'object') continue;
      const msg = item as Record<string, unknown>;
      const ev = msg.ev;

      if (ev === 'status') {
        if (msg.status === 'auth_success') {
          this.authenticated = true;
          this.markConnectedLive();
          if (this.subscribed.size > 0 && ws.readyState === WS_READY_STATE_OPEN) {
            this.onSubscriptionsAdded(Array.from(this.subscribed), ws);
          }
        } else if (msg.status === 'auth_failed') {
          const errMsg = `Polygon auth failed: ${String(msg.message ?? 'invalid key')}`;
          this.lastError = errMsg;
          this.circuitBreaker.recordFailure(errMsg);
          this.emitHealth();
        }
        continue;
      }

      const rawSym = typeof msg.sym === 'string' ? msg.sym : typeof msg.pair === 'string' ? `C:${msg.pair.replace('/', '')}` : '';
      if (!rawSym) continue;
      const canonical = resolveSymbolFromProvider('polygon', rawSym) ?? rawSym.toUpperCase();

      if (ev === 'T') {
        const price = Number(msg.p);
        if (!Number.isFinite(price) || price <= 0) continue;
        const size = Number(msg.s);
        this.emitTick({
          symbol: canonical,
          price,
          ...(Number.isFinite(size) && size >= 0 ? { volume: size } : {}),
          timestamp: parseTimestampMs(msg.t, receivedAt),
          receivedAt,
          provider: 'polygon',
          feedStatus: 'live',
        });
      } else if (ev === 'Q' || ev === 'C') {
        const bid = Number(msg.bp ?? msg.b);
        const ask = Number(msg.ap ?? msg.a);
        const mid =
          Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0
            ? (bid + ask) / 2
            : NaN;
        if (!Number.isFinite(mid) || mid <= 0) continue;
        this.emitTick({
          symbol: canonical,
          price: mid,
          bid,
          ask,
          timestamp: parseTimestampMs(msg.t, receivedAt),
          receivedAt,
          provider: 'polygon',
          feedStatus: 'live',
        });
      } else if (ev === 'A' || ev === 'AM' || ev === 'CA') {
        const close = Number(msg.c);
        if (!Number.isFinite(close) || close <= 0) continue;
        const open = Number(msg.o);
        const high = Number(msg.h);
        const low = Number(msg.l);
        const volume = Number(msg.v);
        this.emitTick({
          symbol: canonical,
          price: close,
          ...(Number.isFinite(open) && open > 0 ? { open } : {}),
          ...(Number.isFinite(high) && high > 0 ? { high } : {}),
          ...(Number.isFinite(low) && low > 0 ? { low } : {}),
          ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
          timestamp: parseTimestampMs(msg.e ?? msg.s, receivedAt),
          receivedAt,
          provider: 'polygon',
          feedStatus: 'live',
        });
      }
    }
  }

  private async restGetJson<T>(
    pathAndQuery: string,
    overrideCredentials?: ProviderCredentials,
  ): Promise<T> {
    const apiKey = this.resolveApiKey(overrideCredentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('polygon', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    return this.circuitBreaker.execute(async () => {
      const base = (overrideCredentials?.baseUrl ?? this.restBaseUrl).replace(/\/+$/, '');
      const url = `${base}${pathAndQuery}`;
      const res = await fetchWithTimeout(
        this.fetchFn,
        url,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
        },
        this.restTimeoutMs,
      );
      if (!res.ok) {
        throw new Error(`Polygon REST HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    });
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const apiKey = this.resolveApiKey(req.credentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('polygon', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const ticker = this.resolvePolygonSymbol(req.symbol);
    const { multiplier, timespan } = POLYGON_TIMEFRAME_MAP[req.timeframe];
    const limit = Math.max(1, Math.min(50_000, Math.floor(req.limit ?? 500)));
    const stepSec = TIMEFRAME_SECONDS[req.timeframe];

    const toMs =
      req.before !== undefined && Number.isFinite(req.before)
        ? Math.floor(req.before * 1000) - 1
        : req.to !== undefined && Number.isFinite(req.to)
          ? Math.floor(req.to * 1000)
          : this.now();
    const fromMs =
      req.from !== undefined && Number.isFinite(req.from)
        ? Math.floor(req.from * 1000)
        : Math.max(0, toMs - stepSec * Math.max(limit * 3, 60) * 1000);

    const data = await this.restGetJson<{
      results?: Array<{ t?: number; o?: number; h?: number; l?: number; c?: number; v?: number }>;
    }>(
      `/v2/aggs/ticker/${encodeURIComponent(ticker)}/range/${multiplier}/${timespan}/${fromMs}/${toMs}?adjusted=true&sort=asc&limit=${limit}`,
      req.credentials,
    );

    const rows = Array.isArray(data?.results) ? data.results : [];
    const bars: CanonicalBar[] = rows.map((r) => ({
      time: Math.floor(Number(r.t) / 1000),
      open: Number(r.o),
      high: Number(r.h),
      low: Number(r.l),
      close: Number(r.c),
      volume: Number(r.v ?? 0),
    }));

    return sanitizeAndSortBars(bars).slice(-limit);
  }

  async fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null> {
    const apiKey = this.resolveApiKey(credentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('polygon', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const ticker = this.resolvePolygonSymbol(symbol);
    const canonical = resolveSymbolFromProvider('polygon', ticker) ?? symbol.toUpperCase();
    const receivedAt = this.now();

    // Use stocks snapshot for standard US equities; previous-close/agg endpoint for C:/I: symbols
    if (!ticker.includes(':')) {
      const data = await this.restGetJson<{
        ticker?: {
          day?: { o?: number; h?: number; l?: number; c?: number; v?: number };
          prevDay?: { c?: number };
          lastTrade?: { p?: number; t?: number };
          lastQuote?: { p?: number; P?: number };
          todaysChange?: number;
          todaysChangePerc?: number;
          updated?: number;
        };
      }>(
        `/v2/snapshot/locale/us/markets/stocks/tickers/${encodeURIComponent(ticker)}`,
        credentials,
      );
      const t = data?.ticker;
      if (!t) return null;
      const price = Number(t.lastTrade?.p ?? t.day?.c ?? t.prevDay?.c);
      if (!Number.isFinite(price) || price <= 0) return null;
      const prevClose = Number(t.prevDay?.c);
      const change = Number.isFinite(t.todaysChange)
        ? t.todaysChange
        : Number.isFinite(prevClose) && prevClose > 0
          ? price - prevClose
          : undefined;
      const changePercent = Number.isFinite(t.todaysChangePerc)
        ? t.todaysChangePerc
        : change !== undefined && prevClose > 0
          ? (change / prevClose) * 100
          : undefined;

      return {
        symbol: canonical,
        price,
        ...(Number.isFinite(t.lastQuote?.p) && (t.lastQuote?.p ?? 0) > 0
          ? { bid: t.lastQuote!.p }
          : {}),
        ...(Number.isFinite(t.lastQuote?.P) && (t.lastQuote?.P ?? 0) > 0
          ? { ask: t.lastQuote!.P }
          : {}),
        ...(Number.isFinite(t.day?.o) && (t.day?.o ?? 0) > 0 ? { open: t.day!.o } : {}),
        ...(Number.isFinite(t.day?.h) && (t.day?.h ?? 0) > 0 ? { high: t.day!.h } : {}),
        ...(Number.isFinite(t.day?.l) && (t.day?.l ?? 0) > 0 ? { low: t.day!.l } : {}),
        ...(Number.isFinite(prevClose) && prevClose > 0 ? { prevClose } : {}),
        ...(change !== undefined ? { change } : {}),
        ...(changePercent !== undefined ? { changePercent } : {}),
        ...(Number.isFinite(t.day?.v) ? { volume: t.day!.v } : {}),
        timestamp: parseTimestampMs(t.lastTrade?.t ?? t.updated, receivedAt),
        receivedAt,
        provider: 'polygon',
        feedStatus: 'live',
      };
    }

    const prev = await this.restGetJson<{
      results?: Array<{ t?: number; o?: number; h?: number; l?: number; c?: number; v?: number }>;
    }>(`/v2/aggs/ticker/${encodeURIComponent(ticker)}/prev?adjusted=true`, credentials);
    const row = prev?.results?.[0];
    if (!row || !Number.isFinite(row.c) || (row.c ?? 0) <= 0) return null;

    return {
      symbol: canonical,
      price: row.c!,
      ...(Number.isFinite(row.o) && (row.o ?? 0) > 0 ? { open: row.o } : {}),
      ...(Number.isFinite(row.h) && (row.h ?? 0) > 0 ? { high: row.h } : {}),
      ...(Number.isFinite(row.l) && (row.l ?? 0) > 0 ? { low: row.l } : {}),
      ...(Number.isFinite(row.v) ? { volume: row.v } : {}),
      timestamp: parseTimestampMs(row.t, receivedAt),
      receivedAt,
      provider: 'polygon',
      feedStatus: 'live',
    };
  }
}

export function createEquitiesConnectors(options?: {
  alpaca?: AlpacaConnectorOptions;
  polygon?: PolygonConnectorOptions;
}): { alpaca: AlpacaConnector; polygon: PolygonConnector } {
  return {
    alpaca: new AlpacaConnector(options?.alpaca),
    polygon: new PolygonConnector(options?.polygon),
  };
}
