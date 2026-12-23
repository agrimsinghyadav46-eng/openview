import type {
  CanonicalBar,
  CanonicalTick,
  FeedProviderId,
  FeedStatus,
  MarketTimeframe,
  ProviderFeedHealth,
} from '../../../shared/marketDataTypes.js';
import {
  getInstrumentSpec,
  getProviderSymbol,
  normalizeSymbol,
  resolveSymbolFromProvider,
  TIMEFRAME_SECONDS,
} from '../catalog.js';
import { CircuitBreaker, computeBackoffMs } from '../circuitBreaker.js';
import {
  aggregateTo4hBars,
  type BaseConnectorOptions,
  type ConnectorCallbacks,
  type ConnectorHistoricalRequest,
  ConnectorUnavailableError,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_REST_TIMEOUT_MS,
  type FetchLike,
  fetchWithTimeout,
  ManagedWebSocketConnector,
  type MarketConnector,
  type ProviderCredentials,
  sanitizeAndSortBars,
  UNCONFIGURED_CREDENTIALS_ERROR,
  type WebSocketLike,
  WS_READY_STATE_OPEN,
} from './types.js';

export const TWELVEDATA_WS_URL = 'wss://ws.twelvedata.com/v1/quotes/price';
export const TWELVEDATA_REST_BASE_URL = 'https://api.twelvedata.com';

export const FINNHUB_WS_URL = 'wss://ws.finnhub.io';
export const FINNHUB_REST_BASE_URL = 'https://finnhub.io/api/v1';

export const OANDA_PRACTICE_REST_BASE_URL = 'https://api-fxpractice.oanda.com/v3';
export const OANDA_LIVE_REST_BASE_URL = 'https://api-fxtrade.oanda.com/v3';
export const OANDA_PRACTICE_STREAM_BASE_URL = 'https://stream-fxpractice.oanda.com/v3';
export const OANDA_LIVE_STREAM_BASE_URL = 'https://stream-fxtrade.oanda.com/v3';

const TWELVEDATA_INTERVAL_MAP: Record<MarketTimeframe, string> = {
  '1m': '1min',
  '5m': '5min',
  '15m': '15min',
  '1h': '1h',
  '4h': '4h',
  '1D': '1day',
  '1W': '1week',
  '1M': '1month',
};

const FINNHUB_RESOLUTION_MAP: Record<
  MarketTimeframe,
  { resolution: string; aggregate4h?: boolean }
> = {
  '1m': { resolution: '1' },
  '5m': { resolution: '5' },
  '15m': { resolution: '15' },
  '1h': { resolution: '60' },
  '4h': { resolution: '60', aggregate4h: true },
  '1D': { resolution: 'D' },
  '1W': { resolution: 'W' },
  '1M': { resolution: 'M' },
};

const OANDA_GRANULARITY_MAP: Record<MarketTimeframe, string> = {
  '1m': 'M1',
  '5m': 'M5',
  '15m': 'M15',
  '1h': 'H1',
  '4h': 'H4',
  '1D': 'D',
  '1W': 'W',
  '1M': 'M',
};

