import WebSocket from 'ws';
import type {
  CanonicalBar,
  CanonicalInstrumentSpec,
  CanonicalTick,
  FeedProviderId,
  FeedStatus,
  MarketTimeframe,
  ProviderFeedHealth,
} from '../../../shared/marketDataTypes.js';
import {
  CircuitBreaker,
  type CircuitBreakerOptions,
  computeBackoffMs,
} from '../circuitBreaker.js';

export const UNCONFIGURED_CREDENTIALS_ERROR = 'API credentials not configured';
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_PONG_TIMEOUT_MS = 10_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 60_000;
export const DEFAULT_REST_TIMEOUT_MS = 8_000;

export const WS_READY_STATE_OPEN = 1;

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  ping?(data?: unknown): void;
  on(event: string, listener: (...args: any[]) => void): this;
  off?(event: string, listener: (...args: any[]) => void): this;
  removeAllListeners?(event?: string): this;
}

export type WebSocketFactory = (
  url: string,
  options?: Record<string, unknown>,
) => WebSocketLike;

export type FetchLike = typeof fetch;

export interface ProviderCredentials {
  apiKey?: string;
  apiSecret?: string;
  baseUrl?: string;
  accountId?: string;
  paper?: boolean;
  feed?: 'iex' | 'sip';
}

export interface ConnectorHistoricalRequest {
  symbol: string;
  timeframe: MarketTimeframe;
  limit?: number;
  before?: number;
  from?: number;
  to?: number;
  credentials?: ProviderCredentials;
}

export interface ConnectorCallbacks {
  onTick?: (tick: CanonicalTick) => void;
  onHealthChange?: (health: ProviderFeedHealth) => void;
}

export interface BaseConnectorOptions {
  wsFactory?: WebSocketFactory;
  fetchFn?: FetchLike;
  callbacks?: ConnectorCallbacks;
  circuitBreaker?: CircuitBreaker;
  circuitBreakerOptions?: CircuitBreakerOptions;
  heartbeatIntervalMs?: number;
  pongTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  backoffJitterRatio?: number;
  restTimeoutMs?: number;
  now?: () => number;
  rng?: () => number;
}

export interface MarketConnector {
  readonly provider: FeedProviderId;
  readonly assetClasses: ReadonlyArray<CanonicalInstrumentSpec['assetClass']>;
  isConfigured(overrideCredentials?: ProviderCredentials): boolean;
  supportsSymbol(symbol: string): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(symbols: readonly string[]): void;
  unsubscribe(symbols: readonly string[]): void;
  getHealth(): ProviderFeedHealth;
  fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]>;
  fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null>;
  fetchQuotes?(
    symbols: readonly string[],
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick[]>;
}

export class ConnectorUnavailableError extends Error {
  readonly provider: FeedProviderId;
  readonly configured: boolean;

  constructor(provider: FeedProviderId, message: string, configured = false) {
    super(message);
    this.name = 'ConnectorUnavailableError';
    this.provider = provider;
    this.configured = configured;
  }
}

export function defaultWebSocketFactory(
  url: string,
  options?: Record<string, unknown>,
): WebSocketLike {
  return new WebSocket(url, options) as unknown as WebSocketLike;
}

export async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_REST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function rawWsDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) {
    return Buffer.concat(data.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))).toString('utf8');
  }
  return String(data);
}

