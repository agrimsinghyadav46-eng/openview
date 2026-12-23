import type {
  CanonicalBar,
  CanonicalInstrumentSpec,
  CanonicalTick,
  FeedProviderId,
  FeedStatus,
  MarketTimeframe,
  ProviderFeedHealth,
} from '../../../shared/marketDataTypes.js';
import { KEYLESS_SOURCE_LABEL } from '../../../shared/marketDataTypes.js';
import { getInstrumentSpec, getProviderSymbol } from '../catalog.js';
import { ssrfSafeFetch } from '../../security/ssrf.js';
import {
  aggregateTo4hBars,
  type ConnectorCallbacks,
  type ConnectorHistoricalRequest,
  type FetchLike,
  fetchWithTimeout,
  type MarketConnector,
  type ProviderCredentials,
  sanitizeAndSortBars,
} from './types.js';

/** Only these hosts may ever be contacted by this connector (checked before every request). */
export const YAHOO_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'query1.finance.yahoo.com',
  'query2.finance.yahoo.com',
]);
export const YAHOO_CHART_BASE_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';
export const YAHOO_POLL_INTERVAL_MS = 15_000;
const YAHOO_USER_AGENT = 'Mozilla/5.0 (compatible; TVUltra/1.0)';

interface YahooRangeSpec {
  interval: string;
  range: string;
  /** Seconds covered by the default `range`. */
  spanSeconds: number;
}

const DAY = 86_400;
/** Yahoo interval/range per timeframe. 4h is built from 1h bars (Yahoo has no 4h). */
export const YAHOO_TIMEFRAME_MAP: Record<MarketTimeframe, YahooRangeSpec> = {
  '1m': { interval: '1m', range: '5d', spanSeconds: 5 * DAY },
  '5m': { interval: '5m', range: '1mo', spanSeconds: 30 * DAY },
  '15m': { interval: '15m', range: '1mo', spanSeconds: 30 * DAY },
  '1h': { interval: '60m', range: '6mo', spanSeconds: 180 * DAY },
  '4h': { interval: '60m', range: '1y', spanSeconds: 365 * DAY },
  '1D': { interval: '1d', range: '5y', spanSeconds: 5 * 365 * DAY },
  '1W': { interval: '1wk', range: '10y', spanSeconds: 10 * 365 * DAY },
  '1M': { interval: '1mo', range: 'max', spanSeconds: 30 * 365 * DAY },
};

export function assertYahooUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !YAHOO_ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error(`Host not allow-listed for Yahoo connector: ${url.hostname}`);
  }
  return url;
}

export interface YahooConnectorOptions {
  fetchFn?: FetchLike;
  callbacks?: ConnectorCallbacks;
  now?: () => number;
  pollIntervalMs?: number;
  restTimeoutMs?: number;
}

interface YahooChartResult {
  meta?: {
    regularMarketPrice?: number;
    chartPreviousClose?: number;
    previousClose?: number;
    regularMarketTime?: number;
    regularMarketDayHigh?: number;
    regularMarketDayLow?: number;
    regularMarketVolume?: number;
  };
  timestamp?: number[];
  indicators?: {
    quote?: Array<{
      open?: Array<number | null>;
      high?: Array<number | null>;
      low?: Array<number | null>;
      close?: Array<number | null>;
      volume?: Array<number | null>;
    }>;
  };
}

interface YahooChartResponse {
  chart?: { result?: YahooChartResult[] | null; error?: { description?: string } | null };
}

/** Parses a Yahoo chart payload into sanitized bars. Null OHLC entries (market gaps) are skipped. */
export function parseYahooBars(payload: unknown): CanonicalBar[] {
  const result = (payload as YahooChartResponse)?.chart?.result?.[0];
  const ts = result?.timestamp;
  const q = result?.indicators?.quote?.[0];
  if (!ts || !q) return [];
  const bars: CanonicalBar[] = [];
  for (let i = 0; i < ts.length; i += 1) {
    const open = q.open?.[i];
    const high = q.high?.[i];
    const low = q.low?.[i];
    const close = q.close?.[i];
    if (open == null || high == null || low == null || close == null) continue;
    bars.push({ time: ts[i], open, high, low, close, volume: q.volume?.[i] ?? 0 });
  }
  return sanitizeAndSortBars(bars);
}