function parseTwelveDataTimeSec(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw !== 'string' || !raw.trim()) return NaN;
  const trimmed = raw.trim();
  // TwelveData formats UTC datetimes as "YYYY-MM-DD HH:MM:SS" or "YYYY-MM-DD"
  const iso = trimmed.includes('T')
    ? trimmed.endsWith('Z')
      ? trimmed
      : `${trimmed}Z`
    : trimmed.includes(' ')
      ? `${trimmed.replace(' ', 'T')}Z`
      : `${trimmed}T00:00:00Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : NaN;
}

// ============================================================================
// 1. TwelveData Connector (FX, Precious Metals, Equities & Indices WS + REST)
// ============================================================================

export interface TwelveDataConnectorOptions extends BaseConnectorOptions {
  apiKey?: string;
  wsUrl?: string;
  restBaseUrl?: string;
}

export class TwelveDataConnector extends ManagedWebSocketConnector {
  readonly provider: FeedProviderId = 'twelvedata';
  readonly assetClasses = ['forex', 'metals', 'indices', 'stocks'] as const;

  private readonly defaultApiKey?: string;
  private readonly wsUrl: string;
  private readonly restBaseUrl: string;

  constructor(options: TwelveDataConnectorOptions = {}) {
    super(options);
    this.defaultApiKey = options.apiKey;
    this.wsUrl = options.wsUrl ?? TWELVEDATA_WS_URL;
    this.restBaseUrl = (options.restBaseUrl ?? TWELVEDATA_REST_BASE_URL).replace(/\/+$/, '');
  }

  private resolveApiKey(override?: ProviderCredentials): string | null {
    const key = (
      override?.apiKey ??
      this.defaultApiKey ??
      process.env.TWELVEDATA_API_KEY ??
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
      return Boolean(spec?.providerSymbols.twelvedata);
    }
    return false;
  }

  private resolveTwelveDataSymbol(symbol: string): string {
    return getProviderSymbol(symbol, 'twelvedata') ?? symbol.trim().toUpperCase();
  }

  protected buildWsUrl(): string {
    const key = this.resolveApiKey() ?? '';
    const sep = this.wsUrl.includes('?') ? '&' : '?';
    return `${this.wsUrl}${sep}apikey=${encodeURIComponent(key)}`;
  }

  protected override sendHeartbeat(ws: WebSocketLike): void {
    if (ws.readyState === WS_READY_STATE_OPEN) {
      ws.send(JSON.stringify({ action: 'heartbeat' }));
    }
    super.sendHeartbeat(ws);
  }

  protected onSocketOpen(ws: WebSocketLike): void {
    this.markConnectedLive();
    if (this.subscribed.size > 0 && ws.readyState === WS_READY_STATE_OPEN) {
      this.onSubscriptionsAdded(Array.from(this.subscribed), ws);
    }
  }

  protected onSubscriptionsAdded(symbols: string[], ws: WebSocketLike): void {
    if (ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) return;
    const mapped = symbols.map((s) => this.resolveTwelveDataSymbol(s));
    ws.send(
      JSON.stringify({
        action: 'subscribe',
        params: { symbols: mapped.join(',') },
      }),
    );
  }

  protected onSubscriptionsRemoved(symbols: string[], ws: WebSocketLike): void {
    if (ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) return;
    const mapped = symbols.map((s) => this.resolveTwelveDataSymbol(s));
    ws.send(
      JSON.stringify({
        action: 'unsubscribe',
        params: { symbols: mapped.join(',') },
      }),
    );
  }

  protected onSocketMessage(payload: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const msg = parsed as Record<string, unknown>;

    if (msg.event === 'heartbeat') return;
    if (msg.status === 'error') {
      const errMsg = `TwelveData stream error: ${String(msg.message ?? 'unknown')}`;
      this.lastError = errMsg;
      this.circuitBreaker.recordFailure(errMsg);
      this.emitHealth();
      return;
    }

    if (msg.event === 'price' && typeof msg.symbol === 'string') {
      const price = Number(msg.price);
      if (!Number.isFinite(price) || price <= 0) return;
      const receivedAt = this.now();
      const canonical =
        resolveSymbolFromProvider('twelvedata', msg.symbol) ?? msg.symbol.toUpperCase();
      const bid = Number(msg.bid);
      const ask = Number(msg.ask);
      const volume = Number(msg.day_volume);
      const tsNum = Number(msg.timestamp);
      const timestamp = Number.isFinite(tsNum)
        ? tsNum > 1e12
          ? tsNum
          : tsNum * 1000
        : receivedAt;

      this.emitTick({
        symbol: canonical,
        price,
        ...(Number.isFinite(bid) && bid > 0 ? { bid } : {}),
        ...(Number.isFinite(ask) && ask > 0 ? { ask } : {}),
        ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
        timestamp,
        receivedAt,
        provider: 'twelvedata',
        feedStatus: 'live',
      });
    }
  }

  private async restGetJson<T>(
    pathAndQuery: string,
    overrideCredentials?: ProviderCredentials,
  ): Promise<T> {
    const apiKey = this.resolveApiKey(overrideCredentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('twelvedata', UNCONFIGURED_CREDENTIALS_ERROR, false);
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
            Authorization: `apikey ${apiKey}`,
          },
        },
        this.restTimeoutMs,
      );
      if (!res.ok) {
        throw new Error(`TwelveData REST HTTP ${res.status}`);
      }
      const json = (await res.json()) as Record<string, unknown>;
      if (json && json.status === 'error') {
        throw new Error(`TwelveData API error: ${String(json.message ?? 'unknown')}`);
      }
      return json as T;
    });
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const apiKey = this.resolveApiKey(req.credentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('twelvedata', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const symbol = this.resolveTwelveDataSymbol(req.symbol);
    const interval = TWELVEDATA_INTERVAL_MAP[req.timeframe];
    const outputsize = Math.max(1, Math.min(5_000, Math.floor(req.limit ?? 500)));

    const params = new URLSearchParams({
      symbol,
      interval,
      outputsize: String(outputsize),
      timezone: 'UTC',
      order: 'ASC',
    });

    if (req.from !== undefined && Number.isFinite(req.from)) {
      params.set('start_date', new Date(req.from * 1000).toISOString().slice(0, 19).replace('T', ' '));
    }
    const endSec =
      req.before !== undefined && Number.isFinite(req.before)
        ? Math.floor(req.before) - 1
        : req.to !== undefined && Number.isFinite(req.to)
          ? Math.floor(req.to)
          : undefined;
    if (endSec !== undefined) {
      params.set('end_date', new Date(endSec * 1000).toISOString().slice(0, 19).replace('T', ' '));
    }

    const data = await this.restGetJson<{
      values?: Array<{
        datetime?: string;
        open?: string;
        high?: string;
        low?: string;
        close?: string;
        volume?: string;
      }>;
    }>(`/time_series?${params.toString()}`, req.credentials);

    const rows = Array.isArray(data?.values) ? data.values : [];
    const bars: CanonicalBar[] = rows.map((row) => ({
      time: parseTwelveDataTimeSec(row.datetime),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume ?? 0),
    }));

    return sanitizeAndSortBars(bars).slice(-outputsize);
  }

  async fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null> {
    const apiKey = this.resolveApiKey(credentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('twelvedata', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }
    const tdSymbol = this.resolveTwelveDataSymbol(symbol);
    const data = await this.restGetJson<Record<string, unknown>>(
      `/quote?symbol=${encodeURIComponent(tdSymbol)}`,
      credentials,
    );

    const price = Number(data.close ?? data.price);
    if (!Number.isFinite(price) || price <= 0) return null;

    const receivedAt = this.now();
    const canonical = resolveSymbolFromProvider('twelvedata', tdSymbol) ?? symbol.toUpperCase();
    const open = Number(data.open);
    const high = Number(data.high);
    const low = Number(data.low);
    const prevClose = Number(data.previous_close);
    const change = Number(data.change);
    const changePercent = Number(data.percent_change);
    const volume = Number(data.volume);
    const tsSec = Number(data.timestamp);
    const timestamp = Number.isFinite(tsSec)
      ? tsSec > 1e12
        ? tsSec
        : tsSec * 1000
      : receivedAt;

    return {
      symbol: canonical,
      price,
      ...(Number.isFinite(open) && open > 0 ? { open } : {}),
      ...(Number.isFinite(high) && high > 0 ? { high } : {}),
      ...(Number.isFinite(low) && low > 0 ? { low } : {}),
      ...(Number.isFinite(prevClose) && prevClose > 0 ? { prevClose } : {}),
      ...(Number.isFinite(change) ? { change } : {}),
      ...(Number.isFinite(changePercent) ? { changePercent } : {}),
      ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
      timestamp,
      receivedAt,
      provider: 'twelvedata',
      feedStatus: 'live',
    };
  }
}

// ============================================================================
// 2. Finnhub Connector (FX, Metals, Stocks & Indices WS + REST)
// ============================================================================

export interface FinnhubConnectorOptions extends BaseConnectorOptions {
  apiKey?: string;
  wsUrl?: string;
  restBaseUrl?: string;
}

export class FinnhubConnector extends ManagedWebSocketConnector {
  readonly provider: FeedProviderId = 'finnhub';
  readonly assetClasses = ['forex', 'metals', 'stocks', 'indices'] as const;

  private readonly defaultApiKey?: string;
  private readonly wsUrl: string;
  private readonly restBaseUrl: string;

  constructor(options: FinnhubConnectorOptions = {}) {
    super(options);
    this.defaultApiKey = options.apiKey;
    this.wsUrl = options.wsUrl ?? FINNHUB_WS_URL;
    this.restBaseUrl = (options.restBaseUrl ?? FINNHUB_REST_BASE_URL).replace(/\/+$/, '');
  }

  private resolveApiKey(override?: ProviderCredentials): string | null {
    const key = (
      override?.apiKey ??
      this.defaultApiKey ??
      process.env.FINNHUB_API_KEY ??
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
      return Boolean(spec?.providerSymbols.finnhub);
    }
    return false;
  }

  private resolveFinnhubSymbol(symbol: string): string {
    return getProviderSymbol(symbol, 'finnhub') ?? symbol.trim().toUpperCase();
  }

  protected buildWsUrl(): string {
    const key = this.resolveApiKey() ?? '';
    const sep = this.wsUrl.includes('?') ? '&' : '?';
    return `${this.wsUrl}${sep}token=${encodeURIComponent(key)}`;
  }

  protected onSocketOpen(ws: WebSocketLike): void {
    this.markConnectedLive();
    if (this.subscribed.size > 0 && ws.readyState === WS_READY_STATE_OPEN) {
      this.onSubscriptionsAdded(Array.from(this.subscribed), ws);
    }
  }

  protected onSubscriptionsAdded(symbols: string[], ws: WebSocketLike): void {
    if (ws.readyState !== WS_READY_STATE_OPEN) return;
    for (const sym of symbols) {
      const mapped = this.resolveFinnhubSymbol(sym);
      ws.send(JSON.stringify({ type: 'subscribe', symbol: mapped }));
    }
  }

  protected onSubscriptionsRemoved(symbols: string[], ws: WebSocketLike): void {
    if (ws.readyState !== WS_READY_STATE_OPEN) return;
    for (const sym of symbols) {
      const mapped = this.resolveFinnhubSymbol(sym);
      ws.send(JSON.stringify({ type: 'unsubscribe', symbol: mapped }));
    }
  }

  protected onSocketMessage(payload: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const msg = parsed as {
      type?: string;
      data?: Array<{ s?: string; p?: number; t?: number; v?: number }>;
    };

    if (msg.type === 'ping') return;
    if (msg.type !== 'trade' || !Array.isArray(msg.data)) return;

    const receivedAt = this.now();
    for (const trade of msg.data) {
      if (!trade || typeof trade.s !== 'string') continue;
      const price = Number(trade.p);
      if (!Number.isFinite(price) || price <= 0) continue;
      const canonical =
        resolveSymbolFromProvider('finnhub', trade.s) ?? trade.s.toUpperCase();
      const volume = Number(trade.v);
      const ts = Number(trade.t);
      this.emitTick({
        symbol: canonical,
        price,
        ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
        timestamp: Number.isFinite(ts) ? ts : receivedAt,
        receivedAt,
        provider: 'finnhub',
        feedStatus: 'live',
      });
    }
  }

  private async restGetJson<T>(
    pathAndQuery: string,
    overrideCredentials?: ProviderCredentials,
  ): Promise<T> {
    const apiKey = this.resolveApiKey(overrideCredentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('finnhub', UNCONFIGURED_CREDENTIALS_ERROR, false);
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
            'X-Finnhub-Token': apiKey,
          },
        },
        this.restTimeoutMs,
      );
      if (!res.ok) {
        throw new Error(`Finnhub REST HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    });
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const apiKey = this.resolveApiKey(req.credentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('finnhub', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const finnhubSymbol = this.resolveFinnhubSymbol(req.symbol);
    const spec = getInstrumentSpec(req.symbol);
    const { resolution, aggregate4h } = FINNHUB_RESOLUTION_MAP[req.timeframe];
    const limit = Math.max(1, Math.min(5_000, Math.floor(req.limit ?? 500)));
    const stepSec = TIMEFRAME_SECONDS[req.timeframe];

    const toSec =
      req.before !== undefined && Number.isFinite(req.before)
        ? Math.floor(req.before) - 1
        : req.to !== undefined && Number.isFinite(req.to)
          ? Math.floor(req.to)
          : Math.floor(this.now() / 1000);
    const fromSec =
      req.from !== undefined && Number.isFinite(req.from)
        ? Math.floor(req.from)
        : Math.max(0, toSec - stepSec * Math.max(limit * 2, 60));

    const endpoint =
      spec?.assetClass === 'forex' || spec?.assetClass === 'metals'
        ? '/forex/candle'
        : '/stock/candle';

    const params = new URLSearchParams({
      symbol: finnhubSymbol,
      resolution,
      from: String(fromSec),
      to: String(toSec),
    });

    const data = await this.restGetJson<{
      s?: string;
      t?: number[];
      o?: number[];
      h?: number[];
      l?: number[];
      c?: number[];
      v?: number[];
    }>(`${endpoint}?${params.toString()}`, req.credentials);

    if (data?.s !== 'ok' || !Array.isArray(data.t)) {
      return [];
    }

    const rawBars: CanonicalBar[] = [];
    for (let i = 0; i < data.t.length; i += 1) {
      rawBars.push({
        time: Number(data.t[i]),
        open: Number(data.o?.[i]),
        high: Number(data.h?.[i]),
        low: Number(data.l?.[i]),
        close: Number(data.c?.[i]),
        volume: Number(data.v?.[i] ?? 0),
      });
    }

    const cleaned = aggregate4h ? aggregateTo4hBars(rawBars) : sanitizeAndSortBars(rawBars);
    return cleaned.slice(-limit);
  }

  async fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null> {
    const apiKey = this.resolveApiKey(credentials);
    if (!apiKey) {
      throw new ConnectorUnavailableError('finnhub', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const finnhubSymbol = this.resolveFinnhubSymbol(symbol);
    const data = await this.restGetJson<{
      c?: number;
      d?: number;
      dp?: number;
      h?: number;
      l?: number;
      o?: number;
      pc?: number;
      t?: number;
    }>(`/quote?symbol=${encodeURIComponent(finnhubSymbol)}`, credentials);

    const price = Number(data?.c);
    if (!Number.isFinite(price) || price <= 0) return null;

    const receivedAt = this.now();
    const canonical = resolveSymbolFromProvider('finnhub', finnhubSymbol) ?? symbol.toUpperCase();
    const tsSec = Number(data.t);
    const timestamp = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : receivedAt;

    return {
      symbol: canonical,
      price,
      ...(Number.isFinite(data.o) && (data.o ?? 0) > 0 ? { open: data.o } : {}),
      ...(Number.isFinite(data.h) && (data.h ?? 0) > 0 ? { high: data.h } : {}),
      ...(Number.isFinite(data.l) && (data.l ?? 0) > 0 ? { low: data.l } : {}),
      ...(Number.isFinite(data.pc) && (data.pc ?? 0) > 0 ? { prevClose: data.pc } : {}),
      ...(Number.isFinite(data.d) ? { change: data.d } : {}),
      ...(Number.isFinite(data.dp) ? { changePercent: data.dp } : {}),
      timestamp,
      receivedAt,
      provider: 'finnhub',
      feedStatus: 'live',
    };
  }
}

// ============================================================================
// 3. OANDA v20 Connector (FX, Precious Metals & CFDs HTTP Streaming + REST)
// ============================================================================

export interface OandaConnectorOptions {
  apiKey?: string;
  accountId?: string;
  paper?: boolean;
  restBaseUrl?: string;
  streamBaseUrl?: string;
  fetchFn?: FetchLike;
  callbacks?: ConnectorCallbacks;
  circuitBreaker?: CircuitBreaker;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  restTimeoutMs?: number;
  now?: () => number;
  rng?: () => number;
}

export class OandaConnector implements MarketConnector {
  readonly provider: FeedProviderId = 'oanda';
  readonly assetClasses = ['forex', 'metals', 'indices'] as const;

  private readonly defaultApiKey?: string;
  private readonly defaultAccountId?: string;
  private readonly defaultPaper: boolean;
  private readonly restBaseUrlOverride?: string;
  private readonly streamBaseUrlOverride?: string;
  private readonly fetchFn: FetchLike;
  private readonly callbacks: ConnectorCallbacks;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly restTimeoutMs: number;
  private readonly now: () => number;
  private readonly rng: () => number;

  private readonly subscribed = new Set<string>();
  private running = false;
  private connected = false;
  private status: FeedStatus = 'unavailable';
  private lastTickAt: number | null = null;
  private lastError: string | null = null;
  private reconnectAttempts = 0;
  private streamAbort: AbortController | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options: OandaConnectorOptions = {}) {
    this.defaultApiKey = options.apiKey;
    this.defaultAccountId = options.accountId;
    this.defaultPaper =
      options.paper ?? process.env.OANDA_ENVIRONMENT?.trim().toLowerCase() !== 'live';
    this.restBaseUrlOverride = options.restBaseUrl;
    this.streamBaseUrlOverride = options.streamBaseUrl;
    this.fetchFn = options.fetchFn ?? fetch;
    this.callbacks = options.callbacks ?? {};
    this.now = options.now ?? (() => Date.now());
    this.rng = options.rng ?? Math.random;
    this.reconnectBaseMs = Math.max(5, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.restTimeoutMs = Math.max(500, options.restTimeoutMs ?? DEFAULT_REST_TIMEOUT_MS);
    this.circuitBreaker = options.circuitBreaker ?? new CircuitBreaker({ now: this.now });
  }

  private resolveCredentials(override?: ProviderCredentials): {
    apiKey: string;
    accountId?: string;
    restBaseUrl: string;
    streamBaseUrl: string;
  } | null {
    const apiKey = (
      override?.apiKey ??
      this.defaultApiKey ??
      process.env.OANDA_API_KEY ??
      ''
    ).trim();
    if (!apiKey) return null;

    const accountId = (
      override?.accountId ??
      this.defaultAccountId ??
      process.env.OANDA_ACCOUNT_ID ??
      ''
    ).trim();
    const paper = override?.paper ?? this.defaultPaper;

    const restBaseUrl = (
      override?.baseUrl ??
      this.restBaseUrlOverride ??
      (paper ? OANDA_PRACTICE_REST_BASE_URL : OANDA_LIVE_REST_BASE_URL)
    ).replace(/\/+$/, '');
    const streamBaseUrl = (
      this.streamBaseUrlOverride ??
      (paper ? OANDA_PRACTICE_STREAM_BASE_URL : OANDA_LIVE_STREAM_BASE_URL)
    ).replace(/\/+$/, '');

    return {
      apiKey,
      accountId: accountId || undefined,
      restBaseUrl,
      streamBaseUrl,
    };
  }

  isConfigured(overrideCredentials?: ProviderCredentials): boolean {
    return this.resolveCredentials(overrideCredentials) !== null;
  }

  supportsSymbol(symbol: string): boolean {
    const canonical = normalizeSymbol(symbol);
    if (canonical) {
      const spec = getInstrumentSpec(canonical);
      return Boolean(spec?.providerSymbols.oanda);
    }
    return false;
  }

  private resolveOandaInstrument(symbol: string): string {
    return getProviderSymbol(symbol, 'oanda') ?? symbol.trim().toUpperCase();
  }

  getHealth(): ProviderFeedHealth {
    const configured = this.isConfigured();
    const circuitState = this.circuitBreaker.getState();
    return {
      provider: 'oanda',
      assetClasses: [...this.assetClasses],
      configured,
      connected: configured && this.connected,
      status: !configured
        ? 'unavailable'
        : circuitState === 'open'
          ? 'unavailable'
          : this.status,
      circuitState,
      lastTickAt: this.lastTickAt,
      lastError: !configured
        ? UNCONFIGURED_CREDENTIALS_ERROR
        : (this.lastError ?? this.circuitBreaker.getSnapshot().lastError),
      reconnectAttempts: this.reconnectAttempts,
      subscribedSymbols: this.subscribed.size,
    };
  }

  private emitHealth(): void {
    try {
      this.callbacks.onHealthChange?.(this.getHealth());
    } catch {
      // Isolate observer failures
    }
  }

  async start(): Promise<void> {
    const creds = this.resolveCredentials();
    if (!creds) {
      this.running = false;
      this.connected = false;
      this.status = 'unavailable';
      this.lastError = UNCONFIGURED_CREDENTIALS_ERROR;
      this.emitHealth();
      return;
    }

    if (this.running) return;
    this.running = true;

    // OANDA pricing stream requires an accountId; if absent, connector stays ready for REST queries.
    if (!creds.accountId) {
      this.connected = true;
      this.status = 'live';
      this.lastError = null;
      this.emitHealth();
      return;
    }

    this.status = 'reconnecting';
    this.emitHealth();
    void this.openPricingStream();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    this.connected = false;
    this.status = 'unavailable';
    this.emitHealth();
  }

  subscribe(symbols: readonly string[]): void {
    let changed = false;
    for (const raw of symbols) {
      const sym = raw.trim().toUpperCase();
      if (!sym || !this.supportsSymbol(sym)) continue;
      if (!this.subscribed.has(sym)) {
        this.subscribed.add(sym);
        changed = true;
      }
    }
    if (changed && this.running && this.resolveCredentials()?.accountId) {
      this.streamAbort?.abort();
    }
  }

  unsubscribe(symbols: readonly string[]): void {
    let changed = false;
    for (const raw of symbols) {
      if (this.subscribed.delete(raw.trim().toUpperCase())) {
        changed = true;
      }
    }
    if (changed && this.running && this.resolveCredentials()?.accountId) {
      this.streamAbort?.abort();
    }
  }

  private async openPricingStream(): Promise<void> {
    if (!this.running) return;
    const creds = this.resolveCredentials();
    if (!creds || !creds.accountId) return;

    const instruments = Array.from(this.subscribed).map((s) => this.resolveOandaInstrument(s));
    if (instruments.length === 0) {
      this.connected = true;
      this.status = 'live';
      this.emitHealth();
      return;
    }

    if (!this.circuitBreaker.canExecute()) {
      const snap = this.circuitBreaker.getSnapshot();
      this.connected = false;
      this.status = 'unavailable';
      this.lastError = snap.lastError ?? 'Circuit breaker open';
      this.emitHealth();
      this.scheduleReconnect(
        Math.max(
          this.reconnectBaseMs,
          snap.nextAttemptAt !== null ? snap.nextAttemptAt - this.now() : this.reconnectBaseMs,
        ),
      );
      return;
    }

    const controller = new AbortController();
    this.streamAbort = controller;

    try {
      const url = `${creds.streamBaseUrl}/accounts/${encodeURIComponent(
        creds.accountId,
      )}/pricing/stream?instruments=${encodeURIComponent(instruments.join(','))}`;

      const res = await this.fetchFn(url, {
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`OANDA pricing stream HTTP ${res.status}`);
      }

      this.connected = true;
      this.reconnectAttempts = 0;
      this.lastError = null;
      this.status = 'live';
      this.circuitBreaker.recordSuccess();
      this.emitHealth();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (this.running) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (line) {
            this.handleStreamLine(line);
          }
          nlIdx = buffer.indexOf('\n');
        }
      }

      if (this.running) {
        throw new Error('OANDA pricing stream ended unexpectedly');
      }
    } catch (err) {
      if (!this.running) return;
      if (controller.signal.aborted) {
        // Subscription update triggered deliberate reconnect
        void this.openPricingStream();
        return;
      }
      this.connected = false;
      this.circuitBreaker.recordFailure(err);
      this.lastError = err instanceof Error ? err.message : String(err);
      const delay = computeBackoffMs(
        this.reconnectAttempts,
        this.reconnectBaseMs,
        this.reconnectMaxMs,
        0.25,
        this.rng,
      );
      this.reconnectAttempts += 1;
      const snap = this.circuitBreaker.getSnapshot();
      this.status = snap.state === 'open' ? 'unavailable' : 'reconnecting';
      this.emitHealth();
      this.scheduleReconnect(delay);
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.running) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openPricingStream();
    }, Math.max(1, Math.round(delayMs)));
    this.reconnectTimer.unref?.();
  }

  private handleStreamLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const msg = parsed as {
      type?: string;
      instrument?: string;
      time?: string;
      bids?: Array<{ price?: string }>;
      asks?: Array<{ price?: string }>;
    };

    if (msg.type !== 'PRICE' || !msg.instrument) return;
    const bid = Number(msg.bids?.[0]?.price);
    const ask = Number(msg.asks?.[0]?.price);
    const mid =
      Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0
        ? (bid + ask) / 2
        : Number.isFinite(bid) && bid > 0
          ? bid
          : Number.isFinite(ask) && ask > 0
            ? ask
            : NaN;
    if (!Number.isFinite(mid) || mid <= 0) return;

    const receivedAt = this.now();
    const canonical =
      resolveSymbolFromProvider('oanda', msg.instrument) ?? msg.instrument.toUpperCase();
    const parsedTime = msg.time ? Date.parse(msg.time) : NaN;
    const tick: CanonicalTick = {
      symbol: canonical,
      price: mid,
      ...(Number.isFinite(bid) && bid > 0 ? { bid } : {}),
      ...(Number.isFinite(ask) && ask > 0 ? { ask } : {}),
      timestamp: Number.isFinite(parsedTime) ? parsedTime : receivedAt,
      receivedAt,
      provider: 'oanda',
      feedStatus: 'live',
    };
    this.lastTickAt = receivedAt;
    this.callbacks.onTick?.(tick);
  }

  private async restGetJson<T>(
    pathAndQuery: string,
    overrideCredentials?: ProviderCredentials,
  ): Promise<T> {
    const creds = this.resolveCredentials(overrideCredentials);
    if (!creds) {
      throw new ConnectorUnavailableError('oanda', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    return this.circuitBreaker.execute(async () => {
      const url = `${creds.restBaseUrl}${pathAndQuery}`;
      const res = await fetchWithTimeout(
        this.fetchFn,
        url,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${creds.apiKey}`,
          },
        },
        this.restTimeoutMs,
      );
      if (!res.ok) {
        throw new Error(`OANDA REST HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    });
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const creds = this.resolveCredentials(req.credentials);
    if (!creds) {
      throw new ConnectorUnavailableError('oanda', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const instrument = this.resolveOandaInstrument(req.symbol);
    const granularity = OANDA_GRANULARITY_MAP[req.timeframe];
    const limit = Math.max(1, Math.min(5_000, Math.floor(req.limit ?? 500)));

    const params = new URLSearchParams({
      granularity,
      price: 'M',
    });

    if (req.from !== undefined && Number.isFinite(req.from)) {
      params.set('from', new Date(req.from * 1000).toISOString());
      if (req.to !== undefined && Number.isFinite(req.to)) {
        params.set('to', new Date(req.to * 1000).toISOString());
      } else if (req.before !== undefined && Number.isFinite(req.before)) {
        params.set('to', new Date((req.before - 1) * 1000).toISOString());
      } else {
        params.set('count', String(limit));
      }
    } else if (req.before !== undefined && Number.isFinite(req.before)) {
      params.set('to', new Date((req.before - 1) * 1000).toISOString());
      params.set('count', String(limit));
    } else if (req.to !== undefined && Number.isFinite(req.to)) {
      params.set('to', new Date(req.to * 1000).toISOString());
      params.set('count', String(limit));
    } else {
      params.set('count', String(limit));
    }

    const data = await this.restGetJson<{
      candles?: Array<{
        time?: string;
        volume?: number;
        mid?: { o?: string; h?: string; l?: string; c?: string };
      }>;
    }>(`/instruments/${encodeURIComponent(instrument)}/candles?${params.toString()}`, req.credentials);

    const rows = Array.isArray(data?.candles) ? data.candles : [];
    const bars: CanonicalBar[] = [];
    for (const c of rows) {
      const tsMs = c.time ? Date.parse(c.time) : NaN;
      if (!Number.isFinite(tsMs) || !c.mid) continue;
      bars.push({
        time: Math.floor(tsMs / 1000),
        open: Number(c.mid.o),
        high: Number(c.mid.h),
        low: Number(c.mid.l),
        close: Number(c.mid.c),
        volume: Number(c.volume ?? 0),
      });
    }

    return sanitizeAndSortBars(bars).slice(-limit);
  }

  async fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null> {
    const creds = this.resolveCredentials(credentials);
    if (!creds) {
      throw new ConnectorUnavailableError('oanda', UNCONFIGURED_CREDENTIALS_ERROR, false);
    }

    const instrument = this.resolveOandaInstrument(symbol);
    const canonical = resolveSymbolFromProvider('oanda', instrument) ?? symbol.toUpperCase();
    const receivedAt = this.now();

    if (creds.accountId) {
      const data = await this.restGetJson<{
        prices?: Array<{
          instrument?: string;
          time?: string;
          bids?: Array<{ price?: string }>;
          asks?: Array<{ price?: string }>;
        }>;
      }>(
        `/accounts/${encodeURIComponent(creds.accountId)}/pricing?instruments=${encodeURIComponent(
          instrument,
        )}`,
        credentials,
      );
      const quote = data?.prices?.[0];
      if (!quote) return null;
      const bid = Number(quote.bids?.[0]?.price);
      const ask = Number(quote.asks?.[0]?.price);
      const mid =
        Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0
          ? (bid + ask) / 2
          : NaN;
      if (!Number.isFinite(mid) || mid <= 0) return null;
      const ts = quote.time ? Date.parse(quote.time) : NaN;
      return {
        symbol: canonical,
        price: mid,
        bid,
        ask,
        timestamp: Number.isFinite(ts) ? ts : receivedAt,
        receivedAt,
        provider: 'oanda',
        feedStatus: 'live',
      };
    }

    // Fallback to latest 1m candle when accountId isn't set
    const bars = await this.fetchHistoricalBars({
      symbol: canonical,
      timeframe: '1m',
      limit: 2,
      credentials,
    });
    const latest = bars[bars.length - 1];
    if (!latest) return null;

    return {
      symbol: canonical,
      price: latest.close,
      open: latest.open,
      high: latest.high,
      low: latest.low,
      volume: latest.volume,
      timestamp: latest.time * 1000,
      receivedAt,
      provider: 'oanda',
      feedStatus: 'live',
    };
  }
}

export function createFxMetalsConnectors(options?: {
  twelvedata?: TwelveDataConnectorOptions;
  finnhub?: FinnhubConnectorOptions;
  oanda?: OandaConnectorOptions;
}): {
  twelvedata: TwelveDataConnector;
  finnhub: FinnhubConnector;
  oanda: OandaConnector;
} {
  return {
    twelvedata: new TwelveDataConnector(options?.twelvedata),
    finnhub: new FinnhubConnector(options?.finnhub),
    oanda: new OandaConnector(options?.oanda),
  };
}
