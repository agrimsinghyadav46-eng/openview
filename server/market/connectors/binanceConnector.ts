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
} from '../catalog.js';
import {
  type BaseConnectorOptions,
  type ConnectorHistoricalRequest,
  fetchWithTimeout,
  ManagedWebSocketConnector,
  type ProviderCredentials,
  sanitizeAndSortBars,
  type WebSocketLike,
  WS_READY_STATE_OPEN,
} from './types.js';

export const BINANCE_WS_URL = 'wss://stream.binance.com:9443/stream';
export const BINANCE_REST_BASE_URL = 'https://api.binance.com';
export const BINANCE_FALLBACK_REST_BASE_URL = 'https://data-api.binance.vision';
export const BINANCE_FALLBACK_WS_URL = 'wss://data-stream.binance.vision/stream';
/** How long a host that worked (or the mirror after a failure) is tried first. */
export const BINANCE_HOST_MEMORY_MS = 10 * 60_000;

const BINANCE_INTERVAL_MAP: Record<MarketTimeframe, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1h',
  '4h': '4h',
  '1D': '1d',
  '1W': '1w',
  '1M': '1M',
};

export interface BinanceConnectorOptions extends BaseConnectorOptions {
  wsUrl?: string;
  fallbackWsUrl?: string;
  restBaseUrl?: string;
  fallbackRestBaseUrl?: string;
  hostMemoryMs?: number;
}

interface Binance24hrTickerPayload {
  e?: string;
  E?: number;
  s?: string;
  p?: string;
  P?: string;
  c?: string;
  o?: string;
  h?: string;
  l?: string;
  v?: string;
  b?: string;
  a?: string;
  q?: string;
}

interface BinanceRest24hrTicker {
  symbol?: string;
  lastPrice?: string;
  bidPrice?: string;
  askPrice?: string;
  openPrice?: string;
  highPrice?: string;
  lowPrice?: string;
  prevClosePrice?: string;
  priceChange?: string;
  priceChangePercent?: string;
  volume?: string;
  closeTime?: number;
}

class BinanceClientError extends Error {}

function isCryptoPairSymbol(symbol: string): boolean {
  return /^[A-Z0-9]{2,12}(?:USDT|USDC|BUSD|FDUSD|BTC|ETH)$/.test(symbol);
}