/**
 * Keyless Yahoo Finance chart connector (REST polling, delayed). Serves stocks, ETFs, indices,
 * forex and metals/commodities with no API key. Never fabricates prices: failures surface as errors.
 */
export class YahooConnector implements MarketConnector {
  readonly provider: FeedProviderId = 'yahoo';
  readonly assetClasses = ['stocks', 'indices', 'forex', 'metals'] as const;

  private readonly fetchFn: FetchLike;
  private readonly callbacks: ConnectorCallbacks;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly restTimeoutMs: number;
  private readonly subscribed = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private status: FeedStatus = 'reconnecting';
  private lastTickAt: number | null = null;
  private lastError: string | null = null;
  private inFlight = false;
  private backoffUntil = 0;
  private backoffMs = 0;
  private readonly okSymbols = new Set<string>();
  private readonly failedSymbols = new Map<string, string>();

  constructor(options: YahooConnectorOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((input, init) => ssrfSafeFetch(input as string | URL, init));
    this.callbacks = options.callbacks ?? {};
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? YAHOO_POLL_INTERVAL_MS);
    this.restTimeoutMs = options.restTimeoutMs ?? 8_000;
  }

  /** Keyless: always usable. */
  isConfigured(_overrideCredentials?: ProviderCredentials): boolean {
    return true;
  }

  supportsSymbol(symbol: string): boolean {
    return getProviderSymbol(symbol, 'yahoo') !== null;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => void this.pollOnce(), this.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.status = 'unavailable';
  }

  subscribe(symbols: readonly string[]): void {
    let added = false;
    for (const raw of symbols) {
      const sym = getInstrumentSpec(raw)?.symbol;
      if (sym && this.supportsSymbol(sym) && !this.subscribed.has(sym)) {
        this.subscribed.add(sym);
        added = true;
      }
    }
    if (added && this.running) void this.pollOnce();
  }

  unsubscribe(symbols: readonly string[]): void {
    for (const raw of symbols) {
      const sym = getInstrumentSpec(raw)?.symbol;
      if (sym) {
        this.subscribed.delete(sym);
        this.okSymbols.delete(sym);
        this.failedSymbols.delete(sym);
      }
    }
  }

  getHealth(): ProviderFeedHealth {
    return {
      provider: this.provider,
      assetClasses: [...this.assetClasses] as Array<CanonicalInstrumentSpec['assetClass']>,
      configured: true,
      connected: this.status === 'delayed',
      status: this.status,
      circuitState: 'closed',
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      reconnectAttempts: 0,
      subscribedSymbols: this.subscribed.size,
    };
  }

  /** Per-symbol health: symbol -> last error (only failing symbols). */
  getSymbolErrors(): Record<string, string> {
    return Object.fromEntries(this.failedSymbols);
  }

  /** Provider is unavailable only when every known symbol is failing. */
  private recomputeStatus(): void {
    this.status = this.okSymbols.size === 0 && this.failedSymbols.size > 0 ? 'unavailable' : 'delayed';
  }

  private noteRateLimit(httpStatus: number): void {
    if (httpStatus !== 429 && httpStatus < 500) return;
    this.backoffMs = Math.min(Math.max(this.backoffMs * 2, this.pollIntervalMs * 2), 300_000);
    this.backoffUntil = this.now() + this.backoffMs;
  }

  private async pollOnce(): Promise<void> {
    if (this.inFlight || this.now() < this.backoffUntil) return;
    this.inFlight = true;
    try {
      await this.pollRound();
    } finally {
      this.inFlight = false;
    }
  }

  private async pollRound(): Promise<void> {
    const symbols = Array.from(this.subscribed);
    for (let i = 0; i < symbols.length; i += 4) {
      if (this.now() < this.backoffUntil) break;
      await Promise.all(
        symbols.slice(i, i + 4).map(async (sym) => {
          try {
            const tick = await this.fetchQuote(sym);
            if (tick) this.callbacks.onTick?.(tick);
          } catch {
            // lastError/status already recorded by fetchQuote
          }
        }),
      );
    }
  }

  private async fetchChart(yahooSymbol: string, params: Record<string, string>): Promise<YahooChartResponse> {
    const url = new URL(`${YAHOO_CHART_BASE_URL}/${encodeURIComponent(yahooSymbol)}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    assertYahooUrl(url.toString());
    const res = await fetchWithTimeout(
      this.fetchFn,
      url.toString(),
      { headers: { 'User-Agent': YAHOO_USER_AGENT, Accept: 'application/json' } },
      this.restTimeoutMs,
    );
    if (!res.ok) {
      this.noteRateLimit(res.status);
      throw new Error(`Yahoo Finance HTTP ${res.status}`);
    }
    const json = (await res.json()) as YahooChartResponse;
    if (json.chart?.error) throw new Error(`Yahoo Finance: ${json.chart.error.description ?? 'error'}`);
    return json;
  }

  async fetchHistoricalBars(req: ConnectorHistoricalRequest): Promise<CanonicalBar[]> {
    const ys = getProviderSymbol(req.symbol, 'yahoo');
    if (!ys) throw new Error(`No Yahoo symbol mapping for ${req.symbol}`);
    const tf = YAHOO_TIMEFRAME_MAP[req.timeframe];
    const params: Record<string, string> = { interval: tf.interval, includePrePost: 'false' };
    const end = req.before ?? req.to;
    if (end !== undefined || req.from !== undefined) {
      const period2 = end ?? Math.floor(this.now() / 1000);
      params.period1 = String(Math.max(0, req.from ?? period2 - tf.spanSeconds));
      params.period2 = String(period2);
    } else {
      params.range = tf.range;
    }
    let bars = parseYahooBars(await this.fetchChart(ys, params));
    if (req.timeframe === '4h') bars = aggregateTo4hBars(bars);
    if (req.before !== undefined) bars = bars.filter((b) => b.time < req.before!);
    if (req.limit && bars.length > req.limit) bars = bars.slice(-req.limit);
    return bars;
  }

  async fetchQuote(symbol: string): Promise<CanonicalTick | null> {
    const canonical = getInstrumentSpec(symbol)?.symbol;
    const ys = canonical ? getProviderSymbol(canonical, 'yahoo') : null;
    if (!canonical || !ys) return null;
    try {
      const json = await this.fetchChart(ys, { interval: '1d', range: '5d' });
      const meta = json.chart?.result?.[0]?.meta;
      const price = meta?.regularMarketPrice;
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new Error('Yahoo Finance returned no price');
      }
      const receivedAt = this.now();
      this.lastTickAt = receivedAt;
      this.lastError = null;
      this.backoffMs = 0;
      this.backoffUntil = 0;
      this.failedSymbols.delete(canonical);
      this.okSymbols.add(canonical);
      this.recomputeStatus();
      const prevClose = meta?.chartPreviousClose ?? meta?.previousClose;
      return {
        symbol: canonical,
        price,
        ...(meta?.regularMarketDayHigh ? { high: meta.regularMarketDayHigh } : {}),
        ...(meta?.regularMarketDayLow ? { low: meta.regularMarketDayLow } : {}),
        ...(prevClose ? { prevClose } : {}),
        ...(meta?.regularMarketVolume !== undefined ? { volume: meta.regularMarketVolume } : {}),
        timestamp: meta?.regularMarketTime ? meta.regularMarketTime * 1000 : receivedAt,
        receivedAt,
        provider: this.provider,
        feedStatus: 'delayed',
        feedReason: `Delayed - ${KEYLESS_SOURCE_LABEL.yahoo} (keyless, REST polling)`,
      };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.okSymbols.delete(canonical);
      this.failedSymbols.set(canonical, this.lastError);
      this.recomputeStatus();
      throw err;
    }
  }
}