export function sanitizeAndSortBars(bars: readonly CanonicalBar[]): CanonicalBar[] {
  const map = new Map<number, CanonicalBar>();
  for (const bar of bars) {
    const time = Math.floor(bar.time);
    if (
      !Number.isFinite(time) ||
      time <= 0 ||
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close) ||
      bar.open <= 0 ||
      bar.high <= 0 ||
      bar.low <= 0 ||
      bar.close <= 0
    ) {
      continue;
    }
    map.set(time, {
      time,
      open: bar.open,
      high: Math.max(bar.high, bar.open, bar.close),
      low: Math.min(bar.low, bar.open, bar.close),
      close: bar.close,
      volume: Number.isFinite(bar.volume) ? Math.max(0, bar.volume) : 0,
    });
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

/** Aggregates 1h bars into aligned 4h UTC candles for providers without native 4h granularity. */
export function aggregateTo4hBars(hourlyBars: readonly CanonicalBar[]): CanonicalBar[] {
  const buckets = new Map<number, CanonicalBar>();
  const sorted = sanitizeAndSortBars(hourlyBars);
  for (const bar of sorted) {
    const bucketTime = Math.floor(bar.time / 14400) * 14400;
    const existing = buckets.get(bucketTime);
    if (!existing) {
      buckets.set(bucketTime, {
        time: bucketTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      });
    } else {
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.close = bar.close;
      existing.volume += bar.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

/**
 * Shared resilient WebSocket streaming lifecycle base class:
 * - CircuitBreaker state tracking
 * - Exponential backoff with jitter on reconnect
 * - Configurable 30s ping/pong heartbeat watchdog
 * - Explicit unconfigured status without fabricated prices
 */
export abstract class ManagedWebSocketConnector implements MarketConnector {
  abstract readonly provider: FeedProviderId;
  abstract readonly assetClasses: ReadonlyArray<CanonicalInstrumentSpec['assetClass']>;

  protected readonly wsFactory: WebSocketFactory;
  protected readonly fetchFn: FetchLike;
  protected readonly callbacks: ConnectorCallbacks;
  protected readonly circuitBreaker: CircuitBreaker;
  protected readonly heartbeatIntervalMs: number;
  protected readonly pongTimeoutMs: number;
  protected readonly reconnectBaseMs: number;
  protected readonly reconnectMaxMs: number;
  protected readonly backoffJitterRatio: number;
  protected readonly restTimeoutMs: number;
  protected readonly now: () => number;
  protected readonly rng: () => number;

  protected readonly subscribed = new Set<string>();
  protected socket: WebSocketLike | null = null;
  protected running = false;
  protected connected = false;
  protected status: FeedStatus = 'unavailable';
  protected lastTickAt: number | null = null;
  protected lastError: string | null = null;
  protected reconnectAttempts = 0;

  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options: BaseConnectorOptions = {}) {
    this.wsFactory = options.wsFactory ?? defaultWebSocketFactory;
    this.fetchFn = options.fetchFn ?? fetch;
    this.callbacks = options.callbacks ?? {};
    this.now = options.now ?? (() => Date.now());
    this.rng = options.rng ?? Math.random;
    this.heartbeatIntervalMs = Math.max(
      10,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.pongTimeoutMs = Math.max(10, options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS);
    this.reconnectBaseMs = Math.max(5, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.backoffJitterRatio = options.backoffJitterRatio ?? 0.25;
    this.restTimeoutMs = Math.max(500, options.restTimeoutMs ?? DEFAULT_REST_TIMEOUT_MS);

    this.circuitBreaker =
      options.circuitBreaker ??
      new CircuitBreaker({
        now: this.now,
        ...options.circuitBreakerOptions,
      });
  }

  abstract isConfigured(overrideCredentials?: ProviderCredentials): boolean;
  abstract supportsSymbol(symbol: string): boolean;
  abstract fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]>;
  abstract fetchQuote(
    symbol: string,
    credentials?: ProviderCredentials,
  ): Promise<CanonicalTick | null>;

  protected abstract buildWsUrl(): string;
  protected buildWsOptions(): Record<string, unknown> | undefined {
    return undefined;
  }
  protected abstract onSocketOpen(ws: WebSocketLike): void;
  protected abstract onSocketMessage(payload: string, ws: WebSocketLike): void;
  protected abstract onSubscriptionsAdded(symbols: string[], ws: WebSocketLike): void;
  protected abstract onSubscriptionsRemoved(symbols: string[], ws: WebSocketLike): void;

  protected sendHeartbeat(ws: WebSocketLike): void {
    if (typeof ws.ping === 'function') {
      ws.ping();
    }
  }

  getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  getHealth(): ProviderFeedHealth {
    const configured = this.isConfigured();
    const circuitState = this.circuitBreaker.getState();
    const effectiveStatus: FeedStatus = !configured
      ? 'unavailable'
      : circuitState === 'open'
        ? 'unavailable'
        : this.status;

    return {
      provider: this.provider,
      assetClasses: [...this.assetClasses],
      configured,
      connected: configured && this.connected,
      status: effectiveStatus,
      circuitState,
      lastTickAt: this.lastTickAt,
      lastError: !configured
        ? UNCONFIGURED_CREDENTIALS_ERROR
        : (this.lastError ?? this.circuitBreaker.getSnapshot().lastError),
      reconnectAttempts: this.reconnectAttempts,
      subscribedSymbols: this.subscribed.size,
    };
  }

  protected emitHealth(): void {
    try {
      this.callbacks.onHealthChange?.(this.getHealth());
    } catch {
      // Isolate observer failures
    }
  }

  protected markConnectedLive(): void {
    this.connected = true;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.status = 'live';
    this.circuitBreaker.recordSuccess();
    this.emitHealth();
  }

  protected emitTick(tick: CanonicalTick): void {
    this.lastTickAt = tick.receivedAt;
    this.circuitBreaker.recordSuccess();
    if (!this.connected || this.status !== 'live') {
      this.connected = true;
      this.status = 'live';
      this.lastError = null;
      this.emitHealth();
    }
    try {
      this.callbacks.onTick?.(tick);
    } catch {
      // Isolate tick handler failures
    }
  }

  async start(): Promise<void> {
    if (!this.isConfigured()) {
      this.running = false;
      this.connected = false;
      this.status = 'unavailable';
      this.lastError = UNCONFIGURED_CREDENTIALS_ERROR;
      this.emitHealth();
      return;
    }

    if (this.running) return;
    this.running = true;
    this.status = 'reconnecting';
    this.emitHealth();
    this.connectSocket();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearTimers();

    const active = this.socket;
    this.socket = null;
    this.connected = false;

    if (active) {
      try {
        active.removeAllListeners?.();
        active.close(1000, 'Shutdown');
      } catch {
        // Best-effort close
      }
    }

    this.status = this.isConfigured() ? 'unavailable' : 'unavailable';
    this.emitHealth();
  }

  subscribe(symbols: readonly string[]): void {
    const added: string[] = [];
    for (const raw of symbols) {
      const sym = raw.trim().toUpperCase();
      if (!sym || !this.supportsSymbol(sym)) continue;
      if (!this.subscribed.has(sym)) {
        this.subscribed.add(sym);
        added.push(sym);
      }
    }
    if (added.length > 0 && this.socket && this.connected) {
      try {
        this.onSubscriptionsAdded(added, this.socket);
      } catch {
        // Subscription errors handled via socket error/close
      }
    }
  }

  unsubscribe(symbols: readonly string[]): void {
    const removed: string[] = [];
    for (const raw of symbols) {
      const sym = raw.trim().toUpperCase();
      if (this.subscribed.delete(sym)) {
        removed.push(sym);
      }
    }
    if (removed.length > 0 && this.socket && this.connected) {
      try {
        this.onSubscriptionsRemoved(removed, this.socket);
      } catch {
        // Best-effort unsubscribe
      }
    }
  }

  protected clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private startHeartbeat(ws: WebSocketLike): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      if (!this.running || this.socket !== ws) return;
      if (this.pongTimer !== null) return;

      try {
        this.sendHeartbeat(ws);
      } catch (err) {
        this.handleSocketFailure(ws, err);
        return;
      }

      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (!this.running || this.socket !== ws) return;
        const timeoutErr = new Error(
          `${this.provider} WebSocket heartbeat pong timeout (${this.pongTimeoutMs}ms)`,
        );
        this.handleSocketFailure(ws, timeoutErr);
        try {
          if (typeof ws.terminate === 'function') {
            ws.terminate();
          } else {
            ws.close(4000, 'Heartbeat timeout');
          }
        } catch {
          // Ignore close errors after timeout
        }
      }, this.pongTimeoutMs);
      this.pongTimer.unref?.();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private connectSocket(): void {
    if (!this.running || !this.isConfigured()) return;

    if (!this.circuitBreaker.canExecute()) {
      const snap = this.circuitBreaker.getSnapshot();
      this.connected = false;
      this.status = 'unavailable';
      this.lastError = snap.lastError ?? 'Circuit breaker open';
      this.emitHealth();

      const waitMs = Math.max(
        this.reconnectBaseMs,
        snap.nextAttemptAt !== null ? snap.nextAttemptAt - this.now() : this.reconnectBaseMs,
      );
      this.scheduleReconnect(waitMs);
      return;
    }

    let ws: WebSocketLike;
    try {
      const url = this.buildWsUrl();
      ws = this.wsFactory(url, this.buildWsOptions());
    } catch (err) {
      this.circuitBreaker.recordFailure(err);
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleBackoffReconnect();
      return;
    }

    this.socket = ws;
    let disconnectHandled = false;

    const onDisconnect = (err: unknown) => {
      if (disconnectHandled) return;
      disconnectHandled = true;
      this.handleSocketFailure(ws, err);
    };

    ws.on('open', () => {
      if (!this.running || this.socket !== ws) return;
      this.startHeartbeat(ws);
      try {
        this.onSocketOpen(ws);
      } catch (err) {
        onDisconnect(err);
      }
    });

    ws.on('pong', () => {
      if (this.socket !== ws) return;
      this.clearPongTimer();
    });

    ws.on('message', (raw: unknown) => {
      if (this.socket !== ws) return;
      this.clearPongTimer();
      try {
        this.onSocketMessage(rawWsDataToString(raw), ws);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    });

    ws.on('error', (err: unknown) => {
      if (this.socket !== ws) return;
      onDisconnect(err ?? new Error(`${this.provider} WebSocket error`));
    });

    ws.on('close', (code?: number, reason?: unknown) => {
      if (this.socket !== ws) return;
      const reasonStr = reason ? rawWsDataToString(reason) : '';
      onDisconnect(
        new Error(
          `${this.provider} WebSocket closed (${code ?? 1006}${reasonStr ? `: ${reasonStr}` : ''})`,
        ),
      );
    });
  }

  protected handleSocketFailure(ws: WebSocketLike, err: unknown): void {
    if (this.socket !== ws) return;

    this.socket = null;
    this.connected = false;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongTimer();

    if (!this.running) {
      this.status = 'unavailable';
      this.emitHealth();
      return;
    }

    this.circuitBreaker.recordFailure(err);
    this.lastError = err instanceof Error ? err.message : String(err);
    this.scheduleBackoffReconnect();
  }

  private scheduleBackoffReconnect(): void {
    if (!this.running) return;
    const delayMs = computeBackoffMs(
      this.reconnectAttempts,
      this.reconnectBaseMs,
      this.reconnectMaxMs,
      this.backoffJitterRatio,
      this.rng,
    );
    this.reconnectAttempts += 1;

    const snap = this.circuitBreaker.getSnapshot();
    this.status = snap.state === 'open' ? 'unavailable' : 'reconnecting';
    this.emitHealth();

    const effectiveDelay =
      snap.state === 'open' && snap.nextAttemptAt !== null
        ? Math.max(delayMs, snap.nextAttemptAt - this.now())
        : delayMs;
    this.scheduleReconnect(effectiveDelay);
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.running) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running) return;
      this.connectSocket();
    }, Math.max(1, Math.round(delayMs)));
    this.reconnectTimer.unref?.();
  }
}