function toFiniteNumber(value: unknown): number | undefined {
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

/**
 * Public zero-API-key Binance Spot WebSocket + REST market data connector.
 * Streams real-time 24hr ticker updates over `wss://stream.binance.com:9443/stream`
 * and serves historical OHLCV (`/api/v3/klines`) and snapshots (`/api/v3/ticker/24hr`).
 */
export class BinanceConnector extends ManagedWebSocketConnector {
  readonly provider: FeedProviderId = 'binance';
  readonly assetClasses = ['crypto'] as const;

  private readonly wsUrl: string;
  private readonly restBaseUrl: string;
  private readonly fallbackRestBaseUrl: string;
  private readonly fallbackWsUrl: string;
  private readonly hostMemoryMs: number;
  private nextRequestId = 1;
  /** 0 = primary, 1 = mirror; preferred REST host and when that preference expires. */
  private restPreferred = 0;
  private restPreferredUntil = 0;
  private wsHostIndex = 0;
  private wsHostSince = 0;
  private wsOpened = false;

  constructor(options: BinanceConnectorOptions = {}) {
    super(options);
    this.wsUrl = options.wsUrl ?? BINANCE_WS_URL;
    this.fallbackWsUrl = options.fallbackWsUrl ?? (options.wsUrl ? '' : BINANCE_FALLBACK_WS_URL);
    this.hostMemoryMs = options.hostMemoryMs ?? BINANCE_HOST_MEMORY_MS;
    this.restBaseUrl = (options.restBaseUrl ?? BINANCE_REST_BASE_URL).replace(/\/+$/, '');
    this.fallbackRestBaseUrl = (
      options.fallbackRestBaseUrl ?? BINANCE_FALLBACK_REST_BASE_URL
    ).replace(/\/+$/, '');
  }

  /** Binance public market data requires zero API keys. */
  isConfigured(_overrideCredentials?: ProviderCredentials): boolean {
    return true;
  }

  supportsSymbol(symbol: string): boolean {
    const canonical = normalizeSymbol(symbol);
    if (canonical) {
      const spec = getInstrumentSpec(canonical);
      return Boolean(spec?.providerSymbols.binance);
    }
    return isCryptoPairSymbol(symbol.trim().toUpperCase());
  }

  private resolveBinanceSymbol(symbol: string): string {
    const mapped = getProviderSymbol(symbol, 'binance');
    if (mapped) return mapped;
    return symbol.trim().toUpperCase().replace(/[/_\-\s]/g, '');
  }

  protected buildWsOptions(): Record<string, unknown> | undefined {
    return { handshakeTimeout: this.restTimeoutMs };
  }

  /** A socket that never opened switches host; one that opened stays until the memory expires. */
  protected handleSocketFailure(ws: WebSocketLike, err: unknown): void {
    if (this.socket === ws && this.fallbackWsUrl) {
      const now = this.now();
      if (!this.wsOpened) {
        this.wsHostIndex = this.wsHostIndex === 0 ? 1 : 0;
        this.wsHostSince = now;
      } else if (this.wsHostIndex === 1 && now - this.wsHostSince > this.hostMemoryMs) {
        this.wsHostIndex = 0;
      }
    }
    this.wsOpened = false;
    super.handleSocketFailure(ws, err);
  }

  protected buildWsUrl(): string {
    const base = this.wsHostIndex === 1 && this.fallbackWsUrl ? this.fallbackWsUrl : this.wsUrl;
    if (this.subscribed.size === 0) {
      return base;
    }
    const streams = Array.from(this.subscribed)
      .map((sym) => `${this.resolveBinanceSymbol(sym).toLowerCase()}@ticker`)
      .join('/');
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}streams=${streams}`;
  }

  protected onSocketOpen(ws: WebSocketLike): void {
    this.wsOpened = true;
    if (this.wsHostIndex === 1) this.wsHostSince = this.now();
    this.markConnectedLive();
    if (this.subscribed.size > 0 && ws.readyState === WS_READY_STATE_OPEN) {
      this.sendSubscribeCommand(ws, Array.from(this.subscribed));
    }
  }

  protected onSubscriptionsAdded(symbols: string[], ws: WebSocketLike): void {
    if (ws.readyState === WS_READY_STATE_OPEN) {
      this.sendSubscribeCommand(ws, symbols);
    }
  }

  protected onSubscriptionsRemoved(symbols: string[], ws: WebSocketLike): void {
    if (ws.readyState !== WS_READY_STATE_OPEN || symbols.length === 0) return;
    const params = symbols.map((sym) => `${this.resolveBinanceSymbol(sym).toLowerCase()}@ticker`);
    ws.send(
      JSON.stringify({
        method: 'UNSUBSCRIBE',
        params,
        id: this.nextRequestId++,
      }),
    );
  }

  private sendSubscribeCommand(ws: WebSocketLike, symbols: string[]): void {
    if (symbols.length === 0) return;
    const params = symbols.map((sym) => `${this.resolveBinanceSymbol(sym).toLowerCase()}@ticker`);
    ws.send(
      JSON.stringify({
        method: 'SUBSCRIBE',
        params,
        id: this.nextRequestId++,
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
    const obj = parsed as Record<string, unknown>;

    // Unwrap combined stream envelope `{ stream: "btcusdt@ticker", data: {...} }`
    const data =
      obj.data && typeof obj.data === 'object'
        ? (obj.data as Binance24hrTickerPayload)
        : (obj as Binance24hrTickerPayload);

    const tick = this.normalizeWsPayload(data);
    if (tick) {
      this.emitTick(tick);
    }
  }

  private normalizeWsPayload(data: Binance24hrTickerPayload): CanonicalTick | null {
    if (!data || typeof data.s !== 'string' || !data.s) return null;

    const eventType = data.e;
    const receivedAt = this.now();
    const symbol = resolveSymbolFromProvider('binance', data.s) ?? data.s.toUpperCase();

    if (eventType === '24hrTicker' || eventType === '24hrMiniTicker' || data.c !== undefined) {
      const price = toFiniteNumber(data.c);
      if (price === undefined || price <= 0) return null;

      const open = toFiniteNumber(data.o);
      const high = toFiniteNumber(data.h);
      const low = toFiniteNumber(data.l);
      const bid = toFiniteNumber(data.b);
      const ask = toFiniteNumber(data.a);
      const volume = toFiniteNumber(data.v);
      const change = toFiniteNumber(data.p);
      const changePercent = toFiniteNumber(data.P);
      const prevClose =
        open !== undefined
          ? open
          : change !== undefined && price - change > 0
            ? price - change
            : undefined;
      const timestamp = toFiniteNumber(data.E) ?? receivedAt;

      return {
        symbol,
        price,
        ...(bid !== undefined && bid > 0 ? { bid } : {}),
        ...(ask !== undefined && ask > 0 ? { ask } : {}),
        ...(open !== undefined && open > 0 ? { open } : {}),
        ...(high !== undefined && high > 0 ? { high } : {}),
        ...(low !== undefined && low > 0 ? { low } : {}),
        ...(prevClose !== undefined && prevClose > 0 ? { prevClose } : {}),
        ...(change !== undefined ? { change } : {}),
        ...(changePercent !== undefined ? { changePercent } : {}),
        ...(volume !== undefined && volume >= 0 ? { volume } : {}),
        timestamp,
        receivedAt,
        provider: 'binance',
        feedStatus: 'live',
      };
    }

    // Trade event fallback (`{ e: 'trade', s: 'BTCUSDT', p: '94000.5', q: '0.1', E: ... }`)
    if (eventType === 'trade' || eventType === 'aggTrade') {
      const price = toFiniteNumber(data.p);
      if (price === undefined || price <= 0) return null;
      const timestamp = toFiniteNumber(data.E) ?? receivedAt;
      return {
        symbol,
        price,
        timestamp,
        receivedAt,
        provider: 'binance',
        feedStatus: 'live',
      };
    }

    return null;
  }

  private async restGetJson<T>(pathAndQuery: string): Promise<T> {
    return this.circuitBreaker.execute(async () => {
      // Preferred host first (the mirror for hostMemoryMs after the primary failed), then the other.
      // If both fail the error propagates and the feed shows unavailable; no synthetic data.
      const hosts = [this.restBaseUrl];
      if (this.fallbackRestBaseUrl && this.fallbackRestBaseUrl !== this.restBaseUrl) {
        hosts.push(this.fallbackRestBaseUrl);
      }
      let first = this.now() < this.restPreferredUntil ? this.restPreferred : 0;
      if (first >= hosts.length) first = 0;

      let lastError: unknown = new Error('Binance REST unavailable');
      for (let n = 0; n < hosts.length; n += 1) {
        const idx = (first + n) % hosts.length;
        try {
          const res = await fetchWithTimeout(
            this.fetchFn,
            `${hosts[idx]}${pathAndQuery}`,
            { headers: { Accept: 'application/json' } },
            this.restTimeoutMs,
          );
          if (res.status === 451 || res.status === 418 || res.status === 429 || res.status >= 500) {
            lastError = new Error(`Binance REST HTTP ${res.status}`);
            continue;
          }
          if (!res.ok) {
            // Client errors (bad symbol etc.) would be identical on the other host.
            throw new BinanceClientError(`Binance REST HTTP ${res.status}`);
          }
          const body = (await res.json()) as T;
          this.restPreferred = idx;
          this.restPreferredUntil = idx === 0 ? 0 : this.now() + this.hostMemoryMs;
          return body;
        } catch (err) {
          if (err instanceof BinanceClientError) throw err;
          lastError = err;
        }
      }
      throw lastError;
    });
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const binanceSymbol = this.resolveBinanceSymbol(req.symbol);
    const interval = BINANCE_INTERVAL_MAP[req.timeframe];
    const requestedLimit = Math.max(1, Math.min(5_000, Math.floor(req.limit ?? 500)));

    const collected: CanonicalBar[] = [];
    let cursorEndMs: number | undefined =
      req.before !== undefined && Number.isFinite(req.before)
        ? Math.floor(req.before * 1000) - 1
        : req.to !== undefined && Number.isFinite(req.to)
          ? Math.floor(req.to * 1000)
          : undefined;
    const startTimeMs =
      req.from !== undefined && Number.isFinite(req.from)
        ? Math.floor(req.from * 1000)
        : undefined;

    const maxPages = Math.ceil(requestedLimit / 1000);
    for (let page = 0; page < maxPages && collected.length < requestedLimit; page += 1) {
      const chunkLimit = Math.min(1000, requestedLimit - collected.length);
      const params = new URLSearchParams({
        symbol: binanceSymbol,
        interval,
        limit: String(chunkLimit),
      });
      if (startTimeMs !== undefined) {
        params.set('startTime', String(startTimeMs));
      }
      if (cursorEndMs !== undefined) {
        params.set('endTime', String(cursorEndMs));
      }

      const rows = await this.restGetJson<unknown>(`/api/v3/klines?${params.toString()}`);
      if (!Array.isArray(rows) || rows.length === 0) break;

      const parsedPage: CanonicalBar[] = [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 6) continue;
        const openTimeMs = Number(row[0]);
        const open = Number(row[1]);
        const high = Number(row[2]);
        const low = Number(row[3]);
        const close = Number(row[4]);
        const volume = Number(row[5]);
        if (
          Number.isFinite(openTimeMs) &&
          Number.isFinite(open) &&
          Number.isFinite(high) &&
          Number.isFinite(low) &&
          Number.isFinite(close) &&
          open > 0 &&
          high > 0 &&
          low > 0 &&
          close > 0
        ) {
          parsedPage.push({
            time: Math.floor(openTimeMs / 1000),
            open,
            high: Math.max(high, open, close),
            low: Math.min(low, open, close),
            close,
            volume: Number.isFinite(volume) ? Math.max(0, volume) : 0,
          });
        }
      }

      if (parsedPage.length === 0) break;
      collected.push(...parsedPage);

      if (rows.length < chunkLimit) break;
      const earliestSec = parsedPage[0].time;
      cursorEndMs = earliestSec * 1000 - 1;
      if (startTimeMs !== undefined && cursorEndMs < startTimeMs) break;
    }

    return sanitizeAndSortBars(collected).slice(-requestedLimit);
  }

  private normalizeRest24hr(raw: BinanceRest24hrTicker): CanonicalTick | null {
    if (!raw || typeof raw.symbol !== 'string') return null;
    const price = toFiniteNumber(raw.lastPrice);
    if (price === undefined || price <= 0) return null;

    const receivedAt = this.now();
    const symbol = resolveSymbolFromProvider('binance', raw.symbol) ?? raw.symbol.toUpperCase();
    const bid = toFiniteNumber(raw.bidPrice);
    const ask = toFiniteNumber(raw.askPrice);
    const open = toFiniteNumber(raw.openPrice);
    const high = toFiniteNumber(raw.highPrice);
    const low = toFiniteNumber(raw.lowPrice);
    const prevClose = toFiniteNumber(raw.prevClosePrice) ?? open;
    const change = toFiniteNumber(raw.priceChange);
    const changePercent = toFiniteNumber(raw.priceChangePercent);
    const volume = toFiniteNumber(raw.volume);
    const timestamp = toFiniteNumber(raw.closeTime) ?? receivedAt;

    return {
      symbol,
      price,
      ...(bid !== undefined && bid > 0 ? { bid } : {}),
      ...(ask !== undefined && ask > 0 ? { ask } : {}),
      ...(open !== undefined && open > 0 ? { open } : {}),
      ...(high !== undefined && high > 0 ? { high } : {}),
      ...(low !== undefined && low > 0 ? { low } : {}),
      ...(prevClose !== undefined && prevClose > 0 ? { prevClose } : {}),
      ...(change !== undefined ? { change } : {}),
      ...(changePercent !== undefined ? { changePercent } : {}),
      ...(volume !== undefined && volume >= 0 ? { volume } : {}),
      timestamp,
      receivedAt,
      provider: 'binance',
      feedStatus: 'live',
    };
  }

  async fetchQuote(symbol: string): Promise<CanonicalTick | null> {
    const binanceSymbol = this.resolveBinanceSymbol(symbol);
    const data = await this.restGetJson<BinanceRest24hrTicker>(
      `/api/v3/ticker/24hr?symbol=${encodeURIComponent(binanceSymbol)}`,
    );
    return this.normalizeRest24hr(data);
  }

  async fetchQuotes(symbols: readonly string[]): Promise<CanonicalTick[]> {
    const mapped = Array.from(
      new Set(
        symbols
          .filter((s) => this.supportsSymbol(s))
          .map((s) => this.resolveBinanceSymbol(s)),
      ),
    );
    if (mapped.length === 0) return [];
    if (mapped.length === 1) {
      const single = await this.fetchQuote(mapped[0]);
      return single ? [single] : [];
    }

    const encoded = encodeURIComponent(JSON.stringify(mapped));
    const list = await this.restGetJson<unknown>(`/api/v3/ticker/24hr?symbols=${encoded}`);
    if (!Array.isArray(list)) return [];

    const ticks: CanonicalTick[] = [];
    for (const item of list) {
      const tick = this.normalizeRest24hr(item as BinanceRest24hrTicker);
      if (tick) ticks.push(tick);
    }
    return ticks;
  }
}
